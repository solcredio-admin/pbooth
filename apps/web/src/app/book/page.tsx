import type { Metadata } from "next";
import { BookForm } from "@/components/BookForm";

export const metadata: Metadata = { title: "Book a photo booth" };

// Public. Sent by the browser, so rate limits apply per visitor.
export default function BookPage() { return <BookForm />; }
