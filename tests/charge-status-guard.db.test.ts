// Guarda de transição de estado em payment_charges (P3-SEC-002b) contra PostgreSQL real: UPDATE direto que regride
// ou salta estados é rejeitado pelo banco; todas as transições da máquina de estados do domínio continuam valendo.
// Banco descartável criado a partir de TEST_DATABASE_URL e migrado com scripts/migrate.mjs. NUNCA aponte para produção.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { canTransition, type ChargeStatus } from "../src/domains/donations/state-machine.js";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;
const STATUSES: readonly ChargeStatus[] = ["pending", "confirmed", "failed", "refunded", "cancelled", "expired"];

describe.skipIf(!url)("payment_charges: guarda de transição no banco (PostgreSQL real)", () => {
  const dbName = `plm_guard_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let admin: postgres.Sql;
  let db: postgres.Sql;

  /** Cria uma cobrança já no estado `status` (o INSERT não passa pelo trigger de UPDATE). */
  async function chargeIn(status: ChargeStatus): Promise<string> {
    const [intent] = await db`INSERT INTO donation_intents (idempotency_key, amount_cents, frequency)
      VALUES (${crypto.randomUUID()}, 5000, 'one_time') RETURNING id`;
    const [charge] = await db`INSERT INTO payment_charges
      (donation_intent_id, provider, provider_charge_id, method, amount_cents, status)
      VALUES (${intent?.id as string}, 'asaas', ${`pay_${crypto.randomUUID()}`}, 'pix', 5000, ${status}) RETURNING id`;
    return charge?.id as string;
  }

  const statusOf = async (id: string) => {
    const [r] = await db`SELECT status FROM payment_charges WHERE id = ${id}`;
    return r?.status as string;
  };

  beforeAll(async () => {
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const u = new URL(url as string);
    u.pathname = `/${dbName}`;
    db = postgres(u.toString(), { max: 1, onnotice: () => {} });
    await run(process.execPath, ["scripts/migrate.mjs"], { env: { ...process.env, DATABASE_URL: u.toString() } });
  });

  afterAll(async () => {
    await db?.end({ timeout: 5 });
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await db.unsafe(`TRUNCATE payment_charges, donation_intents CASCADE`);
  });

  it("a PoC da auditoria: UPDATE direto confirmed -> pending é rejeitado e o estado permanece", async () => {
    const id = await chargeIn("confirmed");
    await expect(db`UPDATE payment_charges SET status = 'pending' WHERE id = ${id}`).rejects.toMatchObject({
      code: "23514",
    });
    expect(await statusOf(id)).toBe("confirmed");
  });

  // Matriz completa: o banco precisa concordar com o domínio para cada par (origem, destino).
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      if (from === to) continue;
      const allowed = canTransition(from, to);
      it(`${from} -> ${to} é ${allowed ? "permitida" : "rejeitada"} (igual ao state-machine do domínio)`, async () => {
        const id = await chargeIn(from);
        const attempt = db`UPDATE payment_charges SET status = ${to} WHERE id = ${id}`;
        if (allowed) {
          await attempt;
          expect(await statusOf(id)).toBe(to);
        } else {
          await expect(attempt).rejects.toMatchObject({ code: "23514" });
          expect(await statusOf(id)).toBe(from);
        }
      });
    }
  }

  it("atualização que não muda o status (reconciliação de outros campos) passa em qualquer estado", async () => {
    for (const status of STATUSES) {
      const id = await chargeIn(status);
      await db`UPDATE payment_charges SET pix_copy_paste = 'x', confirmed_at = now() WHERE id = ${id}`;
      await db`UPDATE payment_charges SET status = ${status} WHERE id = ${id}`; // mesmo estado: idempotente
      expect(await statusOf(id)).toBe(status);
    }
  });

  it("o CAS da aplicação continua funcionando: pending -> confirmed -> refunded em duas etapas", async () => {
    const id = await chargeIn("pending");
    const first = await db`UPDATE payment_charges SET status = 'confirmed', confirmed_at = now()
      WHERE id = ${id} AND status = 'pending' RETURNING id`;
    expect(first).toHaveLength(1);
    const lost = await db`UPDATE payment_charges SET status = 'confirmed' WHERE id = ${id} AND status = 'pending' RETURNING id`;
    expect(lost).toHaveLength(0); // perdeu a corrida: nenhuma linha, sem erro
    const refund = await db`UPDATE payment_charges SET status = 'refunded' WHERE id = ${id} AND status = 'confirmed' RETURNING id`;
    expect(refund).toHaveLength(1);
  });

  it("rejeita também a regressão em lote (UPDATE sem WHERE seletivo) sem alterar nenhuma linha", async () => {
    const ok = await chargeIn("pending");
    const paid = await chargeIn("confirmed");
    await expect(db`UPDATE payment_charges SET status = 'pending'`).rejects.toMatchObject({ code: "23514" });
    expect(await statusOf(ok)).toBe("pending");
    expect(await statusOf(paid)).toBe("confirmed");
  });

  it("a função do trigger tem search_path fixo e não é executável por PUBLIC", async () => {
    const [fn] = await db`SELECT p.proconfig, p.prosecdef,
        has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
      FROM pg_proc p WHERE p.proname = 'guard_charge_status_transition' AND p.pronamespace = 'public'::regnamespace`;
    expect(fn?.prosecdef).toBe(false);
    expect(fn?.public_exec).toBe(false);
    expect(fn?.proconfig).toEqual(["search_path=\"\""]);
  });
});
