-- 0006: lease de criação da 1ª cobrança (P5-REL-001): a chamada ao provedor deixa de acontecer dentro de uma
-- transação com bloqueio consultivo. Aditiva e compatível com o Worker anterior: só adiciona duas colunas
-- anuláveis a donation_intents; nenhuma linha existente é alterada. Aplicar ANTES de publicar o Worker que as usa.
--
-- Como funciona (ver src/application/usecases/create-pix-charge.ts):
--   1. reserva atômica (UPDATE condicional): grava um token e um prazo (lease) se não houver cobrança nem lease vigente;
--   2. chamada ao provedor, sem transação aberta;
--   3. grava a cobrança e libera o lease apenas se o token ainda for o dele (fencing).
-- O prazo usa o relógio do banco (único e compartilhado). Lease expirado = o titular morreu ou demorou: outra
-- requisição assume, e o provedor reconcilia (X-Idempotency-Key no Mercado Pago, externalReference no Asaas).

ALTER TABLE donation_intents ADD COLUMN IF NOT EXISTS charge_creation_token UUID;
ALTER TABLE donation_intents ADD COLUMN IF NOT EXISTS charge_creation_lease_until TIMESTAMPTZ;

ALTER TABLE donation_intents DROP CONSTRAINT IF EXISTS intent_lease_pair_chk;
ALTER TABLE donation_intents ADD CONSTRAINT intent_lease_pair_chk CHECK (
  (charge_creation_token IS NULL) = (charge_creation_lease_until IS NULL)
);
