import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { findUnpinnedActions, scanWorkflows } from "../scripts/verify-actions-pinned.mjs";

const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";

describe("findUnpinnedActions", () => {
  it("aceita SHA completo com versão comentada, ações locais e passos sem uses", () => {
    const wf = [
      "steps:",
      `  - uses: actions/checkout@${SHA} # v7.0.1`,
      `    uses: github/codeql-action/init@${SHA}   # v4.39.5`,
      "  - uses: ./.github/workflows/ci.yml",
      "  - run: echo uses: actions/checkout@v1",
    ].join("\n");
    expect(findUnpinnedActions(wf)).toEqual([]);
  });

  it.each([
    ["tag mutável", "uses: actions/checkout@v7"],
    ["branch", "uses: actions/checkout@main"],
    ["SHA curto", "uses: actions/checkout@3d3c42e"],
    ["sem versão", "uses: actions/checkout"],
    ["SHA em maiúsculas (não canônico)", `uses: actions/checkout@${SHA.toUpperCase()} # v7.0.1`],
    ["SHA com 41 caracteres", `uses: actions/checkout@${SHA}0 # v7.0.1`],
  ])("recusa %s", (_label, line) => {
    expect(findUnpinnedActions(`steps:\n  - ${line}`)).toHaveLength(1);
  });

  it("recusa SHA sem comentário de versão ou com comentário que não é versão", () => {
    expect(findUnpinnedActions(`  - uses: a/b@${SHA}`)).toHaveLength(1);
    expect(findUnpinnedActions(`  - uses: a/b@${SHA} # latest`)).toHaveLength(1);
    expect(findUnpinnedActions(`  - uses: a/b@${SHA} # v1.2.3`)).toEqual([]);
  });

  it("informa a linha correta (CRLF incluso)", () => {
    const problems = findUnpinnedActions(`a: 1\r\nsteps:\r\n  - uses: a/b@v1\r\n`);
    expect(problems).toEqual([{ line: 3, ref: "a/b@v1", problem: expect.stringContaining("SHA completo") }]);
  });
});

describe("workflows do repositório", () => {
  it("todas as Actions de terceiros de .github/workflows estão fixadas por SHA", () => {
    expect(scanWorkflows(join(import.meta.dirname, "..", ".github", "workflows"))).toEqual([]);
  });
});
