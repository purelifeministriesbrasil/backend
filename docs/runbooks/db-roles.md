# Runbook: roles de banco com menor privilégio (P3-SEC-002a)

## Estado em produção (atualizado em 07/12/2026)

| Passo | Estado |
|---|---|
| 0. Backup e migrations 0006–0011 | Concluído em 30/11/2026. Backup `backup-pre-0006-20261130` (branch do Neon, 7 dias) |
| 1. Login de `plm_runtime` e senha | Concluído. A senha foi redefinida por `ALTER ROLE ... PASSWORD` no SQL Editor do Neon |
| 2. Teste com a nova credencial | Concluído: triagem de teste gravada com `plm_runtime` (sessão vista em `pg_stat_activity`) |
| 3. Hyperdrive com `plm_runtime` | Concluído (configuração `purelife-db`). Validar sempre após qualquer edição: o botão **Editar** do bloco salva usuário e senha juntos |
| 4. Retirar a credencial dona do Worker | Concluído: o secret `DATABASE_URL` não consta mais em Workers > purelife-api > Produção (conferido em 04/12/2026); o binding `HYPERDRIVE` é a conexão |
| 5. Roles individuais da caixa pastoral | Concluído para os operadores definidos: `pastoral_paulo_gouvea` (leitura, membro de `plm_pastoral`) e `pastoral_airton` (leitura e `status`; login desativado até a ativação presencial no computador dele). Nenhuma role está em `plm_pastoral_editor`. Nova pessoa = nova role, com a senha entregue por canal seguro |
| 6. Rotação da senha da role dona e de `plm_runtime` | A coordenação informou a rotação da role dona em 30/11/2026. Em 07/12/2026 a coordenação decidiu **não rotacionar** `plm_runtime` agora, por considerar as credenciais seguras. Risco aceito pela coordenação; reabrir se a senha voltar a aparecer em captura, chat ou log (ver §6) |

Lição do passo 3: o Cloudflare valida o par usuário/senha a cada campo salvo. Trocar só o usuário com a senha antiga recusa a conexão ("Invalid database credentials"). Troque os dois juntos.

Lição do passo 1: o Neon aceita só senha em texto puro (`password` do psql falha com HTTP 400); e o botão "reset password" não funciona em role sem senha.

Nota de segurança: senhas digitadas no SQL Editor ficam no histórico do editor e, se o texto aparecer em captura de tela, nas imagens. Apague a entrada do histórico após usar e rotacione a senha se ela for exposta.

Objetivo: o Worker, as migrations e a caixa pastoral usam credenciais **diferentes**, nenhuma delas com mais poder do que precisa.

| Credencial | Role | Quem usa | Pode | Não pode |
|---|---|---|---|---|
| Migrations | dona das tabelas (hoje `neondb_owner`) | `pnpm db:migrate`, só em máquina/CI de migração | DDL, GRANT | ser usada pelo Worker ou pela caixa pastoral |
| Runtime | `plm_runtime` | Hyperdrive/Worker | DML mínimo nas tabelas do app (GRANTs em `drizzle/0009_least_privilege_roles.sql`) | DDL, TRUNCATE, ler `schema_migrations`, criar roles, ignorar RLS, apagar triagem/contato/doações |
| Caixa pastoral | membro de `plm_pastoral` (uma role por pessoa, ver #38) | `scripts/pastoral-inbox.mjs` | ler triagem/contato, alterar só `status`, inserir auditoria | superuser, DDL, ler pagamentos/newsletter/auditoria, herdar `plm_runtime` |

As migrations só **criam as roles-base sem senha e sem login**. **Senhas e connection strings nunca entram no repositório, em issue, log ou chat**: elas são geradas e guardadas no cofre pela pessoa responsável.

## 0. Pré-requisitos
- [ ] Backup/point-in-time do Neon confirmado (anote o horário de restauração).
- [ ] Migration `0009` aplicada com a credencial dona: `MIGRATION_DATABASE_URL=… pnpm db:migrate` (conexão direta, sem `-pooler`).
- [ ] Janela combinada. O Worker continua funcionando com a credencial atual até o passo 3.

## 1. Habilitar o login da role do Worker (executado pela pessoa responsável, no SQL Editor do Neon como dona)
Gere uma senha longa e aleatória no gerenciador de senhas e use-a no lugar de `<SENHA_DO_COFRE>` (não cole o valor aqui, nem em ferramentas de terceiros):

```sql
ALTER ROLE plm_runtime LOGIN PASSWORD '<SENHA_DO_COFRE>';
```

Confira (não deve listar nada fora do esperado):

```sql
SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname IN ('plm_runtime','plm_pastoral');
SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants WHERE grantee = 'plm_runtime' ORDER BY 2,3;
```

## 2. Testar com a nova credencial antes de trocar
Em um ambiente que não seja o de produção (ou em um branch do Neon), conecte como `plm_runtime` e rode `pnpm test` com `TEST_DATABASE_URL` apontando para esse branch. Confirme também que `CREATE TABLE x(i int);` falha com `permission denied`.

## 3. Trocar o Hyperdrive para a role do Worker
1. No painel Cloudflare, abra a configuração do Hyperdrive e atualize o usuário para `plm_runtime` e a senha do cofre (quem tem a senha digita; ela não passa por ferramentas de automação).
2. Valide: `GET /api/health`, um envio de contato de teste e, se habilitado, o webhook de pagamento.
3. Observe os logs por 15 minutos (`permission denied` indica GRANT faltando: **não** volte para a dona; abra issue com o nome da tabela/operação).

**Rollback imediato:** restaurar no Hyperdrive a credencial anterior (guardada no cofre até o fim da janela). Depois do rollback, nada mais precisa ser desfeito no banco.

## 4. Retirar a credencial dona do Worker e dos scripts
- Remova `DATABASE_URL` com a credencial dona do `wrangler secret` (o Worker usa o binding `HYPERDRIVE`).
- Guarde a credencial dona **apenas** onde `pnpm db:migrate` roda (`MIGRATION_DATABASE_URL`). O `scripts/migrate.mjs` recusa as credenciais do Worker e da caixa pastoral.
- **Rotacione a senha da credencial dona** (ela já circulou entre Worker, scripts e estações) e atualize só o cofre das migrations.

## 5. Caixa pastoral
Crie uma role por operador (a identidade individual é tratada em #38) e entregue a senha por canal seguro:

```sql
CREATE ROLE pastoral_<nome> LOGIN PASSWORD '<SENHA_INDIVIDUAL_DO_COFRE>' IN ROLE plm_pastoral;
```

O operador exporta `PASTORAL_DATABASE_URL` (conexão direta do Neon com a role dele) e as chaves `TRIAGE_KEY_Vn`. O script recusa superuser, dona, `plm_runtime` e qualquer role fora de `plm_pastoral`.

**Identidade e funções (0011, #38):** não existe mais `OPERATOR`. O ator gravado em `audit_events` é a role de login do operador, imposto por trigger no banco (nem o script nem o SQL direto conseguem informar outro nome). Por isso **uma role por pessoa, nunca compartilhada**, com nome rastreável (`pastoral_<nome>`).
- Só consulta (`list`, `show`): `IN ROLE plm_pastoral`.
- Também altera status (`set-status`): `IN ROLE plm_pastoral, plm_pastoral_editor`.

```sql
CREATE ROLE pastoral_<nome> LOGIN PASSWORD '<SENHA_INDIVIDUAL_DO_COFRE>' IN ROLE plm_pastoral, plm_pastoral_editor;
```

Saída de pessoa: remova a role (item de recuperação abaixo). O histórico da auditoria preserva o nome.

## 6. Rotação e recuperação (sem registrar valores)
- **Rotação do runtime:** `ALTER ROLE plm_runtime PASSWORD '<NOVA_SENHA_DO_COFRE>'`, atualizar o Hyperdrive, validar, descartar a senha antiga. Trimestral e após qualquer suspeita.
- **Operador saiu:** `REASSIGN OWNED`/`DROP OWNED BY pastoral_<nome>; DROP ROLE pastoral_<nome>;` (a auditoria guarda o nome em texto e permanece).
- **Perda de acesso à dona:** use o painel do Neon para redefinir a senha da role dona; não crie superuser.
- **Novas tabelas:** toda migration que cria tabela precisa conceder explicitamente os verbos mínimos a `plm_runtime` e criar a política RLS correspondente (o teste `tests/privileges.db.test.ts` falha se faltar).

## 7. Trilha de auditoria imutável e expurgo autorizado (0010, #37)
- `plm_runtime` e `plm_pastoral` não têm UPDATE, DELETE nem TRUNCATE em `audit_events`. A remoção só ocorre por `public.purge_audit_events(janela, lote, motivo)`, função SECURITY DEFINER cujo dono é `plm_audit_purger` (sem login, dono só da função, com acesso só a `audit_events`). Só `plm_runtime` executa (o cron de retenção do Worker).
- A função recusa janela mais recente que 365 dias (tolerância de 1 dia de relógio), lote fora de 1..5000 e motivo vazio, e grava `audit.purged` (ator = `session_user`, motivo, janela e quantidade; sem PII) quando apaga algo.
- **Validada em branch do Neon (PG18, `neondb_owner` não-superuser):** o teste achou dois defeitos que o Postgres local (superuser) escondia: a pertinência sem a opção SET na role nova (`must be able to SET ROLE`) e a falta de CREATE do novo dono no schema. Ambos corrigidos e cobertos por `tests/migrate-nonsuperuser.db.test.ts`. Mesmo assim, repita em um branch novo antes de produção.
- **Expurgo manual excepcional** (ex.: pedido de eliminação por ordem judicial): como a dona, `SELECT public.purge_audit_events('<janela>', 100, '<motivo com número do protocolo>')`; fica registrado em `audit.purged`. Para janelas que a função recusa, a decisão é de quem aprova a política de retenção, não de um `DELETE` direto.
- **Rollback:** cabeçalho de `drizzle/0010_audit_events_immutable.sql`.

## 8. RLS
`FORCE ROW LEVEL SECURITY` não foi ativado: com `plm_runtime` e `plm_pastoral` sem BYPASSRLS, a RLS já vale para eles (provado em `tests/privileges.db.test.ts`); `FORCE` só afetaria a dona, que executa as migrations. Reavaliar quando houver tabelas com isolamento por linha.
