# `scripts/` — ferramentas de operação

Scripts Node executados fora do Worker. Os que acessam o banco leem as variáveis de `backend/.env`
(modelo em `.env.example`), passadas com `node --env-file=.env`.

| Script | Uso | O que faz |
|---|---|---|
| `migrate.mjs` | `pnpm db:migrate` / `pnpm db:migrate:dry-run` | Aplica `drizzle/*.sql` em ordem, registra nome e SHA-256 em `schema_migrations` e recusa migrations aplicadas que foram editadas |
| `pastoral-inbox.mjs` | `node --env-file=.env scripts/pastoral-inbox.mjs list` | Caixa pastoral: lista, mostra (`show <código> --reason "…"`) e muda o status (`set-status <código> in_review\|contacted\|closed`) de triagens e contatos, decifrando localmente e registrando cada leitura em `audit_events` |
| `verify-boundaries.mjs` | `pnpm lint` | CLI: resolve cada import de `src/` e falha se uma camada depender de outra proibida |
| `verify-boundaries-lib.mjs` | `verify-boundaries.mjs`, `tests/verify-boundaries.test.ts` | Regras puras: camadas e pacotes proibidos, `process.env`, `require()` (o Worker é ESM-only; o ESLint e o `tsc` também barram) e extensões varridas (`.ts .tsx .mts .cts .js .mjs .cjs`) |

## Tipos e lint

Os `.mjs` são verificados por `tsc --checkJs` (`tsconfig.scripts.json`, só tipos do Node) e pelo ESLint. Anote parâmetros e
retornos com JSDoc (`@param`, `@returns`, `@typedef`); sem `any` nem `@ts-ignore`.

## Cuidados

- `migrate.mjs` deve usar a conexão **direta** do Neon (sem `-pooler`).
- `migrate.mjs` e `pastoral-inbox.mjs` verificam a role da conexão (`db-role-guard.mjs`): migrations exigem DDL e recusam a credencial do Worker; a caixa pastoral exige `PASTORAL_DATABASE_URL` com role de operador. Detalhes em `docs/runbooks/db-roles.md`.
- `pastoral-inbox.mjs` exibe dados sensíveis: use só em computador confiável, informe sempre um motivo real e
  não copie o conteúdo para outros sistemas.
- `verify-actions-pinned.mjs` (parte do `pnpm lint`): toda Action de terceiros em `.github/workflows` precisa estar fixada por SHA completo com a versão em comentário (`uses: dono/repo@<sha> # vX.Y.Z`). O Dependabot (`github-actions`) atualiza os SHAs.
