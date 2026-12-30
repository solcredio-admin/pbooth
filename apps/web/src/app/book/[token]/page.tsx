import type { Metadata } from "next";
import { BookingPage } from "@/components/BookingPage";

export const metadata: Metadata = { title: "Your booking" };

export default async function Page({ params }: { params: Promise<{ token: string }> }) { return <BookingPage token={(await params).token} />; }
