// CLI da verificação das fronteiras da Clean Architecture (§2.1). As regras vivem em verify-boundaries-lib.mjs
// (testadas em tests/verify-boundaries.test.ts). Resolve o caminho REAL de cada import em src/.
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { checkSource, listSourceFiles } from "./verify-boundaries-lib.mjs";

const rootDir = process.cwd();
const srcDir = join(rootDir, "src");

const files = listSourceFiles(srcDir);
console.log(`[verify-boundaries] Checking ${files.length} TypeScript files for Clean Architecture boundaries...`);

const violations = [];
for (const file of files) {
  const relPath = relative(rootDir, file).replace(/\\/g, "/");
  const content = readFileSync(file, "utf-8");
  for (const v of checkSource({ srcDir, absPath: file, content })) {
    violations.push({ file: relPath, rule: v.message });
  }
}

if (violations.length > 0) {
  console.error(`\n[verify-boundaries] ❌ Found ${violations.length} boundary violation(s):`);
  for (const v of violations) console.error(` - [${v.file}] ${v.rule}`);
  process.exit(1);
}

console.log(`[verify-boundaries] ✅ All ${files.length} files strictly follow Clean Architecture boundaries (§2.1 & §2.2).`);
