import { describe, it, expect, vi } from "vitest";
import { handleCreatePix } from "../src/presentation/donations/create-pix.js";
import type { DonationRepository, StoredCharge } from "../src/application/ports/donation-repository.js";
import type { CreatePixInput, PaymentGateway } from "../src/application/ports/payment-gateway.js";
import { createPixResponseSchema } from "../src/schemas/index.js";
import { createPixCharge } from "../src/application/usecases/create-pix-charge.js";
import { SITE, failTurnstile, jsonRequest, passTurnstile } from "./helpers.js";

/** Repositório em memória com lease (claim/release com token) e relógio falso: `advance` faz o tempo passar. */
function inMemoryDonations(): DonationRepository & { advance(ms: number): void; leaseOf(intentId: string): { token: string; until: number } | undefined; intents: Map<string, { id: string; amountCents: number; frequency: "one_time" | "monthly" }>; charges: Map<string, StoredCharge> } {
  const intents = new Map<string, { id: string; amountCents: number; frequency: "one_time" | "monthly" }>();
  const charges = new Map<string, StoredCharge>();
  const leases = new Map<string, { token: string; until: number }>();
  let clock = 0;
  const repo: DonationRepository & {
    advance(ms: number): void;
    leaseOf(intentId: string): { token: string; until: number } | undefined;
    intents: typeof intents;
    charges: typeof charges;
  } = {
    intents,
    charges,
    advance: (ms: number) => void (clock += ms),
    leaseOf: (intentId: string) => leases.get(intentId),
    findFirstCharge: vi.fn(async (intentId: string) => charges.get(intentId) ?? null),
    // Mesma regra do UPDATE condicional do Postgres: sem cobrança e sem lease vigente.
    claimChargeCreation: vi.fn(async (intentId: string, leaseMs: number) => {
      const lease = leases.get(intentId);
      if (charges.has(intentId) || (lease && lease.until > clock)) return { claimed: false as const };
      const token = crypto.randomUUID();
      leases.set(intentId, { token, until: clock + leaseMs });
      return { claimed: true as const, token };
    }),
    // Fencing: só o titular atual (mesmo token) libera.
    releaseChargeCreation: vi.fn(async (intentId: string, token: string) => {
      if (leases.get(intentId)?.token !== token) return false;
      leases.delete(intentId);
      return true;
    }),
    findOrCreateIntent: vi.fn(async ({ idempotencyKey, amountCents, frequency }) => {
      const existing = intents.get(idempotencyKey);
      if (existing) {
        return { intentId: existing.id, amountCents: existing.amountCents, frequency: existing.frequency, created: false, existingCharge: charges.get(existing.id) ?? null };
      }
      const id = crypto.randomUUID();
      intents.set(idempotencyKey, { id, amountCents, frequency });
      return { intentId: id, amountCents, frequency, created: true, existingCharge: null };
    }),
    saveFirstCharge: vi.fn(async (input) => {
      const existing = charges.get(input.intentId);
      if (existing) return existing;
      const charge: StoredCharge = {
        chargeId: crypto.randomUUID(),
        provider: input.provider,
        providerChargeId: input.providerChargeId,
        amountCents: input.amountCents,
        status: "pending",
        pixCopyPaste: input.pixCopyPaste,
        expiresAt: input.expiresAt,
      };
      charges.set(input.intentId, charge);
      return charge;
    }),
  };
  return repo;
}

function fakeGateway(result: "ok" | "unavailable" | "rejected" = "ok") {
  const gateway = {
    provider: "asaas" as const,
    createPix: vi.fn(async (_input: CreatePixInput) =>
      result === "ok"
        ? {
            ok: true as const,
            value: {
              providerChargeId: `pay_${crypto.randomUUID()}`,
              pixCopyPaste: "00020101021226800014br.gov.bcb.pix2558pix.example/qr/v2/abc5204000053039865802BR6304ABCD",
              expiresAt: "2026-10-14T03:00:00.000Z",
            },
          }
        : { ok: false as const, kind: "infrastructure" as const, error: result === "unavailable" ? ("gateway_unavailable" as const) : ("gateway_rejected" as const), retryable: result === "unavailable" }
    ),
    verifyWebhook: vi.fn(),
  };
  return gateway as typeof gateway & PaymentGateway;
}

const env = { PUBLIC_SITE_ORIGIN: SITE };
const body = { amountCents: 5000, frequency: "one_time", donorEmail: "Doador@Example.com", turnstileToken: "token-turnstile-valido" };

describe("POST /api/donations/create-pix (ponta a ponta com portas simuladas)", () => {
  it("creates the intent, calls the gateway with the idempotency key and returns the Pix payload", async () => {
    const repo = inMemoryDonations();
    const gateway = fakeGateway();
    const key = crypto.randomUUID();
    const res = await handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, {
      turnstile: passTurnstile,
      donations: () => ({ gateway, repo }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const parsed = createPixResponseSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    expect(gateway.createPix).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 5000, idempotencyKey: key, donorEmail: "doador@example.com" })
    );
  });

  it("replays the same charge for a retried request (double click) without charging twice", async () => {
    const repo = inMemoryDonations();
    const gateway = fakeGateway();
    const key = crypto.randomUUID();
    const deps = { turnstile: passTurnstile, donations: () => ({ gateway, repo }) };

    const first = await (await handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, deps)).json();
    const second = await (await handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, deps)).json();

    expect(second).toEqual(first);
    expect(gateway.createPix).toHaveBeenCalledTimes(1);
  });

  it("concurrent requests with the same key create only one charge at the gateway", async () => {
    const repo = inMemoryDonations();
    const gateway = fakeGateway();
    // Gateway lento: sem exclusão mútua, as duas chamadas passariam juntas pela criação.
    const original = gateway.createPix.getMockImplementation()!;
    gateway.createPix.mockImplementation(async (...args: Parameters<typeof original>) => {
      await new Promise((r) => setTimeout(r, 20));
      return original(...args);
    });
    const key = crypto.randomUUID();
    const deps = { turnstile: passTurnstile, donations: () => ({ gateway, repo, pollIntervalMs: 5 }) };

    const [a, b] = await Promise.all([
      handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, deps),
      handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, deps),
    ]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await a.json()).toEqual(await b.json());
    expect(gateway.createPix).toHaveBeenCalledTimes(1);
    expect(repo.charges.size).toBe(1);
  });

  it("failure after the remote charge but before saving locally is retryable with the same intent reference", async () => {
    const repo = inMemoryDonations();
    const gateway = fakeGateway();
    const realSave = repo.saveFirstCharge;
    (repo.saveFirstCharge as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error("db down");
    });
    const key = crypto.randomUUID();
    const deps = { turnstile: passTurnstile, donations: () => ({ gateway, repo }) };

    const first = await handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, deps);
    expect(first.status).toBe(500); // donation_persistence_failed
    expect(repo.charges.size).toBe(0);

    const second = await handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, deps);
    expect(second.status).toBe(200);
    expect(realSave).toBeDefined();
    // As duas tentativas usam a mesma referência estável: é ela que permite ao Asaas reencontrar a cobrança.
    const refs = gateway.createPix.mock.calls.map((c) => c[0].externalReference);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toBe(refs[1]);
  });

  it("a concurrent request that waits too long gets 409 charge_in_progress with Retry-After, and the retry replays", async () => {
    const repo = inMemoryDonations();
    const gateway = fakeGateway();
    const original = gateway.createPix.getMockImplementation()!;
    gateway.createPix.mockImplementation(async (...args: Parameters<typeof original>) => {
      await new Promise((r) => setTimeout(r, 80));
      return original(...args);
    });
    const key = crypto.randomUUID();
    const deps = { turnstile: passTurnstile, donations: () => ({ gateway, repo, maxWaitMs: 10, pollIntervalMs: 5 }) };

    const [holder, waiter] = await Promise.all([
      handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, deps),
      handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, deps),
    ]);
    expect(holder.status).toBe(200);
    expect(waiter.status).toBe(409);
    expect(waiter.headers.get("Retry-After")).toBe("2");
    expect(waiter.headers.get("Cache-Control")).toBe("no-store");
    expect(((await waiter.json()) as { error: string }).error).toBe("charge_in_progress");

    const retry = await handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, deps);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(await holder.json());
    expect(gateway.createPix).toHaveBeenCalledTimes(1);
  });

  it("a gateway failure releases the lease, so the retry can create immediately", async () => {
    const repo = inMemoryDonations();
    const gateway = fakeGateway("unavailable");
    const key = crypto.randomUUID();
    const first = await createPixCharge({ amountCents: 5000, frequency: "one_time", turnstileToken: "t".repeat(20) }, key, { gateway, repo });
    expect(first.ok).toBe(false);
    expect(repo.leaseOf([...repo.intents.values()][0]!.id)).toBeUndefined();

    const healthy = fakeGateway();
    const second = await createPixCharge({ amountCents: 5000, frequency: "one_time", turnstileToken: "t".repeat(20) }, key, { gateway: healthy, repo });
    expect(second.ok).toBe(true);
    expect(healthy.createPix).toHaveBeenCalledTimes(1);
  });

  it("lease held by a dead holder blocks only until it expires; then the next request takes over", async () => {
    const repo = inMemoryDonations();
    const gateway = fakeGateway();
    const key = crypto.randomUUID();
    const input = { amountCents: 5000, frequency: "one_time", turnstileToken: "t".repeat(20) } as const;

    // Titular que "morreu": reservou e nunca liberou nem gravou.
    const intent = await repo.findOrCreateIntent({ idempotencyKey: key, amountCents: 5000, frequency: "one_time" });
    const dead = await repo.claimChargeCreation(intent.intentId, 60_000);
    expect(dead.claimed).toBe(true);

    // Dentro do lease: nada de cobrança nova, e o tempo de espera passa no relógio falso (sem esperar de verdade).
    const blocked = await createPixCharge(input, key, { gateway, repo, maxWaitMs: 2_000, pollIntervalMs: 500, wait: async (ms) => repo.advance(ms) });
    expect(blocked).toMatchObject({ ok: false, error: "charge_in_progress" });
    expect(gateway.createPix).not.toHaveBeenCalled();

    // Lease vencido: assume e conclui (o provedor reconcilia por externalReference/X-Idempotency-Key).
    repo.advance(60_000);
    const takeover = await createPixCharge(input, key, { gateway, repo });
    expect(takeover.ok).toBe(true);
    expect(gateway.createPix).toHaveBeenCalledTimes(1);
  });

  it("fencing: a late holder cannot release the lease of whoever took over", async () => {
    const repo = inMemoryDonations();
    const intent = await repo.findOrCreateIntent({ idempotencyKey: crypto.randomUUID(), amountCents: 5000, frequency: "one_time" });
    const late = await repo.claimChargeCreation(intent.intentId, 1_000);
    repo.advance(1_001);
    const current = await repo.claimChargeCreation(intent.intentId, 60_000);
    if (!late.claimed || !current.claimed) throw new Error("as duas reservas deveriam ter sido concedidas");

    expect(await repo.releaseChargeCreation(intent.intentId, late.token)).toBe(false);
    expect(repo.leaseOf(intent.intentId)?.token).toBe(current.token);
    expect(await repo.releaseChargeCreation(intent.intentId, current.token)).toBe(true);
  });

  it("returns 409 when the same idempotency key is reused for a different amount", async () => {
    const repo = inMemoryDonations();
    const gateway = fakeGateway();
    const key = crypto.randomUUID();
    const deps = { turnstile: passTurnstile, donations: () => ({ gateway, repo }) };

    await handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": key }), env, deps);
    const res = await handleCreatePix(jsonRequest("/api/donations/create-pix", { ...body, amountCents: 9000 }, { "Idempotency-Key": key }), env, deps);
    expect(res.status).toBe(409);
    expect(gateway.createPix).toHaveBeenCalledTimes(1);
  });

  it("maps gateway outages to 503 and rejections to 502 with user-facing messages", async () => {
    for (const [mode, status] of [["unavailable", 503], ["rejected", 502]] as const) {
      const res = await handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": crypto.randomUUID() }), env, {
        turnstile: passTurnstile,
        donations: () => ({ gateway: fakeGateway(mode), repo: inMemoryDonations() }),
      });
      expect(res.status).toBe(status);
      expect(((await res.json()) as { message: string }).message).toBeTruthy();
    }
  });

  it("validates amount bounds (422) before Turnstile and gateway", async () => {
    const gateway = fakeGateway();
    const turnstile = { verify: vi.fn(async () => true) };
    const res = await handleCreatePix(jsonRequest("/api/donations/create-pix", { ...body, amountCents: 499 }, { "Idempotency-Key": crypto.randomUUID() }), env, {
      turnstile,
      donations: () => ({ gateway, repo: inMemoryDonations() }),
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { fields: Record<string, string> }).fields.amountCents).toBe("Valor mínimo de R$ 5,00.");
    expect(turnstile.verify).not.toHaveBeenCalled();
    expect(gateway.createPix).not.toHaveBeenCalled();
  });

  it("requires the Idempotency-Key header", async () => {
    const res = await handleCreatePix(jsonRequest("/api/donations/create-pix", body), env, {
      turnstile: passTurnstile,
      donations: () => ({ gateway: fakeGateway(), repo: inMemoryDonations() }),
    });
    expect(res.status).toBe(400);
  });

  it("returns 403 when Turnstile fails and never reaches the gateway", async () => {
    const gateway = fakeGateway();
    const res = await handleCreatePix(jsonRequest("/api/donations/create-pix", body, { "Idempotency-Key": crypto.randomUUID() }), env, {
      turnstile: failTurnstile,
      donations: () => ({ gateway, repo: inMemoryDonations() }),
    });
    expect(res.status).toBe(403);
    expect(gateway.createPix).not.toHaveBeenCalled();
  });
});
