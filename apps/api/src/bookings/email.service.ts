import { Inject, Injectable, Logger } from "@nestjs/common";
import { CONFIG, type Config } from "../config.js";

/** Plain-text email through Resend. Off without a key: callers show the link to copy instead. */
@Injectable()
export class EmailService {
  private readonly log = new Logger("Email");
  constructor(@Inject(CONFIG) private readonly cfg: Config) {}

  get enabled() { return !!this.cfg.RESEND_API_KEY && !!this.cfg.EMAIL_FROM; }

  /**
   * "sent", "refused" (it never will be, e.g. a bad address) or "later" (worth another try). Never throws.
   * The same key within a day is sent once.
   */
  async send(m: { to: string; subject: string; text: string; replyTo?: string | null; key: string }): Promise<"sent" | "refused" | "later"> {
    if (!this.enabled) return "refused";
    try {
      const res = await fetch(`${this.cfg.RESEND_API_BASE}/emails`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.cfg.RESEND_API_KEY}`, "content-type": "application/json", "idempotency-key": m.key },
        body: JSON.stringify({ from: this.cfg.EMAIL_FROM, to: m.to, subject: m.subject, text: m.text, ...(m.replyTo ? { reply_to: m.replyTo } : {}) }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return "sent";
      this.log.warn(`email ${m.key} → ${res.status}`); // never the address
      return res.status === 400 || res.status === 422 ? "refused" : "later"; // others: a wrong key, a limit, or their side
    } catch (e) {
      this.log.warn(`email ${m.key} failed: ${(e as Error).name}`);
      return "later";
    }
  }
}
