# `tests/` — suíte Vitest

```bash
pnpm test      # tudo (os testes com banco real são pulados sem TEST_DATABASE_URL)
pnpm verify    # lint + fronteiras + typecheck + testes
```

Os testes são tipados (`tsconfig.test.json`, executado por `pnpm typecheck`) e passam pelo ESLint. Com
`noUncheckedIndexedAccess`, use `at(lista, i)` e `one(linhas)` de `helpers.ts` em vez de `lista[i]`/`[{ x }]`: eles falham
com mensagem clara se o elemento faltar. Não use `any`, `as unknown as` novos nem `@ts-expect-error` para silenciar o compilador.

| Arquivo | Cobre |
|---|---|
| `triage.test.ts` | `POST /api/forms/triagem` ponta a ponta, com unidade de trabalho e cifra reais |
| `contact.test.ts` | `POST /api/forms/contato` |
| `newsletter.test.ts` | Inscrição, confirmação dupla, Turnstile obrigatório (fail-closed), fallback sem JavaScript e teto global |
| `newsletter-quota.db.test.ts` | Teto global de envios atômico entre conexões concorrentes e janela móvel de 24 h (PostgreSQL real) |
| `schema-drift.db.test.ts` | Introspecção do banco migrado × `schema.ts` (tabelas, colunas, RLS, índices parciais, CHECK, UNIQUE, FK, PK) |
| `turnstile.test.ts` | Siteverify: `success`, `hostname` (allowlist exata), `action` por fluxo e todos os caminhos fail-closed (timeout, HTTP, JSON, tipos) |
| `turnstile-routing.test.ts` | Cada rota pública exige a própria `action` e a allowlist de hostnames; configuração inválida → 503 |
| `turnstile-composition.test.ts` | `createApp()` com o verificador REAL do Turnstile (só o `fetch` é falso): recusa 403 em hostname/action/HTTP/rede e passa só com resposta válida |
| `scheduled.test.ts` | `scheduled` do Worker sem banco: sem DATABASE_URL, sem e-mail, banco inacessível, alerta técnico sem PII e tarefa que nunca rejeita |
| `scheduled.db.test.ts` | `scheduled` com Postgres real: expurgo completo, falha parcial real (tabela renomeada), alerta único, supressão e conexão fechada |
| `verify-boundaries.test.ts` | Verificador de fronteiras: matriz de camadas, pacotes restritos, import multilinha/dinâmico/re-export, `require()`, extensões, diretórios aninhados e mutantes |
| `create-pix.test.ts` | `POST /api/donations/create-pix` com portas simuladas: lease em memória, espera/409 `charge_in_progress`, fencing e retomada após lease expirado |
| `pastoral-identity.db.test.ts` | Identidade pastoral: ator = role de login, sem personificação por variável/SQL; autorização por função; fail-closed na auditoria |
| `audit-immutable.db.test.ts` | `audit_events` imutável para roles comuns; expurgo autorizado pela função, com piso de retenção e registro do expurgo |
| `privileges.db.test.ts` | Menor privilégio contra Postgres real: o runtime executa os fluxos legítimos, falha em DDL/TRUNCATE; pastoral não herda o runtime; migrations recusam credencial errada |
| `db-role-guard.test.ts` | Regras puras que recusam a credencial inadequada para migrations e caixa pastoral |
| `create-pix-gateway.db.test.ts` | Criação de cobrança contra Postgres real com um provedor que reconcilia por `externalReference`: nada `idle in transaction` durante a chamada, corrida de 5 requisições = 1 cobrança, falhas entre reserva/chamada/persistência e retomada |
| `webhook.test.ts` | Webhooks de pagamento e *lease* de idempotência (ADR-005) |
| `gateways.test.ts` | Clientes Asaas e Mercado Pago |
| `state-machine.test.ts` | Transições da cobrança (uma doação confirmada nunca regride) |
| `uow.test.ts` | Atomicidade da unidade de trabalho da triagem |
| `crypto.test.ts` | AES-256-GCM com AAD e chaveiro por versão |
| `canary.test.ts` | Sentinela `__CANARY_SENSITIVE__`: dado sensível nunca aparece em logs nem em colunas em claro |
| `scrubber.test.ts` | Remoção de dados pessoais dos logs |
| `request-guards.test.ts` | Limites de tamanho e tipo de conteúdo |
| `router.test.ts` | Rotas Hono, CORS e headers de segurança |
| `config.test.ts` | Configuração fail-closed (`503` sem segredos válidos) |
| `deferred-notification.test.ts` | Aviso à equipe enviado depois da resposta ao usuário |
| `purge.test.ts` | Expurgo LGPD de triagens e contatos |
| `integration.db.test.ts` | Integração com Postgres real (só com `TEST_DATABASE_URL`) |
| `helpers.ts` | Fábricas de requisição, ambiente e portas falsas |

## Testes com banco real

Use um Postgres **descartável**: o teste executa `TRUNCATE` nas tabelas. Nunca aponte para produção.

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres pnpm db:migrate
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres pnpm test
```

Fluxo novo que manipula dados sensíveis precisa de um caso no `canary.test.ts`.
