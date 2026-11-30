// Fencing do lease de idempotência dos webhooks contra PostgreSQL real (P3-SEC-004): worker A perde o lease,
// B assume e conclui, e as escritas tardias de A (mark*) não alteram o estado. Banco descartável criado a partir de
// TEST_DATABASE_URL e migrado com scripts/migrate.mjs. NUNCA aponte para produção.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createDbClient, type DbHandle } from "../src/infrastructure/db/db.js";
import { createIdempotencyRepository } from "../src/infrastructure/db/idempotency.js";
import type { EventIdempotencyRepository } from "../src/application/ports/idempotency-repository.js";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;
const LEASE_S = 60;

describe.skipIf(!url)("webhook idempotency: fencing do lease (PostgreSQL real)", () => {
  const dbName = `plm_fence_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let admin: postgres.Sql;
  let observer: postgres.Sql;
  let handle: DbHandle;
  let dbUrl: string;
  let repo: EventIdempotencyRepository;
  const base = { provider: "asaas" as const, eventType: "payment.confirmed", signatureOk: true, leaseSeconds: LEASE_S, maxAttempts: 5 };
  const t0 = new Date("2030-01-01T00:00:00Z");
  const afterLease = new Date(t0.getTime() + (LEASE_S + 1) * 1000);

  const row = async (eventId: string) => {
    const [r] = await observer`SELECT process_status, last_error_code FROM payment_webhook_events WHERE event_id = ${eventId}`;
    return r;
  };

  /** A reserva e perde o lease; B assume (resumed). Devolve os dois tokens. */
  async function takeover(eventId: string) {
    const a = await repo.claimOrResume({ ...base, eventId, now: t0 });
    const b = await repo.claimOrResume({ ...base, eventId, now: afterLease });
    if (a.kind !== "claimed" || b.kind !== "resumed") throw new Error("claim/resume inesperado");
    expect(a.token).not.toBe(b.token);
    return { a: a.token, b: b.token };
  }

  beforeAll(async () => {
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const u = new URL(url as string);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();
    await run(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, DATABASE_URL: dbUrl } });
    observer = postgres(dbUrl, { max: 1, onnotice: () => {} });
    handle = createDbClient(dbUrl);
    repo = createIdempotencyRepository(handle.db);
  });

  afterAll(async () => {
    await handle?.close().catch(() => {});
    await observer?.end({ timeout: 5 });
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await observer.unsafe(`TRUNCATE payment_webhook_events CASCADE`);
  });

  it("mark* tardios do worker A não regridem o evento que B concluiu como processed", async () => {
    const { a, b } = await takeover("evt_p");
    expect(await repo.markProcessed("asaas", "evt_p", b, null)).toBe(true);
    expect(await repo.markFailed("asaas", "evt_p", a, "late")).toBe(false); // a PoC original: processed -> failed
    expect(await repo.markIgnored("asaas", "evt_p", a, "late")).toBe(false);
    expect(await repo.markProcessed("asaas", "evt_p", a, null)).toBe(false);
    expect(await row("evt_p")).toMatchObject({ process_status: "processed", last_error_code: null });
  });

  it("mark* tardios de A não alteram o evento enquanto B ainda processa", async () => {
    const { a } = await takeover("evt_q");
    expect(await repo.markFailed("asaas", "evt_q", a, "late")).toBe(false);
    expect(await repo.markIgnored("asaas", "evt_q", a, "late")).toBe(false);
    expect(await repo.markProcessed("asaas", "evt_q", a, null)).toBe(false);
    expect(await row("evt_q")).toMatchObject({ process_status: "processing", last_error_code: null });
  });

  it("o titular atual conclui normalmente (processed, ignored e failed)", async () => {
    const claim = async (id: string) => {
      const c = await repo.claimOrResume({ ...base, eventId: id, now: t0 });
      if (c.kind !== "claimed") throw new Error("esperava claimed");
      return c.token;
    };
    expect(await repo.markProcessed("asaas", "evt_ok1", await claim("evt_ok1"), null)).toBe(true);
    expect(await repo.markIgnored("asaas", "evt_ok2", await claim("evt_ok2"), "unsupported_event")).toBe(true);
    expect(await repo.markFailed("asaas", "evt_ok3", await claim("evt_ok3"), "boom")).toBe(true);
    expect((await row("evt_ok1"))?.process_status).toBe("processed");
    expect((await row("evt_ok2"))?.process_status).toBe("ignored");
    expect((await row("evt_ok3"))?.process_status).toBe("failed");
  });

  it("token de outro evento ou inventado não conclui nada", async () => {
    const x = await repo.claimOrResume({ ...base, eventId: "evt_x", now: t0 });
    await repo.claimOrResume({ ...base, eventId: "evt_y", now: t0 });
    if (x.kind !== "claimed") throw new Error("esperava claimed");
    expect(await repo.markProcessed("asaas", "evt_y", x.token, null)).toBe(false);
    expect(await repo.markProcessed("asaas", "evt_y", crypto.randomUUID(), null)).toBe(false);
    expect((await row("evt_y"))?.process_status).toBe("processing");
  });

  it("depois de failed e nova retomada, o token do ciclo anterior não vale mais", async () => {
    const first = await repo.claimOrResume({ ...base, eventId: "evt_r", now: t0 });
    if (first.kind !== "claimed") throw new Error("esperava claimed");
    expect(await repo.markFailed("asaas", "evt_r", first.token, "boom")).toBe(true);
    const second = await repo.claimOrResume({ ...base, eventId: "evt_r", now: t0 });
    if (second.kind !== "resumed") throw new Error("esperava resumed");
    expect(await repo.markProcessed("asaas", "evt_r", first.token, null)).toBe(false);
    expect(await repo.markProcessed("asaas", "evt_r", second.token, null)).toBe(true);
  });

  it("concorrência real (conexões distintas): A tardio e B atual disputam, só B conclui", async () => {
    const claim = await repo.claimOrResume({ ...base, eventId: "evt_c", now: t0 });
    if (claim.kind !== "claimed") throw new Error("esperava claimed");
    const other = createDbClient(dbUrl);
    try {
      const repoB = createIdempotencyRepository(other.db);
      const resumed = await repoB.claimOrResume({ ...base, eventId: "evt_c", now: afterLease });
      if (resumed.kind !== "resumed") throw new Error("esperava resumed");
      const results = await Promise.all([
        repo.markProcessed("asaas", "evt_c", claim.token, null),
        repoB.markFailed("asaas", "evt_c", resumed.token, "b_failed"),
      ]);
      expect(results).toEqual([false, true]);
      expect(await row("evt_c")).toMatchObject({ process_status: "failed", last_error_code: "b_failed" });
    } finally {
      await other.close();
    }
  });
});
