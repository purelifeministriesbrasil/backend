// Verificação do Turnstile (src/infrastructure/security/turnstile.ts): success, hostname, action e fail-closed.
// `fetch` é substituído: nenhuma chamada real à Cloudflare.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotProtectionExpectations } from "../src/application/ports/bot-protection.js";
import { TURNSTILE_ACTIONS, createTurnstileAdapter, verifyTurnstileToken } from "../src/infrastructure/security/turnstile.js";

const SECRET = "secret-de-teste";
const TOKEN = "token-turnstile-valido";
const SITE_HOST = "purelifeministriesbrasil.org";

const production: BotProtectionExpectations = { action: "contact", hostnames: [SITE_HOST], requireAction: true };
const development: BotProtectionExpectations = {
  action: "contact",
  hostnames: [SITE_HOST, "localhost", "127.0.0.1", "example.com"],
  requireAction: false,
};

function siteverify(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Instala um `fetch` falso e devolve o mock para inspecionar as chamadas. */
function stubFetch(impl: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const mock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => impl(String(url), init ?? {}));
  vi.stubGlobal("fetch", mock);
  return mock;
}

const verify = (expectations: BotProtectionExpectations | undefined = production, token = TOKEN, secret = SECRET, ip?: string) =>
  verifyTurnstileToken(token, secret, ip, expectations);

afterEach(() => vi.unstubAllGlobals());

describe("respostas válidas", () => {
  it("aceita success, hostname do site e action esperada", async () => {
    stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }));
    expect(await verify()).toBe(true);
  });

  it("compara o hostname sem diferenciar maiúsculas", async () => {
    stubFetch(() => siteverify({ success: true, hostname: "PureLifeMinistriesBrasil.ORG", action: "contact" }));
    expect(await verify()).toBe(true);
  });

  it("aceita um hostname extra da allowlist (ex.: www)", async () => {
    const expectations = { ...production, hostnames: [SITE_HOST, `www.${SITE_HOST}`] };
    stubFetch(() => siteverify({ success: true, hostname: `www.${SITE_HOST}`, action: "contact" }));
    expect(await verify(expectations)).toBe(true);
  });

  it.each(["localhost", "127.0.0.1", "example.com"])("fora de produção aceita o hostname de teste %s", async (hostname) => {
    stubFetch(() => siteverify({ success: true, hostname, action: "contact" }));
    expect(await verify(development)).toBe(true);
  });

  it("fora de produção tolera resposta sem action (chaves de teste)", async () => {
    stubFetch(() => siteverify({ success: true, hostname: "example.com" }));
    expect(await verify(development)).toBe(true);
  });

  it.each(Object.values(TURNSTILE_ACTIONS))("cada fluxo aceita a própria action: %s", async (action) => {
    stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action }));
    expect(await verify({ ...production, action })).toBe(true);
  });
});

describe("hostname", () => {
  it.each([
    ["inesperado", "evil.example.net"],
    ["subdomínio não listado", `app.${SITE_HOST}`],
    ["sufixo enganoso", `${SITE_HOST}.evil.com`],
    ["prefixo enganoso", `evil${SITE_HOST}`],
    ["com ponto final", `${SITE_HOST}.`],
    ["com porta", `${SITE_HOST}:443`],
    ["vazio", ""],
  ])("rejeita hostname %s", async (_name, hostname) => {
    stubFetch(() => siteverify({ success: true, hostname, action: "contact" }));
    expect(await verify()).toBe(false);
  });

  it.each([["ausente", undefined], ["nulo", null], ["número", 42], ["objeto", { a: 1 }], ["lista", [SITE_HOST]]])(
    "rejeita hostname %s (inclusive fora de produção)",
    async (_name, hostname) => {
      stubFetch(() => siteverify({ success: true, hostname, action: "contact" }));
      expect(await verify()).toBe(false);
      expect(await verify(development)).toBe(false);
    }
  );

  it("os hostnames de teste não valem em produção", async () => {
    for (const hostname of ["localhost", "127.0.0.1", "example.com"]) {
      stubFetch(() => siteverify({ success: true, hostname, action: "contact" }));
      expect(await verify()).toBe(false);
    }
  });
});

describe("action", () => {
  it("rejeita action divergente (token de outro fluxo)", async () => {
    stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action: "triage" }));
    expect(await verify()).toBe(false);
  });

  it("rejeita action divergente também fora de produção", async () => {
    stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action: "donation" }));
    expect(await verify(development)).toBe(false);
  });

  it.each([["ausente", undefined], ["nula", null], ["vazia", ""]])("em produção rejeita action %s", async (_name, action) => {
    stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action }));
    expect(await verify()).toBe(false);
  });

  it.each([["número", 1], ["objeto", { a: 1 }], ["lista", ["contact"]], ["booleano", true]])(
    "rejeita action não textual (%s), mesmo fora de produção",
    async (_name, action) => {
      stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action }));
      expect(await verify()).toBe(false);
      expect(await verify(development)).toBe(false);
    }
  );

  it("é sensível a maiúsculas e espaços", async () => {
    for (const action of ["Contact", "contact ", " contact"]) {
      stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action }));
      expect(await verify()).toBe(false);
    }
  });
});

describe("fail-closed", () => {
  it("success:false", async () => {
    stubFetch(() => siteverify({ success: false, "error-codes": ["invalid-input-response"] }));
    expect(await verify()).toBe(false);
  });

  it("token expirado ou reutilizado (timeout-or-duplicate)", async () => {
    stubFetch(() => siteverify({ success: false, "error-codes": ["timeout-or-duplicate"] }));
    expect(await verify()).toBe(false);
  });

  it.each([
    ["success ausente", { hostname: SITE_HOST, action: "contact" }],
    ["success textual", { success: "true", hostname: SITE_HOST, action: "contact" }],
    ["success numérico", { success: 1, hostname: SITE_HOST, action: "contact" }],
    ["corpo vazio", {}],
    ["corpo nulo", null],
    ["corpo lista", [true]],
    ["corpo texto", '"ok"'],
  ])("%s", async (_name, body) => {
    stubFetch(() => siteverify(body));
    expect(await verify()).toBe(false);
  });

  it.each([400, 403, 500, 503])("HTTP %i do Siteverify", async (status) => {
    stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }, status));
    expect(await verify()).toBe(false);
  });

  it("JSON inválido", async () => {
    stubFetch(() => siteverify("<html>bad gateway</html>"));
    expect(await verify()).toBe(false);
  });

  it("falha de rede", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    expect(await verify()).toBe(false);
  });

  it("timeout (AbortSignal)", async () => {
    stubFetch(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    expect(await verify()).toBe(false);
  });

  it("aplica um timeout de 3 s à chamada", async () => {
    const mock = stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }));
    await verify();
    const init = mock.mock.calls[0]?.[1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("token ou segredo vazios não chamam o Siteverify", async () => {
    const mock = stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }));
    expect(await verify(production, "")).toBe(false);
    expect(await verify(production, TOKEN, "")).toBe(false);
    expect(mock).not.toHaveBeenCalled();
  });

  it("sem expectations recusa sem chamar o Siteverify (ninguém valida só o success por esquecimento)", async () => {
    const mock = stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }));
    expect(await verifyTurnstileToken(TOKEN, SECRET, undefined, undefined)).toBe(false);
    expect(mock).not.toHaveBeenCalled();
  });

  it.each([
    ["sem hostnames", { ...production, hostnames: [] }],
    ["sem action", { ...production, action: "" }],
  ])("expectations incompletas (%s) recusam sem chamar o Siteverify", async (_name, expectations) => {
    const mock = stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }));
    expect(await verify(expectations)).toBe(false);
    expect(mock).not.toHaveBeenCalled();
  });
});

describe("requisição ao Siteverify", () => {
  it("envia segredo, token e IP do cliente por POST em form-data", async () => {
    const mock = stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }));
    await verify(production, TOKEN, SECRET, "203.0.113.7");

    const [url, init] = mock.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(init?.method).toBe("POST");
    const form = init?.body as FormData;
    expect(form.get("secret")).toBe(SECRET);
    expect(form.get("response")).toBe(TOKEN);
    expect(form.get("remoteip")).toBe("203.0.113.7");
    expect(form.has("cdata")).toBe(false);
  });

  it("não envia remoteip quando o IP é desconhecido", async () => {
    const mock = stubFetch(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }));
    await verify();
    const form = mock.mock.calls[0]?.[1]?.body as FormData;
    expect(form.has("remoteip")).toBe(false);
  });
});

describe("adaptador da porta", () => {
  it("expõe verify com as mesmas regras", async () => {
    stubFetch(() => siteverify({ success: true, hostname: "evil.example.net", action: "contact" }));
    expect(await createTurnstileAdapter().verify(TOKEN, SECRET, undefined, production)).toBe(false);
  });
});
