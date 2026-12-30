"use client";
import { useRefresh } from "@/lib/use-refresh";

/** For pages rendered on the server that should stay current while they're open. */
export function AutoRefresh({ ms }: { ms: number }) {
  useRefresh(ms);
  return null;
}
