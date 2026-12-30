"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useMe } from "@/lib/roles";

export function SalesTabs({ open = 0 }: { open?: number }) {
  const path = usePathname(), partner = useMe().role === "PARTNER";
  return (
    <nav className="tabs sales-tabs" aria-label="Sales">
      <Link href="/locations" aria-current={path === "/locations" ? "page" : undefined}>Locations</Link>
      {!partner && <Link href="/transactions" aria-current={path === "/transactions" ? "page" : undefined}>Transactions</Link>}
      {!partner && <Link href="/refunds" aria-current={path === "/refunds" ? "page" : undefined}>Refunds{open ? ` · ${open}` : ""}</Link>}
      <Link href="/statements" aria-current={path === "/statements" ? "page" : undefined}>Statements</Link>
    </nav>
  );
}
