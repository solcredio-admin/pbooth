import { usedVouchers, useVoucher } from "../offline/kiosk-sync";
import type { KioskConfig } from "./api";

// Voucher codes made for this booth can be checked without internet: the config carries their slow
// hashes (never the codes). The same normalising and hashing as apps/api/src/selfservice/vouchers.ts.
const ITERATIONS = 100_000;
const normalize = (code: string) => code.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");

async function hashOf(config: KioskConfig | null, code: string) {
  if (!config?.event || !normalize(code)) return null;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(normalize(code)), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(`${config.booth.id}:${config.event.id}`), iterations: ITERATIONS }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The code and what it buys, if it's good here and unused; it's used up from now on. */
export async function offlineVoucher(config: KioskConfig | null, code: string) {
  const hash = await hashOf(config, code);
  const v = config?.event?.selfService?.offlineVouchers?.find((x) => x.hash === hash);
  if (!hash || !v || (v.expiresAt && Date.parse(v.expiresAt) <= Date.now()) || (await usedVouchers()).includes(hash)) return null;
  await useVoucher(hash);
  return { package: v.package, code: normalize(code).replace(/^(.{4})/, "$1-") }; // as printed on the card: it's also what the guest quotes for help
}

export async function wasUsed(config: KioskConfig | null, code: string) {
  const list = await usedVouchers();
  return list.length > 0 && list.includes((await hashOf(config, code)) ?? "");
}

/** Taken online: remembered too, in case the internet goes before the next config. */
export async function markUsed(config: KioskConfig | null, code: string) {
  if (!config?.event?.selfService?.offlineVouchers?.length) return;
  const hash = await hashOf(config, code);
  if (hash && config.event.selfService.offlineVouchers.some((x) => x.hash === hash)) await useVoucher(hash);
}
