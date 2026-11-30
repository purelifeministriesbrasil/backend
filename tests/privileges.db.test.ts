// Menor privilégio (P3-SEC-002a) contra PostgreSQL real: as roles plm_runtime (Worker) e plm_pastoral (caixa pastoral)
// executam os fluxos legítimos com os GRANTs mínimos da migration 0009 e falham em tudo o que está fora deles.
// Banco descartável criado a partir de TEST_DATABASE_URL; as roles de login são criadas aqui, com senha aleatória
// gerada pelo teste, e removidas no fim. NUNCA aponte TEST_DATABASE_URL para produção.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createDbClient, type DbHandle } from "../src/infrastructure/db/db.js";
import { createAesGcmProvider } from "../src/infrastructure/crypto/aes-gcm.js";
import { createKeyedHasher } from "../src/infrastructure/crypto/hashing.js";
import { createTriageUnitOfWork } from "../src/infrastructure/db/unit-of-work.js";
import { createDrizzleContactRepository } from "../src/infrastructure/db/contact-repository.js";
import { createDrizzleNewsletterRepository } from "../src/infrastructure/db/newsletter-repository.js";
import { createDrizzleChargeRepository, createDrizzleDonationRepository } from "../src/infrastructure/db/donation-repository.js";
import { createIdempotencyRepository } from "../src/infrastructure/db/idempotency.js";
import { createDrizzlePurgeRepository } from "../src/infrastructure/db/purge-repository.js";
import { createDrizzleRetentionRepository } from "../src/infrastructure/db/retention-repository.js";
import { createDrizzlePurgeAlertLog } from "../src/infrastructure/db/purge-alert-log.js";
import { handleScheduledPurge } from "../src/presentation/cron/purge.js";
import { randomKeyB64 } from "./helpers.js";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;
const consent = { purpose: "teste", policyVersion: "2026-09-19", originRoute: "/x/", grantedAt: new Date() };

describe.skipIf(!url)("Menor privilégio: plm_runtime e plm_pastoral (PostgreSQL real)", () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const dbName = `plm_priv_${suffix}`;
  const runtimeLogin = `plm_t_rt_${suffix}`;
  const pastoralLogin = `plm_t_pa_${suffix}`;
  const password = crypto.randomUUID().replaceAll("-", "");
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let rt: postgres.Sql;
  let pa: postgres.Sql;
  let rtHandle: DbHandle;
  let hashEmail: (v: string) => Promise<string>;
  const enc = createAesGcmProvider({ 1: randomKeyB64() }, 1);

  const urlFor = (user: string, withPassword = true) => {
    const u = new URL(url as string);
    u.pathname = `/${dbName}`;
    u.username = user;
    u.password = withPassword ? password : "";
    return u.toString();
  };

  beforeAll(async () => {
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const adminUrl = new URL(url as string);
    adminUrl.pathname = `/${dbName}`;
    await run(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, DATABASE_URL: adminUrl.toString() } });
    owner = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });

    // Logins de teste: membros dos grupos, como serão as credenciais reais (runbook) e as individuais (#38).
    await admin.unsafe(`CREATE ROLE ${runtimeLogin} LOGIN PASSWORD '${password}' IN ROLE plm_runtime`);
    await admin.unsafe(`CREATE ROLE ${pastoralLogin} LOGIN PASSWORD '${password}' IN ROLE plm_pastoral`);
    rt = postgres(urlFor(runtimeLogin), { max: 1, onnotice: () => {} });
    pa = postgres(urlFor(pastoralLogin), { max: 1, onnotice: () => {} });
    rtHandle = createDbClient(urlFor(runtimeLogin));
    hashEmail = await createKeyedHasher(randomKeyB64());
  });

  afterAll(async () => {
    await rtHandle?.close().catch(() => {});
    await rt?.end({ timeout: 5 });
    await pa?.end({ timeout: 5 });
    await owner?.end({ timeout: 5 });
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.unsafe(`DROP ROLE IF EXISTS ${runtimeLogin}`);
    await admin?.unsafe(`DROP ROLE IF EXISTS ${pastoralLogin}`);
    await admin?.end({ timeout: 5 });
  });

  describe("atributos das roles", () => {
    it("plm_runtime e plm_pastoral: sem login direto, superuser, BYPASSRLS, createrole, createdb ou replication", async () => {
      const rows = await owner`SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
        FROM pg_roles WHERE rolname IN ('plm_runtime', 'plm_pastoral') ORDER BY rolname`;
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r).toMatchObject({ rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false });
      }
    });

    it("os logins de teste herdam só o próprio grupo, e nenhum é dono de tabela", async () => {
      const [r] = await owner`SELECT pg_has_role(${runtimeLogin}, 'plm_runtime', 'member') AS rt_rt,
        pg_has_role(${runtimeLogin}, 'plm_pastoral', 'member') AS rt_pa,
        pg_has_role(${pastoralLogin}, 'plm_pastoral', 'member') AS pa_pa,
        pg_has_role(${pastoralLogin}, 'plm_runtime', 'member') AS pa_rt`;
      expect(r).toEqual({ rt_rt: true, rt_pa: false, pa_pa: true, pa_rt: false });
      const owned = await owner`SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tableowner IN (${runtimeLogin}, ${pastoralLogin})`;
      expect(owned).toHaveLength(0);
    });

    it("limites de sessão do runtime estão configurados na role (valem quando o Worker loga como plm_runtime)", async () => {
      const [r] = await owner`SELECT setconfig FROM pg_db_role_setting WHERE setrole = 'plm_runtime'::regrole AND setdatabase = 0`;
      expect(r?.setconfig).toEqual(expect.arrayContaining(["statement_timeout=30s", "idle_in_transaction_session_timeout=15s", "lock_timeout=10s"]));
    });
  });

  describe("plm_runtime: fluxos legítimos da API funcionam com os GRANTs mínimos", () => {
    it("triagem, contato, doação, webhook, newsletter e expurgo (repositórios reais)", async () => {
      const db = rtHandle.db;

      const triage = await createTriageUnitOfWork(db, enc).createSubmissionWithConsent({
        referenceCode: "PLM-PRIV-0001",
        idempotencyKey: crypto.randomUUID(),
        triage: {
          programInterest: "online",
          contactChannel: "email",
          contactPlaintext: "{}",
          reportPlaintext: "r",
          retentionUntil: new Date(Date.now() + 86_400_000),
        },
        consent,
      });
      expect(triage.created).toBe(true);

      await createDrizzleContactRepository(db, enc).createWithConsent({
        referenceCode: "CTT-PRIV-0001",
        idempotencyKey: crypto.randomUUID(),
        contact: { subject: "s", contactPlaintext: "{}", messagePlaintext: "m", retentionUntil: new Date(Date.now() - 1000) },
        consent,
      });

      const donations = createDrizzleDonationRepository(db, enc, hashEmail);
      const intent = await donations.findOrCreateIntent({ idempotencyKey: crypto.randomUUID(), amountCents: 5000, frequency: "one_time", donorEmail: "d@example.com" });
      const claim = await donations.claimChargeCreation(intent.intentId, 30_000);
      if (!claim.claimed) throw new Error("esperava claim");
      const charge = await donations.saveFirstCharge({
        intentId: intent.intentId,
        provider: "asaas",
        providerChargeId: `pay_${crypto.randomUUID()}`,
        amountCents: 5000,
        pixCopyPaste: "000201PIX",
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      expect(await donations.releaseChargeCreation(intent.intentId, claim.token)).toBe(true);

      const charges = createDrizzleChargeRepository(db);
      expect(await charges.transitionStatus(charge.chargeId, "pending", "confirmed", new Date())).toBe(true);
      expect(await charges.transitionStatus(charge.chargeId, "confirmed", "refunded", new Date())).toBe(true);
      await charges.recordAudit("charge.amount_mismatch", charge.chargeId, { expectedCents: 5000 });

      const idem = createIdempotencyRepository(db);
      const evt = await idem.claimOrResume({ provider: "asaas", eventId: "evt_priv", eventType: "payment.confirmed", signatureOk: true, now: new Date(), leaseSeconds: 60, maxAttempts: 3 });
      if (evt.kind !== "claimed") throw new Error("esperava claimed");
      expect(await idem.markProcessed("asaas", "evt_priv", evt.token, charge.chargeId)).toBe(true);

      const news = createDrizzleNewsletterRepository(db, enc, hashEmail);
      const now = new Date();
      expect(
        await news.upsertPending({
          email: "pessoa@example.org",
          policyVersion: "2026-09-19",
          consentedAt: now,
          confirmTokenHash: "c1",
          confirmExpiresAt: new Date(now.getTime() + 48 * 3_600_000),
          unsubscribeTokenHash: "u1",
          unsubscribeExpiresAt: new Date(now.getTime() + 180 * 86_400_000),
          resendCooldownSeconds: 0,
          sendQuota: { limit: 1000, windowSeconds: 86_400 },
          now,
        })
      ).toEqual({ kind: "confirmation_required" });
      await news.unsubscribe("u1", now);

      const retention = createDrizzleRetentionRepository(db);
      const purged = await handleScheduledPurge(createDrizzlePurgeRepository(db), { retention, alertLog: createDrizzlePurgeAlertLog(db) });
      expect(purged.contactsPurged).toBe(1);
    });

    it("não executa DDL, TRUNCATE, nem altera/consulta a infraestrutura de migrations", async () => {
      await expect(rt.unsafe(`CREATE TABLE plm_forbidden (id int)`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`ALTER TABLE audit_events ADD COLUMN x int`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`DROP TABLE audit_events`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`TRUNCATE audit_events`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`CREATE INDEX plm_x ON audit_events (actor)`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`SELECT * FROM schema_migrations`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`CREATE ROLE plm_evil LOGIN`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`ALTER ROLE ${runtimeLogin} BYPASSRLS`)).rejects.toMatchObject({ code: "42501" });
    });

    it("não apaga nem altera o que não precisa: sem DELETE em triagem/contato/doações e sem UPDATE em auditoria", async () => {
      await expect(rt.unsafe(`DELETE FROM triage_submissions`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`DELETE FROM contact_submissions`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`DELETE FROM payment_charges`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`DELETE FROM donation_intents`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`UPDATE audit_events SET actor = 'x'`)).rejects.toMatchObject({ code: "42501" });
    });

    it("a RLS vale para o runtime: sem BYPASSRLS, uma tabela sem política devolve zero linhas", async () => {
      await owner.unsafe(`CREATE TABLE plm_rls_probe (id int)`);
      try {
        await owner.unsafe(`ALTER TABLE plm_rls_probe ENABLE ROW LEVEL SECURITY; INSERT INTO plm_rls_probe VALUES (1);
          GRANT SELECT ON plm_rls_probe TO plm_runtime`);
        expect(await rt.unsafe(`SELECT * FROM plm_rls_probe`)).toHaveLength(0);
        expect(await owner.unsafe(`SELECT * FROM plm_rls_probe`)).toHaveLength(1);
      } finally {
        await owner.unsafe(`DROP TABLE plm_rls_probe`);
      }
    });

    it("a role do Worker não consegue ler os dados da caixa pastoral por outro caminho (ex.: SET ROLE)", async () => {
      await expect(rt.unsafe(`SET ROLE plm_pastoral`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`SET ROLE ${pastoralLogin}`)).rejects.toMatchObject({ code: "42501" });
    });
  });

  describe("plm_pastoral: caixa pastoral não reutiliza a credencial do runtime", () => {
    it("lê triagem/contato e registra auditoria; alterar status é função à parte (plm_pastoral_editor)", async () => {
      const [t] = await owner`INSERT INTO triage_submissions (reference_code, created_month, retention_until)
        VALUES ('PLM-PA-1', date_trunc('month', now())::date, now() + interval '1 day') RETURNING id`;
      await owner`INSERT INTO contact_submissions (subject, contact_ciphertext, contact_iv, message_ciphertext, message_iv, key_version, retention_until)
        VALUES ('s', 'c', 'i', 'm', 'i', 1, now() + interval '1 day')`;
      expect(await pa`SELECT reference_code FROM triage_submissions WHERE reference_code = 'PLM-PA-1'`).toHaveLength(1);
      expect(await pa`SELECT subject FROM contact_submissions WHERE subject = 's'`).toHaveLength(1);

      await expect(pa`UPDATE triage_submissions SET status = 'in_review' WHERE id = ${t?.id as string}`).rejects.toMatchObject({ code: "42501" });
      const editor = `plm_t_ed_${suffix}`;
      await admin.unsafe(`CREATE ROLE ${editor} LOGIN PASSWORD '${password}' IN ROLE plm_pastoral, plm_pastoral_editor`);
      const asEditor = postgres(urlFor(editor), { max: 1, onnotice: () => {} });
      try {
        const changed = await asEditor`UPDATE triage_submissions SET status = 'in_review' WHERE id = ${t?.id as string} RETURNING id`;
        expect(changed).toHaveLength(1);
        await expect(asEditor`UPDATE triage_submissions SET reference_code = 'x' WHERE id = ${t?.id as string}`).rejects.toMatchObject({ code: "42501" });
      } finally {
        await asEditor.end({ timeout: 5 });
        await admin.unsafe(`DROP ROLE IF EXISTS ${editor}`);
      }
      await pa`INSERT INTO audit_events (actor, actor_role, action, entity_type) VALUES ('op', 'pastoral', 'triage.report_read', 'triage_submission')`;
    });

    it("não altera outras colunas, não apaga e não lê nem escreve fora da caixa", async () => {
      await expect(pa.unsafe(`UPDATE triage_submissions SET reference_code = 'x'`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`UPDATE triage_submissions SET report_ciphertext = 'x'`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`DELETE FROM triage_submissions`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`INSERT INTO triage_submissions (reference_code, created_month, retention_until) VALUES ('z', now(), now())`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`SELECT * FROM audit_events`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`UPDATE audit_events SET actor = 'x'`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`DELETE FROM audit_events`)).rejects.toMatchObject({ code: "42501" });
      for (const table of ["payment_charges", "payment_webhook_events", "donation_intents", "newsletter_subscriptions", "newsletter_send_reservations", "schema_migrations"]) {
        await expect(pa.unsafe(`SELECT * FROM ${table}`)).rejects.toMatchObject({ code: "42501" });
      }
      await expect(pa.unsafe(`CREATE TABLE plm_forbidden (id int)`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`SET ROLE plm_runtime`)).rejects.toMatchObject({ code: "42501" });
    });
  });

  describe("migrations exigem credencial separada", () => {
    const migrate = (databaseUrl: string, extra: Record<string, string> = {}) =>
      run(process.execPath, ["scripts/migrate.mjs", "--dry-run"], { env: { ...process.env, MIGRATION_DATABASE_URL: "", DATABASE_URL: databaseUrl, ...extra } }).then(
        () => ({ ok: true, stderr: "" }),
        (e: { stderr: string }) => ({ ok: false, stderr: e.stderr })
      );

    it("recusa a credencial do Worker e a da caixa pastoral, mesmo com acesso ao banco", async () => {
      const asRuntime = await migrate(urlFor(runtimeLogin));
      expect(asRuntime.ok).toBe(false);
      expect(asRuntime.stderr).toContain("credencial inadequada para migrations");
      const asPastoral = await migrate(urlFor(pastoralLogin));
      expect(asPastoral.ok).toBe(false);
      expect(asPastoral.stderr).toContain("credencial inadequada para migrations");
    });

    it("aceita a credencial dona via MIGRATION_DATABASE_URL, que tem precedência sobre DATABASE_URL", async () => {
      const ownerUrl = new URL(url as string);
      ownerUrl.pathname = `/${dbName}`;
      const viaMigrationVar = await migrate(urlFor(runtimeLogin), { MIGRATION_DATABASE_URL: ownerUrl.toString() });
      expect(viaMigrationVar.ok).toBe(true);
    });
  });

  it("anon/authenticated continuam sem nenhum acesso (a migration não os tocou)", async () => {
    const rows = await owner`SELECT grantee, table_name FROM information_schema.role_table_grants
      WHERE grantee IN ('anon', 'authenticated') AND table_schema = 'public'`;
    expect(rows).toHaveLength(0);
  });

  it("a migration é idempotente: reaplicar o SQL não duplica políticas nem concede mais privilégios", async () => {
    const sqlText = (await import("node:fs")).readFileSync("drizzle/0009_least_privilege_roles.sql", "utf8");
    await owner.unsafe(sqlText); // normaliza: migrations posteriores (0011) trocam políticas criadas pela 0009
    const policiesBefore = await owner`SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public'`;
    await owner.unsafe(sqlText);
    const policiesAfter = await owner`SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public'`;
    expect(policiesAfter).toEqual(policiesBefore);
    expect(await rt`SELECT 1 AS ok`).toHaveLength(1);
  });
});
