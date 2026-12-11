import type { ContactSubmission } from "../../schemas/index.js";
import type { ContactRepository } from "../ports/contact-repository.js";
import type { DeferTask, Notifier } from "../ports/notifier.js";
import type { UseCaseResult } from "../ports/result.js";
import { generateReferenceCode } from "../reference-code.js";
import { contactNotice } from "../emails/submission-notices.js";

/** Mensagens de contato seguem a mesma janela de retenção da triagem (RN-002 estendida). */
export const CONTACT_RETENTION_DAYS = 180;

export interface SubmitContactDeps {
  repo: ContactRepository;
  notifier: Notifier | null;
  /** Quando presente, o aviso à equipe sai depois da resposta: o usuário não espera o Resend. */
  defer?: DeferTask;
  now?: () => Date;
}

export async function submitContact(
  input: ContactSubmission,
  idempotencyKey: string,
  deps: SubmitContactDeps
): Promise<UseCaseResult<{ referenceCode: string }, "contact_persistence_failed">> {
  const now = deps.now?.() ?? new Date();

  let outcome: { referenceCode: string; created: boolean };
  try {
    outcome = await deps.repo.createWithConsent({
      referenceCode: generateReferenceCode("CTT"),
      idempotencyKey,
      contact: {
        subject: input.subject,
        contactPlaintext: JSON.stringify({ fullName: input.fullName, email: input.email, phone: input.phone }),
        messagePlaintext: input.message,
        retentionUntil: new Date(now.getTime() + CONTACT_RETENTION_DAYS * 24 * 60 * 60 * 1000),
      },
      consent: {
        purpose: "retorno_de_contato_institucional",
        policyVersion: input.policyVersion,
        originRoute: "/contato/",
        grantedAt: now,
      },
    });
  } catch (cause) {
    return { ok: false, kind: "infrastructure", error: "contact_persistence_failed", retryable: true, cause };
  }

  if (outcome.created && deps.notifier) {
    // Conteúdo completo e resposta direta à pessoa: a equipe atende só pelo e-mail (decisão de 11/12/2026).
    const notice = contactNotice(input, outcome.referenceCode);
    const notification = deps.notifier.notifyStaff(notice.subject, notice.text, notice.html, { replyTo: notice.replyTo });
    // O registro já está gravado; falha de e-mail é logada pelo adaptador e não altera a resposta.
    if (deps.defer) await deps.defer(notification);
    else await notification;
  }

  return { ok: true, value: { referenceCode: outcome.referenceCode } };
}
