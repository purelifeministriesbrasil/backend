import { describe, it, expect } from "vitest";
import { contactNotice, phoneLink, triageNotice, whatsappLink } from "../src/application/emails/submission-notices.js";

const triage = {
  isAdult: true,
  programInterest: "esposas",
  profile: "para_meu_conjuge",
  fullName: "Ana\r\nBcc: x@y.z",
  email: "ana@example.com",
  phone: "61999998888",
  contactChannel: "whatsapp",
  consent: true,
  policyVersion: "2026-09-19",
  turnstileToken: "t",
} as const;

describe("avisos completos à equipe", () => {
  it("monta links de WhatsApp e ligação com +55 quando o número não tem código do país", () => {
    expect(whatsappLink("61999998888")).toBe("https://wa.me/5561999998888");
    expect(whatsappLink("+351912345678")).toBe("https://wa.me/351912345678");
    expect(phoneLink("61999998888")).toBe("tel:+5561999998888");
  });

  it("triagem: assunto [Triagem] em uma linha, rótulos legíveis, botões e aviso sem relato", () => {
    const notice = triageNotice(triage as never, "PLM-AAAA-BBBB");
    expect(notice.replyTo).toBe("ana@example.com");
    expect(notice.subject).toBe("[Triagem] Ana Bcc: x@y.z — Online Vida Pura (esposas) (PLM-AAAA-BBBB)");
    expect(notice.subject).not.toMatch(/[\r\n]/);
    expect(notice.text).toContain("Para quem é o atendimento: Para o esposo / cônjuge");
    expect(notice.text).toContain("A pessoa não escreveu relato.");
    expect(notice.text).toContain("Confidencial");
    expect(notice.html).toContain("font-size:18px");
    // WhatsApp preferido: botão dele vem antes do de ligação.
    expect(notice.html.indexOf("https://wa.me/5561999998888")).toBeLessThan(notice.html.indexOf("tel:+5561999998888"));
  });

  it("triagem por telefone põe o botão de ligar primeiro; sem telefone não há botões", () => {
    const call = triageNotice({ ...triage, contactChannel: "telefone" } as never, "PLM-AAAA-BBBB");
    expect(call.html.indexOf("tel:+5561999998888")).toBeLessThan(call.html.indexOf("https://wa.me/"));
    const none = triageNotice({ ...triage, contactChannel: "email", phone: undefined, report: "Preciso de ajuda" } as never, "PLM-AAAA-BBBB");
    expect(none.html).not.toContain("wa.me");
    expect(none.html).not.toContain("tel:");
    expect(none.text).toContain("Relato:\nPreciso de ajuda");
  });

  it("escapa HTML do relato e do nome", () => {
    const notice = triageNotice({ ...triage, fullName: "<b>Ana</b>", report: "<script>x</script>" } as never, "PLM-AAAA-BBBB");
    expect(notice.html).not.toContain("<script>");
    expect(notice.html).not.toContain("<b>Ana</b>");
    expect(notice.html).toContain("&lt;script&gt;");
  });

  it("contato: assunto [Contato], mensagem completa e resposta para quem escreveu", () => {
    const notice = contactNotice(
      {
        fullName: "Maria",
        email: "maria@example.com",
        subject: "Comprar livro",
        message: "Quero comprar o livro.",
        consent: true,
        policyVersion: "2026-09-19",
        turnstileToken: "t",
      } as never,
      "CTT-AAAA-BBBB"
    );
    expect(notice.subject).toBe("[Contato] Comprar livro — Maria (CTT-AAAA-BBBB)");
    expect(notice.replyTo).toBe("maria@example.com");
    expect(notice.text).toContain("Quero comprar o livro.");
    expect(notice.text).toContain("Telefone: não informado");
    expect(notice.html).not.toContain("tel:");
  });
});
