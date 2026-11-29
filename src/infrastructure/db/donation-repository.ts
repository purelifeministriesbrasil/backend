import { and, eq, isNull, lte, notExists, or, sql } from "drizzle-orm";
import type {
  ChargeCreationClaim,
  ChargeRepository,
  DonationRepository,
  StoredCharge,
} from "../../application/ports/donation-repository.js";
import type { EncryptionProvider } from "../../application/ports/encryption-provider.js";
import type { PaymentProviderName } from "../../application/ports/payment-gateway.js";
import type { ChargeStatus } from "../../domains/donations/state-machine.js";
import type { KeyedHasher } from "../crypto/hashing.js";
import type { Database } from "./db.js";
import { auditEvents, donationIntents, paymentCharges } from "./schema.js";

type ChargeRow = typeof paymentCharges.$inferSelect;

function toStoredCharge(row: ChargeRow): StoredCharge {
  return {
    chargeId: row.id,
    provider: row.provider as PaymentProviderName,
    providerChargeId: row.providerChargeId,
    amountCents: row.amountCents,
    status: row.status as ChargeStatus,
    pixCopyPaste: row.pixCopyPaste,
    expiresAt: row.expiresAt,
  };
}

export function createDrizzleDonationRepository(
  db: Pick<Database, "select" | "insert" | "update">,
  enc: EncryptionProvider,
  hashEmail: KeyedHasher
): DonationRepository {
  async function firstCharge(intentId: string): Promise<StoredCharge | null> {
    const [row] = await db
      .select()
      .from(paymentCharges)
      .where(and(eq(paymentCharges.donationIntentId, intentId), eq(paymentCharges.attemptNumber, 1)));
    return row ? toStoredCharge(row) : null;
  }

  const repository: DonationRepository = {
    async findOrCreateIntent({ idempotencyKey, amountCents, frequency, donorEmail }) {
      const id = crypto.randomUUID();
      const emailFields = donorEmail
        ? await (async () => {
            const cipher = await enc.encrypt(donorEmail, { entityType: "donation_intent", entityId: id, field: "email" });
            return {
              donorEmailHash: await hashEmail(donorEmail),
              donorEmailCipher: cipher.ciphertext,
              donorEmailIv: cipher.iv,
              keyVersion: cipher.keyVersion,
            };
          })()
        : {};

      const [inserted] = await db
        .insert(donationIntents)
        .values({ id, idempotencyKey, amountCents, frequency, ...emailFields })
        .onConflictDoNothing({ target: donationIntents.idempotencyKey })
        .returning({ id: donationIntents.id });

      if (inserted) {
        return { intentId: inserted.id, amountCents, frequency, created: true, existingCharge: null };
      }

      const [existing] = await db
        .select({
          id: donationIntents.id,
          amountCents: donationIntents.amountCents,
          frequency: donationIntents.frequency,
        })
        .from(donationIntents)
        .where(eq(donationIntents.idempotencyKey, idempotencyKey));
      if (!existing) throw new Error("donation_idempotency_unresolved");

      return {
        intentId: existing.id,
        amountCents: existing.amountCents,
        frequency: existing.frequency as "one_time" | "monthly",
        created: false,
        existingCharge: await firstCharge(existing.id),
      };
    },

    findFirstCharge: firstCharge,

    async claimChargeCreation(intentId, leaseMs): Promise<ChargeCreationClaim> {
      const token = crypto.randomUUID();
      // Uma única instrução atômica (sem transação aberta durante a chamada ao provedor): reserva só se não houver
      // lease vigente nem cobrança. `now()` é o relógio do banco, comum a todas as instâncias do Worker.
      const [row] = await db
        .update(donationIntents)
        .set({
          chargeCreationToken: token,
          chargeCreationLeaseUntil: sql`now() + make_interval(secs => ${leaseMs / 1000})`,
        })
        .where(
          and(
            eq(donationIntents.id, intentId),
            or(isNull(donationIntents.chargeCreationLeaseUntil), lte(donationIntents.chargeCreationLeaseUntil, sql`now()`)),
            notExists(
              db
                .select({ one: sql`1` })
                .from(paymentCharges)
                .where(and(eq(paymentCharges.donationIntentId, intentId), eq(paymentCharges.attemptNumber, 1)))
            )
          )
        )
        .returning({ token: donationIntents.chargeCreationToken });
      return row?.token ? { claimed: true, token: row.token } : { claimed: false };
    },

    async releaseChargeCreation(intentId, token) {
      // Fencing: só o titular atual (mesmo token) libera; um titular atrasado não derruba o lease de quem assumiu.
      const rows = await db
        .update(donationIntents)
        .set({ chargeCreationToken: null, chargeCreationLeaseUntil: null })
        .where(and(eq(donationIntents.id, intentId), eq(donationIntents.chargeCreationToken, token)))
        .returning({ id: donationIntents.id });
      return rows.length > 0;
    },

    async saveFirstCharge({ intentId, provider, providerChargeId, amountCents, pixCopyPaste, expiresAt }) {
      const [row] = await db
        .insert(paymentCharges)
        .values({
          donationIntentId: intentId,
          attemptNumber: 1,
          provider,
          providerChargeId,
          method: "pix",
          amountCents,
          status: "pending",
          expiresAt,
          pixCopyPaste,
        })
        .onConflictDoNothing({ target: [paymentCharges.donationIntentId, paymentCharges.attemptNumber] })
        .returning();
      if (row) return toStoredCharge(row);

      const winner = await firstCharge(intentId);
      if (!winner) throw new Error("charge_insert_unresolved");
      return winner;
    },
  };
  return repository;
}

export function createDrizzleChargeRepository(db: Pick<Database, "select" | "update" | "insert">): ChargeRepository {
  return {
    async findByProviderChargeId(provider, providerChargeId) {
      const [row] = await db
        .select({ id: paymentCharges.id, status: paymentCharges.status, amountCents: paymentCharges.amountCents })
        .from(paymentCharges)
        .where(and(eq(paymentCharges.provider, provider), eq(paymentCharges.providerChargeId, providerChargeId)));
      return row ? { id: row.id, status: row.status as ChargeStatus, amountCents: row.amountCents } : null;
    },

    async transitionStatus(chargeId, from, to, at) {
      const rows = await db
        .update(paymentCharges)
        .set({ status: to, ...(to === "confirmed" ? { confirmedAt: at } : {}) })
        .where(and(eq(paymentCharges.id, chargeId), eq(paymentCharges.status, from)))
        .returning({ id: paymentCharges.id });
      return rows.length > 0;
    },

    async recordAudit(action, entityId, metadata) {
      await db.insert(auditEvents).values({
        actor: "system",
        action,
        entityType: "payment_charge",
        entityId,
        metadata,
      });
    },
  };
}
