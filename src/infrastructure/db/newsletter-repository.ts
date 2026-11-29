import { and, eq, gt, inArray, lte, sql } from "drizzle-orm";
import type { NewsletterRepository } from "../../application/ports/newsletter-repository.js";
import type { EncryptionProvider } from "../../application/ports/encryption-provider.js";
import type { KeyedHasher } from "../crypto/hashing.js";
import type { Database } from "./db.js";
import { newsletterSendReservations, newsletterSubscriptions } from "./schema.js";

/** Chave do advisory lock de transação que serializa a contagem/reserva do teto global (≠ MIGRATION_LOCK_KEY). */
const SEND_QUOTA_LOCK_KEY = 727_246_002;

/** Estados que aceitam (re)envio de confirmação. bounced/suppressed protegem a reputação do domínio. */
const RESUBSCRIBABLE = new Set(["pending", "unsubscribed"]);

export function createDrizzleNewsletterRepository(
  db: Pick<Database, "transaction" | "update">,
  enc: EncryptionProvider,
  hashEmail: KeyedHasher
): NewsletterRepository {
  return {
    async upsertPending({
      email,
      policyVersion,
      consentedAt,
      confirmTokenHash,
      confirmExpiresAt,
      unsubscribeTokenHash,
      unsubscribeExpiresAt,
      resendCooldownSeconds,
      sendQuota,
      now,
    }) {
      const emailHash = await hashEmail(email);

      return db.transaction(async (tx) => {
        /**
         * Teto global em janela móvel. Chamado só quando um e-mail precisaria ser enviado, antes de qualquer escrita.
         * O lock de transação serializa contagem + reserva entre IPs e instâncias; usa o relógio do banco, único e
         * compartilhado. Linhas fora da janela são apagadas aqui mesmo (a tabela nunca passa de `limit` linhas).
         */
        const hasQuota = async (): Promise<boolean> => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(${SEND_QUOTA_LOCK_KEY}::bigint)`);
          await tx
            .delete(newsletterSendReservations)
            .where(lte(newsletterSendReservations.reservedAt, sql`now() - make_interval(secs => ${sendQuota.windowSeconds})`));
          const [row] = await tx
            .select({ used: sql<number>`count(*)::int` })
            .from(newsletterSendReservations);
          // Fail-closed: sem contagem não há como provar que ainda existe cota.
          return row !== undefined && row.used < sendQuota.limit;
        };
        const reserve = async (): Promise<void> => {
          await tx.insert(newsletterSendReservations).values({});
        };

        const [existing] = await tx
          .select({
            id: newsletterSubscriptions.id,
            status: newsletterSubscriptions.status,
            confirmSentAt: newsletterSubscriptions.confirmSentAt,
            purgedAt: newsletterSubscriptions.purgedAt,
          })
          .from(newsletterSubscriptions)
          .where(eq(newsletterSubscriptions.emailHash, emailHash))
          .for("update");

        if (!existing) {
          if (!(await hasQuota())) return { kind: "quota_exhausted" as const };
          const id = crypto.randomUUID();
          const cipher = await enc.encrypt(email, { entityType: "newsletter_subscription", entityId: id, field: "email" });
          const [row] = await tx
            .insert(newsletterSubscriptions)
            .values({
              id,
              emailHash,
              emailCipher: cipher.ciphertext,
              emailIv: cipher.iv,
              keyVersion: cipher.keyVersion,
              status: "pending",
              confirmTokenHash,
              confirmExpiresAt,
              unsubscribeTokenHash,
              unsubscribeExpiresAt,
              confirmSentAt: now,
              policyVersion,
              consentedAt,
            })
            .onConflictDoNothing({ target: newsletterSubscriptions.emailHash })
            .returning({ id: newsletterSubscriptions.id });
          if (!row) return { kind: "no_action" as const };
          await reserve();
          return { kind: "confirmation_required" as const };
        }

        if (!RESUBSCRIBABLE.has(existing.status)) return { kind: "no_action" as const };

        const cooldownEndsAt = existing.confirmSentAt
          ? existing.confirmSentAt.getTime() + resendCooldownSeconds * 1000
          : 0;
        if (cooldownEndsAt > now.getTime()) return { kind: "no_action" as const };
        if (!(await hasQuota())) return { kind: "quota_exhausted" as const };

        // Linha anonimizada pela retenção (só email_hash): quem se inscreve de novo reabre o consentimento, então o
        // e-mail volta a ser guardado cifrado, como em uma inscrição nova.
        const restored = existing.purgedAt
          ? await enc.encrypt(email, { entityType: "newsletter_subscription", entityId: existing.id, field: "email" })
          : null;

        await tx
          .update(newsletterSubscriptions)
          .set({
            ...(restored
              ? { emailCipher: restored.ciphertext, emailIv: restored.iv, keyVersion: restored.keyVersion, purgedAt: null }
              : {}),
            status: "pending",
            confirmTokenHash,
            confirmExpiresAt,
            unsubscribeTokenHash,
            unsubscribeExpiresAt,
            confirmSentAt: now,
            policyVersion,
            consentedAt,
            unsubscribedAt: null,
          })
          .where(eq(newsletterSubscriptions.id, existing.id));
        await reserve();
        return { kind: "confirmation_required" as const };
      });
    },

    async confirm(confirmTokenHash, now) {
      const rows = await db
        .update(newsletterSubscriptions)
        .set({ status: "confirmed", confirmedAt: now, confirmTokenHash: null, confirmExpiresAt: null })
        .where(
          and(
            eq(newsletterSubscriptions.confirmTokenHash, confirmTokenHash),
            eq(newsletterSubscriptions.status, "pending"),
            gt(newsletterSubscriptions.confirmExpiresAt, now)
          )
        )
        .returning({ id: newsletterSubscriptions.id });
      return rows.length > 0;
    },

    async unsubscribe(unsubscribeTokenHash, now) {
      const rows = await db
        .update(newsletterSubscriptions)
        .set({
          status: "unsubscribed",
          unsubscribedAt: now,
          unsubscribeTokenHash: null,
          unsubscribeExpiresAt: null,
          confirmTokenHash: null,
          confirmExpiresAt: null,
        })
        .where(
          and(
            eq(newsletterSubscriptions.unsubscribeTokenHash, unsubscribeTokenHash),
            inArray(newsletterSubscriptions.status, ["pending", "confirmed"]),
            gt(newsletterSubscriptions.unsubscribeExpiresAt, now)
          )
        )
        .returning({ id: newsletterSubscriptions.id });
      return rows.length > 0;
    },
  };
}
