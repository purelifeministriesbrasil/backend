// Cada rota pública amarra o Turnstile à própria action e à allowlist de hostnames (P3-SEC-007).
import { describe, expect, it } from "vitest";
import type { BotProtectionExpectations } from "../src/application/ports/bot-protection.js";
import { createApp } from "../src/index.js";
import { jsonRequest, validContact, validEnv, validTriage } from "./helpers.js";

const idem = () => ({ "Idempotency-Key": crypto.randomUUID() });
const token = "t".repeat(24);

const routes: [string, string, unknown, string][] = [
  ["triagem", "/api/forms/triagem", validTriage, "triage"],
  ["contato", "/api/forms/contato", validContact, "contact"],
  ["newsletter", "/api/forms/newsletter", { email: "leitor@example.com", policyVersion: "2026-09-19", turnstileToken: token }, "newsletter"],
  ["doação PIX", "/api/donations/create-pix", { amountCents: 5000, frequency: "one_time", turnstileToken: token }, "donation"],
];

/** App cujo verificador registra o que a rota pediu e reprova o token (nenhum I/O de banco ou e-mail ocorre). */
function capturingApp() {
  const seen: BotProtectionExpectations[] = [];
  const app = createApp({
    verifyTurnstile: async (_token, _secret, _ip, expectations) => {
      if (expectations) seen.push(expectations);
      return false;
    },
  });
  return { app, seen };
}

describe("action e hostnames por rota", () => {
  it.each(routes)("%s exige a action %j do widget", async (_name, path, body, action) => {
    const { app, seen } = capturingApp();
    await app.fetch(jsonRequest(path, body, { ...idem(), Accept: "application/json" }), validEnv());
    expect(seen).toHaveLength(1);
    expect(seen[0]?.action).toBe(action);
  });

  it("as quatro rotas usam actions distintas", () => {
    expect(new Set(routes.map((r) => r[3])).size).toBe(routes.length);
  });

  it("em produção exige action e só o hostname do site (mais os extras configurados)", async () => {
    const { app, seen } = capturingApp();
    const env = validEnv({
      ENVIRONMENT: "production",
      TURNSTILE_SECRET_KEY: "0x4AAAAAAAsegredo-de-producao",
      TURNSTILE_ALLOWED_HOSTNAMES: "www.purelifeministriesbrasil.org",
    });
    await app.fetch(jsonRequest("/api/forms/contato", validContact, idem()), env);
    expect(seen[0]).toEqual({
      action: "contact",
      hostnames: ["purelifeministriesbrasil.org", "www.purelifeministriesbrasil.org"],
      requireAction: true,
    });
  });

  it("fora de produção tolera action ausente e aceita os hostnames de teste", async () => {
    const { app, seen } = capturingApp();
    await app.fetch(jsonRequest("/api/forms/contato", validContact, idem()), validEnv());
    expect(seen[0]?.requireAction).toBe(false);
    expect(seen[0]?.hostnames).toEqual(expect.arrayContaining(["purelifeministriesbrasil.org", "localhost", "127.0.0.1", "example.com"]));
  });

  it("TURNSTILE_ALLOWED_HOSTNAMES inválido falha fechado (503) sem consultar o Turnstile", async () => {
    const { app, seen } = capturingApp();
    const res = await app.fetch(
      jsonRequest("/api/forms/contato", validContact, idem()),
      validEnv({ TURNSTILE_ALLOWED_HOSTNAMES: "https://www.purelifeministriesbrasil.org/" })
    );
    expect(res.status).toBe(503);
    expect(seen).toHaveLength(0);
  });
});
