import type { BotProtectionPort, BotProtectionExpectations } from "../../application/ports/bot-protection.js";
import { fetchWithTimeout } from "../http/fetch.js";
import { log } from "../observability/logger.js";

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * `action` do widget por fluxo. O frontend envia o mesmo valor em `turnstile.render({ action })` e o
 * Siteverify o devolve na resposta: um token emitido para outro fluxo não é aceito neste.
 */
export const TURNSTILE_ACTIONS = {
  triage: "triage",
  contact: "contact",
  donation: "donation",
  newsletter: "newsletter",
} as const;

export type TurnstileAction = (typeof TURNSTILE_ACTIONS)[keyof typeof TURNSTILE_ACTIONS];

/** Campos que o Siteverify devolve e que esta verificação lê. Chegam como JSON não confiável: validados por `typeof`. */
interface SiteverifyBody {
  success?: unknown;
  hostname?: unknown;
  action?: unknown;
  "error-codes"?: unknown;
}

/**
 * Valida um token Cloudflare Turnstile na API siteverify (§7.3). Fail-closed: erro de rede, timeout,
 * resposta inesperada, `hostname` fora da allowlist e `action` divergente reprovam o token.
 * Não há atalho para tokens "dummy": em desenvolvimento use as chaves de teste oficiais da Cloudflare;
 * testes injetam o verificador.
 *
 * `expectations` é obrigatório na prática: sem ele a verificação recusa, para que nenhum chamador valide só o
 * `success` por esquecimento. `cdata` não é usado e, portanto, não é enviado nem conferido.
 */
export async function verifyTurnstileToken(
  token: string,
  secretKey: string,
  ip?: string,
  expectations?: BotProtectionExpectations
): Promise<boolean> {
  if (!secretKey || !token) return false;
  if (!expectations || expectations.hostnames.length === 0 || !expectations.action) {
    log("error", "turnstile.expectations_missing", {});
    return false;
  }

  const formData = new FormData();
  formData.append("secret", secretKey);
  formData.append("response", token);
  if (ip) formData.append("remoteip", ip);

  try {
    const res = await fetchWithTimeout(SITEVERIFY_URL, { method: "POST", body: formData, timeoutMs: 3_000 });
    if (!res.ok) {
      log("warn", "turnstile.siteverify_http_error", { status: res.status });
      return false;
    }
    const parsed: unknown = await res.json();
    if (typeof parsed !== "object" || parsed === null) {
      log("warn", "turnstile.siteverify_malformed", {});
      return false;
    }
    const data = parsed as SiteverifyBody;

    if (data.success !== true) {
      const codes = Array.isArray(data["error-codes"]) ? data["error-codes"] : [];
      log("info", "turnstile.rejected", { codes });
      return false;
    }

    // Os valores recebidos nunca vão ao log: só o motivo e a ação esperada.
    if (typeof data.hostname !== "string" || !expectations.hostnames.includes(data.hostname.toLowerCase())) {
      log("warn", "turnstile.hostname_mismatch", { expectedAction: expectations.action });
      return false;
    }

    if (data.action === undefined || data.action === null || data.action === "") {
      if (expectations.requireAction) {
        log("warn", "turnstile.action_missing", { expectedAction: expectations.action });
        return false;
      }
    } else if (data.action !== expectations.action) {
      log("warn", "turnstile.action_mismatch", { expectedAction: expectations.action });
      return false;
    }

    return true;
  } catch (err) {
    log("warn", "turnstile.siteverify_unreachable", { reason: err instanceof Error ? err.name : "unknown" });
    return false;
  }
}

/** Adaptador que implementa BotProtectionPort utilizando Cloudflare Turnstile. */
export function createTurnstileAdapter(): BotProtectionPort {
  return { verify: verifyTurnstileToken };
}
