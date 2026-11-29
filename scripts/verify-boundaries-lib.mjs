// scripts/verify-boundaries-lib.mjs — regras puras (sem I/O de entrada/saída do processo) da verificação de
// fronteiras da Clean Architecture (§2.1). Testadas em tests/verify-boundaries.test.ts; a CLI é scripts/verify-boundaries.mjs.
// A verificação resolve o caminho REAL de cada import: comparar o texto literal ("../infrastructure") deixava passar
// imports com profundidade diferente, como "../../infrastructure/db/schema.js".
import { readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** Extensões de código-fonte varridas em src/. Qualquer outra (json, md…) é ignorada. */
export const SCANNED_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];

/** Pacotes proibidos por camada (imports não relativos). */
export const FORBIDDEN_PACKAGES = {
  domains: [/^drizzle-orm/, /^postgres$/, /^hono/, /^resend$/, /^@neondatabase\//, /^cloudflare:/],
  application: [/^drizzle-orm/, /^postgres$/, /^hono/, /^resend$/, /^@neondatabase\//, /^cloudflare:/],
  presentation: [/^postgres$/, /^drizzle-orm/, /^@neondatabase\//],
  // schemas: apenas o Zod (clássico ou o subpacote oficial zod/mini).
  schemas: [/^(?!zod(\/mini)?$).+/],
};

/** Camadas de destino proibidas para imports relativos. */
export const FORBIDDEN_LAYERS = {
  domains: ["application", "infrastructure", "presentation", "root"],
  application: ["infrastructure", "presentation", "root"],
  schemas: ["domains", "application", "infrastructure", "presentation", "root"],
  infrastructure: ["presentation", "root"],
};

/** Subpastas de infraestrutura proibidas na apresentação (acesso a dados só via composição em src/index.ts). */
export const FORBIDDEN_INFRA_IN_PRESENTATION = ["db"];

// import … from "x" | export … from "x" | import "x" | import("x"). [^'"]*? atravessa quebras de linha (multilinha, CRLF).
const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

// require("x") e import x = require("x"). O lookbehind evita casar requireKeys(, obj.require( e afins.
const REQUIRE_CALL_RE = /(?<![\w$.])require\s*\(/;
const REQUIRE_SPECIFIER_RE = /(?<![\w$.])require\s*\(\s*["']([^"']+)["']\s*\)/g;

/** Camada de um arquivo em src/: "domains", "application", "infrastructure", "presentation", "schemas" ou "root". */
export function layerOf(srcDir, absPath) {
  const rel = relative(srcDir, absPath).split(sep);
  return rel.length > 1 ? rel[0] : "root";
}

/** Todos os especificadores importados por um arquivo (import estático, re-export, dinâmico e require com literal). */
export function findImportSpecifiers(content) {
  const found = [];
  for (const match of content.matchAll(IMPORT_RE)) {
    const specifier = match[1] ?? match[2] ?? match[3];
    if (specifier) found.push(specifier);
  }
  for (const match of content.matchAll(REQUIRE_SPECIFIER_RE)) found.push(match[1]);
  return found;
}

/**
 * Violações de um arquivo. `rule` é um identificador estável (testável); `message` é o texto da CLI.
 * Regras: process-env, esm-only, forbidden-package, forbidden-layer, forbidden-infra-in-presentation, escapes-src.
 */
export function checkSource({ srcDir, absPath, content }) {
  const layer = layerOf(srcDir, absPath);
  const violations = [];

  if (/\bprocess\.env\b/.test(content)) {
    violations.push({
      rule: "process-env",
      message: "No process.env in Worker runtime. Must receive env from fetch handler (§2.2).",
    });
  }

  // O Worker é ESM puro: require() só funcionaria por acidente (nodejs_compat) e escapa dos bundlers e das regras de camada.
  // ESLint/tsc também barram; aqui é defesa em profundidade, com mensagem própria.
  if (REQUIRE_CALL_RE.test(content)) {
    violations.push({ rule: "esm-only", message: "CommonJS require() is forbidden: the Worker is ESM-only; use import (§2.2)." });
  }

  for (const specifier of findImportSpecifiers(content)) {
    if (!specifier.startsWith(".")) {
      for (const pattern of FORBIDDEN_PACKAGES[layer] ?? []) {
        if (pattern.test(specifier)) {
          violations.push({
            rule: "forbidden-package",
            message: `Layer '${layer}' cannot import package '${specifier}' (§2.1)`,
          });
        }
      }
      continue;
    }

    const target = resolve(dirname(absPath), specifier);
    if (!target.startsWith(srcDir + sep)) {
      violations.push({ rule: "escapes-src", message: `Import escapes src/: '${specifier}'` });
      continue;
    }
    const targetLayer = layerOf(srcDir, target);

    if ((FORBIDDEN_LAYERS[layer] ?? []).includes(targetLayer)) {
      violations.push({
        rule: "forbidden-layer",
        message: `Layer '${layer}' cannot import from '${targetLayer}' ('${specifier}') (§2.1)`,
      });
    }

    if (layer === "presentation" && targetLayer === "infrastructure") {
      const sub = relative(join(srcDir, "infrastructure"), target).split(sep)[0];
      if (FORBIDDEN_INFRA_IN_PRESENTATION.includes(sub)) {
        violations.push({
          rule: "forbidden-infra-in-presentation",
          message: `Presentation layer cannot import infrastructure/${sub} directly ('${specifier}') (§2.1)`,
        });
      }
    }
  }

  return violations;
}

/** Arquivos de código-fonte (por extensão) sob `dir`, recursivamente, em ordem estável. */
export function listSourceFiles(dir) {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const fullPath = join(dir, name);
      if (statSync(fullPath).isDirectory()) return listSourceFiles(fullPath);
      return SCANNED_EXTENSIONS.some((ext) => name.endsWith(ext)) ? [fullPath] : [];
    });
}
