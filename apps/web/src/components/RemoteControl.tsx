"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { send } from "@/lib/client-api";
import type { BoothDto, CommandAction, CommandDto, StationDto } from "@/lib/types";
import { Ago } from "./Ago";

const NAME: Record<CommandAction, string> = { RELOAD_KIOSK: "Reload the kiosk", RESTART_AGENT: "Restart the agent", UPDATE_AGENT: "Update the agent" };
const STATE: Record<CommandDto["state"], string> = { sent: "sent, waiting for it to check in", received: "received, it runs once no guest or print is in the way", done: "done", failed: "didn't work", expired: "not picked up in 2 minutes, so it was dropped" };
// the kiosk's screens, as staff would say them
const SCREEN: Record<string, string> = {
  loading: "Starting", unpaired: "Waiting to be paired", "wrong-booth": "Paired with another booth", idle: "No live event", paused: "Paused: \u201cBe right back\u201d", agent: "Waiting for the agent", camera: "Waiting for the camera",
  welcome: "Welcome, waiting for a guest", help: "A guest is asking for help", pay: "A guest is paying", choose: "A guest is choosing a layout", ready: "A guest is getting ready", countdown: "Taking photos", composing: "Making the design", review: "A guest is checking their photos", done: "Showing the finished photos",
};

/** The version this server hands out; null on a development server, which has none. */
function useLatestAgent() {
  const [v, setV] = useState<string | null>(null);
  useEffect(() => { fetch("/agent.json").then((r) => (r.ok ? r.json() : null)).then((j) => setV(j?.version ?? null)).catch(() => undefined); }, []);
  return v;
}

function useOrders(path: string) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const post = async (what: string, body: unknown) => {
    setBusy(true);
    const r = await send("POST", `${path}/${what}`, body);
    setBusy(false);
    setError(r.ok ? "" : r.message);
    router.refresh();
  };
  return { busy, error, post };
}

function AgentButtons({ agent, busy, order }: { agent: { agentVersion: string | null; remote: boolean }; busy: boolean; order: (a: CommandAction) => void }) {
  const latest = useLatestAgent();
  if (!agent.remote) return <p className="cap">This agent ({agent.agentVersion ?? "unknown version"}) is too old to restart or update from here. Run the installer once on that computer.</p>;
  return (
    <>
      <button type="button" className="row-btn" disabled={busy} onClick={() => order("RESTART_AGENT")}>Restart agent</button>
      {latest && latest !== agent.agentVersion && <button type="button" className="row-btn" disabled={busy} onClick={() => order("UPDATE_AGENT")}>Update agent to {latest}</button>}
    </>
  );
}

const Last = ({ c }: { c: CommandDto | null }) => c && <p className="cap" role="status">{NAME[c.action]} · <Ago iso={c.createdAt} />: {STATE[c.state]}{c.error ? `. ${c.error}` : ""}</p>;

export function BoothRemote({ booth: b, readOnly }: { booth: BoothDto; readOnly: boolean }) {
  const { busy, error, post } = useOrders(`/booths/${b.id}`);
  const screen = b.kiosk?.telemetry.screen;
  if (b.state === "REVOKED" || (!b.kiosk && !b.device)) return null;
  return (
    <section className="side-card" aria-labelledby="side-remote">
      <h2 id="side-remote">Remote control</h2>
      <dl className="kv">
        <dt>On screen</dt><dd>{!b.kiosk ? "No kiosk paired" : !b.kiosk.online ? "Kiosk not open right now" : screen ? SCREEN[screen] ?? screen : "Not reported yet"}</dd>
        {b.paused && <><dt>Paused</dt><dd>Guests see &ldquo;Be right back&rdquo;</dd></>}
      </dl>
      {!readOnly && (
        <div className="remote-acts">
          <button type="button" className="row-btn" disabled={busy} onClick={() => post("pause", { paused: !b.paused })}>{b.paused ? "Resume booth" : "Pause booth"}</button>
          {b.kiosk?.online && <button type="button" className="row-btn" disabled={busy} onClick={() => post("commands", { action: "RELOAD_KIOSK" })}>Reload kiosk</button>}
          {b.device?.online && !b.simulated && <AgentButtons agent={b.device} busy={busy} order={(action) => post("commands", { action })} />}
        </div>
      )}
      <Last c={b.lastCommand} />
      {error && <p className="cap err" role="alert">{error}</p>}
      {!readOnly && <p className="cap">A guest in the middle of a turn always finishes first.</p>}
    </section>
  );
}

export function StationRemote({ station: s }: { station: StationDto }) {
  const { busy, error, post } = useOrders(`/stations/${s.id}`);
  if (!s.computer || s.computer.simulated) return null;
  return (
    <>
      {s.online && <div className="remote-acts"><AgentButtons agent={s.computer} busy={busy} order={(action) => post("commands", { action })} /></div>}
      <Last c={s.lastCommand} />
      {error && <p className="cap err" role="alert">{error}</p>}
    </>
  );
}
