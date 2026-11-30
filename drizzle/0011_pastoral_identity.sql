-- 0011: identidade pastoral autenticada, sem OPERATOR autodeclarado (P3-SEC-003).
-- Cada pessoa da caixa pastoral entra com a PRÓPRIA role de login (membro de plm_pastoral, ver docs/runbooks/db-roles.md).
-- O banco, e não o script, decide quem é o ator da auditoria:
--   * trigger BEFORE INSERT em audit_events: para sessões de membros de plm_pastoral, `actor` = session_user e
--     `actor_role` = 'pastoral', ignorando qualquer valor informado. session_user não muda com SET ROLE e só um
--     superuser troca com SET SESSION AUTHORIZATION, então a variável OPERATOR deixa de existir e personificar é impossível.
--     Usa 'USAGE' (privilégios herdados), NÃO 'MEMBER': no PG16+/Neon quem cria a role (a credencial dona, que ainda é a do
--     Worker antes da #36) ganha pertinência implícita sem herança, e seus eventos `system` não podem ser regravados como pastorais.
--   * autorização por função: ler (plm_pastoral) e alterar status (plm_pastoral_editor) são grupos separados.
--     Quem altera status precisa ser membro dos DOIS (o UPDATE lê a linha). Revoga o UPDATE (status) dado na 0009.
-- Aditiva para o Worker: não afeta plm_runtime (o trigger só age em sessões pastorais). A ordem decifrar -> auditar ->
-- exibir continua no script (a auditoria que falha impede a exibição).
--
-- ROLLBACK (como a dona):
--   DROP TRIGGER IF EXISTS audit_pastoral_actor ON audit_events; DROP FUNCTION IF EXISTS public.audit_force_pastoral_actor();
--   GRANT UPDATE (status) ON triage_submissions, contact_submissions TO plm_pastoral;
--   (e remover plm_pastoral_editor após retirar os membros)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plm_pastoral_editor') THEN
    BEGIN
      CREATE ROLE plm_pastoral_editor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END;
$$;

REVOKE UPDATE (status) ON triage_submissions, contact_submissions FROM plm_pastoral;
GRANT USAGE ON SCHEMA public TO plm_pastoral_editor;
GRANT UPDATE (status) ON triage_submissions, contact_submissions TO plm_pastoral_editor;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['triage_submissions', 'contact_submissions'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS plm_pastoral_status ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS plm_pastoral_editor_status ON public.%I', t);
    EXECUTE format('CREATE POLICY plm_pastoral_editor_status ON public.%I FOR UPDATE TO plm_pastoral_editor USING (true) WITH CHECK (true)', t);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.audit_force_pastoral_actor()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF pg_catalog.pg_has_role(session_user, 'plm_pastoral', 'USAGE')
     AND NOT (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = session_user) THEN
    NEW.actor := session_user;
    NEW.actor_role := 'pastoral';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.audit_force_pastoral_actor() FROM PUBLIC;

DROP TRIGGER IF EXISTS audit_pastoral_actor ON audit_events;
CREATE TRIGGER audit_pastoral_actor BEFORE INSERT ON audit_events
  FOR EACH ROW EXECUTE FUNCTION public.audit_force_pastoral_actor();
