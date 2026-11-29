import { describe, expect, it, vi } from "vitest";
import { triageSubmissionSchema } from "../src/schemas/index.js";
import { handleTriageSubmission } from "../src/presentation/forms/triagem.js";
import { SITE, jsonRequest, passTurnstile, validTriage } from "./helpers.js";

const base = { ...validTriage, phone: undefined as string | undefined };

describe("triagem: matriz canal de contato × telefone (P7-UX-002)", () => {
  const channels = ["email", "telefone", "whatsapp"] as const;
  const phones = [
    { label: "sem telefone", phone: undefined, valid: { email: true, telefone: false, whatsapp: false } },
    { label: "telefone válido", phone: "(61) 99999-8888", valid: { email: true, telefone: true, whatsapp: true } },
  ];

  for (const { label, phone, valid } of phones) {
    for (const channel of channels) {
      it(`${channel} ${label} → ${valid[channel] ? "aceito" : "recusado"}`, () => {
        const result = triageSubmissionSchema.safeParse({ ...base, contactChannel: channel, ...(phone ? { phone } : {}) });
        expect(result.success).toBe(valid[channel]);
        if (!result.success) {
          expect(result.error.issues.map((i) => i.path.join("."))).toEqual(["phone"]);
          expect(result.error.issues[0]?.message).toMatch(/telefone/i);
        }
      });
    }
  }

  it.each(["telefone", "whatsapp"] as const)("%s com telefone inválido continua recusado pelo formato do telefone", (channel) => {
    const result = triageSubmissionSchema.safeParse({ ...base, contactChannel: channel, phone: "123" });
    expect(result.success).toBe(false);
  });

  it("e-mail com telefone opcional preenchido preserva o número", () => {
    const result = triageSubmissionSchema.safeParse({ ...base, contactChannel: "email", phone: "(61) 99999-8888" });
    expect(result.success && result.data.phone).toBe("61999998888");
  });
});

describe("POST /api/forms/triagem rejeita canal sem telefone independentemente da interface", () => {
  it.each(["whatsapp", "telefone"] as const)("422 com erro em phone para %s e nada é gravado", async (contactChannel) => {
    const triage = vi.fn(() => {
      throw new Error("não deve chegar ao caso de uso");
    });
    const withoutPhone = Object.fromEntries(Object.entries(validTriage).filter(([key]) => key !== "phone"));
    const res = await handleTriageSubmission(
      jsonRequest("/api/forms/triagem", { ...withoutPhone, contactChannel }, { "Idempotency-Key": crypto.randomUUID() }),
      { PUBLIC_SITE_ORIGIN: SITE },
      { turnstile: passTurnstile, triage } as never
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; fields: Record<string, string> };
    expect(body.error).toBe("validation_failed");
    expect(Object.keys(body.fields)).toEqual(["phone"]);
    expect(triage).not.toHaveBeenCalled();
  });
});
