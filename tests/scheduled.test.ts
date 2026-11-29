// Handler `scheduled` do Worker (src/index.ts), sem banco real: composição, configuração ausente e falha total.
// O banco do env aponta para 127.0.0.1:1 (conexão recusada); Resend e Siteverify são `fetch` substituído.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { validEnv } from "./helpers.js";

interface LogLine {
  level: string;
  event: string;
  [key: string]: unknown;
}

let lines: LogLine[] = [];

beforeEach(() => {
  lines = [];
  const capture = (arg: unknown) => {
    try {
      lines.push(JSON.parse(String(arg)) as LogLine);
    } catch {
      /* linha que não é JSON do logger: ignorada */
    }
  };
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(capture);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const event: ScheduledController = { scheduledTime: Date.UTC(2026, 10, 29, 3), cron: "0 3 * * *", noRetry() {} };

/** `ctx` que guarda as promessas passadas a `waitUntil` para o teste aguardá-las. */
function makeCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx: Pick<ExecutionContext, "waitUntil"> = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
  };
  return { ctx, pending };
}

const events = (name: string) => lines.filter((l) => l.event === name);

function stubResend(ok = true) {
  const mock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("{}", { status: ok ? 200 : 500 }));
  vi.stubGlobal("fetch", mock);
  return mock;
}

describe("scheduled: configuração ausente", () => {
  it("sem banco configurado registra cron.purge_skipped, não agenda trabalho e não lança", async () => {
    const { ctx, pending } = makeCtx();
    await expect(worker.scheduled(event, validEnv({ DATABASE_URL: undefined }), ctx)).resolves.toBeUndefined();

    expect(pending).toHaveLength(0);
    const skipped = events("cron.purge_skipped");
    expect(skipped).toHaveLength(1);
    expect(String(skipped[0]?.reason)).toContain("DATABASE_URL");
    expect(events("cron.purge_completed")).toHaveLength(0);
  });

  it("o hyperdrive tem precedência sobre DATABASE_URL (a execução tenta a conexão do binding)", async () => {
    stubResend();
    const { ctx, pending } = makeCtx();
    const env = validEnv({ DATABASE_URL: undefined, HYPERDRIVE: { connectionString: "postgresql://u:p@127.0.0.1:1/hd" } });
    await worker.scheduled(event, env, ctx);
    expect(pending).toHaveLength(1);
    await pending[0];
    expect(events("cron.purge_skipped")).toHaveLength(0);
  });

  it("sem e-mail configurado desativa as notificações, registra o aviso e executa mesmo assim", async () => {
    const resend = stubResend();
    const { ctx, pending } = makeCtx();
    await worker.scheduled(event, validEnv({ RESEND_API_KEY: undefined }), ctx);

    expect(events("email.notifications_disabled")).toHaveLength(1);
    expect(pending).toHaveLength(1);
    await pending[0];
    expect(events("cron.purge_step_failed").length).toBeGreaterThan(0); // o banco inacessível falhou as etapas
    expect(resend).not.toHaveBeenCalled(); // sem notifier não há e-mail
  });
});

describe("scheduled: banco inacessível (falha em todas as etapas)", () => {
  it("agenda uma única tarefa que nunca rejeita e registra cada etapa e a falha final", async () => {
    stubResend();
    const { ctx, pending } = makeCtx();
    await worker.scheduled(event, validEnv(), ctx);

    expect(pending).toHaveLength(1);
    await expect(pending[0]).resolves.toBeUndefined(); // o .catch final impede rejeição não tratada

    const failedSteps = events("cron.purge_step_failed").map((l) => l.step);
    expect(failedSteps).toEqual(["triage", "contacts", "newsletter", "housekeeping"]);
    const final = events("cron.purge_failed");
    expect(final).toHaveLength(1);
    expect(final[0]?.code).toBe("purge_steps_failed");
    expect(events("cron.purge_completed")[0]).toMatchObject({
      triagePurged: 0,
      contactsPurged: 0,
      newsletterProcessed: 0,
      housekeepingDeleted: 0,
    });
  });

  it("alerta a equipe uma vez pelo Resend, com dados técnicos e sem PII nem credenciais", async () => {
    const resend = stubResend();
    const { ctx, pending } = makeCtx();
    await worker.scheduled(event, validEnv(), ctx);
    await pending[0];

    expect(resend).toHaveBeenCalledTimes(1);
    const [url, init] = resend.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.resend.com/emails");
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer re_test_key");

    const body = JSON.parse(String(init?.body)) as { to: string[]; subject: string; text: string; html: string };
    expect(body.to).toEqual(["equipe@purelifeministriesbrasil.org"]);
    expect(body.subject).toContain("Falha no expurgo diário");
    for (const label of ["triagem", "contatos", "newsletter", "auditoria e registros de pagamento"]) {
      expect(body.text).toContain(label);
    }
    // Nada do ambiente vaza no e-mail: nem a URL do banco, nem usuário/senha, nem chaves.
    for (const text of [body.text, body.html, body.subject]) {
      expect(text).not.toContain("127.0.0.1");
      expect(text).not.toContain("user:pass");
      expect(text).not.toContain("re_test_key");
    }
  });

  it("falha do Resend não esconde a falha do expurgo nem derruba a tarefa", async () => {
    stubResend(false);
    const { ctx, pending } = makeCtx();
    await worker.scheduled(event, validEnv(), ctx);
    await expect(pending[0]).resolves.toBeUndefined();

    expect(events("cron.purge_failed")).toHaveLength(1);
    expect(events("cron.purge_alert_not_sent")).toHaveLength(1);
  });

  it("nenhum log da execução contém a URL do banco nem a senha", async () => {
    stubResend();
    const { ctx, pending } = makeCtx();
    await worker.scheduled(event, validEnv(), ctx);
    await pending[0];

    const everything = JSON.stringify(lines);
    expect(everything).not.toContain("user:pass");
    expect(everything).not.toContain("postgresql://");
  });
});
