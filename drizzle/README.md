# `drizzle/` — migrations do banco

Arquivos SQL aplicados **em ordem alfabética**, uma transação por arquivo, por
[`scripts/migrate.mjs`](../scripts/migrate.mjs). São a **fonte única de verdade** do banco:
`src/infrastructure/db/schema.ts` apenas espelha este SQL, coluna a coluna.

| Arquivo | Conteúdo |
|---|---|
| `0001_initial.sql` | Tabelas: `triage_submissions`, `triage_consents`, `contact_submissions`, `contact_consents`, `donation_intents`, `payment_charges`, `payment_webhook_events`, `newsletter_subscriptions` e `audit_events` |
| `0002_supabase_hardening_and_rls.sql` | RLS ligado sem políticas + `REVOKE` das roles públicas, `set_updated_at()` com `search_path` fixo, índices de chaves estrangeiras, idempotência, expurgo de contato e consentimento da newsletter |
| `0003_newsletter_unsubscribe.sql` | Descadastro da newsletter: colunas `unsubscribe_token_hash` e `unsubscribe_expires_at` e índice único parcial `news_unsubscribe_token_unq` (só o SHA-256 do token é guardado) |
| `0004_retention_newsletter.sql` | Retenção LGPD: `email_cipher`, `email_iv` e `key_version` passam a aceitar `NULL`, coluna `purged_at`, CHECKs `news_purged_clean` e `news_cipher_present`, e quatro índices de limpeza: `news_unsubscribed_retention_idx`, `news_pending_retention_idx`, `audit_created_idx` e `webhook_received_idx` |
| `0005_newsletter_send_quota.sql` | `newsletter_send_reservations` (RLS + `REVOKE`): reservas do teto global de e-mails de confirmação da newsletter (janela móvel de 24 h), sem PII |
| `0011_pastoral_identity.sql` | Identidade pastoral: trigger que grava `actor` = role de login nas sessões pastorais, e grupo `plm_pastoral_editor` separado para alterar status (P3-SEC-003) |
| `0010_audit_events_immutable.sql` | `audit_events` sem UPDATE/DELETE/TRUNCATE para as roles comuns; expurgo só por `purge_audit_events()` (SECURITY DEFINER, dono `plm_audit_purger`, piso de retenção, registra `audit.purged`) (P3-SEC-002c) |
| `0009_least_privilege_roles.sql` | Roles `plm_runtime` (Worker) e `plm_pastoral` (caixa pastoral), sem login/senha, GRANTs mínimos e políticas RLS por role (P3-SEC-002a). Runbook: `docs/runbooks/db-roles.md` |
| `0008_payment_charge_status_guard.sql` | Trigger `charge_status_guard`: o banco recusa regressão/salto de estado em `payment_charges` (matriz espelho de `state-machine.ts`; P3-SEC-002b). Rollback no cabeçalho da migration |
| `0007_webhook_processing_fencing.sql` | `payment_webhook_events.processing_token` (fencing do lease de idempotência: `mark*` só alteram o evento para o titular atual; P3-SEC-004) |
| `0006_donation_charge_creation_lease.sql` | `donation_intents.charge_creation_token` e `charge_creation_lease_until` (lease com fencing da criação da 1ª cobrança; o gateway deixa de ser chamado dentro de uma transação) e o CHECK `intent_lease_pair_chk` |

O nome do `0002` é histórico (o banco começou no Supabase) e foi mantido de propósito: o runner registra nome e
SHA-256 de cada arquivo em `public.schema_migrations`.

## Regras

- **Nunca edite uma migration já aplicada.** O runner recusa arquivos alterados (checksum diferente). Crie um
  arquivo novo com o próximo número: `NNNN_<descricao>.sql`.
- Atualize `src/infrastructure/db/schema.ts` no mesmo pull request: tabelas, colunas, RLS, índices (inclusive parciais),
  CHECK, UNIQUE e chaves. `tests/schema-drift.db.test.ts` migra um banco descartável e falha se o schema divergir dele.
- Tabelas novas: `ENABLE ROW LEVEL SECURITY` e nenhum privilégio para roles públicas.
- Prefira mudanças compatíveis (adicionar coluna anulável, depois preencher, depois restringir).

```bash
pnpm db:migrate:dry-run   # lista o que será aplicado
pnpm db:migrate           # aplica em DATABASE_URL
```
