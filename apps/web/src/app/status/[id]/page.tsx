import type { Metadata } from "next";
import { VenueStatus } from "@/components/VenueStatus";

export const metadata: Metadata = { title: "Booth status" };

// "Is the booth working?" for the café, no account. Fetched by the browser, so rate limits apply per visitor.
export default async function StatusPage({ params }: { params: Promise<{ id: string }> }) {
  return <VenueStatus id={(await params).id} />;
}
