import type { UseCaseResult } from "./result.js";

export type PaymentProviderName = "asaas" | "mercadopago";

export interface CreatePixInput {
  amountCents: number;
  description: string;
  /** Ausente e `undefined` significam o mesmo: doação sem e-mail do doador. */
  donorEmail?: string | undefined;
  /**
   * Chave estável por intenção de doação. Só o Mercado Pago a recebe como header de idempotência;
   * o Asaas não a recebe (a existência de um header equivalente não está comprovada na documentação)
   * e é conciliado por `externalReference`.
   */
  idempotencyKey: string;
  /** Referência interna (id da intenção) gravada no provedor; o Asaas a usa para localizar cobrança já criada. */
  externalReference: string;
}

/** Sem imagem base64: a ilha cliente gera o QR localmente a partir do payload (§7.1). */
export interface CreatePixResult {
  providerChargeId: string;
  pixCopyPaste: string;
  expiresAt: string; // ISO 8601
}

export type PaymentEventType =
  | "payment.confirmed"
  | "payment.failed"
  | "payment.expired"
  | "payment.cancelled"
  | "payment.refunded"
  | "unknown";

export type VerifiedPaymentEvent = {
  provider: PaymentProviderName;
  eventId: string;
  eventType: PaymentEventType;
  providerChargeId: string;
  amountCents: number;
  occurredAt: string;
};

export type WebhookVerificationError = "invalid_signature" | "malformed_payload" | "gateway_unavailable";

export interface PaymentGateway {
  readonly provider: PaymentProviderName;
  createPix(input: CreatePixInput): Promise<UseCaseResult<CreatePixResult, "gateway_rejected" | "gateway_unavailable">>;
  verifyWebhook(input: {
    rawBody: string;
    headers: Headers;
    url: string;
  }): Promise<UseCaseResult<VerifiedPaymentEvent, WebhookVerificationError>>;
}
