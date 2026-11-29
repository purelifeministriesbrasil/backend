import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";
import { secureHeaders } from "hono/secure-headers";
import { handleHealth } from "./presentation/health.js";
import { handleTriageSubmission } from "./presentation/forms/triagem.js";
import { handleContactSubmission } from "./presentation/forms/contato.js";
import {
  handleNewsletterConfirmation,
  handleNewsletterSubscription,
  handleNewsletterUnsubscribe,
} from "./presentation/forms/newsletter.js";
import { handleCreatePix } from "./presentation/donations/create-pix.js";
import { handlePaymentWebhook } from "./presentation/webhooks/payment.js";
import { handleScheduledPurge } from "./presentation/cron/purge.js";
import { clientIp, serviceUnavailable, internalError, type TurnstileVerifier } from "./presentation/http.js";
import {
  ConfigError,
  isProduction,
  readCryptoConfig,
  readDatabaseUrl,
  readEmailConfig,
  readNewsletterDailyCap,
  readNewsletterEmailConfig,
  readPaymentConfig,
  readTurnstileConfig,
  type Env,
} from "./infrastructure/config/env.js";
import { createAesGcmProvider } from "./infrastructure/crypto/aes-gcm.js";
import { createKeyedHasher, randomToken, sha256Hex, type KeyedHasher } from "./infrastructure/crypto/hashing.js";
import { createDbClient, type DbHandle } from "./infrastructure/db/db.js";
import { createTriageUnitOfWork } from "./infrastructure/db/unit-of-work.js";
import { createDrizzleContactRepository } from "./infrastructure/db/contact-repository.js";
import { createDrizzleNewsletterRepository } from "./infrastructure/db/newsletter-repository.js";
import { createDrizzleChargeRepository, createDrizzleDonationRepository } from "./infrastructure/db/donation-repository.js";
import { createIdempotencyRepository } from "./infrastructure/db/idempotency.js";
import { RATE_LIMIT_RETRY_AFTER_SECONDS, readRateLimitMode, shouldBlock } from "./infrastructure/security/rate-limit.js";
import { createDrizzlePurgeRepository } from "./infrastructure/db/purge-repository.js";
import { createDrizzlePurgeAlertLog } from "./infrastructure/db/purge-alert-log.js";
import { createResendNotifier } from "./infrastructure/email/resend.js";
import { createDrizzleRetentionRepository } from "./infrastructure/db/retention-repository.js";
import { createPaymentGateway } from "./infrastructure/payments/factory.js";
import { TURNSTILE_ACTIONS, verifyTurnstileToken, type TurnstileAction } from "./infrastructure/security/turnstile.js";
import type { BotProtectionExpectations } from "./application/ports/bot-protection.js";
import { errorCode, log } from "./infrastructure/observability/logger.js";
import type { EncryptionProvider } from "./application/ports/encryption-provider.js";
import type { Notifier } from "./application/ports/notifier.js";

export type { Env } from "./infrastructure/config/env.js";

type VerifyTurnstileFn = (
  token: string,
  secret: string,
  ip?: string,
  expectations?: BotProtectionExpectations
) => Promise<boolean>;

export interface AppOptions {
  /** Permite aos testes substituir a chamada à API siteverify. */
  verifyTurnstile?: VerifyTurnstileFn;
}

/** Serviços da requisição, criados sob demanda; o socket do banco é fechado ao final. */
class RequestServices {
  private dbHandle: DbHandle | null = null;
  private encryption: EncryptionProvider | null = null;
  private hasher: Promise<KeyedHasher> | null = null;

  constructor(
    private readonly env: Env,
    private readonly verifyTurnstile: VerifyTurnstileFn
  ) {}

  get db() {
    this.dbHandle ??= createDbClient(readDatabaseUrl(this.env));
    return this.dbHandle.db;
  }

  get enc(): EncryptionProvider {
    if (!this.encryption) {
      const config = readCryptoConfig(this.env);
      this.encryption = createAesGcmProvider(config.keys, config.currentVersion);
    }
    return this.encryption;
  }

  readonly hashEmail: KeyedHasher = async (value) => {
    this.hasher ??= createKeyedHasher(readCryptoConfig(this.env).hashPepper);
    return (await this.hasher)(value);
  };

  /** Notificações à equipe são opcionais: sem configuração de e-mail, apenas desativadas (com log). */
  get optionalNotifier(): Notifier | null {
    try {
      return createResendNotifier(readEmailConfig(this.env));
    } catch (err) {
      if (err instanceof ConfigError) {
        log("warn", "email.notifications_disabled", { invalidKeys: err.invalidKeys });
        return null;
      }
      throw err;
    }
  }

  /**
   * Verificador já amarrado ao fluxo: além do `success`, a resposta do Siteverify precisa trazer a `action` do
   * formulário e um hostname autorizado (P3-SEC-007).
   */
  turnstileFor(action: TurnstileAction): TurnstileVerifier {
    const { secret, hostnames, requireAction } = readTurnstileConfig(this.env);
    const expectations: BotProtectionExpectations = { action, hostnames, requireAction };
    return { verify: (token, ip) => this.verifyTurnstile(token, secret, ip, expectations) };
  }

  /** Falha cedo (ConfigError → 503) se banco ou criptografia não estiverem configurados. */
  assertStorageConfigured(): void {
    readDatabaseUrl(this.env);
    readCryptoConfig(this.env);
  }

  async dispose(): Promise<void> {
    if (this.dbHandle) await this.dbHandle.close();
  }
}

type AppEnv = { Bindings: Env; Variables: { services: RequestServices } };

/** Registra trabalho pós-resposta; fora do runtime Workers (testes) aguarda inline. */
async function runAfterResponse(c: Context<AppEnv>, task: Promise<void>): Promise<void> {
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    await task;
  }
}

function allowedOrigin(env: Env, origin: string): string | null {
  if (origin === env.PUBLIC_SITE_ORIGIN) return origin;
  if (!isProduction(env) && /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}$/.test(origin)) return origin;
  return null;
}

export function createApp(options: AppOptions = {}) {
  const verifyTurnstile = options.verifyTurnstile ?? verifyTurnstileToken;
  const app = new Hono<AppEnv>();

  app.use("*", secureHeaders({ crossOriginResourcePolicy: "same-site" }));

  app.use("/api/*", async (c, next) => {
    const services = new RequestServices(c.env, verifyTurnstile);
    c.set("services", services);
    try {
      await next();
    } finally {
      await runAfterResponse(c, services.dispose().catch(() => undefined));
    }
  });

  app.use("/api/forms/*", (c, next) =>
    cors({
      origin: (origin) => allowedOrigin(c.env, origin),
      allowMethods: ["POST", "OPTIONS"],
      allowHeaders: ["Content-Type", "Accept", "Idempotency-Key"],
      maxAge: 86400,
    })(c, next)
  );
  app.use("/api/donations/*", (c, next) =>
    cors({
      origin: (origin) => allowedOrigin(c.env, origin),
      allowMethods: ["POST", "OPTIONS"],
      allowHeaders: ["Content-Type", "Accept", "Idempotency-Key"],
      maxAge: 86400,
    })(c, next)
  );

  // Limitação por IP e endpoint (R5). Só POST; preflight CORS e webhooks de pagamento nunca são limitados.
  const rateLimited = (endpoint: string, bindingName: "RL_CONTACT" | "RL_TRIAGE" | "RL_NEWSLETTER" | "RL_DONATION") =>
    createMiddleware<AppEnv>(async (c, next) => {
      const blocked = await shouldBlock({
        binding: c.env[bindingName],
        endpoint,
        mode: readRateLimitMode(c.env),
        ip: clientIp(c.req.raw),
      });
      if (blocked) {
        return c.json(
          { error: "rate_limited", message: "Muitas tentativas em pouco tempo. Aguarde um minuto e tente novamente." },
          429,
          { "Retry-After": String(RATE_LIMIT_RETRY_AFTER_SECONDS), "Cache-Control": "no-store" }
        );
      }
      await next();
    });
  app.post("/api/forms/contato", rateLimited("contato", "RL_CONTACT"));
  app.post("/api/forms/triagem", rateLimited("triagem", "RL_TRIAGE"));
  app.post("/api/forms/newsletter", rateLimited("newsletter-subscribe", "RL_NEWSLETTER"));
  app.post("/api/forms/newsletter/confirm", rateLimited("newsletter-confirm", "RL_NEWSLETTER"));
  app.post("/api/forms/newsletter/unsubscribe", rateLimited("newsletter-unsubscribe", "RL_NEWSLETTER"));
  app.post("/api/donations/create-pix", rateLimited("create-pix", "RL_DONATION"));

  app.get("/health", () => handleHealth());

  app.post("/api/forms/triagem", (c) => {
    const s = c.get("services");
    // Valida a configuração antes de consumir o token Turnstile (de uso único) do usuário.
    s.assertStorageConfigured();
    return handleTriageSubmission(c.req.raw, c.env, {
      turnstile: s.turnstileFor(TURNSTILE_ACTIONS.triage),
      triage: () => ({
        uow: createTriageUnitOfWork(s.db, s.enc),
        notifier: s.optionalNotifier,
        defer: (task) => runAfterResponse(c, task.then(() => undefined)),
      }),
    });
  });

  app.post("/api/forms/contato", (c) => {
    const s = c.get("services");
    s.assertStorageConfigured();
    return handleContactSubmission(c.req.raw, c.env, {
      turnstile: s.turnstileFor(TURNSTILE_ACTIONS.contact),
      contact: () => ({
        repo: createDrizzleContactRepository(s.db, s.enc),
        notifier: s.optionalNotifier,
        defer: (task) => runAfterResponse(c, task.then(() => undefined)),
      }),
    });
  });

  app.post("/api/forms/newsletter", (c) => {
    const s = c.get("services");
    // Confirmação por e-mail é obrigatória: sem ela, 503. Credencial própria (se houver) separa a cota pública
    // das notificações internas; o teto global é lido aqui para falhar fechado se estiver inválido.
    const emailConfig = readNewsletterEmailConfig(c.env);
    const dailyCap = readNewsletterDailyCap(c.env);
    s.assertStorageConfigured();
    const origin = c.env.PUBLIC_SITE_ORIGIN;
    return handleNewsletterSubscription(c.req.raw, c.env, {
      turnstile: s.turnstileFor(TURNSTILE_ACTIONS.newsletter),
      newsletter: () => ({
        repo: createDrizzleNewsletterRepository(s.db, s.enc, s.hashEmail),
        notifier: createResendNotifier(emailConfig),
        tokens: { generate: randomToken, hash: sha256Hex },
        confirmUrl: (token) => `${origin}/newsletter/confirmar/#token=${token}`,
        unsubscribeUrl: (token) => `${origin}/newsletter/cancelar/#token=${token}`,
        dailyCap,
      }),
    });
  });

  app.post("/api/forms/newsletter/confirm", (c) => {
    const s = c.get("services");
    s.assertStorageConfigured();
    return handleNewsletterConfirmation(c.req.raw, c.env, {
      newsletter: () => ({
        repo: createDrizzleNewsletterRepository(s.db, s.enc, s.hashEmail),
        tokens: { generate: randomToken, hash: sha256Hex },
      }),
    });
  });

  app.post("/api/forms/newsletter/unsubscribe", (c) => {
    const s = c.get("services");
    s.assertStorageConfigured();
    return handleNewsletterUnsubscribe(c.req.raw, c.env, {
      newsletter: () => ({
        repo: createDrizzleNewsletterRepository(s.db, s.enc, s.hashEmail),
        tokens: { generate: randomToken, hash: sha256Hex },
      }),
    });
  });

  app.post("/api/donations/create-pix", (c) => {
    const s = c.get("services");
    const gateway = createPaymentGateway(readPaymentConfig(c.env));
    s.assertStorageConfigured();
    return handleCreatePix(c.req.raw, c.env, {
      turnstile: s.turnstileFor(TURNSTILE_ACTIONS.donation),
      donations: () => ({ gateway, repo: createDrizzleDonationRepository(s.db, s.enc, s.hashEmail) }),
    });
  });

  app.post("/api/webhooks/payment", (c) => {
    const s = c.get("services");
    const gateway = createPaymentGateway(readPaymentConfig(c.env));
    return handlePaymentWebhook(c.req.raw, {
      gateway,
      idempotency: createIdempotencyRepository(s.db),
      chargeRepo: createDrizzleChargeRepository(s.db),
      clock: { now: () => new Date() },
    });
  });

  // Quem abre a API no navegador cai no site, em vez de ver um 404 cru.
  app.get("/", (c) => c.redirect(c.env.PUBLIC_SITE_ORIGIN, 302));

  app.notFound((c) => c.json({ error: "not_found" }, 404));

  app.onError((err) => {
    if (err instanceof ConfigError) {
      // Nomes das chaves ajudam a operação; valores nunca são registrados.
      log("error", "config.invalid", { feature: err.feature, invalidKeys: err.invalidKeys });
      return serviceUnavailable();
    }
    log("error", "request.unhandled_error", { code: errorCode(err) });
    return internalError();
  });

  return app;
}

export const app = createApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },

  // Só `waitUntil` é usado: declarar o mínimo mantém o contrato honesto e deixa o handler testável sem simular o runtime inteiro.
  async scheduled(_event: ScheduledController, env: Env, ctx: Pick<ExecutionContext, "waitUntil">): Promise<void> {
    let handle: DbHandle;
    try {
      handle = createDbClient(readDatabaseUrl(env));
    } catch (err) {
      log("error", "cron.purge_skipped", { reason: err instanceof ConfigError ? err.message : errorCode(err) });
      return;
    }
    const purgeRepo = createDrizzlePurgeRepository(handle.db);
    let notifier: Notifier | null = null;
    try {
      notifier = createResendNotifier(readEmailConfig(env));
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      log("warn", "email.notifications_disabled", { invalidKeys: err.invalidKeys });
    }
    ctx.waitUntil(
      handleScheduledPurge(purgeRepo, {
        notifier,
        alertLog: createDrizzlePurgeAlertLog(handle.db),
        retention: createDrizzleRetentionRepository(handle.db),
      })
        .then(() => undefined)
        .catch((err) => log("error", "cron.purge_failed", { code: errorCode(err) }))
        .finally(() => handle.close())
    );
  },
};

