// pg_dump / pg_restore, shared by the API (daily + "back up now"), the CLI (restore) and the tests.
// The connection goes through PG* environment variables, so the password never appears in the
// process list or in error messages.
import { spawn } from "node:child_process";

function pgEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const u = new URL(databaseUrl);
  return {
    ...process.env,
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
  };
}

function run(cmd: string, args: string[], databaseUrl: string, input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: pgEnv(databaseUrl), stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    p.stdout.on("data", (b: Buffer) => out.push(b));
    p.stderr.on("data", (b: Buffer) => err.push(b));
    p.on("error", (e) => reject(new Error(`${cmd} isn't available: ${e.message}`)));
    p.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${cmd} failed (${code}): ${Buffer.concat(err).toString().trim().slice(0, 500)}`));
    });
    p.stdin.on("error", () => undefined); // it stopped reading: the exit code says why
    p.stdin.end(input);
  });
}

/**
 * The whole database as one pg_dump custom-format file.
 * shortcut: held in memory, fine for pbooth's size (metadata only, photos live in the bucket);
 * stream to a multipart upload if the database ever grows past a few hundred MB.
 */
export const dumpDatabase = (databaseUrl: string) =>
  run("pg_dump", ["--format=custom", "--no-owner", "--no-privileges"], databaseUrl);

/**
 * Replaces the database's contents with a dump, in one transaction (all or nothing). Everything is dropped
 * first, not just what the dump knows about: an older backup must also go over a newer version's tables.
 */
export async function restoreDatabase(databaseUrl: string, dump: Buffer) {
  const env = pgEnv(databaseUrl);
  const pgRestore = spawn("pg_restore", ["--no-owner", "--no-privileges", "--file=-"], { env, stdio: ["pipe", "pipe", "pipe"] });
  const psql = spawn("psql", ["-X", "-q", "-o", "/dev/null", "-v", "ON_ERROR_STOP=1", "--single-transaction"], { env, stdio: ["pipe", "ignore", "pipe"] });
  const rErr: Buffer[] = [], pErr: Buffer[] = [];
  pgRestore.stderr.on("data", (b: Buffer) => rErr.push(b));
  psql.stderr.on("data", (b: Buffer) => pErr.push(b));
  pgRestore.stdin.on("error", () => undefined);
  psql.stdin.on("error", () => undefined);
  psql.stdin.write("SET client_min_messages = warning;\nDROP SCHEMA public CASCADE;\nCREATE SCHEMA public;\n");
  // psql commits when its input ends, so it only ends once pg_restore has read the whole dump. A damaged one
  // would otherwise commit the DROP above and leave an empty database; killed, psql's transaction is rolled back.
  pgRestore.stdout.pipe(psql.stdin, { end: false });
  pgRestore.on("close", (c) => { if (c === 0) psql.stdin.end(); else psql.kill("SIGKILL"); });
  pgRestore.on("error", () => psql.kill("SIGKILL"));
  psql.on("close", () => pgRestore.kill("SIGKILL")); // it stopped early: nobody reads the rest
  pgRestore.stdin.end(dump);
  const [rCode, pCode] = await Promise.all([
    new Promise<number>((resolve, reject) => {
      pgRestore.on("error", (e) => reject(new Error(`pg_restore isn't available: ${e.message}`)));
      pgRestore.on("close", (c, signal) => resolve(signal ? 0 : c ?? 1)); // killed above: psql's error is the one to show
    }),
    new Promise<number>((resolve, reject) => {
      psql.on("error", (e) => reject(new Error(`psql isn't available: ${e.message}`)));
      psql.on("close", (c) => resolve(c ?? 1));
    }),
  ]);
  if (rCode !== 0) throw new Error(`pg_restore failed (${rCode}): ${Buffer.concat(rErr).toString().trim().slice(0, 500)}`);
  if (pCode !== 0) throw new Error(`psql failed (${pCode}): ${Buffer.concat(pErr).toString().trim().slice(0, 500)}`);
}

const DRILL_DB = "pbooth_drill";

/** Restores a backup into a scratch database beside the real one, looks inside, and removes it again. */
export async function testRestore(databaseUrl: string, dump: Buffer) {
  const scratch = new URL(databaseUrl);
  scratch.pathname = `/${DRILL_DB}`;
  const sql = (q: string, url = databaseUrl) => run("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-c", q], url);
  const drop = () => sql(`DROP DATABASE IF EXISTS ${DRILL_DB} WITH (FORCE)`);
  await drop();
  await sql(`CREATE DATABASE ${DRILL_DB}`);
  try {
    await restoreDatabase(scratch.toString(), dump);
    const count = (t: string) => `(SELECT count(*) FROM ${t})`;
    const row = (await sql(`SELECT ${[`"_prisma_migrations"`, `"Admin" WHERE role = 'OWNER'`, `"Event"`, `"Session"`, `"Photo"`].map(count).join(", ")}`, scratch.toString())).toString().trim();
    const [migrations, owners, events, sessions, photos] = row.split("|").map(Number);
    if (!migrations || !owners) throw new Error("The backup restored, but there's no owner account or version history in it");
    return { events, sessions, photos };
  } finally { await drop(); }
}
