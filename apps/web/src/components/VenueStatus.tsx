"use client";
import { useEffect, useState } from "react";
import { STATE } from "@/lib/booth-state";
import { send } from "@/lib/client-api";

interface Status { name: string; open: boolean; booths: { name: string; state: keyof typeof STATE }[] }

export function VenueStatus({ id }: { id: string }) {
  const [data, setData] = useState<Status | null>(null);
  const [problem, setProblem] = useState<"missing" | "unreachable" | null>(null);
  const [at, setAt] = useState<Date | null>(null);
  useEffect(() => {
    const load = async () => {
      if (document.visibilityState !== "visible") return;
      const r = await send<Status>("GET", `/status/${encodeURIComponent(id)}`);
      if (r.ok) { setData(r.data); setAt(new Date()); setProblem(null); } else setProblem(r.status === 404 || r.status === 400 ? "missing" : "unreachable");
    };
    void load();
    const t = setInterval(load, 30_000);
    document.addEventListener("visibilitychange", load);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", load); };
  }, [id]);

  if (problem === "missing") return <section className="hero"><h1>Nothing here.</h1><p className="cap">Check the link, or ask whoever runs the booth.</p></section>;
  const bad = data?.booths.some((b) => b.state === "PROBLEM" || b.state === "OFFLINE");
  const headline = !data ? (problem ? "Can't check right now." : "Checking…") : !data.open ? "Not open right now." : !data.booths.length ? "No booth here yet."
    : bad ? "Something needs attention." : data.booths.every((b) => b.state === "WORKING") ? "Working." : data.booths.some((b) => b.state === "WORKING") ? "Partly working." : "Not running right now.";
  return (
    <>
      <section className="hero compact"><span className="cap">{data?.name ?? "Booth status"}</span><h1 aria-live="polite">{headline}</h1></section>
      <main className="status-page">
        {!!data?.booths.length && (
          <section className="host" aria-label="Booths"><div className="panel">
            <ul className="side-list">{data.booths.map((b, i) => <li key={i}><span className={"dot" + STATE[b.state].dot} aria-hidden="true" />{b.name}<span className="sub">{STATE[b.state].label}</span></li>)}</ul>
          </div></section>
        )}
        <p className="cap">{problem ? "Can't reach pbooth. " : ""}{at && `Checked ${at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. `}Updates by itself.</p>
      </main>
    </>
  );
}
