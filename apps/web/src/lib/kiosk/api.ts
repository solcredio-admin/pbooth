import type { FontStyle, FrameStyle, Logo, Pattern, PhotoStyle } from "@/lib/template/compose";
// Kiosk → API. The kiosk's HttpOnly cookie rides along automatically; nothing secret lives here.
/** What a guest gets for what they paid. */
export interface Bought { name: string; prints: number; digital: boolean; layouts: string[] }
export interface KioskConfig {
  version: string;
  storage: boolean; // photos can be saved and shared by QR
  galleryRetentionDays: number;
  booth: { id: string; name: string; code: string };
  camera: import("./camera").CameraSettings;
  printer: { enabled: boolean; printerName: string | null; paperSize: string; orientation: string };
  // where prints go: direct = the first station is on this booth's own computer; here = its name
  printing?: { direct: boolean; stations: number; here: string | null };
  heartbeatIntervalSeconds: number;
  paused?: boolean; // "Be right back" until the admin resumes it
  staffMenu?: boolean; // a PIN is set: the hidden staff menu exists
  event: null | {
    id: string; name: string; timeZone: string; startsAt: string; endsAt: string;
    // self-service locations: a paid session needs a voucher (QR payment comes later); free mode skips it
    selfService?: { priceCentavos: number; currency: string; freeSessions: boolean; vouchers?: boolean; qr?: boolean;
      packages?: (Bought & { id: string; priceCentavos: number; outOfPaper?: boolean })[]; // on sale now, in order
      offlineVouchers?: { hash: string; expiresAt: string | null; package?: Bought }[];
      extraPrintCentavos?: number | null; // one more print on the done screen; null = not offered (or paper is low)
      outOfPaper?: boolean } | null; // codes bound to this booth, checkable without internet
    guest: null | { welcomeTitle: string; welcomeMessage: string; primaryColor: string; accentColor: string; countdownSeconds: number; shotsPerSession: number; captureIntervalSeconds: number; previewSeconds?: number; printEnabled: boolean; printCopies: number; galleryEnabled: boolean; saveOriginals: boolean; boomerang?: boolean;
      template: { layout: "landscape" | "strip" | "grid"; footerText: string; showDate: boolean; logo?: Logo | null; frames?: Record<string, string>; pattern?: Pattern; frameStyle?: FrameStyle; photoStyle?: PhotoStyle; fontStyle?: FontStyle } };
  };
}

export type KioskResult<T> = { ok: true; data: T } | { ok: false; status: number; code?: string; message: string; details?: unknown };

export async function kioskFetch<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<KioskResult<T>> {
  try {
    const res = await fetch(`/api/v1${path}`, {
      method, credentials: "same-origin", cache: "no-store",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    const json = await res.json().catch(() => null);
    if (res.ok) return { ok: true, data: json as T };
    return { ok: false, status: res.status, code: json?.error?.code, message: json?.error?.message ?? `HTTP ${res.status}`, details: json?.error?.details };
  } catch {
    return { ok: false, status: 0, message: "offline" };
  }
}
