// scripts/pastoral-inbox.mjs — caixa pastoral via linha de comando (ponte até existir um painel dedicado).
// Os dados de triagem/contato são cifrados (AES-256-GCM + AAD): o console do banco mostra só ciphertext.
// Esta ferramenta decifra LOCALMENTE e registra cada leitura em audit_events (§6.3).
//
// Variáveis: PASTORAL_DATABASE_URL (role de operador, membro de plm_pastoral), TRIAGE_KEY_V1 [, TRIAGE_KEY_V2 ...].
// Identidade: a role de login do operador (individual) é o ator da auditoria; não existe variável OPERATOR.
// Uso:
//   node scripts/pastoral-inbox.mjs list
//   node scripts/pastoral-inbox.mjs show <CÓDIGO> --reason "motivo" [--include-report]
//   node scripts/pastoral-inbox.mjs set-status <CÓDIGO> <status> --reason "motivo da alteração"
//     triagem: received | in_review | contacted | closed   contato: received | answered | closed
//     (`purged` é exclusivo do expurgo automático)
// Execute apenas em máquina confiável; nunca redirecione a saída para arquivos compartilhados.
import postgres from "postgres";
import { parseSetStatusArgs, validateStatusChange } from "./pastoral-status.mjs";
import { ROLE_PROBE_SQL, assessConnectionRole } from "./db-role-guard.mjs";

const [command, ...args] = process.argv.slice(2);
/**
 * @param {string} name
 * @returns {string | undefined}
 */
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};

/**
 * Encerra o processo com erro. `never` permite ao tsc estreitar os tipos depois de cada `fail(...)`.
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(`[pastoral-inbox] ${message}`);
  process.exit(1);
}

/**
 * Lê uma variável de ambiente obrigatória; sem ela, encerra com a mensagem dada.
 * @param {string} name
 * @param {string} message
 * @returns {string}
 */
function requireEnv(name, message) {
  const value = process.env[name];
  if (!value) fail(message);
  return value;
}

const DATABASE_URL = requireEnv("PASTORAL_DATABASE_URL", "PASTORAL_DATABASE_URL não definido (credencial própria da caixa pastoral; nunca a do Worker nem a dona das tabelas).");

/** @type {Map<number, Buffer>} versão da chave → chave AES-256 em bytes */
const keys = new Map();
for (const [name, value] of Object.entries(process.env)) {
  if (value && /^TRIAGE_KEY_V\d+$/.test(name)) {
    keys.set(Number(name.slice("TRIAGE_KEY_V".length)), Buffer.from(value, "base64"));
  }
}

/**
 * @param {string} ciphertext
 * @param {string} iv
 * @param {number} keyVersion
 * @param {string} entityType
 * @param {string} entityId
 * @param {string} field
 * @returns {Promise<string>}
 */
async function decrypt(ciphertext, iv, keyVersion, entityType, entityId, field) {
  const raw = keys.get(keyVersion);
  if (!raw || raw.length !== 32) throw new Error(`Chave TRIAGE_KEY_V${keyVersion} ausente ou inválida.`);
  const key = await crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: Buffer.from(iv, "base64"),
      additionalData: new TextEncoder().encode(`${entityType}:${entityId}:${field}:v${keyVersion}`),
      tagLength: 128,
    },
    key,
    Buffer.from(ciphertext, "base64")
  );
  return new TextDecoder().decode(plain);
}

const sql = postgres(DATABASE_URL, { max: 1, prepare: false, onnotice: () => {} });

/**
 * @param {string} action
 * @param {string} entityType
 * @param {string | null} entityId
 * @param {string | null | undefined} reason
 */
async function audit(action, entityType, entityId, reason) {
  await sql`INSERT INTO audit_events (actor, actor_role, action, reason, entity_type, entity_id)
            VALUES (session_user, 'pastoral', ${action}, ${reason ?? null}, ${entityType}, ${entityId})`;
}

/**
 * @param {string} code
 * @returns {Promise<{ kind: "triage" | "contact", row: import("postgres").Row } | null>}
 */
async function findByCode(code) {
  const [triage] = await sql`SELECT * FROM triage_submissions WHERE reference_code = ${code}`;
  if (triage) return { kind: "triage", row: triage };
  const [contact] = await sql`SELECT * FROM contact_submissions WHERE reference_code = ${code}`;
  if (contact) return { kind: "contact", row: contact };
  return null;
}

/** Recusa credencial de runtime/dona/superuser antes de qualquer leitura (P3-SEC-002a). */
async function assertPastoralRole() {
  const [profile] = await sql.unsafe(ROLE_PROBE_SQL);
  const purpose = command === "set-status" ? "pastoral-editor" : "pastoral";
  const problems = assessConnectionRole(/** @type {import("./db-role-guard.mjs").RoleProfile | undefined} */ (profile), purpose);
  if (problems.length > 0) fail(`credencial inadequada para a caixa pastoral: ${problems.join("; ")}.`);
}

try {
  await assertPastoralRole();
  if (command === "list") {
    const triage = await sql`SELECT reference_code, program_interest, contact_channel, status, created_at
                             FROM triage_submissions WHERE status NOT IN ('closed','purged') ORDER BY created_at`;
    const contacts = await sql`SELECT reference_code, subject, status, created_at
                               FROM contact_submissions WHERE status NOT IN ('closed','purged') ORDER BY created_at`;
    // Audita antes de exibir: se a auditoria falhar, nada é mostrado (mesma regra de `show`).
    await audit("inbox.list", "inbox", null, null);
    console.log("Triagens abertas:");
    console.table(triage);
    console.log("Contatos abertos:");
    console.table(contacts);
  } else if (command === "show") {
    const code = args[0];
    const reason = flag("--reason");
    if (!code || !reason || reason.trim().length < 5) fail('Informe o código e --reason "motivo do acesso" (mín. 5 caracteres).');
    const found = await findByCode(code);
    if (!found) fail("Código não encontrado (ou já expurgado).");

    const { row } = found;
    if (found.kind === "triage") {
      const contact = await decrypt(row.contact_ciphertext, row.contact_iv, row.key_version, "triage_submission", row.id, "contact");
      await audit("triage.contact_read", "triage_submission", row.id, reason);
      console.log({ codigo: code, programa: row.program_interest, canal: row.contact_channel, status: row.status, contato: JSON.parse(contact) });
      if (args.includes("--include-report") && row.report_ciphertext) {
        const report = await decrypt(row.report_ciphertext, row.report_iv, row.key_version, "triage_submission", row.id, "report");
        await audit("triage.report_read", "triage_submission", row.id, reason);
        console.log("Relato:\n" + report);
      }
    } else {
      const contact = await decrypt(row.contact_ciphertext, row.contact_iv, row.key_version, "contact_submission", row.id, "contact");
      const message = await decrypt(row.message_ciphertext, row.message_iv, row.key_version, "contact_submission", row.id, "message");
      await audit("contact.read", "contact_submission", row.id, reason);
      console.log({ codigo: code, assunto: row.subject, status: row.status, contato: JSON.parse(contact) });
      console.log("Mensagem:\n" + message);
    }
  } else if (command === "set-status") {
    const parsed = parseSetStatusArgs(args);
    if (!parsed.ok) fail(parsed.message);
    const found = await findByCode(parsed.code);
    if (!found) fail("Código não encontrado (ou já expurgado).");
    const check = validateStatusChange(found.kind, found.row.status, parsed.status);
    if (!check.ok) fail(check.message);

    const table = found.kind === "triage" ? "triage_submissions" : "contact_submissions";
    const entityType = found.kind === "triage" ? "triage_submission" : "contact_submission";
    const from = found.row.status;
    // Atualização e auditoria na mesma transação; o WHERE em status evita sobrescrever alteração concorrente.
    const changed = await sql.begin(async (tx) => {
      const rows = await tx`UPDATE ${tx(table)} SET status = ${parsed.status}
                            WHERE id = ${found.row.id} AND status = ${from} RETURNING id`;
      if (rows.length === 0) return false;
      await tx`INSERT INTO audit_events (actor, actor_role, action, reason, entity_type, entity_id, metadata)
               VALUES (session_user, 'pastoral', ${`${found.kind}.status_changed`}, ${parsed.reason},
                       ${entityType}, ${found.row.id}, ${tx.json({ from_status: from, to_status: parsed.status })})`;
      return true;
    });
    if (!changed) fail("O status mudou durante a operação; releia o registro e tente de novo.");
    console.log(`Status de ${parsed.code}: ${from} → ${parsed.status}`);
  } else {
    fail("Comandos: list | show <código> --reason \"...\" [--include-report] | set-status <código> <status> --reason \"...\"");
  }
} catch (err) {
  console.error(`[pastoral-inbox] Falha: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
