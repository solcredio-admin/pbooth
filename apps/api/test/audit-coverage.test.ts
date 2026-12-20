import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Every endpoint that changes something must reach audit.record(). Read from the source: each handler is
// followed into the service methods it calls. A new endpoint that records nothing fails here.

const SRC = new URL("../src/", import.meta.url).pathname;
// Nothing to record, and why.
const EXEMPT: Record<string, string> = {
  "AlertsController.test": "sends a test message, changes nothing",
  "StorageController.check": "writes and removes a test file",
};

const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.startsWith("generated"));
interface Cls { name: string; fields: Map<string, string>; methods: Map<string, ts.MethodDeclaration>; node: ts.ClassDeclaration; file: ts.SourceFile }
const classes = new Map<string, Cls>();
for (const f of files) {
  const file = ts.createSourceFile(f, readFileSync(join(SRC, f), "utf8"), ts.ScriptTarget.Latest, true);
  file.forEachChild((n) => {
    if (!ts.isClassDeclaration(n) || !n.name) return;
    const fields = new Map<string, string>(), methods = new Map<string, ts.MethodDeclaration>();
    for (const m of n.members) {
      if (ts.isConstructorDeclaration(m)) for (const p of m.parameters) if (p.type) fields.set(p.name.getText(), p.type.getText());
      if (ts.isMethodDeclaration(m)) methods.set(m.name.getText(), m);
    }
    classes.set(n.name.text, { name: n.name.text, fields, methods, node: n, file });
  });
}

function records(c: Cls, method: string, seen = new Set<string>()): boolean {
  const id = `${c.name}.${method}`;
  const m = c.methods.get(method);
  if (!m?.body || seen.has(id)) return false;
  seen.add(id);
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(n)) {
      const call = n.expression.getText();
      const own = /^this\.(\w+)$/.exec(call), other = /^this\.(\w+)\.(\w+)$/.exec(call);
      if (other && c.fields.get(other[1]) === "AuditService" && other[2] === "record") found = true;
      else if (own) found = records(c, own[1], seen);
      else if (other) { const t = classes.get(c.fields.get(other[1]) ?? ""); if (t) found = records(t, other[2], seen); }
    }
    n.forEachChild(visit);
  };
  visit(m.body);
  return found;
}

const decorators = (n: ts.HasDecorators) => (ts.getDecorators(n) ?? []).map((d) => /^@(\w+)/.exec(d.getText())![1]);
const handlers = [...classes.values()].filter((c) => decorators(c.node).includes("Controller")).flatMap((c) =>
  [...c.methods].filter(([, m]) => {
    const d = [...decorators(c.node), ...decorators(m)];
    return d.some((x) => ["Post", "Put", "Patch", "Delete"].includes(x)) && !d.includes("Public"); // public: guests, kiosks, agents
  }).map(([name]) => ({ c, name, id: `${c.name}.${name}` })));

describe("audit coverage", () => {
  it("finds the admin's endpoints", () => {
    expect(handlers.length).toBeGreaterThan(40);
    expect(Object.keys(EXEMPT).filter((id) => !handlers.some((h) => h.id === id))).toEqual([]);
  });
  it("every change is recorded", () => {
    expect(handlers.filter((h) => !EXEMPT[h.id] && !records(h.c, h.name)).map((h) => h.id)).toEqual([]);
  });
});
