// scripts/db-role-guard.mjs — regras puras que impedem usar a credencial errada em cada ferramenta (P3-SEC-002a).
// Migrations exigem uma role com DDL que NÃO seja a do Worker nem a da caixa pastoral; a caixa pastoral exige uma
// role de operador (membro de plm_pastoral) sem superuser, sem BYPASSRLS, sem DDL e sem ser a do runtime.
// Sem I/O: testado em tests/db-role-guard.test.ts. A sonda SQL roda uma vez, logo após conectar.
// Superuser é membro implícito de qualquer role (pg_has_role), então a sonda ignora a pertinência dele.
// Usa 'usage' (privilégios efetivamente herdados), não 'member': no PG16+ (Neon) quem CRIA a role ganha pertinência
// implícita sem herança, e o dono das migrations não pode ser confundido com a credencial do Worker.

/**
 * @typedef {object} RoleProfile
 * @property {boolean} rolsuper
 * @property {boolean} rolbypassrls
 * @property {boolean} canCreate     tem CREATE no schema public (DDL)
 * @property {boolean} isRuntime     membro de plm_runtime
 * @property {boolean} isPastoral    membro de plm_pastoral
 * @property {boolean} isEditor      membro de plm_pastoral_editor (pode alterar status)
 * @property {string} [identity]     role autenticada (current_user); vira o `actor` da auditoria, definido pelo banco
 */

/** Sonda: perfil da role da conexão atual. Nunca devolve nem registra segredos. */
export const ROLE_PROBE_SQL = `
  SELECT r.rolsuper AS "rolsuper", r.rolbypassrls AS "rolbypassrls",
         has_schema_privilege(current_user, 'public', 'CREATE') AS "canCreate",
         (NOT r.rolsuper AND COALESCE(pg_has_role(current_user, to_regrole('plm_runtime'), 'usage'), false)) AS "isRuntime",
         (NOT r.rolsuper AND COALESCE(pg_has_role(current_user, to_regrole('plm_pastoral'), 'usage'), false)) AS "isPastoral",
         (NOT r.rolsuper AND COALESCE(pg_has_role(current_user, to_regrole('plm_pastoral_editor'), 'usage'), false)) AS "isEditor",
         current_user::text AS "identity"
    FROM pg_roles r WHERE r.rolname = current_user`;

/**
 * @param {RoleProfile | undefined} profile
 * @param {"migrate" | "pastoral" | "pastoral-editor"} purpose
 * @returns {string[]} motivos da recusa (vazio = credencial adequada)
 */
export function assessConnectionRole(profile, purpose) {
  if (!profile) return ["não foi possível identificar a role da conexão"];
  /** @type {string[]} */
  const problems = [];
  if (purpose === "migrate") {
    if (profile.isRuntime) problems.push("a credencial é a do Worker (plm_runtime), que não pode executar DDL");
    if (profile.isPastoral) problems.push("a credencial é a da caixa pastoral (plm_pastoral), que não pode executar DDL");
    if (!profile.canCreate) problems.push("a role não tem permissão de DDL no schema public");
    return problems;
  }
  if (profile.isRuntime) problems.push("a credencial é a do Worker (plm_runtime): a caixa pastoral não a reutiliza");
  if (profile.rolsuper) problems.push("a role é superuser");
  if (profile.rolbypassrls) problems.push("a role ignora a RLS (BYPASSRLS)");
  if (profile.canCreate) problems.push("a role pode executar DDL (credencial de migrations/dona)");
  if (!profile.isPastoral) problems.push("a role não é membro de plm_pastoral (aplique a migration 0009 e crie a role do operador)");
  if (purpose === "pastoral-editor" && !profile.isEditor) {
    problems.push("a role não é membro de plm_pastoral_editor, necessário para alterar o status (aplique a migration 0011)");
  }
  return problems;
}
