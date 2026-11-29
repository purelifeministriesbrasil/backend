// Introspecção: o banco migrado por scripts/migrate.mjs precisa corresponder ao schema Drizzle
// (src/infrastructure/db/schema.ts). Cobre tabelas, colunas (tipo e nulidade), RLS, índices (inclusive parciais e
// únicos), CHECK, UNIQUE, chaves estrangeiras e chaves primárias. Usa um banco descartável criado a partir de
// TEST_DATABASE_URL. NUNCA aponte TEST_DATABASE_URL para produção.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import postgres from "postgres";
import * as schema from "../src/infrastructure/db/schema.js";
import { one } from "./helpers.js";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;

/** Tabelas que existem no banco mas não pertencem ao schema da aplicação. */
const INFRA_TABLES = new Set(["schema_migrations"]);

const declared = Object.values(schema)
  .flatMap((value) => (is(value, PgTable) ? [value] : []))
  .map((table) => ({ table, config: getTableConfig(table) }));

/** `format_type` do Postgres → nome de tipo usado pelo Drizzle. */
const normalizeType = (type: string): string => type.replace(/^character\(/, "char(").toLowerCase();

describe("schema.ts declara todas as tabelas esperadas", () => {
  it("expõe ao menos as 9 tabelas da aplicação, sem nomes repetidos", () => {
    const names = declared.map((d) => d.config.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeGreaterThanOrEqual(9);
  });
});

describe.skipIf(!url)("Introspecção: banco migrado × schema Drizzle", () => {
  const dbName = `plm_drift_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let admin: postgres.Sql;
  let db: postgres.Sql;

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

  it("o conjunto de tabelas de public é exatamente o do schema", async () => {
    const rows = await db`SELECT c.relname FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY c.relname`;
    const inDb = rows.map((r) => r.relname as string).filter((n) => !INFRA_TABLES.has(n));
    expect(inDb).toEqual(declared.map((d) => d.config.name).sort());
  });

  it.each(declared.map((d) => [d.config.name, d] as const))("%s: colunas, tipos e nulidade", async (name, { config }) => {
    const rows = await db`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null
      FROM pg_attribute a
      WHERE a.attrelid = ${`public.${name}`}::regclass AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attname`;
    const inDb = rows.map((r) => `${r.name} ${normalizeType(r.type as string)} ${r.not_null ? "NOT NULL" : "NULL"}`);
    const inSchema = config.columns
      .map((c) => `${c.name} ${normalizeType(c.getSQLType())} ${c.notNull ? "NOT NULL" : "NULL"}`)
      .sort();
    expect(inDb).toEqual(inSchema);
  });

  it.each(declared.map((d) => [d.config.name, d] as const))("%s: RLS ligada conforme enableRLS()", async (name, { config }) => {
    const row = one(await db`SELECT relrowsecurity FROM pg_class WHERE oid = ${`public.${name}`}::regclass`);
    expect(row.relrowsecurity).toBe(config.enableRLS);
  });

  it.each(declared.map((d) => [d.config.name, d] as const))("%s: índices (nome, unicidade e parcialidade)", async (name, { config }) => {
    // Índices que sustentam PK/UNIQUE/EXCLUDE são verificados como constraints, abaixo.
    const rows = await db`SELECT ic.relname AS name, i.indisunique AS is_unique, i.indpred IS NOT NULL AS is_partial
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE i.indrelid = ${`public.${name}`}::regclass AND NOT i.indisprimary
        AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid)
      ORDER BY ic.relname`;
    const inDb = rows.map((r) => `${r.name} unique=${r.is_unique} partial=${r.is_partial}`);
    const inSchema = config.indexes
      .map((i) => `${i.config.name} unique=${i.config.unique} partial=${i.config.where !== undefined}`)
      .sort();
    expect(inDb).toEqual(inSchema);
  });

  it.each(declared.map((d) => [d.config.name, d] as const))("%s: CHECK, UNIQUE e chave primária", async (name, { config }) => {
    const constraints = await db`SELECT con.conname AS name, con.contype AS type
      FROM pg_constraint con WHERE con.conrelid = ${`public.${name}`}::regclass AND con.contype IN ('c', 'u')
      ORDER BY con.conname`;
    const checksInDb = constraints.filter((c) => c.type === "c").map((c) => c.name as string);
    const uniquesInDb = constraints.filter((c) => c.type === "u").map((c) => c.name as string);

    expect(checksInDb).toEqual(config.checks.map((c) => c.name).sort());

    const uniquesInSchema = [
      ...config.uniqueConstraints.map((u) => u.name ?? u.getName()),
      ...config.columns.filter((c) => c.isUnique).map((c) => c.uniqueName as string),
    ].sort();
    expect(uniquesInDb).toEqual(uniquesInSchema);

    const pk = one(await db`SELECT array_agg(a.attname ORDER BY a.attname) AS columns
      FROM pg_constraint con JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
      WHERE con.conrelid = ${`public.${name}`}::regclass AND con.contype = 'p'`);
    const pkInSchema = config.primaryKeys.length
      ? config.primaryKeys.flatMap((k) => k.columns.map((c) => c.name)).sort()
      : config.columns.filter((c) => c.primary).map((c) => c.name).sort();
    expect((pk.columns as string[] | null) ?? []).toEqual(pkInSchema);
  });

  it.each(declared.map((d) => [d.config.name, d] as const))("%s: chaves estrangeiras (colunas e destino)", async (name, { config }) => {
    const rows = await db`SELECT array_to_string(array_agg(a.attname ORDER BY a.attname), ',') AS columns, rc.relname AS target
      FROM pg_constraint con
      JOIN pg_class rc ON rc.oid = con.confrelid
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
      WHERE con.conrelid = ${`public.${name}`}::regclass AND con.contype = 'f'
      GROUP BY con.oid, rc.relname ORDER BY 1, 2`;
    const inDb = rows.map((r) => `${r.columns} -> ${r.target}`);
    const inSchema = config.foreignKeys
      .map((fk) => {
        const ref = fk.reference();
        return `${ref.columns.map((c) => c.name).sort().join(",")} -> ${getTableConfig(ref.foreignTable).name}`;
      })
      .sort();
    expect(inDb).toEqual(inSchema);
  });

  it("os quatro índices de retenção da migration 0004 existem com a forma esperada", async () => {
    const rows = await db`SELECT ic.relname AS name, i.indisunique AS is_unique, pg_get_expr(i.indpred, i.indrelid) AS predicate
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
      WHERE ic.relname = ANY (${[
        "news_unsubscribed_retention_idx",
        "news_pending_retention_idx",
        "audit_created_idx",
        "webhook_received_idx",
      ]}) ORDER BY ic.relname`;
    expect(rows.map((r) => r.name)).toEqual([
      "audit_created_idx",
      "news_pending_retention_idx",
      "news_unsubscribed_retention_idx",
      "webhook_received_idx",
    ]);
    expect(rows.every((r) => r.is_unique === false)).toBe(true);
    const predicate = (n: string) => rows.find((r) => r.name === n)?.predicate as string | null;
    expect(predicate("audit_created_idx")).toBeNull();
    expect(predicate("news_pending_retention_idx")).toContain("pending");
    expect(predicate("news_unsubscribed_retention_idx")).toContain("unsubscribed");
    expect(predicate("news_unsubscribed_retention_idx")).toContain("purged_at IS NULL");
    expect(predicate("webhook_received_idx")).toContain("dead_letter");
  });
});
