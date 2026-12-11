import { describe, it, expect, vi, afterEach } from "vitest";
import { scrubObject } from "../src/infrastructure/observability/scrubber.js";
import { createResendNotifier } from "../src/infrastructure/email/resend.js";
import { submitTriage } from "../src/application/usecases/submit-triage.js";
import { log } from "../src/infrastructure/observability/logger.js";
import { validTriage } from "./helpers.js";

describe("AppSec Canary Sentinel Test (§5.1; avisos completos à equipe desde 11/12/2026)", () => {
  const CANARY = "__CANARY_SENSITIVE__";

  afterEach(() => vi.unstubAllGlobals());

  it("scrubber redacts sensitive confession content and PII from observability data", () => {
    const scrubbed = scrubObject({
      fullName: "João Silva",
      email: "joao.silva@exemplo.com",
      donorEmail: "doador@exemplo.com",
      phone: "+55 61 99999-8888",
      report: `Relato pastoral íntimo: ${CANARY}`,
      message: `Outro detalhe confidencial: ${CANARY}`,
      turnstileToken: CANARY,
      webhookSecret: CANARY,
    });

    const scrubbedJson = JSON.stringify(scrubbed);
    expect(scrubbedJson).not.toContain(CANARY);
    expect(scrubbedJson).not.toContain("joao.silva@exemplo.com");
    expect(scrubbedJson).not.toContain("doador@exemplo.com");
    expect(scrubbedJson).not.toContain("+55 61 99999-8888");
  });

  it("triage content goes only to the staff recipient, with reply-to the sender and escaped HTML", async () => {
    // Desde 11/12/2026 o aviso à equipe leva o conteúdo completo (atendimento só por e-mail).
    // O que continua garantido: vai só para o destinatário da equipe, a resposta vai para quem escreveu e o HTML é escapado.
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
      })
    );

    const notifier = createResendNotifier({
      apiKey: "re_test",
      from: "Pure Life <nao-responda@purelifeministriesbrasil.org>",
      staffRecipient: "equipe@purelifeministriesbrasil.org",
    });

    const result = await submitTriage(
      { ...validTriage, phone: "61999998888", report: `Relato <script>${CANARY}</script>` } as never,
      crypto.randomUUID(),
      {
        uow: { createSubmissionWithConsent: async (i) => ({ submissionId: "id-1", referenceCode: i.referenceCode, created: true }) },
        notifier,
      }
    );

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(1);
    const [sent = {}] = requests;
    expect(sent.to).toEqual(["equipe@purelifeministriesbrasil.org"]);
    expect(sent.reply_to).toEqual([validTriage.email]);
    expect(String(sent.text)).toContain(CANARY);
    expect(String(sent.html)).not.toContain("<script>");
    expect(String(sent.html)).toContain("&lt;script&gt;");
    expect(String(sent.subject)).toMatch(/PLM-[0-9A-Z]{4}-[0-9A-Z]{4}/);
  });

  it("structured logger never emits unscrubbed canary data", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    log("error", "test.event", { report: CANARY, nested: { email: CANARY }, requestId: "req-1" });
    spy.mockRestore();

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(CANARY);
    expect(lines[0]).toContain("req-1");
  });
});
