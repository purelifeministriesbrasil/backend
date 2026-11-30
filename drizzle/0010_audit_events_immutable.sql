-- 0010: audit_events imutável para as roles comuns, com expurgo autorizado e auditável (P3-SEC-002c).
-- Antes, a credencial compartilhada alterava e apagava a trilha. Agora:
--   * plm_runtime e plm_pastoral NÃO têm UPDATE, DELETE nem TRUNCATE em audit_events (só INSERT/SELECT conforme a 0009);
--   * a única via de remoção é public.purge_audit_events(), função SECURITY DEFINER com dono dedicado (plm_audit_purger,
--     NOLOGIN, dono apenas da função), search_path fixo, e EXECUTE só para plm_runtime (o cron de retenção do Worker);
--   * a função recusa janela mais nova que a retenção aprovada (365 dias; tolerância de 1 dia para relógio),
--     limita o lote e GRAVA um evento `audit.purged` (ator = session_user, motivo, janela, quantidade; sem PII);
--   * não há trigger bloqueando o expurgo: o controle é de privilégio, e o expurgo autorizado funciona.
-- A dona das tabelas (credencial de migrations) continua capaz de tudo; ela não é usada pelo Worker nem pela caixa pastoral (#36).
--
-- NEON/PG16+ (validado em branch do Neon): sem superuser, transferir a função exige (a) pertinência COM a opção SET e
-- (b) CREATE temporário no schema para o novo dono. Ambos estão tratados abaixo e cobertos por tests/migrate-nonsuperuser.db.test.ts.
--
-- ROLLBACK (como a dona):
--   GRANT DELETE ON audit_events TO plm_runtime;
--   REVOKE EXECUTE ON FUNCTION public.purge_audit_events(timestamptz, integer, text) FROM plm_runtime;
--   DROP FUNCTION IF EXISTS public.purge_audit_events(timestamptz, integer, text);
--   DROP POLICY IF EXISTS plm_audit_purger_access ON public.audit_events;
--   REVOKE ALL ON audit_events FROM plm_audit_purger; DROP ROLE IF EXISTS plm_audit_purger;
--   (e voltar o código do Worker para o DELETE direto: src/infrastructure/db/retention-repository.ts)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plm_audit_purger') THEN
    BEGIN
      CREATE ROLE plm_audit_purger NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
  -- Necessário para ALTER FUNCTION ... OWNER TO quando quem migra não é superuser. No PG16+, quem cria a role recebe
  -- pertinência SEM a opção SET (confirmado no Neon: "must be able to SET ROLE"), então é preciso conceder WITH SET TRUE.
  IF current_setting('server_version_num')::int >= 160000 THEN
    IF NOT pg_has_role(current_user, 'plm_audit_purger', 'SET') THEN
      EXECUTE format('GRANT plm_audit_purger TO %I WITH SET TRUE', current_user);
    END IF;
  ELSIF NOT pg_has_role(current_user, 'plm_audit_purger', 'MEMBER') THEN
    EXECUTE format('GRANT plm_audit_purger TO %I', current_user);
  END IF;
END;
$$;

-- O dono da função só toca em audit_events, e só com o necessário para o expurgo.
GRANT USAGE ON SCHEMA public TO plm_audit_purger;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM plm_audit_purger;
GRANT SELECT, DELETE, INSERT ON audit_events TO plm_audit_purger;
DROP POLICY IF EXISTS plm_audit_purger_access ON public.audit_events;
CREATE POLICY plm_audit_purger_access ON public.audit_events FOR ALL TO plm_audit_purger USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.purge_audit_events(p_older_than timestamptz, p_limit integer, p_reason text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_deleted integer;
  v_actor   text := session_user;
BEGIN
  IF p_older_than IS NULL OR p_limit IS NULL OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'purge_audit_events: janela, limite e motivo são obrigatórios' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_limit < 1 OR p_limit > 5000 THEN
    RAISE EXCEPTION 'purge_audit_events: limite fora de 1..5000' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Retenção aprovada: 365 dias (src/application/retention-policy.ts), com 1 dia de tolerância de relógio entre o Worker e o banco.
  IF p_older_than > pg_catalog.now() - interval '364 days' THEN
    RAISE EXCEPTION 'purge_audit_events: a janela é mais recente que a retenção aprovada' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  WITH victims AS (
    SELECT id FROM public.audit_events WHERE created_at < p_older_than ORDER BY created_at LIMIT p_limit
  ), removed AS (
    DELETE FROM public.audit_events a USING victims v WHERE a.id = v.id RETURNING a.id
  )
  SELECT count(*) INTO v_deleted FROM removed;

  IF v_deleted > 0 THEN
    INSERT INTO public.audit_events (actor, actor_role, action, reason, entity_type, metadata)
    VALUES (v_actor, 'retention', 'audit.purged', left(p_reason, 200), 'audit_events',
            pg_catalog.jsonb_build_object('deleted', v_deleted, 'older_than', p_older_than, 'limit', p_limit));
  END IF;
  RETURN v_deleted;
END;
$$;

-- O novo dono precisa de CREATE no schema para receber a função (superuser ignora; o Neon não). Concedido só aqui.
GRANT CREATE ON SCHEMA public TO plm_audit_purger;
ALTER FUNCTION public.purge_audit_events(timestamptz, integer, text) OWNER TO plm_audit_purger;
REVOKE CREATE ON SCHEMA public FROM plm_audit_purger;
REVOKE ALL ON FUNCTION public.purge_audit_events(timestamptz, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.purge_audit_events(timestamptz, integer, text) TO plm_runtime;

-- A trilha deixa de ser apagável pelo runtime (substitui o DELETE concedido provisoriamente na 0009).
REVOKE DELETE, UPDATE, TRUNCATE ON audit_events FROM plm_runtime;
REVOKE DELETE, UPDATE, TRUNCATE ON audit_events FROM plm_pastoral;
