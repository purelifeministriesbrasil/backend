// scripts/verify-actions-pinned.mjs — toda Action de terceiros deve estar fixada por SHA completo de commit, com a
// versão legível em comentário (`uses: dono/repo@<40 hex> # vX.Y.Z`). Tags como `@v4` são mutáveis: quem controla o
// repositório da Action poderia trocar o código executado no CI (que tem acesso ao token de deploy).
// Referências locais (`./...`) são do próprio repositório e dispensadas. O Dependabot (ecosystem github-actions)
// mantém os SHAs atualizados. Esta verificação roda em `pnpm lint`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FULL_SHA = /^[0-9a-f]{40}$/;
const VERSION_COMMENT = /^v\d+(\.\d+){1,2}([-+.\w]*)?$/;

/**
 * @param {string} workflowText
 * @returns {{ line: number, ref: string, problem: string }[]}
 */
export function findUnpinnedActions(workflowText) {
  /** @type {{ line: number, ref: string, problem: string }[]} */
  const problems = [];
  workflowText.split(/\r?\n/).forEach((raw, index) => {
    const match = /^\s*(?:-\s*)?uses:\s*(\S+)\s*(?:#\s*(.*))?$/.exec(raw);
    if (!match) return;
    const ref = match[1] ?? "";
    const comment = (match[2] ?? "").trim();
    if (ref.startsWith("./")) return;
    const at = ref.lastIndexOf("@");
    const version = at === -1 ? "" : ref.slice(at + 1);
    if (!FULL_SHA.test(version)) {
      problems.push({ line: index + 1, ref, problem: "não está fixada por SHA completo de commit (40 hex)" });
    } else if (!VERSION_COMMENT.test(comment)) {
      problems.push({ line: index + 1, ref, problem: "falta o comentário com a versão legível (ex.: `# v4.2.1`)" });
    }
  });
  return problems;
}

/**
 * @param {string} workflowsDir
 * @returns {{ file: string, line: number, ref: string, problem: string }[]}
 */
export function scanWorkflows(workflowsDir) {
  if (!existsSync(workflowsDir)) return [];
  return readdirSync(workflowsDir)
    .filter((f) => /\.ya?ml$/.test(f))
    .flatMap((file) => findUnpinnedActions(readFileSync(join(workflowsDir, file), "utf8")).map((p) => ({ file, ...p })));
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");
  const problems = scanWorkflows(dir);
  if (problems.length > 0) {
    for (const p of problems) console.error(`[verify-actions-pinned] ${p.file}:${p.line} ${p.ref}: ${p.problem}`);
    process.exit(1);
  }
  console.log("[verify-actions-pinned] Todas as Actions de terceiros estão fixadas por SHA com versão comentada.");
}
