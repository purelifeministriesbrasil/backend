// Criação de cobrança Pix contra PostgreSQL real, com um "provedor" em memória que reconcilia por
// `externalReference` (como o Asaas): prova que a chamada ao gateway não segura transação, que corridas e falhas
// entre reserva, chamada e persistência não duplicam a cobrança e que o lease expirado é reassumido.
// Banco descartável criado a partir de TEST_DATABASE_URL e migrado com scripts/migrate.mjs. NUNCA aponte para produção.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createPixCharge } from "../src/application/usecases/create-pix-charge.js";
import type { CreatePixInput as GatewayInput, PaymentGateway } from "../src/application/ports/payment-gateway.js";
import type { DonationRepository } from "../src/application/ports/donation-repository.js";
import { createAesGcmProvider } from "../src/infrastructure/crypto/aes-gcm.js";
import { createKeyedHasher } from "../src/infrastructure/crypto/hashing.js";
import { createDbClient, type DbHandle } from "../src/infrastructure/db/db.js";
import { createDrizzleDonationRepository } from "../src/infrastructure/db/donation-repository.js";
import { randomKeyB64 } from "./helpers.js";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const request = { amountCents: 5000, frequency: "one_time", turnstileToken: "t".repeat(20) } as const;

describe.skipIf(!url)("create-pix: gateway fora da transação (PostgreSQL real)", () => {
  const dbName = `plm_pix_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let admin: postgres.Sql;
  let observer: postgres.Sql;
  let dbUrl: string;
  const handles: DbHandle[] = [];
  const enc = createAesGcmProvider({ 1: randomKeyB64() }, 1);
  let hashEmail: (v: string) => Promise<string>;

  /** Cada chamada abre um pool novo: simula uma instância independente do Worker. */
  function instance(): DonationRepository {
    const handle = createDbClient(dbUrl);
    handles.push(handle);
    return createDrizzleDonationRepository(handle.db, enc, hashEmail);
  }

  async function idleInTransaction(): Promise<number> {
    const [row] = await observer`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = ${dbName} AND state LIKE 'idle in transaction%' AND pid <> pg_backend_pid()`;
    return (row?.n as number | undefined) ?? -1;
  }

  /** Provedor em memória: reconcilia por `externalReference` e registra o que aconteceu durante cada chamada. */
  function fakeProvider(options: { delayMs?: number; failAfterCreating?: number } = {}) {
    const remote = new Map<string, string>(); // externalReference → providerChargeId
    const state = { created: 0, calls: 0, idleSamples: [] as number[], failuresLeft: options.failAfterCreating ?? 0 };
    const gateway: PaymentGateway = {
      provider: "asaas",
      async createPix(input: GatewayInput) {
        state.calls += 1;
        state.idleSamples.push(await idleInTransaction()); // durante a chamada ao provedor
        await sleep(options.delayMs ?? 0);
        let providerChargeId = remote.get(input.externalReference);
        if (!providerChargeId) {
          providerChargeId = `pay_${crypto.randomUUID()}`;
          remote.set(input.externalReference, providerChargeId);
          state.created += 1;
        }
        if (state.failuresLeft > 0) {
          // O provedor criou a cobrança, mas a resposta se perdeu (timeout).
          state.failuresLeft -= 1;
          return { ok: false, kind: "infrastructure", error: "gateway_unavailable", retryable: true };
        }
        return {
          ok: true,
          value: {
            providerChargeId,
            pixCopyPaste: "00020101021226800014br.gov.bcb.pix2558pix.example/qr/v2/abc5204000053039865802BR6304ABCD",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        };
      },
      async verifyWebhook() {
        return { ok: false, kind: "expected", error: "malformed_payload", message: "não usado neste teste" };
      },
    };
    return { gateway, state, remote };
  }

  async function localCharges(): Promise<number> {
    const [row] = await observer`SELECT count(*)::int AS n FROM payment_charges`;
    return (row?.n as number | undefined) ?? -1;
  }

  beforeAll(async () => {
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const u = new URL(url as string);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();
    await run(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, DATABASE_URL: dbUrl } });
    observer = postgres(dbUrl, { max: 1, onnotice: () => {} });
    hashEmail = await createKeyedHasher(randomKeyB64());
  });

  afterAll(async () => {
    for (const h of handles) await h.close().catch(() => {});
    await observer?.end({ timeout: 5 });
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await observer.unsafe(`TRUNCATE payment_charges, donation_intents CASCADE`);
  });

  it("controle negativo: o sensor enxerga uma transação ociosa (o teste abaixo discrimina)", async () => {
    let seen = -1;
    await observer.begin(async (tx) => {
      await tx`SELECT 1`; // transação aberta e ociosa na conexão do observador
      const other = postgres(dbUrl, { max: 1, onnotice: () => {} });
      try {
        const [row] = await other`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = ${dbName} AND state LIKE 'idle in transaction%' AND pid <> pg_backend_pid()`;
        seen = (row?.n as number | undefined) ?? -1;
      } finally {
        await other.end({ timeout: 5 });
      }
    });
    expect(seen).toBeGreaterThanOrEqual(1);
  });

  it("nenhuma conexão fica 'idle in transaction' durante a chamada ao provedor", async () => {
    const provider = fakeProvider({ delayMs: 120 });
    const result = await createPixCharge(request, crypto.randomUUID(), { gateway: provider.gateway, repo: instance() });

    expect(result.ok).toBe(true);
    expect(provider.state.calls).toBe(1);
    expect(provider.state.idleSamples).toEqual([0]);
    expect(await localCharges()).toBe(1);
  });

  it("cinco requisições simultâneas com a mesma chave criam uma só cobrança, local e remota", async () => {
    const provider = fakeProvider({ delayMs: 150 });
    const key = crypto.randomUUID();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        createPixCharge(request, key, { gateway: provider.gateway, repo: instance(), pollIntervalMs: 25 })
      )
    );

    const okChargeIds = results.flatMap((r) => (r.ok ? [r.value.chargeId] : []));
    expect(okChargeIds).toHaveLength(5); // todas esperaram e receberam o replay da cobrança única
    expect(new Set(okChargeIds).size).toBe(1);
    expect(provider.state.created).toBe(1);
    expect(provider.state.calls).toBe(1);
    expect(await localCharges()).toBe(1);
    expect(provider.state.idleSamples.every((n) => n === 0)).toBe(true);
  });

  it("requisição que espera demais recebe charge_in_progress e a retentativa recebe o replay", async () => {
    const provider = fakeProvider({ delayMs: 1_500 });
    const key = crypto.randomUUID();
    const holder = createPixCharge(request, key, { gateway: provider.gateway, repo: instance() });
    // Espera o titular reservar de fato (não depende de um sleep fixo, que oscilava sob carga de CI).
    for (let i = 0; i < 100 && (await observer`SELECT 1 FROM donation_intents WHERE charge_creation_token IS NOT NULL`).length === 0; i++) {
      await sleep(20);
    }
    expect(await observer`SELECT 1 FROM donation_intents WHERE charge_creation_token IS NOT NULL`).toHaveLength(1);
    const impatient = await createPixCharge(request, key, {
      gateway: provider.gateway,
      repo: instance(),
      maxWaitMs: 100,
      pollIntervalMs: 25,
    });
    expect(impatient).toMatchObject({ ok: false, kind: "expected", error: "charge_in_progress" });

    const done = await holder;
    expect(done.ok).toBe(true);
    const retry = await createPixCharge(request, key, { gateway: provider.gateway, repo: instance() });
    expect(retry.ok && done.ok && retry.value.chargeId === done.value.chargeId).toBe(true);
    expect(provider.state.created).toBe(1);
  });

  it("timeout depois de o provedor criar a cobrança: a retentativa a reencontra, sem duplicar", async () => {
    const provider = fakeProvider({ failAfterCreating: 1 });
    const key = crypto.randomUUID();

    const first = await createPixCharge(request, key, { gateway: provider.gateway, repo: instance() });
    expect(first).toMatchObject({ ok: false, error: "gateway_unavailable" });
    expect(await localCharges()).toBe(0); // existe só no provedor

    const second = await createPixCharge(request, key, { gateway: provider.gateway, repo: instance() });
    expect(second.ok).toBe(true);
    expect(provider.state.created).toBe(1); // o provedor reconciliou pela externalReference
    expect(provider.state.calls).toBe(2);
    expect(await localCharges()).toBe(1);
  });

  it("falha entre a chamada e a persistência: a retentativa conclui sem duplicar", async () => {
    const provider = fakeProvider();
    const key = crypto.randomUUID();
    const base = instance();
    let failures = 1;
    const flaky: DonationRepository = {
      ...base,
      saveFirstCharge: async (input) => {
        if (failures-- > 0) throw new Error("db caiu depois do provedor");
        return base.saveFirstCharge(input);
      },
    };

    const first = await createPixCharge(request, key, { gateway: provider.gateway, repo: flaky });
    expect(first).toMatchObject({ ok: false, error: "donation_persistence_failed" });
    expect(await localCharges()).toBe(0);

    const second = await createPixCharge(request, key, { gateway: provider.gateway, repo: flaky });
    expect(second.ok).toBe(true);
    expect(provider.state.created).toBe(1);
    expect(await localCharges()).toBe(1);
  });

  it("titular que morre entre a reserva e a chamada: bloqueia só até o lease expirar, depois outra requisição conclui", async () => {
    const provider = fakeProvider();
    const key = crypto.randomUUID();
    const repo = instance();

    const intent = await repo.findOrCreateIntent({ idempotencyKey: key, amountCents: 5000, frequency: "one_time" });
    const dead = await repo.claimChargeCreation(intent.intentId, 400); // reservou e "morreu": nunca liberou
    expect(dead.claimed).toBe(true);

    const blocked = await createPixCharge(request, key, { gateway: provider.gateway, repo, maxWaitMs: 100, pollIntervalMs: 25 });
    expect(blocked).toMatchObject({ ok: false, error: "charge_in_progress" });
    expect(provider.state.calls).toBe(0);

    await sleep(500);
    const takeover = await createPixCharge(request, key, { gateway: provider.gateway, repo });
    expect(takeover.ok).toBe(true);
    expect(provider.state.created).toBe(1);
    expect(await localCharges()).toBe(1);
  });

  it("depois de gravada, a cobrança é devolvida sem nova chamada ao provedor e o lease fica livre", async () => {
    const provider = fakeProvider();
    const key = crypto.randomUUID();
    const first = await createPixCharge(request, key, { gateway: provider.gateway, repo: instance() });
    const replay = await createPixCharge(request, key, { gateway: provider.gateway, repo: instance() });

    expect(first.ok && replay.ok && first.value.chargeId === replay.value.chargeId).toBe(true);
    expect(provider.state.calls).toBe(1);
    const [lease] = await observer`SELECT charge_creation_token, charge_creation_lease_until FROM donation_intents`;
    expect(lease).toEqual({ charge_creation_token: null, charge_creation_lease_until: null });
  });
});
