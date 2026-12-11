import type { TriageSubmission } from "../../schemas/index.js";
import type { TriageUnitOfWork } from "../ports/triage-unit-of-work.js";
import type { DeferTask, Notifier } from "../ports/notifier.js";
import type { UseCaseResult } from "../ports/result.js";
import { generateReferenceCode } from "../reference-code.js";
import { triageNotice } from "../emails/submission-notices.js";

/** Retenção canônica de 180 dias (§5.5, RN-002). */
export const TRIAGE_RETENTION_DAYS = 180;

export interface SubmitTriageDeps {
  uow: TriageUnitOfWork;
  notifier: Notifier | null;
  /** Quando presente, o aviso à equipe sai depois da resposta: o usuário não espera o Resend. */
  defer?: DeferTask;
  now?: () => Date;
}

export async function submitTriage(
  input: TriageSubmission,
  idempotencyKey: string,
  deps: SubmitTriageDeps
): Promise<UseCaseResult<{ referenceCode: string }, "triage_persistence_failed">> {
  const now = deps.now?.() ?? new Date();
  const retentionUntil = new Date(now.getTime() + TRIAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000);

  const contactData = {
    fullName: input.fullName,
    email: input.email,
    phone: input.phone,
    profile: input.profile,
  };

  let outcome: { referenceCode: string; created: boolean };
  try {
    outcome = await deps.uow.createSubmissionWithConsent({
      referenceCode: generateReferenceCode("PLM"),
      idempotencyKey,
      triage: {
        programInterest: input.programInterest,
        contactChannel: input.contactChannel,
        contactPlaintext: JSON.stringify(contactData),
        reportPlaintext: input.report || undefined,
        retentionUntil,
      },
      consent: {
        purpose: "avaliacao_e_contato_para_aconselhamento",
        policyVersion: input.policyVersion,
        originRoute: "/triagem/",
        grantedAt: now,
      },
    });
  } catch (cause) {
    // A causa segue em `cause` e é registrada (só o código) pela apresentação; ao cliente só chega um código estável e sem detalhes.
    return { ok: false, kind: "infrastructure", error: "triage_persistence_failed", retryable: true, cause };
  }

  if (outcome.created && deps.notifier) {
    // Conteúdo completo e resposta direta à pessoa: a equipe atende só pelo e-mail (decisão de 11/12/2026).
    const notice = triageNotice(input, outcome.referenceCode);
    const notification = deps.notifier.notifyStaff(notice.subject, notice.text, notice.html, { replyTo: notice.replyTo });
    // O registro já está gravado; falha de e-mail é logada pelo adaptador e não altera a resposta.
    if (deps.defer) await deps.defer(notification);
    else await notification;
  }

  return { ok: true, value: { referenceCode: outcome.referenceCode } };
}
