"use client";
import { useEffect, useState, type FormEvent } from "react";
import { send } from "@/lib/client-api";
import { PrivacyNotice } from "./PrivacyNotice";

interface About { open: boolean; businessName: string | null; email: string | null }

// The public request form. Their private page (/book/<token>) follows from here.
export function BookForm() {
  const [about, setAbout] = useState<About | "unreachable" | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { void send<About>("GET", "/book").then((r) => setAbout(r.ok ? r.data : "unreachable")); }, []);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true); setErrors({}); setMsg("");
    const r = await send<{ token: string }>("POST", "/book", { ...Object.fromEntries(f), consent: f.get("consent") === "on" });
    if (r.ok) { location.assign(`/book/${r.data.token}`); return; }
    setBusy(false); setErrors(r.fields);
    setMsg(r.status === 429 ? "That's a lot of requests. Try again in an hour." : r.message);
  }
  if (!about) return <section className="hero compact"><h1 aria-live="polite">One moment…</h1></section>;
  if (about === "unreachable") return <section className="hero compact"><h1>Can&apos;t load the form.</h1><p className="cap">Check your connection and reload the page.</p></section>;
  if (!about.open) return <section className="hero compact"><h1>Not taking requests right now.</h1>{about.email && <p className="cap">Write to <a href={`mailto:${about.email}`}>{about.email}</a>.</p>}</section>;

  const field = (name: string, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}, wide = false) => (
    <label className={"field" + (wide ? " wide" : "")}><span>{label}</span>
      <input name={name} required aria-invalid={!!errors[name]} aria-describedby={errors[name] ? `${name}-err` : undefined} {...props} />
      {errors[name] && <span id={`${name}-err`} className="err">{errors[name]}</span>}
    </label>
  );
  return (
    <>
      <section className="hero compact"><span className="cap">{about.businessName}</span><h1>Book a photo booth.</h1><p className="cap">Tell us about your event. We&apos;ll send you a quote; nothing is booked until you pay the deposit.</p></section>
      <main className="narrow">
        <section className="host" aria-label="Your request"><div className="panel">
          <form className="form" onSubmit={submit}>
            <div className="fields">
              {field("eventName", "Event", { maxLength: 120, placeholder: "Ana's birthday" }, true)}
              {field("date", "Date", { type: "date" })}
              <div className="field-pair">{field("startTime", "From", { type: "time" })}{field("endTime", "Until", { type: "time" })}</div>
              {field("venueName", "Venue", { maxLength: 160 })}
              {field("venueAddress", "Address (optional)", { maxLength: 300, required: false })}
              {field("name", "Your name", { maxLength: 120, autoComplete: "name" }, true)}
              {field("email", "Email", { type: "email", maxLength: 254, autoComplete: "email" })}
              {field("phone", "Phone", { type: "tel", maxLength: 40, autoComplete: "tel" })}
              <label className="field wide"><span>Anything else? (optional)</span><textarea name="notes" rows={4} maxLength={1000} /></label>
              <label className="trap" aria-hidden="true">Website<input name="website" tabIndex={-1} autoComplete="off" /></label>
              <details className="wide" open><summary className="cap">Privacy notice</summary><PrivacyNotice business={about.businessName!} email={about.email!} /></details>
              <label className="check wide"><input name="consent" type="checkbox" required /><span>I&apos;ve read the privacy notice and agree to you using my details this way.</span></label>
            </div>
            <div className="form-foot">
              <button className="btn" type="submit" disabled={busy}>{busy ? "Sending…" : "Send request"}</button>
              {msg && <span className="cap err" role="alert">{msg}</span>}
            </div>
          </form>
        </div></section>
      </main>
    </>
  );
}
