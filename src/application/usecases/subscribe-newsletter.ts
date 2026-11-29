import type { NewsletterRepository } from "../ports/newsletter-repository.js";
import type { Notifier } from "../ports/notifier.js";
import type { UseCaseResult } from "../ports/result.js";
import { newsletterConfirmationEmail } from "../emails/templates.js";

export const NEWSLETTER_CONFIRM_TTL_HOURS = 48;
/** Validade do token de descadastro enviado no e-mail (o envio de edições futuras deve emitir token novo). */
export const NEWSLETTER_UNSUBSCRIBE_TTL_DAYS = 180;
/** Janela mínima entre reenvios de confirmação para o mesmo e-mail (anti e-mail bombing). */
export const NEWSLETTER_RESEND_COOLDOWN_SECONDS = 15 * 60;

/** Janela móvel do teto global de envios de confirmação. */
export const NEWSLETTER_SEND_WINDOW_SECONDS = 24 * 60 * 60;

export interface NewsletterTokens {
  /** Token opaco enviado por e-mail. */
  generate(): string;
  /** Hash persistido (o token puro nunca vai ao banco). */
  hash(token: string): Promise<string>;
}

export interface SubscribeNewsletterDeps {
  repo: NewsletterRepository;
  notifier: Notifier;
  tokens: NewsletterTokens;
  /** Monta o link absoluto de confirmação a partir do token. */
  confirmUrl: (token: string) => string;
  /** Monta o link absoluto da página de descadastro a partir do token. */
  unsubscribeUrl: (token: string) => string;
  /** Teto global de e-mails de confirmação por janela de {@link NEWSLETTER_SEND_WINDOW_SECONDS}. */
  dailyCap: number;
  now?: () => Date;
}

/**
 * Double opt-in. A resposta ao cliente é sempre neutra (não revela se o e-mail já existe);
 * por isso o resultado só distingue sucesso de falha de infraestrutura.
 */
export async function subscribeNewsletter(
  input: { email: string; policyVersion: string },
  deps: SubscribeNewsletterDeps
): Promise<UseCaseResult<{ confirmationSent: boolean; quotaExhausted: boolean }, "newsletter_persistence_failed">> {
  const now = deps.now?.() ?? new Date();
  const token = deps.tokens.generate();
  const unsubscribeToken = deps.tokens.generate();

  let outcome;
  try {
    outcome = await deps.repo.upsertPending({
      email: input.email,
      policyVersion: input.policyVersion,
      consentedAt: now,
      confirmTokenHash: await deps.tokens.hash(token),
      confirmExpiresAt: new Date(now.getTime() + NEWSLETTER_CONFIRM_TTL_HOURS * 60 * 60 * 1000),
      unsubscribeTokenHash: await deps.tokens.hash(unsubscribeToken),
      unsubscribeExpiresAt: new Date(now.getTime() + NEWSLETTER_UNSUBSCRIBE_TTL_DAYS * 24 * 60 * 60 * 1000),
      resendCooldownSeconds: NEWSLETTER_RESEND_COOLDOWN_SECONDS,
      sendQuota: { limit: deps.dailyCap, windowSeconds: NEWSLETTER_SEND_WINDOW_SECONDS },
      now,
    });
  } catch (cause) {
    return { ok: false, kind: "infrastructure", error: "newsletter_persistence_failed", retryable: true, cause };
  }

  if (outcome.kind === "quota_exhausted") {
    return { ok: true, value: { confirmationSent: false, quotaExhausted: true } };
  }
  if (outcome.kind === "no_action") {
    return { ok: true, value: { confirmationSent: false, quotaExhausted: false } };
  }

  const confirmUrl = deps.confirmUrl(token);
  const email = newsletterConfirmationEmail({
    siteOrigin: new URL(confirmUrl).origin,
    confirmUrl,
    unsubscribeUrl: deps.unsubscribeUrl(unsubscribeToken),
    ttlHours: NEWSLETTER_CONFIRM_TTL_HOURS,
  });
  const sent = await deps.notifier.sendToRecipient(
    input.email,
    "Confirme sua inscrição — Pure Life Ministries Brasil",
    email.text,
    email.html
  );

  return { ok: true, value: { confirmationSent: sent, quotaExhausted: false } };
}

export async function confirmNewsletter(
  token: string,
  deps: { repo: NewsletterRepository; tokens: Pick<NewsletterTokens, "hash">; now?: () => Date }
): Promise<UseCaseResult<{ confirmed: boolean }, "newsletter_persistence_failed">> {
  try {
    const confirmed = await deps.repo.confirm(await deps.tokens.hash(token), deps.now?.() ?? new Date());
    return { ok: true, value: { confirmed } };
  } catch (cause) {
    return { ok: false, kind: "infrastructure", error: "newsletter_persistence_failed", retryable: true, cause };
  }
}

/**
 * Descadastro de uso único. O resultado não diferencia token inexistente, expirado ou já usado
 * (idempotente e neutro): só `unsubscribed` informa se houve mudança, para uso interno e testes.
 */
export async function unsubscribeNewsletter(
  token: string,
  deps: { repo: NewsletterRepository; tokens: Pick<NewsletterTokens, "hash">; now?: () => Date }
): Promise<UseCaseResult<{ unsubscribed: boolean }, "newsletter_persistence_failed">> {
  try {
    const unsubscribed = await deps.repo.unsubscribe(await deps.tokens.hash(token), deps.now?.() ?? new Date());
    return { ok: true, value: { unsubscribed } };
  } catch (cause) {
    return { ok: false, kind: "infrastructure", error: "newsletter_persistence_failed", retryable: true, cause };
  }
}
