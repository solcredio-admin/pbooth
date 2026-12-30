"use client";
import { useState, type FormEvent } from "react";
import { send } from "@/lib/client-api";

export interface AppSettings { supportEmail: string | null; bookingsOpen: boolean; businessName: string | null }

export function BookingSettings({ settings }: { settings: AppSettings }) {
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    const r = await send("PUT", "/settings", { businessName: f.get("businessName"), bookingsOpen: f.get("bookingsOpen") === "on" });
    setBusy(false);
    setStatus(r.ok ? { ok: true, text: "Saved." } : { ok: false, text: r.fields.businessName ?? r.message });
  }
  return (
    <form className="form" onSubmit={submit}>
      <div className="fields">
        <label className="field wide"><span>Business name</span><input name="businessName" maxLength={120} defaultValue={settings.businessName ?? ""} /><span className="hint">Who the privacy notice on the form speaks for. People write to the support email (Guest help) about their details</span></label>
        <label className="check wide"><input name="bookingsOpen" type="checkbox" defaultChecked={settings.bookingsOpen} /><span>Take booking requests at <a href="/book" target="_blank">/book</a></span></label>
      </div>
      <div className="form-foot">
        <button className="btn" type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
        <span className={"cap status " + (status?.ok ? "ok" : "bad")} role="status">{status?.text}</span>
      </div>
    </form>
  );
}
