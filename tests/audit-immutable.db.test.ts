// audit_events imutável para as roles comuns, com expurgo autorizado e auditável (P3-SEC-002c) contra PostgreSQL real.
// Banco descartável criado a partir de TEST_DATABASE_URL; as roles de login são criadas aqui, com senha aleatória
// gerada pelo teste, e removidas no fim. NUNCA aponte TEST_DATABASE_URL para produção.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createDbClient, type DbHandle } from "../src/infrastructure/db/db.js";
import { createDrizzleRetentionRepository } from "../src/infrastructure/db/retention-repository.js";
import { AUDIT_RETENTION_DAYS } from "../src/application/retention-policy.js";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;
const DAY = 86_400_000;

describe.skipIf(!url)("audit_events: imutável para roles comuns, expurgo só pela função autorizada (PostgreSQL real)", () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const dbName = `plm_audit_${suffix}`;
  const runtimeLogin = `plm_t_rt_${suffix}`;
  const pastoralLogin = `plm_t_pa_${suffix}`;
  const password = crypto.randomUUID().replaceAll("-", "");
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let rt: postgres.Sql;
  let pa: postgres.Sql;
  let rtHandle: DbHandle;

  const urlFor = (user: string) => {
    const u = new URL(url as string);
    u.pathname = `/${dbName}`;
    u.username = user;
    u.password = password;
    return u.toString();
  };
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const purge = (olderThanDays: number, limit = 100, reason = "teste") =>
    rt`SELECT public.purge_audit_events(${ago(olderThanDays)}::timestamptz, ${limit}::integer, ${reason}::text) AS n`;
  const seed = async (rows: { action: string; daysAgo: number }[]) => {
    for (const r of rows) {
      await owner`INSERT INTO audit_events (actor, action, entity_type, created_at) VALUES ('seed', ${r.action}, 'x', ${ago(r.daysAgo)})`;
    }
  };
  const actions = async () => (await owner`SELECT action FROM audit_events ORDER BY action`).map((r) => r.action as string);

  beforeAll(async () => {
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const adminUrl = new URL(url as string);
    adminUrl.pathname = `/${dbName}`;
    await run(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, DATABASE_URL: adminUrl.toString() } });
    owner = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE ROLE ${runtimeLogin} LOGIN PASSWORD '${password}' IN ROLE plm_runtime`);
    await admin.unsafe(`CREATE ROLE ${pastoralLogin} LOGIN PASSWORD '${password}' IN ROLE plm_pastoral`);
    rt = postgres(urlFor(runtimeLogin), { max: 1, onnotice: () => {} });
    pa = postgres(urlFor(pastoralLogin), { max: 1, onnotice: () => {} });
    rtHandle = createDbClient(urlFor(runtimeLogin));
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

  beforeEach(async () => {
    await owner`TRUNCATE audit_events`;
  });

  describe("roles comuns não alteram nem apagam a trilha", () => {
    it("runtime: INSERT e SELECT continuam; UPDATE, DELETE e TRUNCATE são negados", async () => {
      await rt`INSERT INTO audit_events (actor, action, entity_type) VALUES ('system', 'charge.test', 'payment_charge')`;
      expect(await rt`SELECT action FROM audit_events`).toHaveLength(1);
      await expect(rt.unsafe(`UPDATE audit_events SET actor = 'adulterado'`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`DELETE FROM audit_events`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`DELETE FROM audit_events WHERE created_at < now() - interval '10 years'`)).rejects.toMatchObject({ code: "42501" });
      await expect(rt.unsafe(`TRUNCATE audit_events`)).rejects.toMatchObject({ code: "42501" });
      expect(await actions()).toEqual(["charge.test"]);
    });

    it("pastoral: só INSERT; não lê, não altera e não apaga", async () => {
      await pa`INSERT INTO audit_events (actor, actor_role, action, entity_type) VALUES ('op', 'pastoral', 'inbox.list', 'inbox')`;
      await expect(pa.unsafe(`SELECT * FROM audit_events`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`UPDATE audit_events SET actor = 'x'`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`DELETE FROM audit_events`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`TRUNCATE audit_events`)).rejects.toMatchObject({ code: "42501" });
      expect(await actions()).toEqual(["inbox.list"]);
    });

    it("nenhuma role comum consegue virar o dono da função (SET ROLE) para apagar por fora", async () => {
      await expect(rt.unsafe(`SET ROLE plm_audit_purger`)).rejects.toMatchObject({ code: "42501" });
      await expect(pa.unsafe(`SET ROLE plm_audit_purger`)).rejects.toMatchObject({ code: "42501" });
    });
  });

  describe("expurgo autorizado: purge_audit_events", () => {
    it("remove só o que passou da retenção, mantém o resto e registra o expurgo", async () => {
      await seed([
        { action: "old.a", daysAgo: 400 },
        { action: "old.b", daysAgo: 380 },
        { action: "recent", daysAgo: 10 },
        { action: "edge", daysAgo: 300 },
      ]);
      const [r] = await purge(AUDIT_RETENTION_DAYS, 100, "retention.scheduled");
      expect(r?.n).toBe(2);
      expect(await actions()).toEqual(["audit.purged", "edge", "recent"]);

      const [evt] = await owner`SELECT actor, actor_role, reason, entity_type, metadata FROM audit_events WHERE action = 'audit.purged'`;
      expect(evt).toMatchObject({ actor: runtimeLogin, actor_role: "retention", reason: "retention.scheduled", entity_type: "audit_events" });
      expect(evt?.metadata).toMatchObject({ deleted: 2, limit: 100 });
      expect(JSON.stringify(evt?.metadata)).not.toMatch(/old\.a|old\.b|seed/); // sem conteúdo dos eventos apagados
    });

    it("respeita o lote e é idempotente (segunda chamada só leva o que sobrou)", async () => {
      await seed([
        { action: "o1", daysAgo: 500 },
        { action: "o2", daysAgo: 499 },
        { action: "o3", daysAgo: 498 },
      ]);
      expect((await purge(AUDIT_RETENTION_DAYS, 2))[0]?.n).toBe(2);
      expect(await actions()).toEqual(["audit.purged", "o3"]);
      expect((await purge(AUDIT_RETENTION_DAYS, 2))[0]?.n).toBe(1);
      expect((await purge(AUDIT_RETENTION_DAYS, 2))[0]?.n).toBe(0);
      expect((await actions()).filter((a) => a === "audit.purged")).toHaveLength(2); // sem registro quando nada foi apagado
    });

    it("não apaga nada dentro da retenção: a janela mais recente é recusada, mesmo pela role autorizada", async () => {
      await seed([{ action: "recent", daysAgo: 30 }, { action: "within", daysAgo: 200 }]);
      await expect(purge(30)).rejects.toMatchObject({ code: "22023" });
      await expect(purge(200)).rejects.toMatchObject({ code: "22023" });
      await expect(rt`SELECT public.purge_audit_events(now() + interval '1 day', 10, 'x')`).rejects.toMatchObject({ code: "22023" });
      expect(await actions()).toEqual(["recent", "within"]);
    });

    it("tolera 1 dia de diferença de relógio entre Worker e banco, e a política do app é compatível com o piso do banco", async () => {
      expect(AUDIT_RETENTION_DAYS).toBeGreaterThanOrEqual(365);
      await seed([{ action: "old", daysAgo: 700 }]);
      expect((await purge(364.5))[0]?.n).toBe(1);
    });

    it("valida parâmetros: limite fora de 1..5000, motivo vazio e nulos", async () => {
      await expect(purge(400, 0)).rejects.toMatchObject({ code: "22023" });
      await expect(purge(400, 5001)).rejects.toMatchObject({ code: "22023" });
      await expect(purge(400, 10, "   ")).rejects.toMatchObject({ code: "22023" });
      await expect(rt`SELECT public.purge_audit_events(NULL, 10, 'x')`).rejects.toMatchObject({ code: "22023" });
    });

    it("o motivo é gravado literalmente (sem injeção) e truncado em 200 caracteres", async () => {
      await seed([{ action: "old", daysAgo: 800 }]);
      const nasty = `x'); DROP TABLE audit_events; --${"y".repeat(300)}`;
      expect((await purge(AUDIT_RETENTION_DAYS, 10, nasty))[0]?.n).toBe(1);
      const [evt] = await owner`SELECT reason FROM audit_events WHERE action = 'audit.purged'`;
      expect(String(evt?.reason)).toHaveLength(200);
      expect(String(evt?.reason).startsWith("x'); DROP TABLE")).toBe(true);
      expect((await owner`SELECT to_regclass('public.audit_events') AS t`)[0]?.t).toBe("audit_events");
    });

    it("a pastoral e PUBLIC não executam a função; o runtime executa", async () => {
      await expect(pa`SELECT public.purge_audit_events(now() - interval '2 years', 10, 'x')`).rejects.toMatchObject({ code: "42501" });
      const [grants] = await owner`SELECT has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
          has_function_privilege('plm_runtime', p.oid, 'EXECUTE') AS rt_exec,
          has_function_privilege('plm_pastoral', p.oid, 'EXECUTE') AS pa_exec,
          p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner
        FROM pg_proc p WHERE p.proname = 'purge_audit_events' AND p.pronamespace = 'public'::regnamespace`;
      expect(grants).toMatchObject({ public_exec: false, rt_exec: true, pa_exec: false, prosecdef: true, owner: "plm_audit_purger" });
      expect(grants?.proconfig).toEqual(['search_path=""']);
    });

    it("o dono da função é uma role sem login, sem superuser e sem BYPASSRLS, que só toca em audit_events", async () => {
      const [r] = await owner`SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'plm_audit_purger'`;
      expect(r).toEqual({ rolcanlogin: false, rolsuper: false, rolbypassrls: false });
      const tables = await owner`SELECT table_name FROM information_schema.role_table_grants WHERE grantee = 'plm_audit_purger' AND table_schema = 'public'`;
      expect([...new Set(tables.map((t) => t.table_name as string))]).toEqual(["audit_events"]);
    });

    it("sem trigger que bloqueie o expurgo: nada dispara em DELETE, UPDATE ou TRUNCATE (o controle é de privilégio)", async () => {
      // tgtype: 4 = INSERT, 8 = DELETE, 16 = UPDATE, 32 = TRUNCATE. O único trigger (0011) só age em INSERT.
      const blocking = await owner`SELECT tgname FROM pg_trigger WHERE tgrelid = 'audit_events'::regclass AND NOT tgisinternal
        AND (tgtype & (8 | 16 | 32)) <> 0`;
      expect(blocking).toHaveLength(0);
    });
  });

  it("o repositório de retenção do Worker expurga pela função, com a role do runtime", async () => {
    await seed([
      { action: "old", daysAgo: 400 },
      { action: "new", daysAgo: 5 },
    ]);
    const retention = createDrizzleRetentionRepository(rtHandle.db);
    const cutoff = new Date(Date.now() - AUDIT_RETENTION_DAYS * DAY);
    expect(await retention.deleteAuditEvents(cutoff, 100)).toBe(1);
    expect(await actions()).toEqual(["audit.purged", "new"]);
    expect(await retention.deleteAuditEvents(cutoff, 100)).toBe(0);
  });
});
