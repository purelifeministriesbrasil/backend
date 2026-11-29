// Handler `scheduled` do Worker contra PostgreSQL real: expurgo completo, falha parcial real, alerta por e-mail,
// supressão do alerta repetido e fechamento da conexão. Banco descartável criado a partir de TEST_DATABASE_URL e
// migrado com scripts/migrate.mjs. NUNCA aponte TEST_DATABASE_URL para produção. Resend é `fetch` substituído.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import worker from "../src/index.js";
import type { Env } from "../src/index.js";
import { validEnv } from "./helpers.js";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;

interface LogLine {
  level: string;
  event: string;
  [key: string]: unknown;
}

const event: ScheduledController = { scheduledTime: Date.UTC(2026, 10, 29, 3), cron: "0 3 * * *", noRetry() {} };

describe.skipIf(!url)("scheduled contra PostgreSQL real", () => {
  const dbName = `plm_sched_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let admin: postgres.Sql;
  let db: postgres.Sql;
  let env: Env;
  let lines: LogLine[] = [];
  let resend: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const u = new URL(url as string);
    u.pathname = `/${dbName}`;
    db = postgres(u.toString(), { max: 1, onnotice: () => {} });
    await run(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, DATABASE_URL: u.toString() } });
    env = validEnv({ DATABASE_URL: u.toString() });
  });

  afterAll(async () => {
    await db?.end({ timeout: 5 });
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    // A tabela renomeada por um teste anterior que falhou não pode contaminar os seguintes.
    await db.unsafe(`DO $$ BEGIN
      IF to_regclass('public.contact_submissions_off') IS NOT NULL THEN
        ALTER TABLE contact_submissions_off RENAME TO contact_submissions;
      END IF; END $$`);
    await db.unsafe(`TRUNCATE triage_consents, triage_submissions, contact_consents, contact_submissions,
      newsletter_subscriptions, audit_events, payment_webhook_events, payment_charges, donation_intents CASCADE`);

    lines = [];
    const capture = (arg: unknown) => {
      try {
        lines.push(JSON.parse(String(arg)) as LogLine);
      } catch {
        /* não é linha do logger */
      }
    };
    for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(capture);
    resend = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", resend);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const events = (name: string) => lines.filter((l) => l.event === name);

  /** Executa o handler e aguarda a tarefa agendada em `waitUntil`. */
  async function runScheduled(): Promise<void> {
    const pending: Promise<unknown>[] = [];
    const ctx: Pick<ExecutionContext, "waitUntil"> = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
    };
    await worker.scheduled(event, env, ctx);
    expect(pending).toHaveLength(1);
    await expect(pending[0]).resolves.toBeUndefined();
  }

  async function seed(): Promise<void> {
    await db.unsafe(`
      WITH t AS (
        INSERT INTO triage_submissions (reference_code, created_month, retention_until)
        VALUES ('PLM-SCH-0001', date_trunc('month', now())::date, now() - interval '1 day') RETURNING id
      ) INSERT INTO triage_consents (triage_submission_id, purpose, policy_version, granted_at, origin_route)
        SELECT id, 'p', 'v', now(), '/x/' FROM t;
      WITH c AS (
        INSERT INTO contact_submissions (subject, contact_ciphertext, contact_iv, message_ciphertext, message_iv, key_version, retention_until)
        VALUES ('Meu nome é Fulano', 'c', 'i', 'm', 'i', 1, now() - interval '1 day') RETURNING id
      ) INSERT INTO contact_consents (contact_submission_id, purpose, policy_version, granted_at, origin_route)
        SELECT id, 'p', 'v', now(), '/x/' FROM c;
      INSERT INTO newsletter_subscriptions (email_hash, email_cipher, email_iv, key_version, status, created_at, confirm_sent_at)
        VALUES ('h-pend-old', 'c', 'i', 1, 'pending', now() - interval '8 days', now() - interval '8 days'),
               ('h-pend-new', 'c', 'i', 1, 'pending', now() - interval '2 days', now() - interval '2 days');
      INSERT INTO audit_events (actor, action, entity_type, created_at)
        VALUES ('op', 'inbox.list', 'inbox', now() - interval '400 days'), ('op', 'inbox.list', 'inbox', now() - interval '10 days');
    `);
  }

  async function openConnections(): Promise<number> {
    const [row] = await db`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${dbName} AND pid <> pg_backend_pid()`;
    return (row?.n as number | undefined) ?? -1;
  }

  it("sucesso: expurga o vencido, preserva o recente, registra as contagens, não alerta e fecha a conexão", async () => {
    await seed();
    await runScheduled();

    const [triage] = await db`SELECT status, reference_code FROM triage_submissions`;
    expect(triage).toMatchObject({ status: "purged", reference_code: null });
    const [contact] = await db`SELECT status, subject, message_ciphertext FROM contact_submissions`;
    expect(contact).toMatchObject({ status: "purged", subject: "[removido]", message_ciphertext: null });
    const news = await db`SELECT email_hash FROM newsletter_subscriptions ORDER BY email_hash`;
    expect(news.map((r) => r.email_hash)).toEqual(["h-pend-new"]);
    const audit = await db`SELECT count(*)::int AS n FROM audit_events WHERE action = 'inbox.list'`;
    expect(audit[0]?.n).toBe(1);

    expect(events("cron.purge_completed")[0]).toMatchObject({
      triagePurged: 1,
      contactsPurged: 1,
      newsletterProcessed: 1,
      housekeepingDeleted: 1,
      failedSteps: [],
    });
    expect(events("cron.purge_step_failed")).toHaveLength(0);
    expect(events("cron.purge_failed")).toHaveLength(0);
    expect(resend).not.toHaveBeenCalled(); // sem falha, sem alerta
    expect(await openConnections()).toBe(0);
  });

  it("sem nada vencido conclui com contagens zero", async () => {
    await runScheduled();
    expect(events("cron.purge_completed")[0]).toMatchObject({
      triagePurged: 0,
      contactsPurged: 0,
      newsletterProcessed: 0,
      housekeepingDeleted: 0,
    });
    expect(resend).not.toHaveBeenCalled();
  });

  it("falha parcial real: a etapa de contatos falha, a triagem e o resto seguem, o alerta sai uma vez e é registrado", async () => {
    await seed();
    await db.unsafe(`ALTER TABLE contact_submissions RENAME TO contact_submissions_off`);
    try {
      await runScheduled();

      const [triage] = await db`SELECT status FROM triage_submissions`;
      expect(triage?.status).toBe("purged"); // a falha de uma etapa não desfaz nem impede as outras
      const news = await db`SELECT email_hash FROM newsletter_subscriptions`;
      expect(news.map((r) => r.email_hash)).toEqual(["h-pend-new"]);

      const failed = events("cron.purge_step_failed");
      expect(failed.map((l) => l.step)).toEqual(["contacts"]);
      expect(events("cron.purge_completed")[0]).toMatchObject({
        triagePurged: 1,
        contactsPurged: 0,
        newsletterProcessed: 1,
        housekeepingDeleted: 1,
        failedSteps: ["contacts"],
      });
      expect(events("cron.purge_failed")).toHaveLength(1);

      // Um único e-mail técnico ao Resend, com a etapa que falhou e sem dados pessoais.
      expect(resend).toHaveBeenCalledTimes(1);
      const init = resend.mock.calls[0]?.[1] as RequestInit;
      const body = JSON.parse(String(init.body)) as { subject: string; text: string };
      expect(body.subject).toContain("Falha no expurgo diário");
      expect(body.text).toContain("contatos");
      expect(body.text).toContain("triagem 1");
      expect(body.text).not.toContain("Fulano");
      expect(body.text).not.toContain("PLM-SCH-0001");

      // O alerta fica gravado em audit_events (ator do sistema, só etapa e referência).
      const alerts = await db`SELECT actor, actor_role, metadata FROM audit_events WHERE action = 'purge.alert_sent'`;
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ actor: "system", actor_role: "cron" });
      expect((alerts[0]?.metadata as { step: string }).step).toBe("contacts");
      expect(await openConnections()).toBe(0);

      // Segunda execução dentro da janela: a falha persiste, mas o alerta não se repete.
      lines = [];
      resend.mockClear();
      await runScheduled();
      expect(events("cron.purge_step_failed").map((l) => l.step)).toEqual(["contacts"]);
      expect(events("cron.purge_alert_suppressed")).toHaveLength(1);
      expect(resend).not.toHaveBeenCalled();
      expect(await openConnections()).toBe(0);
    } finally {
      await db.unsafe(`ALTER TABLE contact_submissions_off RENAME TO contact_submissions`);
    }
  });

  it("depois que o problema some, a execução seguinte retoma o que ficou pendente", async () => {
    await seed();
    await db.unsafe(`ALTER TABLE contact_submissions RENAME TO contact_submissions_off`);
    try {
      await runScheduled();
    } finally {
      await db.unsafe(`ALTER TABLE contact_submissions_off RENAME TO contact_submissions`);
    }
    lines = [];
    await runScheduled();

    const [contact] = await db`SELECT status FROM contact_submissions`;
    expect(contact?.status).toBe("purged");
    expect(events("cron.purge_completed")[0]).toMatchObject({ contactsPurged: 1, failedSteps: [] });
  });
});
