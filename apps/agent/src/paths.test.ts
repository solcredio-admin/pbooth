import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { removeOld } from "./paths.js";

it("removes photos and print files after a week, and nothing else", async () => {
  const d = mkdtempSync(join(tmpdir(), "pbooth-old-"));
  mkdirSync(join(d, "folder"));
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
  for (const [name, days] of [["old.jpg", 8], ["new.jpg", 6]] as const) { writeFileSync(join(d, name), "x"); utimesSync(join(d, name), ago(days), ago(days)); }
  utimesSync(join(d, "folder"), ago(30), ago(30));
  await removeOld([d]);
  expect(readdirSync(d).sort()).toEqual(["folder", "new.jpg"]);
});
