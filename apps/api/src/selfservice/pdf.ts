// The built-in PDF fonts only know Latin letters: common typographic marks get their plain form, anything else "?".
const PLAIN: Record<string, string> = { "‘": "'", "’": "'", "“": '"', "”": '"', "–": "-", "—": "-", "…": "...", "₱": "PHP " };
const text = (s: string) => s.normalize("NFC").replace(/[^\x20-\x7e\xa0-\xff]/g, (c) => PLAIN[c] ?? "?").replace(/[\\()]/g, "\\$&");

/** One A4 page: a title, lines under it, a two-column table (the last row stands out) and small print. */
export function pdf(d: { title: string; subtitle: string[]; rows: [string, string][]; notes: string[] }): Buffer {
  const out: string[] = [];
  const put = (font: "F1" | "F2", size: number, x: number, y: number, s: string) => out.push(`BT /${font} ${size} Tf ${x} ${y} Td (${text(s)}) Tj ET`);
  let y = 760;
  put("F2", 24, 60, y, d.title);
  y -= 12;
  for (const s of d.subtitle) put("F1", 12, 60, (y -= 18), s.length > 80 ? `${s.slice(0, 79)}…` : s);
  y -= 30;
  d.rows.forEach(([k, v], i) => {
    const font = i === d.rows.length - 1 ? "F2" : "F1";
    y -= 28;
    put(font, 12, 60, y, k); put(font, 12, 360, y, v);
    out.push(`0.8 G 60 ${y - 10} m 535 ${y - 10} l S`);
  });
  y -= 30;
  for (const s of d.notes) put("F1", 9, 60, (y -= 14), s);
  const content = out.join("\n");
  const font = (name: string) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    font("Helvetica"), font("Helvetica-Bold"), `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, `<< /Title (${text(d.title)}) >>`,
  ];
  let file = "%PDF-1.4\n";
  const at = objects.map((o, i) => { const start = file.length; file += `${i + 1} 0 obj\n${o}\nendobj\n`; return start; });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 7 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(file, "latin1"); // one byte per character, so the offsets above are right
}
