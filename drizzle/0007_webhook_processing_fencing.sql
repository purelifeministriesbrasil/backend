-- 0007: fencing do lease de idempotência dos webhooks (P3-SEC-004). Aditiva e compatível com o Worker anterior:
-- só adiciona uma coluna anulável a payment_webhook_events; nenhuma linha existente é alterada.
-- Cada claim/resume grava um token novo; mark* só altera a linha se o token ainda for o do titular atual.
-- Um worker com lease expirado (após takeover) deixa de conseguir regredir processed -> failed.

ALTER TABLE payment_webhook_events ADD COLUMN IF NOT EXISTS processing_token UUID;
