// What people are told before they send their details. The periods are the API's (bookings.service.ts, KEEP_*).
export function PrivacyNotice({ business, email }: { business: string; email: string }) {
  return (
    <div className="privacy">
      <p><b>{business}</b> keeps your name, email, phone number and what you tell us about your event, only to answer your request, plan the booking and run the event. We don&apos;t sell them or use them for ads.</p>
      <p>Our hosting, database backup and email providers process them for us. If you pay a deposit, you do that with PayMongo, on their page; we never see your card or wallet details.</p>
      <p>If there&apos;s no booking, your details are erased by themselves 30 days after we decline, the quote runs out, or the date you asked for passes. If you book, one year after the event. Copies in our database backups can last up to a month longer. We keep the dates and amounts for our records, without your details.</p>
      <p>You can ask for a copy, a correction, or to have them erased sooner: write to <a href={`mailto:${email}`}>{email}</a>. You can also complain to the National Privacy Commission.</p>
    </div>
  );
}
