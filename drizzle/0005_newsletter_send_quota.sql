-- 0005: teto global de envios de confirmação da newsletter (P3-SEC-001, janela móvel de 24 h).
-- Aditiva: só cria uma tabela nova, sem PII (apenas o instante da reserva). Aplicar ANTES de publicar o Worker
-- que a usa. Reversível: DROP TABLE newsletter_send_reservations.
-- A reserva é feita pelo Worker na mesma transação da inscrição, sob pg_advisory_xact_lock, para que o limite
-- valha entre IPs e instâncias concorrentes.

CREATE TABLE IF NOT EXISTS newsletter_send_reservations (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS news_send_reserved_idx ON newsletter_send_reservations (reserved_at);

ALTER TABLE newsletter_send_reservations ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.newsletter_send_reservations FROM %I', r);
    END IF;
  END LOOP;
END;
$$;
