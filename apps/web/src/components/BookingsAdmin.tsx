"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";
import { send } from "@/lib/client-api";
import { peso } from "@/lib/peso";
import { can, useMe } from "@/lib/roles";

interface Booking {
  id: string; status: "REQUESTED" | "QUOTED" | "CONFIRMED" | "EXPIRED" | "DECLINED"; name: string | null; email: string | null; phone: string | null; eventName: string | null; venueName: string | null; venueAddress: string | null; notes: string | null;
  startsAt: string; endsAt: string; timeZone: string; boothId: string | null; message: string | null; totalCentavos: number | null; depositCentavos: number | null; paidCentavos: number; quoteExpiresAt: string | null; attention: string | null;
  eventId: string | null; event: { name: string } | null; eraseAfter: string; erasedAt: string | null; createdAt: string; link: string | null;
}
export interface BookingList { items: Booking[]; booths: { id: string; name: string }[]; open: boolean; formUrl: string; canPay: boolean; canEmail: boolean }
const LABEL = { REQUESTED: "New request", QUOTED: "Quoted", CONFIRMED: "Booked", EXPIRED: "Quote ended", DECLINED: "Declined" };

export function BookingsAdmin({ data }: { data: BookingList }) {
  const admin = can(useMe().role).admin;
  return (
    <section className="host" aria-label="Bookings"><div className="panel">
      <p className="cap">{data.open ? <>People ask for a booth at <a href={data.formUrl} target="_blank">{data.formUrl}</a>.</> : <>The request form is off.{admin && <> Turn it on in <Link href="/settings">Settings</Link> → Bookings.</>}</>}
        {!data.canPay && " Quotes need the PayMongo key on the server."}{!data.canEmail && " Email isn't set up on the server, so send people their link yourself."}</p>
      {data.items.length === 0 ? <div className="empty-state"><h3>No requests yet.</h3></div>
        : <ul className="refunds bookings">{data.items.map((b) => <Row key={b.id} b={b} data={data} admin={admin} />)}</ul>}
    </div></section>
  );
}

function Row({ b, data, admin }: { b: Booking; data: BookingList; admin: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState<"quote" | "decline" | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const dialog = useRef<HTMLDialogElement>(null);
  const day = (iso: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-PH", { timeZone: b.timeZone, ...o }).format(new Date(iso));

  const act = async (what: string, body: object | undefined, done: (r: { emailed?: boolean }) => string) => {
    setBusy(true); setMsg(null); setErrors({});
    const r = await send<{ emailed?: boolean }>("POST", `/bookings/${b.id}/${what}`, body);
    setBusy(false); dialog.current?.close();
    if (!r.ok) { setErrors(r.fields); return setMsg({ ok: false, text: r.message }); }
    setOpen(null); setMsg({ ok: true, text: done(r.data) });
    router.refresh();
  };
  const quote = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget), cents = (k: string) => Math.round(Number(f.get(k)) * 100);
    void act("quote", { boothId: f.get("boothId"), totalCentavos: cents("total"), depositCentavos: cents("deposit"), validDays: Number(f.get("validDays")), message: f.get("message") },
      (r) => (r.emailed ? "Quote emailed." : "Quote ready, but no email went out. Copy the link and send it to them."));
  };
  const decline = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void act("decline", { message: new FormData(e.currentTarget).get("message") }, (r) => (r.emailed ? "Declined, and they were told by email." : "Declined. No email went out, so tell them yourself."));
  };
  const answer = !b.erasedAt && b.status !== "CONFIRMED";
  return (
    <li>
      <div>
        <b>{b.eventName ?? "Details erased"}</b> <span className="pill">{LABEL[b.status]}</span>
        <div className="sub">{day(b.startsAt, { dateStyle: "full" })}, {day(b.startsAt, { timeStyle: "short" })} to {day(b.endsAt, { timeStyle: "short" })}</div>
        {b.erasedAt ? <div className="sub">Erased {day(b.erasedAt, { dateStyle: "medium" })}</div> : <>
          <div className="sub">{b.venueName}{b.venueAddress ? `, ${b.venueAddress}` : ""}</div>
          <div className="sub">{b.name} · <a href={`mailto:${b.email}`}>{b.email}</a> · <a href={`tel:${b.phone?.replace(/[^\d+]/g, "")}`}>{b.phone}</a></div>
          {b.notes && <p className="booking-note">{b.notes}</p>}
        </>}
        {b.totalCentavos !== null && b.status !== "REQUESTED" && <div className="sub">{peso(b.totalCentavos)}, deposit {peso(b.depositCentavos!)}{b.paidCentavos > 0 && ` · ${peso(b.paidCentavos)} paid`}{b.status === "QUOTED" && ` · ${data.booths.find((x) => x.id === b.boothId)?.name ?? "booth"} held until ${day(b.quoteExpiresAt!, { dateStyle: "medium", timeStyle: "short" })}`}</div>}
        {b.attention && <p className="err-text">{b.attention}</p>}
        {!b.erasedAt && <div className="sub">Asked {day(b.createdAt, { dateStyle: "medium" })} · details erased by themselves after {day(b.eraseAfter, { dateStyle: "medium" })}</div>}
      </div>
      <div className="actions">
        {b.eventId && <Link className="row-btn" href={`/events/${b.eventId}`}>Open event</Link>}
        {b.attention && <button className="row-btn" type="button" disabled={busy} onClick={() => void act("handled", undefined, () => "Marked as handled.")}>It&apos;s handled</button>}
        {answer && data.canPay && <button className="row-btn" type="button" aria-expanded={open === "quote"} onClick={() => setOpen(open === "quote" ? null : "quote")}>{b.status === "REQUESTED" ? "Quote" : "New quote"}</button>}
        {answer && b.status !== "DECLINED" && <button className="row-btn" type="button" aria-expanded={open === "decline"} onClick={() => setOpen(open === "decline" ? null : "decline")}>Decline</button>}
        {b.link && <button className="row-btn" type="button" onClick={async () => { try { await navigator.clipboard.writeText(b.link!); setMsg({ ok: true, text: "Link copied." }); } catch { setMsg({ ok: true, text: b.link! }); } }}>Copy their link</button>}
        {admin && !b.erasedAt && <a className="row-btn" href={`/api/v1/bookings/${b.id}/export`} download={`booking-${b.id.slice(0, 8)}.json`}>Export</a>}
        {admin && !b.erasedAt && <button className="row-btn danger" type="button" onClick={() => dialog.current?.showModal()}>Erase…</button>}
      </div>
      {open === "quote" && (
        <form className="form" onSubmit={quote}>
          <div className="fields">
            <label className="field"><span>Booth</span><select name="boothId" defaultValue={b.boothId ?? data.booths[0]?.id}>{data.booths.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>{errors.boothId && <span className="err">{errors.boothId}</span>}</label>
            <label className="field"><span>Hold it for (days)</span><input name="validDays" type="number" min={1} max={30} defaultValue={7} required /></label>
            <label className="field"><span>Price (₱)</span><input name="total" type="number" min={1} step="0.01" defaultValue={b.totalCentavos ? b.totalCentavos / 100 : ""} required />{errors.totalCentavos && <span className="err">{errors.totalCentavos}</span>}</label>
            <label className="field"><span>Deposit (₱)</span><input name="deposit" type="number" min={1} step="0.01" defaultValue={b.depositCentavos ? b.depositCentavos / 100 : ""} required />{errors.depositCentavos && <span className="err">{errors.depositCentavos}</span>}</label>
            <label className="field wide"><span>Message (optional)</span><textarea name="message" rows={3} maxLength={1000} defaultValue={b.message ?? ""} /></label>
          </div>
          <div className="form-foot"><button className="btn" type="submit" disabled={busy}>{busy ? "Sending…" : "Send quote"}</button></div>
        </form>
      )}
      {open === "decline" && (
        <form className="form" onSubmit={decline}>
          <div className="fields"><label className="field wide"><span>Message to them (optional)</span><textarea name="message" rows={3} maxLength={1000} /></label></div>
          <div className="form-foot"><button className="btn warn" type="submit" disabled={busy}>{busy ? "Declining…" : "Decline"}</button></div>
        </form>
      )}
      {msg && <p className={"cap" + (msg.ok ? "" : " err")} role={msg.ok ? "status" : "alert"}>{msg.text}</p>}
      <dialog ref={dialog} className="setup confirm" aria-labelledby={`erase-${b.id}`}>
        <span className="cap">{b.eventName}</span>
        <h2 id={`erase-${b.id}`}>Erase their details?</h2>
        <p>Name, contacts, venue and notes are deleted here{b.eventId ? " and on their event, which is renamed “Private event”" : ""}. Dates and amounts stay. This can&apos;t be undone.</p>
        <div className="actions">
          <button type="button" className="btn ghost" onClick={() => dialog.current?.close()} disabled={busy}>Cancel</button>
          <button type="button" className="btn warn" disabled={busy} onClick={() => void act("erase", undefined, () => "Erased.")}>{busy ? "Erasing…" : "Erase"}</button>
        </div>
      </dialog>
    </li>
  );
}
