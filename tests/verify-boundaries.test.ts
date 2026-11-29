// Testes do verificador de fronteiras (scripts/verify-boundaries*.mjs): matriz de camadas, pacotes restritos,
// formas de import (multilinha, dinâmico, re-export, require), extensões, diretórios e mutantes representativos.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error módulos .mjs de scripts/ sem declarações de tipo
import { SCANNED_EXTENSIONS, checkSource, findImportSpecifiers, layerOf, listSourceFiles } from "../scripts/verify-boundaries-lib.mjs";

const run = promisify(execFile);

/** Oráculo independente da lib: se SCANNED_EXTENSIONS encolher, os testes de varredura falham. */
const EXPECTED_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const CLI = resolve("scripts/verify-boundaries.mjs");
const SRC = resolve(tmpdir(), "plm-virtual", "src"); // só para resolução de caminhos; nada é lido do disco

interface Violation {
  rule: string;
  message: string;
}

const at = (...parts: string[]): string => join(SRC, ...parts);
const check = (file: string, content: string): Violation[] => checkSource({ srcDir: SRC, absPath: file, content });
const rules = (file: string, content: string): string[] => check(file, content).map((v) => v.rule);

/** Especificador relativo (com "/" e prefixo "./") de `from` para `to`, sem depender da profundidade escrita à mão. */
function spec(from: string, to: string): string {
  const rel = relative(dirname(from), to).split(sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}
const importOf = (from: string, to: string): string => `import { x } from "${spec(from, to)}";\n`;

describe("findImportSpecifiers", () => {
  it.each([
    ["import com binding", `import { a } from "./a.js";`, ["./a.js"]],
    ["import type", `import type { A } from "../b.js";`, ["../b.js"]],
    ["import namespace e default", `import * as ns from "pkg";\nimport def from "pkg2";`, ["pkg", "pkg2"]],
    ["export * from", `export * from "../c.js";`, ["../c.js"]],
    ["export { } from", `export { a, b } from "../d.js";`, ["../d.js"]],
    ["side-effect import", `import "./polyfill.js";`, ["./polyfill.js"]],
    ["import dinâmico", `const m = await import("../e.js");`, ["../e.js"]],
    ["import dinâmico com espaços", `await import(  '../e.js'  );`, ["../e.js"]],
    ["multilinha", `import {\n  a,\n  b,\n} from\n  "../multi.js";`, ["../multi.js"]],
    ["multilinha com CRLF", `import {\r\n  a,\r\n  b,\r\n} from "../crlf.js";\r\nexport {\r\n  c } from "../crlf2.js";`, ["../crlf.js", "../crlf2.js"]],
    ["require com literal", `const x = require("pkg");`, ["pkg"]],
    ["import = require", `import fs = require("node:fs");`, ["node:fs"]],
  ])("%s", (_name, source, expected) => {
    expect(findImportSpecifiers(source as string)).toEqual(expect.arrayContaining(expected as string[]));
    expect(findImportSpecifiers(source as string)).toHaveLength((expected as string[]).length);
  });

  it("não confunde texto comum com import", () => {
    expect(findImportSpecifiers(`const important = 1;\nconst s = "from './fake.js'";\nrequireKeys(env, "x", []);\nobj.require("y");`)).toEqual([]);
  });
});

describe("layerOf", () => {
  it("identifica a camada pela primeira pasta sob src/ e 'root' para arquivos soltos", () => {
    expect(layerOf(SRC, at("domains", "donations", "state-machine.ts"))).toBe("domains");
    expect(layerOf(SRC, at("infrastructure", "db", "db.ts"))).toBe("infrastructure");
    expect(layerOf(SRC, at("index.ts"))).toBe("root");
  });
});

describe("matriz de camadas (imports relativos, qualquer profundidade)", () => {
  const files = {
    domains: at("domains", "donations", "x.ts"),
    application: at("application", "usecases", "x.ts"),
    infrastructure: at("infrastructure", "security", "x.ts"),
    presentation: at("presentation", "forms", "x.ts"),
    schemas: at("schemas", "contact", "x.ts"),
    root: at("index.ts"),
  } as const;
  const targets = {
    domains: at("domains", "donations", "state-machine.ts"),
    application: at("application", "ports", "result.ts"),
    infrastructure: at("infrastructure", "config", "env.ts"),
    infrastructureDb: at("infrastructure", "db", "schema.ts"),
    presentation: at("presentation", "http.ts"),
    schemas: at("schemas", "index.ts"),
    root: at("index.ts"),
  } as const;

  // [de, para, deve violar]
  const matrix: [keyof typeof files, keyof typeof targets, boolean][] = [
    ["domains", "domains", false],
    ["domains", "application", true],
    ["domains", "infrastructure", true],
    ["domains", "presentation", true],
    ["domains", "root", true],
    ["application", "domains", false],
    ["application", "application", false],
    ["application", "infrastructure", true],
    ["application", "presentation", true],
    ["application", "root", true],
    ["infrastructure", "domains", false],
    ["infrastructure", "application", false],
    ["infrastructure", "infrastructure", false],
    ["infrastructure", "presentation", true],
    ["infrastructure", "root", true],
    ["presentation", "domains", false],
    ["presentation", "application", false],
    ["presentation", "infrastructure", false],
    ["presentation", "infrastructureDb", true],
    ["presentation", "schemas", false],
    ["schemas", "domains", true],
    ["schemas", "application", true],
    ["schemas", "infrastructure", true],
    ["schemas", "presentation", true],
    ["schemas", "root", true],
    ["schemas", "schemas", false],
    ["root", "domains", false],
    ["root", "application", false],
    ["root", "infrastructure", false],
    ["root", "infrastructureDb", false],
    ["root", "presentation", false],
  ];

  it.each(matrix)("%s → %s: %s", (from, to, violates) => {
    const result = check(files[from], importOf(files[from], targets[to]));
    if (violates) {
      expect(result.length).toBeGreaterThan(0);
      expect(result.every((v) => ["forbidden-layer", "forbidden-infra-in-presentation"].includes(v.rule))).toBe(true);
    } else {
      expect(result).toEqual([]);
    }
  });

  it("presentation → infrastructure/db viola especificamente a regra de acesso a dados", () => {
    expect(rules(files.presentation, importOf(files.presentation, targets.infrastructureDb))).toEqual([
      "forbidden-infra-in-presentation",
    ]);
  });

  it("detecta o import com profundidade diferente que a versão textual antiga deixava passar", () => {
    const deep = at("domains", "a", "b", "c", "deep.ts");
    expect(rules(deep, `import { s } from "../../../../infrastructure/db/schema.js";`)).toEqual(["forbidden-layer"]);
  });

  it("imports que saem de src/ são violação", () => {
    expect(rules(files.application, `import { s } from "../../../outside.js";`)).toEqual(["escapes-src"]);
    expect(rules(files.application, `import { s } from "../../../../package.json";`)).toEqual(["escapes-src"]);
  });
});

describe("pacotes restritos por camada", () => {
  const domain = at("domains", "x.ts");
  const app = at("application", "x.ts");
  const pres = at("presentation", "x.ts");
  const schemas = at("schemas", "x", "schema.ts");
  const infra = at("infrastructure", "x.ts");

  it.each(["drizzle-orm", "drizzle-orm/pg-core", "postgres", "hono", "hono/cors", "resend", "@neondatabase/serverless", "cloudflare:sockets"])(
    "domains e application não podem importar %s",
    (pkg) => {
      expect(rules(domain, `import x from "${pkg}";`)).toEqual(["forbidden-package"]);
      expect(rules(app, `import x from "${pkg}";`)).toEqual(["forbidden-package"]);
    }
  );

  it.each(["postgres", "drizzle-orm", "drizzle-orm/pg-core", "@neondatabase/serverless"])("presentation não pode importar %s", (pkg) => {
    expect(rules(pres, `import x from "${pkg}";`)).toEqual(["forbidden-package"]);
  });

  it("presentation pode usar hono, e infrastructure pode usar tudo", () => {
    expect(rules(pres, `import { Hono } from "hono";`)).toEqual([]);
    for (const pkg of ["drizzle-orm", "postgres", "hono", "resend", "cloudflare:sockets"]) {
      expect(rules(infra, `import x from "${pkg}";`)).toEqual([]);
    }
  });

  it.each(["zod", "zod/mini"])("schemas aceita %s", (pkg) => {
    expect(rules(schemas, `import { z } from "${pkg}";`)).toEqual([]);
  });

  it.each(["zod/v4", "zod-extra", "lodash", "hono", "node:crypto", "zodiac"])("schemas rejeita %s", (pkg) => {
    expect(rules(schemas, `import x from "${pkg}";`)).toEqual(["forbidden-package"]);
  });

  it("domains aceita pacotes não listados (a regra é por lista de proibidos)", () => {
    expect(rules(domain, `import x from "node:crypto";`)).toEqual([]);
  });

  it("a regra de prefixo /^hono/ também barra pacotes que começam com 'hono' (comportamento documentado)", () => {
    expect(rules(domain, `import x from "hono-extra";`)).toEqual(["forbidden-package"]);
  });
});

describe("process.env e CommonJS", () => {
  const file = at("application", "x.ts");

  it("process.env é proibido em qualquer camada", () => {
    expect(rules(file, `const k = process.env.SECRET;`)).toEqual(["process-env"]);
    expect(rules(at("index.ts"), `const k = process.env["SECRET"];`)).toEqual(["process-env"]);
    expect(rules(at("infrastructure", "y.ts"), `const k = process.env.X;`)).toEqual(["process-env"]);
  });

  it("require() é tratado explicitamente como violação esm-only (além de ESLint/tsc)", () => {
    expect(rules(file, `const fs = require("node:fs");`)).toEqual(["esm-only"]);
    expect(rules(file, `const m = require(name);`)).toEqual(["esm-only"]);
    expect(rules(file, `import fs = require("node:fs");`)).toEqual(["esm-only"]);
    expect(rules(at("index.ts"), `const fs = require("node:fs");`)).toEqual(["esm-only"]);
  });

  it("require() de camada proibida gera também a violação de camada", () => {
    const result = rules(at("domains", "x.ts"), `const db = require("../infrastructure/db/schema.js");`);
    expect(result).toContain("esm-only");
    expect(result).toContain("forbidden-layer");
  });

  it("identificadores que apenas contêm 'require' não são falso positivo", () => {
    expect(rules(file, `requireKeys(env, "x", []);\nconst sslmode = "require";\nobj.require("y");\nfunction myrequire() {}`)).toEqual([]);
  });
});

describe("mutantes representativos são mortos pela regra correta", () => {
  const mutants: [string, string, string, string][] = [
    ["domains importa infraestrutura", at("domains", "m.ts"), `import { db } from "../infrastructure/db/db.js";`, "forbidden-layer"],
    ["domains importa infraestrutura (multilinha)", at("domains", "m.ts"), `import {\n  db,\n  schema,\n} from\n  "../infrastructure/db/db.js";`, "forbidden-layer"],
    ["application importa infraestrutura via re-export", at("application", "m.ts"), `export * from "../infrastructure/db/db.js";`, "forbidden-layer"],
    ["application importa presentation", at("application", "m.ts"), `import { json } from "../presentation/http.js";`, "forbidden-layer"],
    ["application importa o composition root", at("application", "m.ts"), `import { app } from "../index.js";`, "forbidden-layer"],
    ["application usa import() dinâmico de pacote proibido", at("application", "m.ts"), `const { drizzle } = await import("drizzle-orm");`, "forbidden-package"],
    ["application importa hono por subcaminho", at("application", "m.ts"), `import { cors } from "hono/cors";`, "forbidden-package"],
    ["domains usa require()", at("domains", "m.ts"), `const x = require("./other.js");`, "esm-only"],
    ["domains lê process.env", at("domains", "m.ts"), `export const k = process.env.KEY;`, "process-env"],
    ["presentation acessa o banco direto", at("presentation", "m.ts"), `import { db } from "../infrastructure/db/db.js";`, "forbidden-infra-in-presentation"],
    ["presentation importa postgres", at("presentation", "m.ts"), `import postgres from "postgres";`, "forbidden-package"],
    ["infrastructure importa presentation", at("infrastructure", "m.ts"), `import { json } from "../presentation/http.js";`, "forbidden-layer"],
    ["schemas importa outra camada", at("schemas", "m.ts"), `import { x } from "../domains/donations/state-machine.js";`, "forbidden-layer"],
    ["schemas importa pacote que não é Zod", at("schemas", "m", "schema.ts"), `import dayjs from "dayjs";`, "forbidden-package"],
    ["arquivo .mts em domains importa infraestrutura", at("domains", "m.mts"), `import { db } from "../infrastructure/db/db.js";`, "forbidden-layer"],
  ];

  it.each(mutants)("%s", (_name, file, content, expectedRule) => {
    expect(rules(file, content)).toContain(expectedRule);
  });

  it("o mesmo código sem a mutação passa", () => {
    expect(rules(at("domains", "ok.ts"), `import { y } from "./sibling.js";\nexport const z = 1;`)).toEqual([]);
    expect(rules(at("application", "ok.ts"), `import { y } from "../domains/donations/state-machine.js";`)).toEqual([]);
  });
});

describe("listSourceFiles e CLI sobre uma árvore real em disco", () => {
  let tmp: string;

  const write = (rel: string, content: string) => {
    const full = join(tmp, "src", rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  const runCli = async (cwd: string) => {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI], { cwd });
      return { code: 0, out: stdout + stderr };
    } catch (err) {
      const e = err as { code: number; stdout: string; stderr: string };
      return { code: e.code, out: e.stdout + e.stderr };
    }
  };

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "plm-boundaries-"));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("a lista de extensões varridas é exatamente a esperada", () => {
    expect([...SCANNED_EXTENSIONS].sort()).toEqual([...EXPECTED_EXTENSIONS].sort());
  });

  it("varre todas as extensões de código e ignora as demais, em subpastas aninhadas", () => {
    const names = EXPECTED_EXTENSIONS.map((ext: string) => `deep/a/b/file${ext}`);
    for (const rel of names) write(join("domains", rel), "export const a = 1;\n");
    write("domains/readme.md", "# x");
    write("domains/data.json", "{}");
    write("domains/script.sh", "echo");

    const listed = listSourceFiles(join(tmp, "src")).map((f: string) => relative(join(tmp, "src", "domains"), f).split(sep).join("/"));
    expect(listed.sort()).toEqual([...names].sort());
    rmSync(join(tmp, "src"), { recursive: true, force: true });
  });

  it("uma árvore limpa passa (exit 0) e ignora arquivos que não são código", async () => {
    write("domains/ok.ts", "export const a = 1;\n");
    write("application/ok.ts", `import { a } from "../domains/ok.js";\nexport const b = a;\n`);
    write("infrastructure/ok.ts", `import { b } from "../application/ok.js";\nexport const c = b;\n`);
    write("presentation/ok.ts", `import { c } from "../infrastructure/ok.js";\nexport const d = c;\n`);
    write("schemas/ok.ts", `import { z } from "zod";\nexport const s = z;\n`);
    write("domains/notes.md", `import x from "../infrastructure/db.js"`);
    write("domains/data.json", `{"from": "../infrastructure"}`);

    const { code, out } = await runCli(tmp);
    expect(code).toBe(0);
    expect(out).toContain("✅");
    rmSync(join(tmp, "src"), { recursive: true, force: true });
  });

  it("exit 1 e lista violações em todas as camadas e extensões, inclusive aninhadas", async () => {
    write("infrastructure/db/db.ts", "export const db = 1;\n");
    for (const ext of EXPECTED_EXTENSIONS) {
      write(`domains/nested/deep/bad${ext}`, `import { db } from "../../../infrastructure/db/db.js";\n`);
    }
    write("application/bad.ts", `import {\n  a,\n} from "drizzle-orm";\n`);
    write("presentation/bad.ts", `import { db } from "../infrastructure/db/db.js";\n`);
    write("schemas/bad.ts", `import x from "hono";\n`);
    write("application/cjs.ts", `const fs = require("node:fs");\n`);
    write("application/env.ts", `export const k = process.env.K;\n`);

    const { code, out } = await runCli(tmp);
    expect(code).toBe(1);
    for (const ext of EXPECTED_EXTENSIONS) expect(out).toContain(`src/domains/nested/deep/bad${ext}`);
    expect(out).toContain("src/application/bad.ts");
    expect(out).toContain("Presentation layer cannot import infrastructure/db");
    expect(out).toContain("Layer 'schemas' cannot import package 'hono'");
    expect(out).toContain("CommonJS require() is forbidden");
    expect(out).toContain("No process.env");
    rmSync(join(tmp, "src"), { recursive: true, force: true });
  });
});

describe("sanidade: o src/ real do repositório respeita as fronteiras", () => {
  it("a CLI passa sobre o repositório", async () => {
    const { stdout } = await run(process.execPath, [CLI], { cwd: resolve(".") });
    expect(stdout).toContain("✅");
  });
});
