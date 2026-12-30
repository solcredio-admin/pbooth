import type { Metadata } from "next";
import Link from "next/link";
import { AutoRefresh } from "@/components/AutoRefresh";
import { SalesTabs } from "@/components/SalesTabs";
import { STATE } from "@/lib/booth-state";
import { peso } from "@/lib/peso";
import type { Me } from "@/lib/role-rules";
import { apiGet } from "@/lib/server-api";

export const metadata: Metadata = { title: "Locations" };

interface Sold { sessions: number; netCentavos: number }
interface Location {
  id: string; name: string; currency: string; booths: { id: string; name: string; state: keyof typeof STATE }[]; today: Sold; week: Sold;
  failures: { prints: number; sessions: number }; openRefunds: number; uptimePercent: number | null; paper: { id: string; name: string; sheetsLeft: number | null; low: boolean }[];
}
interface Mine { id: string; name: string; currency: string; sharePercent: number; booths: Location["booths"]; today: Sold & { shareCentavos: number }; week: Sold & { shareCentavos: number } }
const n = (x: number, one: string) => `${x} ${one}${x === 1 ? "" : "s"}`;

function Booths({ booths }: { booths: Location["booths"] }) {
  return <>{booths.length ? booths.map((b) => <div key={b.id}>{b.name}<div className="sub"><span className={STATE[b.state].dot === " err" ? "err-text" : undefined}>{STATE[b.state].label}</span></div></div>) : "None"}</>;
}

// What a venue's owner sees: their own locations.
async function MyLocations() {
  const { items } = await apiGet<{ items: Mine[] }>("/locations/mine");
  const sold = (s: Mine["today"], l: Mine) => <>{peso(s.netCentavos, l.currency)}<div className="sub">{n(s.sessions, "session")}{l.sharePercent > 0 && <> · your share {peso(s.shareCentavos, l.currency)}</>}</div></>;
  return (
    <>
      <AutoRefresh ms={30_000} />
      <section className="hero compact"><span className="cap">{n(items.length, "live location")}</span><h1>Your locations.</h1></section>
      <main>
        <SalesTabs />
        <section className="host" aria-label="Your locations">
          <div className="panel">
            {items.length === 0 ? <div className="empty-state"><h3>No live locations.</h3><p>Yours shows up here once it&apos;s live and linked to your account.</p></div> : (
              <>
                <p className="cap">Sales are less refunds. The week is the last 7 days, today included. The final numbers for each month are in Statements.</p>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>Location</th><th>Booths</th><th>Today</th><th>Week</th></tr></thead>
                    <tbody>
                      {items.map((l) => (
                        <tr key={l.id}>
                          <td>{l.name}{l.sharePercent > 0 && <div className="sub">your share: {l.sharePercent}%</div>}</td>
                          <td><Booths booths={l.booths} /></td><td>{sold(l.today, l)}</td><td>{sold(l.week, l)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </section>
      </main>
    </>
  );
}

// Every live self-service location side by side: what it sold, and what needs someone.
export default async function LocationsPage() {
  const { admin } = await apiGet<{ admin: Me }>("/auth/me");
  if (admin.role === "PARTNER") return <MyLocations />;
  const [{ items }, open] = await Promise.all([apiGet<{ items: Location[] }>("/locations"), apiGet<{ openCount: number }>("/refunds")]);
  const sold = (s: Sold, currency: string) => <>{peso(s.netCentavos, currency)}<div className="sub">{n(s.sessions, "session")}</div></>;
  return (
    <>
      <AutoRefresh ms={30_000} />
      <section className="hero compact"><span className="cap">{n(items.length, "live location")}</span><h1>Locations.</h1></section>
      <main>
        <SalesTabs open={open.openCount} />
        <section className="host" aria-label="Locations">
          <div className="panel">
            {items.length === 0 ? <div className="empty-state"><h3>No live locations.</h3><p>Self-service events show up here once they&apos;re live.</p></div> : (
              <>
                <p className="cap">Sales are less refunds. The week is the last 7 days, today included. Uptime counts the time the guest screen was connected during the location&apos;s alert hours.</p>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>Location</th><th>Booths</th><th>Today</th><th>Week</th><th>Uptime</th><th>Failures</th><th>Paper</th><th>Open refunds</th></tr></thead>
                    <tbody>
                      {items.map((l) => (
                        <tr key={l.id}>
                          <td><Link href={`/events/${l.id}`}>{l.name}</Link></td>
                          <td><Booths booths={l.booths} /></td>
                          <td>{sold(l.today, l.currency)}</td>
                          <td>{sold(l.week, l.currency)}</td>
                          <td>{l.uptimePercent === null ? "No data yet" : `${l.uptimePercent}%`}</td>
                          <td>{l.failures.prints + l.failures.sessions === 0 ? "None" : <>{l.failures.prints > 0 && <div>{n(l.failures.prints, "print")}</div>}{l.failures.sessions > 0 && <div>{n(l.failures.sessions, "session")}</div>}</>}</td>
                          <td>{l.paper.length ? l.paper.map((s) => <div key={s.id}>{s.name}<div className="sub"><span className={s.low ? "err-text" : undefined}>{s.sheetsLeft === null ? "Not counted" : s.sheetsLeft === 0 ? "Empty" : `${s.sheetsLeft} left${s.low ? " · low" : ""}`}</span></div></div>) : "No station"}</td>
                          <td>{l.openRefunds ? <Link className="err-text" href="/refunds">{l.openRefunds} open</Link> : "None"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </section>
      </main>
    </>
  );
}
