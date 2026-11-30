export type WebhookClaimResult =
  | { kind: "claimed"; token: string }
  | { kind: "already_processed" }
  | { kind: "currently_processing" }
  | { kind: "resumed"; token: string }
  | { kind: "dead_letter" };

export interface EventIdempotencyRepository {
  claimOrResume(input: {
    provider: "asaas" | "mercadopago";
    eventId: string;
    eventType: string;
    signatureOk: boolean;
    now: Date;
    leaseSeconds: number;
    maxAttempts: number;
  }): Promise<WebhookClaimResult>;

  /**
   * Conclusão com fencing: só altera a linha se `token` ainda for o do titular atual do lease. Devolve `false`
   * (sem alterar nada) quando outro worker assumiu depois do vencimento do lease.
   */
  markProcessed(provider: string, eventId: string, token: string, chargeId: string | null): Promise<boolean>;
  markIgnored(provider: string, eventId: string, token: string, reason: string): Promise<boolean>;
  markFailed(provider: string, eventId: string, token: string, errorCode: string): Promise<boolean>;
}
