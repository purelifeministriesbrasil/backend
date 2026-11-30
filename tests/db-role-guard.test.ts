import { describe, expect, it } from "vitest";
import { assessConnectionRole, ROLE_PROBE_SQL, type RoleProfile } from "../scripts/db-role-guard.mjs";

const profile = (over: Partial<RoleProfile> = {}): RoleProfile => ({
  rolsuper: false,
  rolbypassrls: false,
  canCreate: false,
  isRuntime: false,
  isPastoral: false,
  isEditor: false,
  ...over,
});

describe("assessConnectionRole: migrations", () => {
  it("aceita a role dona/de DDL", () => {
    expect(assessConnectionRole(profile({ canCreate: true }), "migrate")).toEqual([]);
    expect(assessConnectionRole(profile({ canCreate: true, rolsuper: true, rolbypassrls: true }), "migrate")).toEqual([]);
  });

  it("recusa a credencial do Worker, a da caixa pastoral e qualquer role sem DDL", () => {
    expect(assessConnectionRole(profile({ canCreate: true, isRuntime: true }), "migrate")).toHaveLength(1);
    expect(assessConnectionRole(profile({ canCreate: true, isPastoral: true }), "migrate")).toHaveLength(1);
    expect(assessConnectionRole(profile(), "migrate")).toHaveLength(1);
  });

  it("fail-closed: sem perfil, recusa", () => {
    expect(assessConnectionRole(undefined, "migrate")).toHaveLength(1);
    expect(assessConnectionRole(undefined, "pastoral")).toHaveLength(1);
  });
});

describe("assessConnectionRole: caixa pastoral", () => {
  it("aceita só o operador membro de plm_pastoral sem poderes administrativos", () => {
    expect(assessConnectionRole(profile({ isPastoral: true }), "pastoral")).toEqual([]);
  });

  it.each([
    ["superuser", { isPastoral: true, rolsuper: true }],
    ["BYPASSRLS", { isPastoral: true, rolbypassrls: true }],
    ["DDL (dona)", { isPastoral: true, canCreate: true }],
    ["runtime", { isPastoral: true, isRuntime: true }],
    ["não ser membro de plm_pastoral", {}],
  ] as const)("recusa por %s", (_label, over) => {
    expect(assessConnectionRole(profile(over), "pastoral").length).toBeGreaterThan(0);
  });

  it("alterar status exige também a função de edição (plm_pastoral_editor)", () => {
    expect(assessConnectionRole(profile({ isPastoral: true }), "pastoral-editor")).toHaveLength(1);
    expect(assessConnectionRole(profile({ isPastoral: true, isEditor: true }), "pastoral-editor")).toEqual([]);
    expect(assessConnectionRole(profile({ isEditor: true }), "pastoral-editor").length).toBeGreaterThan(0);
  });

  it("acumula todos os motivos para a mensagem de erro", () => {
    const problems = assessConnectionRole(profile({ rolsuper: true, rolbypassrls: true, canCreate: true, isRuntime: true }), "pastoral");
    expect(problems.length).toBe(5);
  });
});

describe("ROLE_PROBE_SQL", () => {
  it("consulta apenas atributos da role atual (sem segredos)", () => {
    expect(ROLE_PROBE_SQL).toContain("current_user");
    expect(ROLE_PROBE_SQL).not.toMatch(/password|rolpassword|pg_authid/i);
  });
});
