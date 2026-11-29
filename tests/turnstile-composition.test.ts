// Composição real: `createApp()` SEM verificador injetado usa o `verifyTurnstileToken` de produção. Só o `fetch` é
// substituído (Siteverify). Mata mutantes que a suíte de rotas, que injeta o verificador, deixava vivos: pular a
// verificação, trocar o padrão por `async () => true` ou perder a amarração de action/hostname na composição.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/index.js";
import { jsonRequest, validContact, validEnv, validTriage } from "./helpers.js";

const SITE_HOST = "purelifeministriesbrasil.org";
const IP = "203.0.113.9";

function siteverify(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Instala um `fetch` falso. O banco do env aponta para 127.0.0.1:1: qualquer acesso a ele falha de forma explícita. */
function stubSiteverify(response: () => Response) {
  const mock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response());
  vi.stubGlobal("fetch", mock);
  return mock;
}

function contactRequest(headers: Record<string, string> = {}) {
  return jsonRequest("/api/forms/contato", validContact, {
    "Idempotency-Key": crypto.randomUUID(),
    "CF-Connecting-IP": IP,
    ...headers,
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("createApp com o verificador real do Turnstile", () => {
  const app = createApp();
  const env = validEnv();

  it.each([
    ["success:false", { success: false, "error-codes": ["invalid-input-response"] }],
    ["hostname de outro site", { success: true, hostname: "evil.example.net", action: "contact" }],
    ["action de outro fluxo", { success: true, hostname: SITE_HOST, action: "triage" }],
    ["hostname ausente", { success: true, action: "contact" }],
    ["corpo vazio", {}],
  ])("recusa com 403 quando o Siteverify devolve %s, sem tocar no banco", async (_name, body) => {
    stubSiteverify(() => siteverify(body));
    const res = await app.fetch(contactRequest(), env);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("turnstile_failed");
  });

  it.each([500, 503])("recusa com 403 quando o Siteverify responde HTTP %i", async (status) => {
    stubSiteverify(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }, status));
    expect((await app.fetch(contactRequest(), env)).status).toBe(403);
  });

  it("recusa com 403 quando o Siteverify está indisponível", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      })
    );
    expect((await app.fetch(contactRequest(), env)).status).toBe(403);
  });

  it("uma resposta válida para 'triage' não vale para o contato (amarração de action ponta a ponta)", async () => {
    stubSiteverify(() => siteverify({ success: true, hostname: SITE_HOST, action: "triage" }));
    expect((await app.fetch(contactRequest(), env)).status).toBe(403);
  });

  it("com resposta válida passa da verificação e só então falha no banco inacessível (não é 403)", async () => {
    const mock = stubSiteverify(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }));
    const res = await app.fetch(contactRequest(), env);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(res.status).not.toBe(403);
    expect(res.status).toBe(500);
  });

  it("a mesma resposta válida para 'triage' é aceita na triagem (cada rota tem a sua action)", async () => {
    const mock = stubSiteverify(() => siteverify({ success: true, hostname: SITE_HOST, action: "triage" }));
    const res = await app.fetch(
      jsonRequest("/api/forms/triagem", validTriage, { "Idempotency-Key": crypto.randomUUID(), "CF-Connecting-IP": IP }),
      env
    );
    expect(mock).toHaveBeenCalledTimes(1);
    expect(res.status).not.toBe(403);
  });

  it("envia ao Siteverify o segredo do ambiente, o token do cliente e o IP de CF-Connecting-IP", async () => {
    const mock = stubSiteverify(() => siteverify({ success: false }));
    await app.fetch(contactRequest(), env);

    const [url, init] = mock.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const form = init?.body as FormData;
    expect(form.get("secret")).toBe(env.TURNSTILE_SECRET_KEY);
    expect(form.get("response")).toBe(validContact.turnstileToken);
    expect(form.get("remoteip")).toBe(IP);
  });

  it("sem segredo configurado falha fechado (503) e não consulta o Siteverify", async () => {
    const mock = stubSiteverify(() => siteverify({ success: true, hostname: SITE_HOST, action: "contact" }));
    const res = await app.fetch(contactRequest(), validEnv({ TURNSTILE_SECRET_KEY: undefined }));
    expect(res.status).toBe(503);
    expect(mock).not.toHaveBeenCalled();
  });

  it("em produção os hostnames de teste não valem: example.com é recusado", async () => {
    stubSiteverify(() => siteverify({ success: true, hostname: "example.com", action: "contact" }));
    const production = validEnv({ ENVIRONMENT: "production", TURNSTILE_SECRET_KEY: "0x4AAAAAAAsegredo-de-producao" });
    expect((await app.fetch(contactRequest(), production)).status).toBe(403);
  });
});
