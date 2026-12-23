/** Sends one text message. Implementations throw on failure; callers decide whether to retry. */
export interface SmsProvider {
  /** `to` is E.164. */
  send(to: string, text: string): Promise<void>;
}
