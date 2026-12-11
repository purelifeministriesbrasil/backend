/**
 * Notificações transacionais. Implementações NUNCA lançam: devolvem `false` em falha
 * para que a persistência já concluída não seja desfeita por indisponibilidade do provedor.
 * Desde 11/12/2026 (decisão da coordenação), os avisos de triagem e contato à equipe levam o conteúdo completo,
 * para o atendimento ser feito só pelo e-mail; `replyTo` aponta para quem enviou o formulário.
 */
export interface NotifyOptions {
  /** Endereço que recebe a resposta quando a equipe clica em "Responder". Já validado no formulário. */
  replyTo?: string;
}

export interface Notifier {
  /** `html` é opcional: sem ele o adaptador gera a versão com a identidade visual a partir de `text`. */
  notifyStaff(subject: string, text: string, html?: string, options?: NotifyOptions): Promise<boolean>;
  sendToRecipient(to: string, subject: string, text: string, html?: string): Promise<boolean>;
}

/**
 * Agenda trabalho para depois da resposta HTTP (no Worker: `executionCtx.waitUntil`).
 * Resolve assim que o trabalho foi agendado; fora do runtime Workers pode aguardá-lo inline.
 */
export type DeferTask = (task: Promise<unknown>) => Promise<void>;
