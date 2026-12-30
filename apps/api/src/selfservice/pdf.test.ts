import { expect, it } from "vitest";
import { pdf } from "./pdf.js";

it("writes a PDF whose index points at its objects, with names it can't draw or that look like PDF code made safe", () => {
  const f = pdf({ title: "T", subtitle: ["Señor (Café) \\ 茶 — ₱5"], rows: [["Net", "PHP 1.00"]], notes: ["n"] }).toString("latin1");
  expect(f).toContain("(Señor \\(Café\\) \\\\ ? - PHP 5) Tj");
  const xref = Number(/startxref\n(\d+)/.exec(f)![1]);
  expect(f.slice(xref, xref + 4)).toBe("xref");
  [...f.slice(xref).matchAll(/^(\d{10}) 00000 n $/gm)].forEach((m, i) => expect(f.slice(Number(m[1])).startsWith(`${i + 1} 0 obj\n`)).toBe(true));
  const [, length, body] = /\/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/.exec(f)!;
  expect(body.length).toBe(Number(length));
});
