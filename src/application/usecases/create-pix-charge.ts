import type { CreatePixInput, CreatePixResponse } from "../../schemas/index.js";
import type { PaymentGateway } from "../ports/payment-gateway.js";
import type { DonationRepository, StoredCharge } from "../ports/donation-repository.js";
import type { UseCaseResult } from "../ports/result.js";

/** Validade do lease de criação: cobre o pior caso do Asaas (~20 s de conciliação + 10 s de criação) com folga. */
export const CHARGE_CREATION_LEASE_MS = 60_000;
/** Quanto uma requisição concorrente espera pela cobrança da outra antes de responder `charge_in_progress`. */
export const CHARGE_WAIT_MAX_MS = 8_000;
export const CHARGE_WAIT_POLL_MS = 500;

export interface CreatePixDeps {
  gateway: PaymentGateway;
  repo: DonationRepository;
  /** Padrões acima; injetáveis para testes determinísticos. */
  leaseMs?: number;
  maxWaitMs?: number;
  pollIntervalMs?: number;
  wait?: (ms: number) => Promise<void>;
}

type CreatePixError =
  | "idempotency_conflict"
  | "charge_in_progress"
  | "gateway_rejected"
  | "gateway_unavailable"
  | "donation_persistence_failed";

function toResponse(charge: StoredCharge): CreatePixResponse | null {
  if (!charge.pixCopyPaste || !charge.expiresAt) return null;
  return {
    chargeId: charge.chargeId,
    provider: charge.provider,
    pixCopyPaste: charge.pixCopyPaste,
    expiresAt: charge.expiresAt.toISOString(),
    amountCents: charge.amountCents,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const persistenceFailed = (cause: unknown) =>
  ({ ok: false, kind: "infrastructure", error: "donation_persistence_failed", retryable: true, cause }) as const;

/**
 * Fluxo idempotente (§8.4): a `idempotencyKey` do cliente identifica a intenção de doação.
 * - Retentativa com a mesma chave devolve a cobrança já emitida, sem nova chamada ao gateway.
 * - Mesma chave com valor/frequência diferentes é rejeitada (`idempotency_conflict`).
 *
 * A chamada ao provedor NUNCA acontece dentro de uma transação nem sob bloqueio de banco (P5-REL-001). Em vez disso,
 * a criação é dividida em três passos curtos:
 *   1. reserva atômica (lease com token): só uma requisição por vez é a "titular" da criação;
 *   2. chamada ao provedor, sem transação aberta;
 *   3. grava a cobrança (idempotente) e libera o lease, só se o token ainda for o dela (fencing).
 *
 * Estados da intenção e reconciliação:
 *   A. sem cobrança e sem lease        → livre: a próxima requisição reserva e cria;
 *   B. lease vigente                   → criação em andamento: quem chega espera até `maxWaitMs` pela cobrança
 *                                        (replay) e, se não vier, recebe `charge_in_progress` (o cliente repete);
 *   C. lease expirado, sem cobrança    → o titular morreu ou demorou: a próxima requisição assume. O provedor
 *                                        reconcilia (Mercado Pago: `X-Idempotency-Key`; Asaas: `externalReference`
 *                                        = id da intenção), então não nasce cobrança duplicada;
 *   D. cobrança gravada                → replay; o lease é irrelevante (a reserva exige ausência de cobrança).
 *
 * Falhas entre os passos:
 *   - antes da chamada: nada existe no provedor; o lease expira sozinho (ou é liberado) e a retentativa cria;
 *   - depois da chamada e antes de gravar: a cobrança existe só no provedor; a retentativa a reencontra (C);
 *   - depois de gravar e antes de liberar: a cobrança já vale (D); o lease órfão não bloqueia nada.
 */
export async function createPixCharge(
  input: CreatePixInput,
  idempotencyKey: string,
  deps: CreatePixDeps
): Promise<UseCaseResult<CreatePixResponse, CreatePixError>> {
  const leaseMs = deps.leaseMs ?? CHARGE_CREATION_LEASE_MS;
  const maxWaitMs = deps.maxWaitMs ?? CHARGE_WAIT_MAX_MS;
  const pollMs = deps.pollIntervalMs ?? CHARGE_WAIT_POLL_MS;
  const wait = deps.wait ?? sleep;

  let intent;
  try {
    intent = await deps.repo.findOrCreateIntent({
      idempotencyKey,
      amountCents: input.amountCents,
      frequency: input.frequency,
      donorEmail: input.donorEmail,
    });
  } catch (cause) {
    return persistenceFailed(cause);
  }

  if (intent.amountCents !== input.amountCents || intent.frequency !== input.frequency) {
    return {
      ok: false,
      kind: "expected",
      error: "idempotency_conflict",
      message: "Esta chave de idempotência já foi usada para outra doação.",
    };
  }

  if (intent.existingCharge) {
    const replay = toResponse(intent.existingCharge);
    if (replay) return { ok: true, value: replay };
  }

  const description =
    input.frequency === "monthly"
      ? "Doação mensal — Pure Life Ministries Brasil"
      : "Doação — Pure Life Ministries Brasil";

  let waited = 0;
  for (;;) {
    let claim;
    try {
      claim = await deps.repo.claimChargeCreation(intent.intentId, leaseMs);
    } catch (cause) {
      return persistenceFailed(cause);
    }

    if (claim.claimed) {
      return createAsHolder(intent.intentId, intent.amountCents, claim.token);
    }

    // Outra requisição é a titular (estado B) ou a cobrança já foi gravada (D): consulta curta, sem transação.
    try {
      const current = await deps.repo.findFirstCharge(intent.intentId);
      const replay = current ? toResponse(current) : null;
      if (replay) return { ok: true, value: replay };
    } catch (cause) {
      return persistenceFailed(cause);
    }

    if (waited >= maxWaitMs) {
      return {
        ok: false,
        kind: "expected",
        error: "charge_in_progress",
        message: "A cobrança desta doação ainda está sendo criada. Tente novamente em instantes com a mesma chave.",
      };
    }
    await wait(pollMs);
    waited += pollMs;
  }

  async function createAsHolder(
    intentId: string,
    amountCents: number,
    token: string
  ): Promise<UseCaseResult<CreatePixResponse, CreatePixError>> {
    try {
      const created = await deps.gateway.createPix({
        amountCents,
        description,
        donorEmail: input.donorEmail,
        idempotencyKey,
        externalReference: intentId,
      });
      if (!created.ok) return created;

      const stored = await deps.repo.saveFirstCharge({
        intentId,
        provider: deps.gateway.provider,
        providerChargeId: created.value.providerChargeId,
        amountCents,
        pixCopyPaste: created.value.pixCopyPaste,
        expiresAt: new Date(created.value.expiresAt),
      });
      const response = toResponse(stored);
      if (!response) throw new Error("charge_without_pix_payload");
      return { ok: true, value: response };
    } catch (cause) {
      return persistenceFailed(cause);
    } finally {
      // Liberação de melhor esforço: se falhar, o lease expira sozinho em `leaseMs` e a correção não depende dela
      // (a reserva exige ausência de cobrança, e a retentativa reconcilia no provedor).
      await deps.repo.releaseChargeCreation(intentId, token).catch(() => false);
    }
  }
}
