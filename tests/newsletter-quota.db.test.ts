// Teto global de confirmações da newsletter contra PostgreSQL real: atomicidade entre conexões concorrentes
// (equivalentes a instâncias distintas do Worker) e janela móvel. Executa só com TEST_DATABASE_URL (descartável!).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { createDbClient, type DbHandle } from "../src/infrastructure/db/db.js";
import { createAesGcmProvider } from "../src/infrastructure/crypto/aes-gcm.js";
import { createKeyedHasher } from "../src/infrastructure/crypto/hashing.js";
import { createDrizzleNewsletterRepository } from "../src/infrastructure/db/newsletter-repository.js";
import type { NewsletterRepository } from "../src/application/ports/newsletter-repository.js";
import { randomKeyB64 } from "./helpers.js";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;
const WINDOW = 24 * 60 * 60;

describe.skipIf(!url)("Newsletter: teto global de envios (PostgreSQL real)", () => {
  const dbName = `plm_quota_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let admin: postgres.Sql;
  let dbUrl: string;
  const handles: DbHandle[] = [];
  const enc = createAesGcmProvider({ 1: randomKeyB64() }, 1);
  let hashEmail: (v: string) => Promise<string>;

  /** Cada chamada abre um pool novo: simula uma instância independente do Worker. */
  function instance(): NewsletterRepository {
    const handle = createDbClient(dbUrl);
    handles.push(handle);
    return createDrizzleNewsletterRepository(handle.db, enc, hashEmail);
  }

  const input = (email: string, limit: number, now = new Date()) => ({
    email,
    policyVersion: "2026-09-19",
    consentedAt: now,
    confirmTokenHash: `c-${email}`,
    confirmExpiresAt: new Date(now.getTime() + 3_600_000),
    unsubscribeTokenHash: `u-${email}`,
    unsubscribeExpiresAt: new Date(now.getTime() + 3_600_000),
    resendCooldownSeconds: 900,
    sendQuota: { limit, windowSeconds: WINDOW },
    now,
  });

  let main: DbHandle;

  beforeAll(async () => {
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const u = new URL(url as string);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();
    await run(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, DATABASE_URL: dbUrl } });
    hashEmail = await createKeyedHasher(randomKeyB64());
    main = createDbClient(dbUrl);
    handles.push(main);
  });

  afterAll(async () => {
    for (const h of handles) await h.close().catch(() => {});
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await main.db.execute(sql`TRUNCATE newsletter_subscriptions, newsletter_send_reservations`);
  });

  const count = async (table: "newsletter_subscriptions" | "newsletter_send_reservations") => {
    const rows = await main.db.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`);
    return (rows[0] as { n: number }).n;
  };

  it("sob concorrência de várias instâncias, exatamente N confirmações passam e o resto é recusado sem gravar", async () => {
    const limit = 5;
    const total = 20;
    const outcomes = await Promise.all(
      Array.from({ length: total }, (_, i) => instance().upsertPending(input(`leitor${i}@example.com`, limit)))
    );

    expect(outcomes.filter((o) => o.kind === "confirmation_required")).toHaveLength(limit);
    expect(outcomes.filter((o) => o.kind === "quota_exhausted")).toHaveLength(total - limit);
    expect(await count("newsletter_send_reservations")).toBe(limit);
    expect(await count("newsletter_subscriptions")).toBe(limit); // recusados não deixam linha
  });

  it("a mesma inscrição concorrente consome no máximo uma reserva", async () => {
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, () => instance().upsertPending(input("mesmo@example.com", 50)))
    );
    expect(outcomes.filter((o) => o.kind === "confirmation_required")).toHaveLength(1);
    expect(await count("newsletter_send_reservations")).toBe(1);
    expect(await count("newsletter_subscriptions")).toBe(1);
  });

  it("duplicado dentro do cooldown e e-mail já confirmado não consomem cota", async () => {
    const repo = instance();
    expect((await repo.upsertPending(input("a@example.com", 10))).kind).toBe("confirmation_required");
    expect((await repo.upsertPending(input("a@example.com", 10))).kind).toBe("no_action");
    await main.db.execute(sql`UPDATE newsletter_subscriptions SET status = 'confirmed'`);
    const later = new Date(Date.now() + 3_600_000);
    expect((await repo.upsertPending(input("a@example.com", 10, later))).kind).toBe("no_action");
    expect(await count("newsletter_send_reservations")).toBe(1);
  });

  it("com o teto esgotado, e-mail já inscrito fora do cooldown também é recusado sem alterar a linha", async () => {
    const repo = instance();
    expect((await repo.upsertPending(input("a@example.com", 1))).kind).toBe("confirmation_required");
    const before = await main.db.execute(sql`SELECT confirm_token_hash FROM newsletter_subscriptions`);
    const later = new Date(Date.now() + 3_600_000);
    expect((await repo.upsertPending(input("a@example.com", 1, later))).kind).toBe("quota_exhausted");
    const after = await main.db.execute(sql`SELECT confirm_token_hash FROM newsletter_subscriptions`);
    expect(after[0]).toEqual(before[0]);
  });

  it("janela móvel: reservas com mais de 24 h liberam cota e são apagadas; as recentes continuam contando", async () => {
    await main.db.execute(sql`INSERT INTO newsletter_send_reservations (reserved_at)
      VALUES (now() - interval '24 hours 1 second'), (now() - interval '23 hours')`);
    const repo = instance();

    expect((await repo.upsertPending(input("a@example.com", 2))).kind).toBe("confirmation_required"); // 1 recente + nova = 2
    expect(await count("newsletter_send_reservations")).toBe(2); // a expirada foi apagada
    expect((await repo.upsertPending(input("b@example.com", 2))).kind).toBe("quota_exhausted");
  });

  it("falha na transação não deixa reserva órfã", async () => {
    const repo = instance();
    await expect(repo.upsertPending({ ...input("x@example.com", 5), confirmExpiresAt: new Date("invalid") })).rejects.toThrow();
    expect(await count("newsletter_send_reservations")).toBe(0);
    expect(await count("newsletter_subscriptions")).toBe(0);
  });
});
