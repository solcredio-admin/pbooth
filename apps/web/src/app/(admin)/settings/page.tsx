import type { Metadata } from "next";
import { SettingsView } from "@/components/SettingsView";
import type { BackupList } from "@/components/Backups";
import type { AlertsStatus } from "@/components/AlertsAdmin";
import type { AppSettings } from "@/components/BookingSettings";
import type { UserRow } from "@/components/UsersAdmin";
import { apiGet } from "@/lib/server-api";
import { ROLE_LABEL, type Me } from "@/lib/role-rules";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ history?: string }> }) {
  const { history } = await searchParams;
  const { admin } = await apiGet<{ admin: Me }>("/auth/me");
  const owner = admin.role === "OWNER" || admin.role === "SUPER_ADMIN"; // settings; users and backups are the owner's alone
  // admin-only data is only fetched for admins (the API would refuse it anyway)
  const [storage, backups, users, alerts, settings] = owner
    ? await Promise.all([
        apiGet<{ enabled: boolean; bucket: string | null }>("/storage/status"),
        admin.role === "OWNER" ? apiGet<BackupList>("/backups") : null,
        admin.role === "OWNER" ? apiGet<{ items: UserRow[] }>("/users").then((r) => r.items) : null,
        apiGet<AlertsStatus>("/alerts"),
        apiGet<AppSettings>("/settings"),
      ])
    : [null, null, null, null, null];
  return (
    <>
      <section className="hero compact">
        <span className="cap">Signed in as {admin.username} · {ROLE_LABEL[admin.role]}</span>
        <h1>Settings.</h1>
      </section>
      <main className="detail single">
        <div className="detail-main">
          <SettingsView storage={storage} backups={backups} users={users} alerts={alerts} settings={settings} version={process.env.PBOOTH_VERSION ?? "development"} history={history} />
        </div>
      </main>
    </>
  );
}
