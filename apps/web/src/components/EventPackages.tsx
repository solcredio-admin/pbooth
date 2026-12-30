"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { send } from "@/lib/client-api";
import { peso } from "@/lib/peso";
import type { EventDto, PackageDto } from "@/lib/types";

type Draft = Omit<PackageDto, "id" | "priceCentavos"> & { id?: string; key: string; price: string };
const LAYOUTS = [["landscape", "4R landscape"], ["grid", "4R portrait"]] as const;
const draft = ({ priceCentavos, ...p }: PackageDto): Draft => ({ ...p, key: p.id, price: String(priceCentavos / 100) });

// What guests can buy at this location. The first is always there (Standard), and takes its price and prints from Settings.
export function EventPackages({ event }: { event: EventDto }) {
  const router = useRouter();
  const [list, setList] = useState(() => event.packages.map(draft));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const set = (key: string, change: Partial<Draft>) => { setMsg(null); setList((l) => l.map((p) => (p.key === key ? { ...p, ...change } : p))); };
  const move = (i: number, by: number) => setList((l) => { const n = [...l]; [n[i], n[i + by]] = [n[i + by], n[i]]; return n; });
  const save = async () => {
    setBusy(true); setMsg(null);
    const r = await send<EventDto>("PUT", `/events/${event.id}/packages`, {
      packages: list.map((p) => ({ id: p.id, name: p.name, priceCentavos: p.standard ? 100 : Math.round(Number(p.price) * 100), prints: p.prints, digital: p.digital, layouts: p.layouts, active: p.active })),
    });
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: Object.values(r.fields)[0] ?? r.message });
    setList(r.data.packages.map(draft)); setMsg({ ok: true, text: "Saved." });
    router.refresh();
  };
  const printsOff = !event.config?.printEnabled;
  return (
    <section className="host" aria-labelledby="pkg">
      <div className="host-head"><span className="cap">With one package, guests see no extra step</span><h2 id="pkg">Packages</h2></div>
      <div className="panel packages">
        {event.freeSessions && <p className="cap">This event gives free sessions, so guests don&apos;t see packages.</p>}
        {list.map((p, i) => (
          <fieldset key={p.key} className="fields" disabled={busy}>
            <legend className="cap">{p.standard ? "Standard: its price and prints are in Settings" : p.id ? "Package" : "New package"}</legend>
            <label className="field"><span>Name</span><input value={p.name} maxLength={40} onChange={(e) => set(p.key, { name: e.target.value })} /></label>
            {p.standard ? <p className="field"><span>Price and prints</span>{peso(event.priceCentavos, event.currency)} · {p.prints} print{p.prints === 1 ? "" : "s"}</p> : <>
              <label className="field narrow-field"><span>Price (₱)</span><input type="number" min={1} step={1} value={p.price} onChange={(e) => set(p.key, { price: e.target.value })} /></label>
              <label className="field narrow-field"><span>Prints</span><select value={p.prints} onChange={(e) => set(p.key, { prints: Number(e.target.value) })}>{[0, 1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n === 0 ? "None" : n}</option>)}</select></label>
            </>}
            <label className="check"><input type="checkbox" checked={p.digital} onChange={(e) => set(p.key, { digital: e.target.checked })} /><span>Digital photos (QR gallery)</span></label>
            {LAYOUTS.map(([id, label]) => {
              const on = !p.layouts.length || p.layouts.includes(id); // none picked: both
              const only = on && p.layouts.length === 1;
              return <label key={id} className="check"><input type="checkbox" checked={on} disabled={only} onChange={() => set(p.key, { layouts: on ? LAYOUTS.map(([x]) => x).filter((x) => x !== id) : [] })} /><span>{label}</span></label>;
            })}
            <label className="check"><input type="checkbox" checked={p.active} onChange={(e) => set(p.key, { active: e.target.checked })} /><span>On sale</span></label>
            {printsOff && !p.standard && p.prints > 0 && <p className="cap err wide">Not offered to guests while printing is off in Settings.</p>}
            <div className="actions start wide">
              <button type="button" className="row-btn" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move ${p.name || "package"} up`}>Up</button>
              <button type="button" className="row-btn" disabled={i === list.length - 1} onClick={() => move(i, 1)} aria-label={`Move ${p.name || "package"} down`}>Down</button>
              {!p.standard && <button type="button" className="row-btn danger" onClick={() => setList((l) => l.filter((x) => x.key !== p.key))}>Remove</button>}
            </div>
          </fieldset>
        ))}
        <p className="cap">A new price applies to new sales only. Vouchers already made keep their package, at its price when they&apos;re used. A package with sales or vouchers can be turned off, not removed. At most 4 can be on sale at once.</p>
        {msg && <p className={"cap" + (msg.ok ? "" : " err")} role={msg.ok ? "status" : "alert"}>{msg.text}</p>}
        <div className="actions start">
          <button type="button" className="btn" onClick={() => void save()} disabled={busy}>{busy ? "Saving…" : "Save packages"}</button>
          {list.length < 20 && <button type="button" className="btn ghost" disabled={busy} onClick={() => setList((l) => [...l, { key: crypto.randomUUID(), name: "", price: "", prints: 2, digital: true, layouts: [], standard: false, active: true }])}>Add a package</button>}
        </div>
      </div>
    </section>
  );
}
