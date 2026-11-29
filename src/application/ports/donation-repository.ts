import type { ChargeStatus } from "../../domains/donations/state-machine.js";
import type { PaymentProviderName } from "./payment-gateway.js";

export interface StoredCharge {
  chargeId: string;
  provider: PaymentProviderName;
  providerChargeId: string;
  amountCents: number;
  status: ChargeStatus;
  pixCopyPaste: string | null;
  expiresAt: Date | null;
}

export interface DonationIntentRecord {
  intentId: string;
  amountCents: number;
  frequency: "one_time" | "monthly";
  created: boolean;
  /** Cobrança já emitida para esta intenção (retentativa com a mesma Idempotency-Key). */
  existingCharge: StoredCharge | null;
}

export type ChargeCreationClaim = { claimed: true; token: string } | { claimed: false };

export interface DonationRepository {
  /** Cria a intenção pela `idempotencyKey` ou devolve a existente com sua cobrança, se houver. */
  findOrCreateIntent(input: {
    idempotencyKey: string;
    amountCents: number;
    frequency: "one_time" | "monthly";
    /** Ausente e `undefined` significam o mesmo: doação sem e-mail do doador. */
    donorEmail?: string | undefined;
  }): Promise<DonationIntentRecord>;

  /** Cobrança já gravada para a intenção, se houver (usada após obter o bloqueio de criação). */
  findFirstCharge(intentId: string): Promise<StoredCharge | null>;

  /**
   * Reserva a criação da 1ª cobrança (lease), de forma atômica e SEM transação aberta durante a chamada ao provedor.
   * Só reserva se a intenção ainda não tem cobrança e não há lease vigente (o prazo usa o relógio do banco).
   * Lease expirado significa que o titular anterior morreu ou demorou: quem reserva depois assume, e o provedor
   * reconcilia (`X-Idempotency-Key` no Mercado Pago, `externalReference` no Asaas). O `token` devolvido identifica
   * o titular (fencing): só ele consegue liberar o lease.
   */
  claimChargeCreation(intentId: string, leaseMs: number): Promise<ChargeCreationClaim>;

  /** Libera o lease apenas se `token` ainda for o do titular. `false` = o lease já era de outro (ou foi liberado). */
  releaseChargeCreation(intentId: string, token: string): Promise<boolean>;

  /** Grava a 1ª cobrança da intenção; em corrida concorrente devolve a que venceu. */
  saveFirstCharge(input: {
    intentId: string;
    provider: PaymentProviderName;
    providerChargeId: string;
    amountCents: number;
    pixCopyPaste: string;
    expiresAt: Date;
  }): Promise<StoredCharge>;
}

export interface ChargeRepository {
  findByProviderChargeId(
    provider: string,
    providerChargeId: string
  ): Promise<{ id: string; status: ChargeStatus; amountCents: number } | null>;
  /**
   * Transição condicional (`WHERE status = from`): dois eventos concorrentes não regridem o estado.
   * Retorna `false` se o estado mudou entre a leitura e a escrita.
   */
  transitionStatus(chargeId: string, from: ChargeStatus, to: ChargeStatus, at: Date): Promise<boolean>;
  recordAudit(action: string, entityId: string, metadata: Record<string, unknown>): Promise<void>;
}
