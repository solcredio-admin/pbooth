"use client";
import { useEffect, useState } from "react";
import { send } from "@/lib/client-api";
import { peso } from "@/lib/peso";
import { PrivacyNotice } from "./PrivacyNotice";

interface Page {
  status: "REQUESTED" | "QUOTED" | "CONFIRMED" | "EXPIRED" | "DECLINED"; eventName: string; startsAt: string; endsAt: string; timeZone: string; venueName: string | null;
  quote: { totalCentavos: number; depositCentavos: number; message: string | null; expiresAt: string } | null; payUrl: string | null; businessName: string | null; email: string | null;
}
const HEAD = { REQUESTED: "We got your request.", QUOTED: "Your quote.", CONFIRMED: "You're booked.", EXPIRED: "This quote has ended.", DECLINED: "We can't take this one." };

// Someone's own booking: the quote, the deposit button, and whether it arrived. Checks again while open.
export function BookingPage({ token }: { token: string }) {
  const [b, setB] = useState<Page | null>(null);
  const [problem, setProblem] = useState<"missing" | "unreachable" | null>(null);
  useEffect(() => {
    const load = async () => {
      if (document.visibilityState !== "visible") return;
      const r = await send<Page>("GET", `/book/${encodeURIComponent(token)}`);
      if (r.ok) { setB(r.data); setProblem(null); } else setProblem(r.status === 404 || r.status === 400 ? "missing" : "unreachable");
    };
    void load();
    const t = setInterval(load, 15_000);
    document.addEventListener("visibilitychange", load);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", load); };
  }, [token]);

  if (problem === "missing") return <section className="hero compact"><h1>Nothing here.</h1><p className="cap">Check the link. Details are also erased some time after a request or an event.</p></section>;
  if (!b) return <section className="hero compact"><h1 aria-live="polite">{problem ? "Can't load it right now." : "One moment…"}</h1></section>;
  const at = (iso: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-PH", { timeZone: b.timeZone, ...o }).format(new Date(iso));
  const q = b.quote;
  return (
    <>
      <section className="hero compact"><span className="cap">{b.businessName}</span><h1 aria-live="polite">{HEAD[b.status]}</h1>
        <p className="cap">{b.status === "REQUESTED" ? "We'll check the date and send you a quote. Keep this page's address: it's how you get back here." : b.status === "EXPIRED" ? "The booth is no longer held for you. Write to us if you still want it." : b.status === "QUOTED" ? "Pay the deposit to book it." : ""}</p></section>
      <main className="narrow">
        <section className="host" aria-label="Your booking"><div className="panel">
          <dl className="kv">
            <dt>Event</dt><dd>{b.eventName}</dd>
            <dt>When</dt><dd>{at(b.startsAt, { dateStyle: "full" })}, {at(b.startsAt, { timeStyle: "short" })} to {at(b.endsAt, { timeStyle: "short" })}</dd>
            {b.venueName && <><dt>Where</dt><dd>{b.venueName}</dd></>}
            {q && <><dt>Price</dt><dd>{peso(q.totalCentavos)}</dd><dt>Deposit</dt><dd>{peso(q.depositCentavos)}{b.status === "CONFIRMED" && " · paid"}</dd></>}
            {q && b.status === "CONFIRMED" && <><dt>Left to pay</dt><dd>{peso(q.totalCentavos - q.depositCentavos)}</dd></>}
            {q && b.status === "QUOTED" && <><dt>Held until</dt><dd>{at(q.expiresAt, { dateStyle: "medium", timeStyle: "short" })}</dd></>}
          </dl>
          {q?.message && <p className="booking-note">{q.message}</p>}
          {b.payUrl && <div className="actions"><a className="btn" href={b.payUrl} rel="noreferrer">Pay the deposit of {peso(q!.depositCentavos)}</a></div>}
          {b.payUrl && <p className="cap center">You pay on PayMongo&apos;s page. Come back here after: this page shows when it arrived.</p>}
          {problem && <p className="cap err" role="alert">Can&apos;t reach us right now. This may be out of date.</p>}
        </div></section>
        {b.email && <p className="cap center">Questions, or to cancel: <a href={`mailto:${b.email}`}>{b.email}</a></p>}
        {b.businessName && b.email && <details><summary className="cap">Privacy notice</summary><PrivacyNotice business={b.businessName} email={b.email} /></details>}
      </main>
    </>
  );
}
