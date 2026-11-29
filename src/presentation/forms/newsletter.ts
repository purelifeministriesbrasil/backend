
import { newsletterSchema, newsletterTokenSchema } from "../../schemas/index.js";
import {
  assertBodySize,
  guardRequest,
  parseFormBody,
} from "../../infrastructure/security/request-guards.js";
import {
  confirmNewsletter,
  subscribeNewsletter,
  unsubscribeNewsletter,
  type SubscribeNewsletterDeps,
} from "../../application/usecases/subscribe-newsletter.js";
import { log } from "../../infrastructure/observability/logger.js";
import { clientIp, json, logUseCaseFailure, readJson, serviceUnavailable, type TurnstileVerifier } from "../http.js";

const MAX_BYTES = 1024;
const NEUTRAL_MESSAGE = "Se o endereço informado puder receber mensagens, você receberá uma confirmação em breve.";

export interface NewsletterDeps {
  turnstile: TurnstileVerifier;
  newsletter: () => SubscribeNewsletterDeps;
}

/**
 * Inscrição com double opt-in. Resposta sempre neutra (§7.6): não revela se o e-mail já existe,
 * nem diferencia honeypot preenchido de inscrição real.
 * O token Turnstile é obrigatório e verificado ANTES de qualquer gravação ou envio (fail-closed). Um POST nativo
 * sem JavaScript não tem token: é recusado e redirecionado a /?inscricao=verificacao, sem gravar nem enviar.
 * Além disso há honeypot, cooldown de reenvio e teto global de confirmações (janela de 24 h, no repositório).
 */
export async function handleNewsletterSubscription(
  request: Request,
  env: { PUBLIC_SITE_ORIGIN: string },
  deps: NewsletterDeps
): Promise<Response> {
  const guard = guardRequest(request, env.PUBLIC_SITE_ORIGIN, {
    maxBytes: MAX_BYTES,
    accept: ["application/json", "application/x-www-form-urlencoded"],
  });
  if (guard) return guard;

  const isJson = (request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json");
  const wantsJson = request.headers.get("accept")?.includes("application/json") ?? false;

  const neutral = () =>
    wantsJson
      ? json(200, { ok: true, message: NEUTRAL_MESSAGE })
      : new Response(null, { status: 303, headers: { Location: `${env.PUBLIC_SITE_ORIGIN}/?inscricao=confirmar` } });

  let data: unknown;
  if (isJson) {
    const read = await readJson(request, MAX_BYTES);
    if (read instanceof Response) return read;
    data = read.body;
  } else {
    const raw = await request.text();
    if (!assertBodySize(raw, MAX_BYTES)) return json(413, { error: "payload_too_large" });
    data = parseFormBody(raw);
    if (data === null) return json(400, { error: "duplicate_parameters" });
  }

  const verificationRedirect = () =>
    new Response(null, { status: 303, headers: { Location: `${env.PUBLIC_SITE_ORIGIN}/?inscricao=verificacao` } });
  const tokenMissing = () =>
    wantsJson
      ? json(400, { error: "turnstile_required", message: "Complete a verificação de segurança para se inscrever." })
      : verificationRedirect();
  const tokenRejected = () =>
    wantsJson
      ? json(403, { error: "turnstile_failed", message: "Verificação de segurança falhou. Tente novamente." })
      : verificationRedirect();

  const parsed = newsletterSchema.safeParse(data);
  if (!parsed.success) {
    // Sem token Turnstile (cliente sem JS ou script): recusa explícita; nada é gravado nem enviado.
    if (!hasTurnstileToken(data)) return tokenMissing();
    // Honeypot preenchido ou dados inválidos: resposta idêntica à de sucesso para não instruir bots.
    return neutral();
  }

  let human = false;
  try {
    human = await deps.turnstile.verify(parsed.data.turnstileToken, clientIp(request));
  } catch {
    human = false; // fail-closed: indisponibilidade do verificador nunca libera o envio
  }
  if (!human) return tokenRejected();

  const result = await subscribeNewsletter(
    { email: parsed.data.email, policyVersion: parsed.data.policyVersion },
    deps.newsletter()
  );
  if (!result.ok) {
    logUseCaseFailure("newsletter-subscribe", result);
    return serviceUnavailable();
  }
  if (result.value.quotaExhausted) {
    // Resposta idêntica à de sucesso (sem oráculo); nada foi gravado nem enviado.
    log("warn", "newsletter.global_cap_reached", {});
  }

  return neutral();
}

function hasTurnstileToken(data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false;
  const token = (data as { turnstileToken?: unknown }).turnstileToken;
  return typeof token === "string" && token.length > 0;
}


/** Confirmação via POST disparado pela página /newsletter/confirmar/ (token no fragmento da URL). */
export async function handleNewsletterConfirmation(
  request: Request,
  env: { PUBLIC_SITE_ORIGIN: string },
  deps: { newsletter: () => Pick<SubscribeNewsletterDeps, "repo" | "tokens"> }
): Promise<Response> {
  const guard = guardRequest(request, env.PUBLIC_SITE_ORIGIN, { maxBytes: 256, accept: ["application/json"] });
  if (guard) return guard;

  const read = await readJson(request, 256);
  if (read instanceof Response) return read;

  const parsed = newsletterTokenSchema.safeParse(read.body);
  if (!parsed.success) return json(400, { error: "invalid_token", message: "Link de confirmação inválido." });

  const result = await confirmNewsletter(parsed.data.token, deps.newsletter());
  if (!result.ok) {
    logUseCaseFailure("newsletter-confirm", result);
    return serviceUnavailable();
  }
  if (!result.value.confirmed) {
    return json(410, { error: "token_expired", message: "Este link expirou ou já foi utilizado." });
  }
  return json(200, { ok: true, message: "Inscrição confirmada. Obrigado!" });
}

const UNSUBSCRIBE_NEUTRAL_MESSAGE = "Pedido processado. Se o endereço estava inscrito, ele não receberá mais mensagens.";

/**
 * Descadastro via POST explícito disparado pela página /newsletter/cancelar/ (token no fragmento da URL).
 * Um GET nunca altera o estado. Resposta neutra e idempotente: token desconhecido, expirado ou já usado
 * recebe a mesma resposta de sucesso. Token e e-mail nunca são registrados em log.
 */
export async function handleNewsletterUnsubscribe(
  request: Request,
  env: { PUBLIC_SITE_ORIGIN: string },
  deps: { newsletter: () => Pick<SubscribeNewsletterDeps, "repo" | "tokens"> }
): Promise<Response> {
  const guard = guardRequest(request, env.PUBLIC_SITE_ORIGIN, { maxBytes: 256, accept: ["application/json"] });
  if (guard) return guard;

  const read = await readJson(request, 256);
  if (read instanceof Response) return read;

  const parsed = newsletterTokenSchema.safeParse(read.body);
  if (!parsed.success) return json(400, { error: "invalid_token", message: "Link de descadastro inválido." });

  const result = await unsubscribeNewsletter(parsed.data.token, deps.newsletter());
  if (!result.ok) {
    logUseCaseFailure("newsletter-unsubscribe", result);
    return serviceUnavailable();
  }
  return json(200, { ok: true, message: UNSUBSCRIBE_NEUTRAL_MESSAGE });
}
