-- 0009: menor privilégio — roles distintas para o Worker (runtime) e para a caixa pastoral (P3-SEC-002a).
-- Antes, o Hyperdrive e os scripts usavam a mesma credencial dona das tabelas (`neondb_owner`, BYPASSRLS), que
-- executa DDL e ignora a RLS. Esta migration só CRIA as roles-base (NOLOGIN, sem senha) e os GRANTs/POLICIES mínimos;
-- ela não troca nenhuma credencial. Nada muda para o Worker atual enquanto o Hyperdrive continuar na credencial dona.
-- A troca em produção é um passo operacional coordenado: ver docs/runbooks/db-roles.md.
--
-- Modelo:
--   * dona das tabelas (credencial de migrations): única com DDL; usada só por `pnpm db:migrate`.
--   * plm_runtime : o Worker (Hyperdrive). DML mínimo nas tabelas que o código realmente usa. Sem ownership,
--                   sem DDL, sem BYPASSRLS, sem leitura de schema_migrations.
--   * plm_pastoral: grupo dos operadores da caixa pastoral. Lê triagem/contato, altera só `status` e grava auditoria.
--                   Cada pessoa terá a própria role LOGIN, membro deste grupo (#38). Não herda nada de plm_runtime.
-- Senhas e LOGIN NUNCA ficam em migration: o runbook faz `ALTER ROLE ... LOGIN PASSWORD` fora do repositório.
--
-- Roles são globais do cluster: o bloco é idempotente e tolera corrida entre execuções concorrentes.
-- O DELETE de plm_runtime em audit_events existe só porque o expurgo anual (retention-repository) ainda roda no Worker;
-- ele é revogado e substituído por função SECURITY DEFINER na 0010 (#37).
--
-- ROLLBACK (como a dona): REVOKE ALL ON ALL TABLES IN SCHEMA public FROM plm_runtime, plm_pastoral;
--   DROP POLICY ... (ver abaixo) e DROP ROLE plm_runtime, plm_pastoral (após remover membros e DROP OWNED BY).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plm_runtime') THEN
    BEGIN
      CREATE ROLE plm_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plm_pastoral') THEN
    BEGIN
      CREATE ROLE plm_pastoral NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END;
$$;

-- Limites de sessão da role do Worker: consulta travada ou transação esquecida não seguram conexão/lock.
-- Roles e suas configurações são catálogos GLOBAIS do cluster: só altera o que difere e tenta de novo se outra sessão
-- (outra migration concorrente em outro banco) estiver gravando o mesmo catálogo ("tuple concurrently updated").
DO $$
DECLARE
  item RECORD;
  attempt INT;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      ('plm_runtime',  'statement_timeout',                   '30s'),
      ('plm_runtime',  'idle_in_transaction_session_timeout', '15s'),
      ('plm_runtime',  'lock_timeout',                        '10s'),
      ('plm_pastoral', 'statement_timeout',                   '60s'),
      ('plm_pastoral', 'idle_in_transaction_session_timeout', '30s')
    ) AS v(role_name, setting, wanted)
  LOOP
    FOR attempt IN 1..10 LOOP
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_db_role_setting s
           WHERE s.setdatabase = 0 AND s.setrole = to_regrole(item.role_name)
             AND (item.setting || '=' || item.wanted) = ANY (s.setconfig)
        ) THEN
          EXECUTE format('ALTER ROLE %I SET %I = %L', item.role_name, item.setting, item.wanted);
        END IF;
        EXIT;
      EXCEPTION WHEN internal_error OR deadlock_detected OR serialization_failure THEN
        IF attempt = 10 THEN RAISE; END IF;
        PERFORM pg_sleep(0.05 * attempt);
      END;
    END LOOP;
  END LOOP;
END;
$$;

-- Nenhuma role comum cria objetos no schema.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM plm_runtime, plm_pastoral;
GRANT USAGE ON SCHEMA public TO plm_runtime, plm_pastoral;

-- Parte de um estado conhecido: remove qualquer GRANT anterior antes de conceder o mínimo.
REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM plm_runtime, plm_pastoral;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM plm_runtime, plm_pastoral;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM plm_runtime, plm_pastoral;

-- ───────── plm_runtime: o que o Worker realmente executa (derivado de src/infrastructure/db/*) ─────────
GRANT SELECT, INSERT, UPDATE         ON triage_submissions         TO plm_runtime;  -- unit-of-work + expurgo
GRANT INSERT                         ON triage_consents            TO plm_runtime;
GRANT SELECT, INSERT, UPDATE         ON contact_submissions        TO plm_runtime;  -- contato + expurgo
GRANT INSERT                         ON contact_consents           TO plm_runtime;
GRANT SELECT, INSERT, UPDATE         ON donation_intents           TO plm_runtime;  -- intenção + lease de criação
GRANT SELECT, INSERT, UPDATE         ON payment_charges            TO plm_runtime;  -- cobrança + CAS de estado
GRANT SELECT, INSERT, UPDATE, DELETE ON payment_webhook_events     TO plm_runtime;  -- idempotência + retenção
GRANT SELECT, INSERT, UPDATE, DELETE ON newsletter_subscriptions   TO plm_runtime;  -- inscrição + retenção
GRANT SELECT, INSERT, DELETE         ON newsletter_send_reservations TO plm_runtime; -- teto global de envios
GRANT SELECT, INSERT, DELETE         ON audit_events               TO plm_runtime;  -- DELETE sai na 0010 (#37)

-- ───────── plm_pastoral: caixa pastoral (scripts/pastoral-inbox.mjs) ─────────
GRANT SELECT                         ON triage_submissions, contact_submissions TO plm_pastoral;
GRANT UPDATE (status)                ON triage_submissions, contact_submissions TO plm_pastoral;  -- só o status
GRANT INSERT                         ON audit_events               TO plm_pastoral;

-- ───────── RLS: as roles acima NÃO têm BYPASSRLS, então precisam de política explícita ─────────
-- Os GRANTs de verbo acima limitam o que cada role faz; a política só libera as linhas. anon/authenticated seguem sem política.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'triage_submissions', 'triage_consents', 'contact_submissions', 'contact_consents', 'donation_intents',
    'payment_charges', 'payment_webhook_events', 'newsletter_subscriptions', 'newsletter_send_reservations', 'audit_events'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS plm_runtime_access ON public.%I', t);
    EXECUTE format('CREATE POLICY plm_runtime_access ON public.%I FOR ALL TO plm_runtime USING (true) WITH CHECK (true)', t);
  END LOOP;

  FOREACH t IN ARRAY ARRAY['triage_submissions', 'contact_submissions'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS plm_pastoral_read ON public.%I', t);
    EXECUTE format('CREATE POLICY plm_pastoral_read ON public.%I FOR SELECT TO plm_pastoral USING (true)', t);
    EXECUTE format('DROP POLICY IF EXISTS plm_pastoral_status ON public.%I', t);
    EXECUTE format('CREATE POLICY plm_pastoral_status ON public.%I FOR UPDATE TO plm_pastoral USING (true) WITH CHECK (true)', t);
  END LOOP;

  DROP POLICY IF EXISTS plm_pastoral_audit_insert ON public.audit_events;
  CREATE POLICY plm_pastoral_audit_insert ON public.audit_events FOR INSERT TO plm_pastoral WITH CHECK (true);
END;
$$;
