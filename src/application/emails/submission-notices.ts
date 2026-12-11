/**
 * Avisos à equipe com o conteúdo completo de triagens e contatos (decisão da coordenação de 11/12/2026).
 * A equipe pastoral atende só pelo e-mail: lê o aviso e clica em "Responder", que vai direto para a pessoa
 * (o adaptador envia `replyTo` com o e-mail informado no formulário). Pensado para leitura fácil:
 * letra grande, campos rotulados, relato em destaque e botões de WhatsApp e ligação.
 * O assunto começa com "[Triagem]" ou "[Contato]" para filtros do Gmail e buscas.
 * Funções puras sobre dados já validados.
 */
import type { ContactSubmission, TriageSubmission } from "../../schemas/index.js";
import { staffSubmissionEmail } from "./templates.js";

export interface SubmissionNotice {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly replyTo: string;
}

export const DEFAULT_SITE_ORIGIN = "https://purelifeministriesbrasil.org";

const PROGRAM_LABELS: Record<TriageSubmission["programInterest"], string> = {
  residencial: "Programa Residencial (presencial em Goiás)",
  online: "Online Vida Pura (homens)",
  esposas: "Online Vida Pura (esposas)",
  indefinido: "Ainda não sabe / precisa de orientação",
};

const PROFILE_LABELS: Record<TriageSubmission["profile"], string> = {
  para_mim: "Para a própria pessoa",
  para_meu_conjuge: "Para o esposo / cônjuge",
  para_um_familiar: "Para um familiar",
  sou_lider: "Pastor / líder orientando um membro",
};

const CHANNEL_LABELS: Record<TriageSubmission["contactChannel"], string> = {
  email: "E-mail",
  telefone: "Ligação telefônica",
  whatsapp: "WhatsApp",
};

const CONFIDENTIAL_NOTE =
  "Confidencial: este e-mail contém dados pessoais sensíveis. Não encaminhe e não copie para outros lugares.";

/** Remove quebras e caracteres de controle de texto livre usado no assunto do e-mail. */
function singleLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
}

/** Telefone já normalizado (só dígitos, "+" opcional) em formato internacional; sem país (até 11 dígitos), assume Brasil. */
function internationalDigits(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return !phone.startsWith("+") && digits.length <= 11 ? `55${digits}` : digits;
}

export function whatsappLink(phone: string): string {
  return `https://wa.me/${internationalDigits(phone)}`;
}

export function phoneLink(phone: string): string {
  return `tel:+${internationalDigits(phone)}`;
}

/** Botões de WhatsApp e ligação, com o canal preferido primeiro. Sem telefone, nenhum botão. */
function phoneActions(phone: string | undefined, preferCall: boolean): { label: string; url: string }[] {
  if (!phone) return [];
  const whatsapp = { label: "Abrir conversa no WhatsApp", url: whatsappLink(phone) };
  const call = { label: `Ligar para ${phone}`, url: phoneLink(phone) };
  return preferCall ? [call, whatsapp] : [whatsapp, call];
}

function replyHint(email: string): string {
  return `Para responder por e-mail, clique em "Responder": a mensagem vai direto para ${email}.`;
}

export function triageNotice(
  input: TriageSubmission,
  referenceCode: string,
  siteOrigin: string = DEFAULT_SITE_ORIGIN
): SubmissionNotice {
  const program = PROGRAM_LABELS[input.programInterest];
  const fields = [
    { label: "Nome", value: input.fullName },
    { label: "Prefere ser contatado por", value: CHANNEL_LABELS[input.contactChannel] },
    { label: "Telefone", value: input.phone ?? "não informado" },
    { label: "E-mail", value: input.email },
    { label: "Programa de interesse", value: program },
    { label: "Para quem é o atendimento", value: PROFILE_LABELS[input.profile] },
    { label: "Código", value: referenceCode },
  ];
  const intro = `Uma pessoa pediu ajuda pelo formulário de triagem do site. ${replyHint(input.email)}`;
  const quote = { label: "Relato", text: input.report ?? "A pessoa não escreveu relato." };
  const email = staffSubmissionEmail({
    siteOrigin,
    heading: "Nova triagem confidencial",
    intro,
    fields,
    quote,
    actions: phoneActions(input.phone, input.contactChannel === "telefone"),
    note: CONFIDENTIAL_NOTE,
  });
  return {
    subject: `[Triagem] ${singleLine(input.fullName)} — ${program} (${referenceCode})`,
    text: email.text,
    html: email.html,
    replyTo: input.email,
  };
}

export function contactNotice(
  input: ContactSubmission,
  referenceCode: string,
  siteOrigin: string = DEFAULT_SITE_ORIGIN
): SubmissionNotice {
  const fields = [
    { label: "Nome", value: input.fullName },
    { label: "Assunto", value: input.subject },
    { label: "Telefone", value: input.phone ?? "não informado" },
    { label: "E-mail", value: input.email },
    { label: "Código", value: referenceCode },
  ];
  const email = staffSubmissionEmail({
    siteOrigin,
    heading: "Nova mensagem pelo site",
    intro: `Uma nova mensagem chegou pelo Fale Conosco. ${replyHint(input.email)}`,
    fields,
    quote: { label: "Mensagem", text: input.message },
    actions: phoneActions(input.phone, false),
    note: "Mensagem recebida pelo formulário Fale Conosco do site.",
  });
  return {
    subject: `[Contato] ${singleLine(input.subject)} — ${singleLine(input.fullName)} (${referenceCode})`,
    text: email.text,
    html: email.html,
    replyTo: input.email,
  };
}
