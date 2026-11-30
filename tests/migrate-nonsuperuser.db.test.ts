// Regressão do Neon (validada em branch real): a credencial de migrations em produção NÃO é superuser (é o dono do banco
// com CREATEROLE). Dois defeitos da 0010 só apareciam assim e passavam despercebidos com superuser:
//   1. PG16+: transferir a função exige pertinência COM a opção SET na role nova ("must be able to SET ROLE");
//   2. o novo dono precisa de CREATE no schema para receber a função ("permission denied for schema public").
// Este teste roda TODAS as migrations com um migrador não-superuser, dono do banco descartável. Senha aleatória gerada
// aqui. NUNCA aponte TEST_DATABASE_URL para produção.
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("migrations com migrador não-superuser (perfil do neondb_owner)", () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const dbName = `plm_nosu_${suffix}`;
  const migrator = `plm_t_mig_${suffix}`;
  const password = crypto.randomUUID().replaceAll("-", "");
  let admin: postgres.Sql;
  let asMigrator: postgres.Sql;
  let dbUrl: string;

  beforeAll(async () => {
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE ROLE ${migrator} LOGIN CREATEROLE PASSWORD '${password}'`);
    await admin.unsafe(`CREATE DATABASE ${dbName} OWNER ${migrator}`);
    // As roles plm_* são globais do cluster: se outro teste já as criou (como superuser), o migrador não teria ADMIN sobre elas.
    // Em produção ele as cria na própria migration, e o ADMIN vem de graça. Aqui reproduzimos esse estado.
    for (const role of ["plm_runtime", "plm_pastoral", "plm_pastoral_editor", "plm_audit_purger"]) {
      const exists = await admin`SELECT 1 FROM pg_roles WHERE rolname = ${role}`;
      if (exists.length > 0) await admin.unsafe(`GRANT ${role} TO ${migrator} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
    }
    const u = new URL(url as string);
    u.pathname = `/${dbName}`;
    u.username = migrator;
    u.password = password;
    dbUrl = u.toString();
    asMigrator = postgres(dbUrl, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await asMigrator?.end({ timeout: 5 });
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.unsafe(`DROP OWNED BY ${migrator} CASCADE`).catch(() => {});
    await admin?.unsafe(`DROP ROLE IF EXISTS ${migrator}`).catch(() => {});
    await admin?.end({ timeout: 5 });
  });

  it("o migrador de teste é de fato não-superuser com CREATEROLE", async () => {
    const [r] = await asMigrator`SELECT rolsuper, rolcreaterole FROM pg_roles WHERE rolname = current_user`;
    expect(r).toEqual({ rolsuper: false, rolcreaterole: true });
  });

  it("aplica todas as migrations, e uma segunda execução é idempotente", async () => {
    const env = { ...process.env, MIGRATION_DATABASE_URL: dbUrl, DATABASE_URL: "" };
    const first = await run(process.execPath, ["scripts/migrate.mjs"], { env });
    const files = readdirSync("drizzle").filter((f) => f.endsWith(".sql"));
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const file of files) expect(first.stdout).toContain(`${file} aplicada`);
    const second = await run(process.execPath, ["scripts/migrate.mjs"], { env });
    expect(second.stdout).not.toMatch(/\+ \d{4}_/);
    expect(second.stdout).toContain("Concluído");
  });

  it("o dono das migrations (membro implícito das roles que criou) NÃO tem o ator regravado como pastoral", async () => {
    // No Neon, a credencial dona ainda é a do Worker até a troca do Hyperdrive: seus eventos `system` precisam sobreviver.
    await asMigrator`INSERT INTO audit_events (actor, actor_role, action, entity_type) VALUES ('system', NULL, 'owner.check', 'x')`;
    const [row] = await asMigrator`SELECT actor, actor_role FROM audit_events WHERE action = 'owner.check'`;
    expect(row).toEqual({ actor: "system", actor_role: null });
  });

  it("a função de expurgo ficou com o dono dedicado, que não ficou com CREATE no schema", async () => {
    const [fn] = await asMigrator`SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef
      FROM pg_proc p WHERE p.proname = 'purge_audit_events' AND p.pronamespace = 'public'::regnamespace`;
    expect(fn).toEqual({ owner: "plm_audit_purger", prosecdef: true });
    const [priv] = await asMigrator`SELECT has_schema_privilege('plm_audit_purger', 'public', 'CREATE') AS can_create,
      has_function_privilege('public', 'public.purge_audit_events(timestamptz, integer, text)', 'EXECUTE') AS public_exec,
      has_function_privilege('plm_runtime', 'public.purge_audit_events(timestamptz, integer, text)', 'EXECUTE') AS rt_exec`;
    expect(priv).toEqual({ can_create: false, public_exec: false, rt_exec: true });
  });
});
