import { z } from "zod/mini";
import { emailSchema, phoneSchema, policyVersionSchema, turnstileTokenSchema } from "../common/schema.js";

export const triageSubmissionSchema = z
  .strictObject({
    isAdult: z.literal(true, { error: "Este formulário é destinado a maiores de 18 anos." }),
    programInterest: z.enum(["residencial", "online", "esposas", "indefinido"]),
    profile: z.enum(["para_mim", "para_meu_conjuge", "para_um_familiar", "sou_lider"]),

    fullName: z.string().check(z.trim(), z.minLength(2, "Nome deve ter pelo menos 2 caracteres"), z.maxLength(120)),
    email: emailSchema,
    phone: z.optional(phoneSchema),
    contactChannel: z.enum(["email", "telefone", "whatsapp"]),

    /** Opcional por desenho: ninguém é obrigado a relatar nada para pedir ajuda. */
    report: z.optional(z.string().check(z.trim(), z.maxLength(2000, "Relato não pode exceder 2000 caracteres"))),

    consent: z.literal(true, { error: "É necessário concordar com a Política de Privacidade." }),
    policyVersion: policyVersionSchema,
    turnstileToken: turnstileTokenSchema,
  })
  .check(
    // Telefone ou WhatsApp como canal exige um número; o e-mail (sempre obrigatório) cobre o canal "email".
    z.refine((data) => data.contactChannel === "email" || data.phone !== undefined, {
      message: "Informe um telefone para ser contatado por telefone ou WhatsApp, ou escolha o canal e-mail.",
      path: ["phone"],
    })
  );
