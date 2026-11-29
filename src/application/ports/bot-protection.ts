/**
 * Porta de proteção anti-bot para formulários públicos (§7.3).
 * Isola a camada de aplicação de provedores específicos (e.g., Cloudflare Turnstile).
 */

/** O que a resposta do provedor precisa comprovar além de `success`: onde e para qual fluxo o desafio foi resolvido. */
export interface BotProtectionExpectations {
  /** Fluxo do formulário (ex.: "triage"); a resposta deve trazer exatamente esta ação. */
  action: string;
  /** Hostnames autorizados, em minúsculas e sem porta; a resposta deve trazer um deles. */
  hostnames: readonly string[];
  /** Se `true`, resposta sem `action` é rejeitada (produção); se `false`, é tolerada (chaves de teste). */
  requireAction: boolean;
}

export interface BotProtectionPort {
  verify(token: string, secretKey: string, ip?: string, expectations?: BotProtectionExpectations): Promise<boolean>;
}
