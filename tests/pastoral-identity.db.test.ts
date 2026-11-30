// Identidade pastoral autenticada (P3-SEC-003) contra PostgreSQL real: o ator da auditoria é a role de login do
// operador, definida pelo banco; nenhuma variável de ambiente ou campo livre permite personificar outra pessoa.
// Sem relatos nem dados pessoais: só códigos de referência sintéticos. Banco descartável criado a partir de
// TEST_DATABASE_URL; senhas aleatórias geradas aqui. NUNCA aponte TEST_DATABASE_URL para produção.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;

/** Ambiente do processo sem a credencial pastoral herdada do shell de quem roda os testes. */
const cleanEnv = () => {
  const { PASTORAL_DATABASE_URL: _drop, ...clean } = process.env;
  void _drop;
  return clean;
};

describe.skipIf(!url)("pastoral: identidade autenticada e auditoria com ator verificável (PostgreSQL real)", () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const dbName = `plm_ident_${suffix}`;
  const alice = `pastoral_alice_${suffix}`; // leitura + alteração de status
  const bob = `pastoral_bob_${suffix}`; // só leitura
  const outsider = `plm_t_rt_${suffix}`; // credencial do Worker
  const password = crypto.randomUUID().replaceAll("-", "");
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let asBob: postgres.Sql;
  let asRuntime: postgres.Sql;
  let triageId: string;

  const urlFor = (user: string, pass = password) => {
    const u = new URL(url as string);
    u.pathname = `/${dbName}`;
    u.username = user;
    u.password = pass;
    return u.toString();
  };

  const cli = (user: string, args: string[], extraEnv: Record<string, string> = {}, pass = password) =>
    run(process.execPath, ["scripts/pastoral-inbox.mjs", ...args], {
      env: { ...cleanEnv(), PASTORAL_DATABASE_URL: urlFor(user, pass), ...extraEnv },
    }).then(
      (r) => ({ ok: true as const, stdout: r.stdout, stderr: r.stderr }),
      (e: { stdout?: string; stderr?: string }) => ({ ok: false as const, stdout: e.stdout ?? "", stderr: e.stderr ?? "" })
    );
  const auditRows = () => owner`SELECT actor, actor_role, action FROM audit_events ORDER BY created_at`;

  beforeAll(async () => {
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const adminUrl = new URL(url as string);
    adminUrl.pathname = `/${dbName}`;
    await run(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, DATABASE_URL: adminUrl.toString() } });
    owner = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE ROLE ${alice} LOGIN PASSWORD '${password}' IN ROLE plm_pastoral, plm_pastoral_editor`);
    await admin.unsafe(`CREATE ROLE ${bob} LOGIN PASSWORD '${password}' IN ROLE plm_pastoral`);
    await admin.unsafe(`CREATE ROLE ${outsider} LOGIN PASSWORD '${password}' IN ROLE plm_runtime`);
    asBob = postgres(urlFor(bob), { max: 1, onnotice: () => {} });
    asRuntime = postgres(urlFor(outsider), { max: 1, onnotice: () => {} });
    const [t] = await owner`INSERT INTO triage_submissions (reference_code, program_interest, created_month, retention_until)
      VALUES ('PLM-IDENT-0001', 'online', date_trunc('month', now())::date, now() + interval '1 day') RETURNING id`;
    triageId = t?.id as string;
  });

  afterAll(async () => {
    await asBob?.end({ timeout: 5 });
    await asRuntime?.end({ timeout: 5 });
    await owner?.end({ timeout: 5 });
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    for (const r of [alice, bob, outsider]) await admin?.unsafe(`DROP ROLE IF EXISTS ${r}`);
    await admin?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await owner`TRUNCATE audit_events`;
    await owner`UPDATE triage_submissions SET status = 'received' WHERE id = ${triageId}`;
  });

  describe("o ator é a role autenticada, nunca um valor informado", () => {
    it("list: o evento sai com o ator da role de login e actor_role pastoral", async () => {
      const r = await cli(alice, ["list"]);
      expect(r.ok).toBe(true);
      expect(await auditRows()).toEqual([{ actor: alice, actor_role: "pastoral", action: "inbox.list" }]);
    });

    it("alterar OPERATOR (ou qualquer variável) não permite personificar outra pessoa", async () => {
      const r = await cli(bob, ["list"], { OPERATOR: alice, ACTOR: alice, PGUSER: alice });
      expect(r.ok).toBe(true);
      expect(await auditRows()).toEqual([{ actor: bob, actor_role: "pastoral", action: "inbox.list" }]);
    });

    it("mesmo por SQL direto, o banco sobrescreve actor/actor_role informados pela sessão pastoral", async () => {
      await asBob`INSERT INTO audit_events (actor, actor_role, action, entity_type) VALUES (${alice}, 'admin', 'forjado', 'inbox')`;
      expect(await auditRows()).toEqual([{ actor: bob, actor_role: "pastoral", action: "forjado" }]);
    });

    it("não há como assumir outra identidade nem o grupo de edição, nem desligar o trigger", async () => {
      await expect(asBob.unsafe(`SET ROLE ${alice}`)).rejects.toMatchObject({ code: "42501" });
      await expect(asBob.unsafe(`SET ROLE plm_pastoral_editor`)).rejects.toMatchObject({ code: "42501" });
      await expect(asBob.unsafe(`SET SESSION AUTHORIZATION ${alice}`)).rejects.toMatchObject({ code: "42501" });
      await expect(asBob.unsafe(`DROP TRIGGER audit_pastoral_actor ON audit_events`)).rejects.toThrow();
      await expect(asBob.unsafe(`ALTER TABLE audit_events DISABLE TRIGGER audit_pastoral_actor`)).rejects.toThrow();
    });

    it("o Worker continua gravando seu próprio ator (o trigger só age em sessões pastorais)", async () => {
      await asRuntime`INSERT INTO audit_events (actor, action, entity_type) VALUES ('system', 'charge.test', 'payment_charge')`;
      expect(await auditRows()).toEqual([{ actor: "system", actor_role: null, action: "charge.test" }]);
    });
  });

  describe("identidade ausente, inválida ou não autorizada", () => {
    it("ausente: sem PASTORAL_DATABASE_URL não conecta", async () => {
      const r = await run(process.execPath, ["scripts/pastoral-inbox.mjs", "list"], {
        env: { ...cleanEnv(), DATABASE_URL: urlFor(alice) },
      }).then(
        () => null,
        (e: { stderr: string }) => e
      );
      expect(r?.stderr).toContain("PASTORAL_DATABASE_URL");
      expect(await auditRows()).toHaveLength(0);
    });

    it("inválida: senha errada não lista nem audita", async (ctx) => {
      // Só discrimina quando o servidor exige senha (CI/Neon). Em Postgres local com `trust` qualquer senha entra.
      const probe = postgres(urlFor(alice, "senha-errada"), { max: 1, onnotice: () => {}, connect_timeout: 5 });
      const serverChecksPasswords = await probe`SELECT 1`.then(
        () => false,
        () => true
      );
      await probe.end({ timeout: 2 }).catch(() => {});
      if (!serverChecksPasswords) ctx.skip();
      const r = await cli(alice, ["list"], {}, "senha-errada");
      expect(r.ok).toBe(false);
      expect(r.stdout).not.toContain("PLM-IDENT-0001");
      expect(await auditRows()).toHaveLength(0);
    });

    it("não autorizada: credencial do Worker ou da dona é recusada antes de qualquer leitura", async () => {
      const asWorker = await cli(outsider, ["list"]);
      expect(asWorker.ok).toBe(false);
      expect(asWorker.stderr).toContain("credencial inadequada");
      expect(asWorker.stdout).not.toContain("PLM-IDENT-0001");

      const adminUrl = new URL(url as string);
      adminUrl.pathname = `/${dbName}`;
      const asOwner = await run(process.execPath, ["scripts/pastoral-inbox.mjs", "list"], {
        env: { ...cleanEnv(), PASTORAL_DATABASE_URL: adminUrl.toString() },
      }).then(
        () => null,
        (e: { stderr: string }) => e
      );
      expect(asOwner?.stderr).toContain("credencial inadequada");
      expect(await auditRows()).toHaveLength(0);
    });

    it("autorização por função: quem só lê (bob) não altera status, nem pelo CLI nem pelo SQL", async () => {
      const r = await cli(bob, ["set-status", "PLM-IDENT-0001", "contacted", "--reason", "teste de permissão"]);
      expect(r.ok).toBe(false);
      expect(r.stderr).toContain("plm_pastoral_editor");
      await expect(asBob`UPDATE triage_submissions SET status = 'contacted'`).rejects.toMatchObject({ code: "42501" });
      const [row] = await owner`SELECT status FROM triage_submissions WHERE id = ${triageId}`;
      expect(row?.status).toBe("received");
      expect(await auditRows()).toHaveLength(0);
    });

    it("quem tem a função de edição (alice) altera o status e a alteração fica auditada com a identidade dela", async () => {
      const r = await cli(alice, ["set-status", "PLM-IDENT-0001", "contacted", "--reason", "retorno de teste"]);
      expect(r.ok).toBe(true);
      const [row] = await owner`SELECT status FROM triage_submissions WHERE id = ${triageId}`;
      expect(row?.status).toBe("contacted");
      expect(await auditRows()).toEqual([{ actor: alice, actor_role: "pastoral", action: "triage.status_changed" }]);
    });

    it("o operador não lê nem altera a trilha", async () => {
      await cli(alice, ["list"]);
      await expect(asBob.unsafe(`SELECT * FROM audit_events`)).rejects.toMatchObject({ code: "42501" });
      await expect(asBob.unsafe(`DELETE FROM audit_events`)).rejects.toMatchObject({ code: "42501" });
      await expect(asBob.unsafe(`UPDATE audit_events SET actor = 'x'`)).rejects.toMatchObject({ code: "42501" });
      expect(await auditRows()).toHaveLength(1);
    });
  });

  describe("fail-closed: sem auditoria gravada nada é exibido nem alterado", () => {
    const breakAudit = () =>
      owner.unsafe(`
        CREATE OR REPLACE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit indisponível'; END $$;
        CREATE TRIGGER aaa_fail_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_audit();`);
    const fixAudit = () => owner.unsafe(`DROP TRIGGER IF EXISTS aaa_fail_audit ON audit_events; DROP FUNCTION IF EXISTS fail_audit();`);

    it("list: falha a auditoria, nenhum registro aparece", async () => {
      await breakAudit();
      try {
        const r = await cli(alice, ["list"]);
        expect(r.ok).toBe(false);
        expect(r.stdout).not.toContain("PLM-IDENT-0001");
      } finally {
        await fixAudit();
      }
    });

    it("set-status: falha a auditoria, o status não muda (mesma transação)", async () => {
      await breakAudit();
      try {
        const r = await cli(alice, ["set-status", "PLM-IDENT-0001", "contacted", "--reason", "retorno de teste"]);
        expect(r.ok).toBe(false);
        const [row] = await owner`SELECT status FROM triage_submissions WHERE id = ${triageId}`;
        expect(row?.status).toBe("received");
      } finally {
        await fixAudit();
      }
    });
  });
});
