/**
 * Contrato de ambiente do Worker e validação fail-closed por funcionalidade.
 * Workers não têm fase de boot com acesso ao env: a validação ocorre por requisição
 * e falha explicitamente (503 + log com os NOMES das chaves inválidas, nunca valores).
 */
export interface Env {
  PUBLIC_SITE_ORIGIN: string;
  ENVIRONMENT: string;

  DATABASE_URL?: string;
  /** Binding opcional do Cloudflare Hyperdrive (pool de conexões na borda); tem precedência sobre DATABASE_URL. */
  HYPERDRIVE?: { connectionString: string };

  /** Chaveiro AES-256 (Base64 de 32 bytes). Versões extras: TRIAGE_KEY_V2, TRIAGE_KEY_V3... */
  TRIAGE_KEY_V1?: string;
  TRIAGE_KEY_CURRENT_VERSION?: string;
  /** Pepper (Base64, >= 32 bytes) do HMAC de e-mails usados em deduplicação sem PII em claro. */
  HASH_PEPPER?: string;

  TURNSTILE_SECRET_KEY?: string;
  /** Hostnames extras aceitos na resposta do Siteverify (lista separada por vírgulas); o do PUBLIC_SITE_ORIGIN já vale. */
  TURNSTILE_ALLOWED_HOSTNAMES?: string;

  RESEND_API_KEY?: string;
  /** Chave Resend exclusiva das mensagens públicas da newsletter; ausente → usa RESEND_API_KEY. */
  RESEND_NEWSLETTER_API_KEY?: string;
  /** Teto global de e-mails de confirmação da newsletter por janela móvel de 24 h (padrão 80). */
  NEWSLETTER_DAILY_CAP?: string;
  EMAIL_FROM?: string;
  STAFF_NOTIFICATION_EMAIL?: string;

  PAYMENT_PROVIDER?: string;
  PIX_EXPIRATION_MINUTES?: string;

  ASAAS_API_KEY?: string;
  ASAAS_WEBHOOK_SECRET?: string;
  ASAAS_DONATION_CUSTOMER_ID?: string;
  ASAAS_API_BASE_URL?: string;

  MERCADOPAGO_ACCESS_TOKEN?: string;
  MERCADOPAGO_WEBHOOK_SECRET?: string;
  MERCADOPAGO_PAYER_FALLBACK_EMAIL?: string;

  /** `off` (padrão) | `log` | `enforce`. Ver infrastructure/security/rate-limit.ts. */
  RATE_LIMIT_MODE?: string;
  /** Bindings de Rate Limiting do Cloudflare (um por endpoint; limites no wrangler.toml). */
  RL_CONTACT?: RateLimit;
  RL_TRIAGE?: RateLimit;
  RL_NEWSLETTER?: RateLimit;
  RL_DONATION?: RateLimit;

  [key: string]: unknown;
}

export class ConfigError extends Error {
  constructor(
    public readonly invalidKeys: string[],
    public readonly feature: string
  ) {
    super(`config_invalid:${feature}:${invalidKeys.join(",")}`);
    this.name = "ConfigError";
  }
}

const TURNSTILE_TEST_SECRET = /^[123]x0+A{2}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function str(env: Env, key: string): string {
  return (env[key] as string).trim();
}

/** Únicos valores que relaxam controles (CORS de localhost, chave de teste do Turnstile). */
const NON_PRODUCTION_ENVIRONMENTS = new Set(["development", "test"]);

/** Fail-closed: ENVIRONMENT ausente, vazio ou desconhecido é tratado como produção. */
export function isProduction(env: Env): boolean {
  const value = typeof env.ENVIRONMENT === "string" ? env.ENVIRONMENT.trim().toLowerCase() : "";
  return !NON_PRODUCTION_ENVIRONMENTS.has(value);
}

function base64ByteLength(value: string): number | null {
  if (!BASE64_RE.test(value) || value.length % 4 !== 0) return null;
  try {
    return atob(value).length;
  } catch {
    return null;
  }
}

function requireKeys(env: Env, feature: string, keys: string[]): void {
  const missing = keys.filter((k) => !nonEmpty(env[k]));
  if (missing.length > 0) throw new ConfigError(missing, feature);
}

export function readDatabaseUrl(env: Env): string {
  const pooled = env.HYPERDRIVE?.connectionString;
  if (typeof pooled === "string" && pooled.length > 0) return pooled;
  requireKeys(env, "database", ["DATABASE_URL"]);
  return str(env, "DATABASE_URL");
}

export interface CryptoConfig {
  keys: Record<number, string>;
  currentVersion: number;
  hashPepper: string;
}

export function readCryptoConfig(env: Env): CryptoConfig {
  requireKeys(env, "crypto", ["TRIAGE_KEY_V1", "HASH_PEPPER"]);

  const keys: Record<number, string> = {};
  const invalid: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    const match = /^TRIAGE_KEY_V(\d+)$/.exec(name);
    if (!match || !nonEmpty(value)) continue;
    if (base64ByteLength(value.trim()) !== 32) invalid.push(name);
    else keys[Number(match[1])] = value.trim();
  }

  const currentVersion = nonEmpty(env.TRIAGE_KEY_CURRENT_VERSION) ? Number(env.TRIAGE_KEY_CURRENT_VERSION) : 1;
  if (!Number.isInteger(currentVersion) || !keys[currentVersion]) invalid.push("TRIAGE_KEY_CURRENT_VERSION");

  const pepperLength = base64ByteLength(str(env, "HASH_PEPPER"));
  if (pepperLength === null || pepperLength < 32) invalid.push("HASH_PEPPER");

  if (invalid.length > 0) throw new ConfigError(invalid, "crypto");
  return { keys, currentVersion, hashPepper: str(env, "HASH_PEPPER") };
}

export function readTurnstileSecret(env: Env): string {
  requireKeys(env, "turnstile", ["TURNSTILE_SECRET_KEY"]);
  const secret = str(env, "TURNSTILE_SECRET_KEY");
  // As chaves de teste oficiais da Cloudflare aprovam qualquer token: proibidas em produção.
  if (isProduction(env) && TURNSTILE_TEST_SECRET.test(secret)) {
    throw new ConfigError(["TURNSTILE_SECRET_KEY"], "turnstile");
  }
  return secret;
}

export interface TurnstileConfig {
  secret: string;
  /** Hostnames aceitos na resposta do Siteverify, em minúsculas e sem porta. */
  hostnames: string[];
  /** Produção exige que a resposta traga a \`action\` esperada; fora dela a ausência é tolerada. */
  requireAction: boolean;
}

/** Só nome de host (rótulos de letras, dígitos e hífens): sem esquema, porta, caminho nem curingas. */
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** Fora de produção: dev local e o hostname que as chaves de teste da Cloudflare devolvem. */
const NON_PRODUCTION_TURNSTILE_HOSTNAMES = ["localhost", "127.0.0.1", "example.com"];

/**
 * Segredo + o que a resposta do Siteverify precisa comprovar. O hostname do site vem de PUBLIC_SITE_ORIGIN;
 * TURNSTILE_ALLOWED_HOSTNAMES soma extras (www, previews). Valor inválido falha fechado, nunca relaxa a regra.
 */
export function readTurnstileConfig(env: Env): TurnstileConfig {
  const secret = readTurnstileSecret(env);
  const hostnames = new Set<string>();

  let siteHost = "";
  try {
    siteHost = new URL(String(env.PUBLIC_SITE_ORIGIN)).hostname.toLowerCase();
  } catch {
    siteHost = "";
  }
  if (!HOSTNAME_RE.test(siteHost)) throw new ConfigError(["PUBLIC_SITE_ORIGIN"], "turnstile");
  hostnames.add(siteHost);

  if (nonEmpty(env.TURNSTILE_ALLOWED_HOSTNAMES)) {
    for (const raw of str(env, "TURNSTILE_ALLOWED_HOSTNAMES").split(",")) {
      const host = raw.trim().toLowerCase();
      if (!HOSTNAME_RE.test(host)) throw new ConfigError(["TURNSTILE_ALLOWED_HOSTNAMES"], "turnstile");
      hostnames.add(host);
    }
  }

  const production = isProduction(env);
  if (!production) for (const host of NON_PRODUCTION_TURNSTILE_HOSTNAMES) hostnames.add(host);

  return { secret, hostnames: [...hostnames], requireAction: production };
}

export interface EmailConfig {
  apiKey: string;
  from: string;
  staffRecipient: string;
  /** Origem pública do site (logotipo e links dos e-mails); padrão: domínio oficial. */
  siteOrigin?: string | undefined;
}

export function readEmailConfig(env: Env): EmailConfig {
  requireKeys(env, "email", ["RESEND_API_KEY", "EMAIL_FROM", "STAFF_NOTIFICATION_EMAIL"]);
  return {
    apiKey: str(env, "RESEND_API_KEY"),
    from: str(env, "EMAIL_FROM"),
    staffRecipient: str(env, "STAFF_NOTIFICATION_EMAIL"),
    siteOrigin: env.PUBLIC_SITE_ORIGIN !== "" ? env.PUBLIC_SITE_ORIGIN : undefined,
  };
}

/** Credencial das mensagens públicas da newsletter: chave dedicada se definida, senão a chave geral. */
export function readNewsletterEmailConfig(env: Env): EmailConfig {
  const base = readEmailConfig(env);
  return nonEmpty(env.RESEND_NEWSLETTER_API_KEY) ? { ...base, apiKey: str(env, "RESEND_NEWSLETTER_API_KEY") } : base;
}

export const DEFAULT_NEWSLETTER_DAILY_CAP = 80;
const MAX_NEWSLETTER_DAILY_CAP = 1000;

/** Teto global de confirmações por 24 h. Valor presente porém inválido falha fechado (nunca "sem teto"). */
export function readNewsletterDailyCap(env: Env): number {
  if (!nonEmpty(env.NEWSLETTER_DAILY_CAP)) return DEFAULT_NEWSLETTER_DAILY_CAP;
  const raw = str(env, "NEWSLETTER_DAILY_CAP");
  const cap = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(cap) || cap < 1 || cap > MAX_NEWSLETTER_DAILY_CAP) {
    throw new ConfigError(["NEWSLETTER_DAILY_CAP"], "newsletter");
  }
  return cap;
}

export type PaymentConfig =
  | {
      provider: "asaas";
      apiKey: string;
      webhookSecret: string;
      donationCustomerId: string;
      apiBaseUrl: string;
      pixExpirationMinutes: number;
    }
  | {
      provider: "mercadopago";
      accessToken: string;
      webhookSecret: string;
      payerFallbackEmail: string;
      pixExpirationMinutes: number;
    };

export function readPaymentConfig(env: Env): PaymentConfig {
  requireKeys(env, "payments", ["PAYMENT_PROVIDER"]);
  const provider = str(env, "PAYMENT_PROVIDER").toLowerCase();

  const minutes = nonEmpty(env.PIX_EXPIRATION_MINUTES) ? Number(env.PIX_EXPIRATION_MINUTES) : 60;
  // O Mercado Pago exige expiração entre 30 minutos e 30 dias.
  if (!Number.isInteger(minutes) || minutes < 30 || minutes > 43_200) {
    throw new ConfigError(["PIX_EXPIRATION_MINUTES"], "payments");
  }

  if (provider === "asaas") {
    requireKeys(env, "payments", ["ASAAS_API_KEY", "ASAAS_WEBHOOK_SECRET", "ASAAS_DONATION_CUSTOMER_ID"]);
    // Sem padrão: o ambiente do Asaas (sandbox ou produção) precisa ser escolhido explicitamente.
    if (!nonEmpty(env.ASAAS_API_BASE_URL)) throw new ConfigError(["ASAAS_API_BASE_URL"], "payments");
    const apiBaseUrl = str(env, "ASAAS_API_BASE_URL").replace(/\/+$/, "");
    if (!apiBaseUrl.startsWith("https://")) throw new ConfigError(["ASAAS_API_BASE_URL"], "payments");
    return {
      provider,
      apiKey: str(env, "ASAAS_API_KEY"),
      webhookSecret: str(env, "ASAAS_WEBHOOK_SECRET"),
      donationCustomerId: str(env, "ASAAS_DONATION_CUSTOMER_ID"),
      apiBaseUrl,
      pixExpirationMinutes: minutes,
    };
  }

  if (provider === "mercadopago") {
    requireKeys(env, "payments", [
      "MERCADOPAGO_ACCESS_TOKEN",
      "MERCADOPAGO_WEBHOOK_SECRET",
      "MERCADOPAGO_PAYER_FALLBACK_EMAIL",
    ]);
    return {
      provider,
      accessToken: str(env, "MERCADOPAGO_ACCESS_TOKEN"),
      webhookSecret: str(env, "MERCADOPAGO_WEBHOOK_SECRET"),
      payerFallbackEmail: str(env, "MERCADOPAGO_PAYER_FALLBACK_EMAIL"),
      pixExpirationMinutes: minutes,
    };
  }

  throw new ConfigError(["PAYMENT_PROVIDER"], "payments");
}
