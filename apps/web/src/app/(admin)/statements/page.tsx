import type { Metadata } from "next";
import { SalesTabs } from "@/components/SalesTabs";
import { peso } from "@/lib/peso";
import type { Me } from "@/lib/role-rules";
import { apiGet } from "@/lib/server-api";

export const metadata: Metadata = { title: "Statements" };

interface Statement { id: string; month: string; location: string; partnerName: string | null; sharePercent: number; currency: string; sessions: number; refunded: number; extraPrints: number; grossCentavos: number; refundsCentavos: number; shareCentavos: number }
const monthName = (m: string) => new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${m}-01T00:00:00Z`));

// One statement per location and finished month, as a PDF for the venue. Closed months never change.
export default async function StatementsPage() {
  const { admin } = await apiGet<{ admin: Me }>("/auth/me");
  const [{ items }, open] = await Promise.all([apiGet<{ items: Statement[] }>("/statements"), admin.role === "PARTNER" ? undefined : apiGet<{ openCount: number }>("/refunds")]);
  return (
    <>
      <section className="hero compact"><span className="cap">Made when a month ends</span><h1>Statements.</h1></section>
      <main>
        <SalesTabs open={open?.openCount} />
        <section className="host" aria-label="Statements">
          <div className="panel">
            {items.length === 0 ? <div className="empty-state"><h3>No statements yet.</h3><p>Each location gets one after its first month with sales.</p></div> : (
              <>
                <p className="cap">A closed month never changes. Later refunds and late sales are in the next statement.</p>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>Month</th><th>Location</th><th className="hide-sm">Sessions</th><th className="hide-sm">Gross</th><th className="hide-sm">Refunds</th><th>Net</th><th>Venue share</th><th>PDF</th></tr></thead>
                    <tbody>
                      {items.map((s) => (
                        <tr key={s.id}>
                          <td>{monthName(s.month)}</td>
                          <td>{s.location}{s.partnerName && <div className="sub">{s.partnerName}</div>}</td>
                          <td className="hide-sm">{s.sessions - s.refunded}{s.extraPrints !== 0 && <div className="sub">{s.extraPrints} extra prints</div>}</td>
                          <td className="hide-sm">{peso(s.grossCentavos, s.currency)}</td>
                          <td className="hide-sm">{peso(s.refundsCentavos, s.currency)}</td>
                          <td>{peso(s.grossCentavos - s.refundsCentavos, s.currency)}</td>
                          <td>{peso(s.shareCentavos, s.currency)}<div className="sub">{s.sharePercent}%</div></td>
                          <td><a className="row-btn" href={`/api/v1/statements/${s.id}/pdf`} aria-label={`Download ${s.location}, ${monthName(s.month)}`}>Download</a></td>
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
