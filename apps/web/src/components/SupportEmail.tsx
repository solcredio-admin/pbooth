"use client";
import { useState, type FormEvent } from "react";
import { send } from "@/lib/client-api";

export function SupportEmail({ email }: { email: string | null }) {
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    const r = await send("PUT", "/settings", { supportEmail: new FormData(e.currentTarget).get("supportEmail") });
    setBusy(false);
    setStatus(r.ok ? { ok: true, text: "Saved." } : { ok: false, text: r.fields.supportEmail ?? r.message });
  }
  return (
    <form className="form" onSubmit={submit}>
      <div className="fields">
        <label className="field wide"><span>Support email</span><input name="supportEmail" type="email" maxLength={254} defaultValue={email ?? ""} /><span className="hint">Shown with the guest&apos;s payment reference. Leave empty to show none</span></label>
      </div>
      <div className="form-foot">
        <button className="btn" type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
        <span className={"cap status " + (status?.ok ? "ok" : "bad")} role="status">{status?.text}</span>
      </div>
    </form>
  );
}
