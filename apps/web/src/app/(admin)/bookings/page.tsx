import type { Metadata } from "next";
import { AutoRefresh } from "@/components/AutoRefresh";
import { BookingsAdmin, type BookingList } from "@/components/BookingsAdmin";
import { apiGet } from "@/lib/server-api";

export const metadata: Metadata = { title: "Bookings" };

export default async function BookingsPage() {
  const data = await apiGet<BookingList>("/bookings");
  const waiting = data.items.filter((b) => !b.erasedAt && (b.status === "REQUESTED" || b.attention)).length;
  return (
    <>
      <AutoRefresh ms={60_000} />
      <section className="hero compact"><span className="cap">{waiting ? `${waiting} waiting for you` : "Nothing waiting"}</span><h1>Bookings.</h1></section>
      <main><BookingsAdmin data={data} /></main>
    </>
  );
}
