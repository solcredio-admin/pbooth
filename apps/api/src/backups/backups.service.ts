import { HttpStatus, Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { CONFIG, type Config } from "../config.js";
import { StorageService } from "../storage/storage.service.js";
import { AuditService } from "../audit/audit.service.js";
import { ApiError } from "../common/errors.js";
import { PrismaService } from "../prisma.service.js";
import { dumpDatabase, testRestore } from "./pg.js";

export const BACKUP_PREFIX = "backups/";
const KEEP = 30; // newest dumps kept in the bucket
const DAY_MS = 24 * 3600_000;
const DRILL_DAYS = 30;

/** Daily database backups into the photo bucket (under backups/), plus "back up now". */
@Injectable()
export class BackupsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Backups");
  private timer?: ReturnType<typeof setInterval>;
  private running: Promise<unknown> | null = null;
  private drilling: Promise<unknown> | null = null;

  constructor(private readonly db: PrismaService, @Inject(CONFIG) private readonly cfg: Config, private readonly storage: StorageService, private readonly audit: AuditService) {}

  onModuleInit() {
    // Checked hourly; a backup runs when the newest one is a day old (or there is none).
    if (this.storage.enabled && this.cfg.NODE_ENV === "production") {
      this.timer = setInterval(() => void this.daily(), 3600_000);
      this.timer.unref();
    }
  }
  onModuleDestroy() { clearInterval(this.timer); }

  async list() {
    if (!this.storage.enabled) return { enabled: false, items: [], drill: null };
    const items = await this.storage.list(BACKUP_PREFIX);
    const last = await this.db.auditLog.findFirst({ where: { action: { startsWith: "backup.drill" } }, orderBy: { at: "desc" }, select: { at: true, action: true, metadata: true } });
    return { enabled: true, drill: last && { at: last.at, ok: last.action === "backup.drill", ...(last.metadata as object) }, items: await Promise.all(items.map(async (o) => ({ ...o, url: await this.storage.presignGet(o.key, o.key.slice(BACKUP_PREFIX.length)) }))) };
  }

  /** One backup at a time; a second click while one runs just waits for it. */
  run(actor: string) {
    this.running ??= this.backup(actor).finally(() => { this.running = null; });
    return this.running as Promise<{ key: string; size: number }>;
  }

  private async backup(actor: string) {
    if (!this.storage.enabled) throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, "STORAGE_NOT_CONFIGURED", "Backups go to the photo bucket, which isn't set up yet");
    const dump = await dumpDatabase(this.cfg.DATABASE_URL);
    const key = `${BACKUP_PREFIX}pbooth-${new Date().toISOString().replace(/[:.]/g, "-")}.dump`;
    await this.storage.put(key, dump, "application/octet-stream");
    const old = (await this.storage.list(BACKUP_PREFIX)).slice(KEEP).map((o) => o.key);
    if (old.length) await this.storage.delete(old);
    await this.audit.record({ actor, action: "backup.create", entityType: "backup", entityId: key, metadata: { size: dump.length, pruned: old.length } });
    this.log.log(`backup ${key} (${dump.length} bytes)`);
    return { key, size: dump.length };
  }

  /** One restore drill at a time (shared scratch DB); a second click while one runs waits for it. */
  drill(actor: string) {
    this.drilling ??= this.runDrill(actor).finally(() => { this.drilling = null; });
    return this.drilling as Promise<{ ok: true; key: string; events: number; sessions: number; photos: number } | { ok: false; key: string; error: string }>;
  }

  /** Proves the newest backup really restores: into a scratch database, which is removed again. */
  private async runDrill(actor: string) {
    if (!this.storage.enabled) throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, "STORAGE_NOT_CONFIGURED", "Backups go to the photo bucket, which isn't set up yet");
    const newest = (await this.storage.list(BACKUP_PREFIX)).find((o) => o.key.startsWith(`${BACKUP_PREFIX}pbooth-`));
    if (!newest) throw new ApiError(HttpStatus.CONFLICT, "NO_BACKUP", "There's no backup to test yet");
    const day = newest.at.toISOString().slice(0, 10);
    try {
      const found = await testRestore(this.cfg.DATABASE_URL, await this.storage.get(newest.key));
      await this.audit.record({ actor, action: "backup.drill", entityType: "backup", entityId: newest.key, metadata: found });
      await this.tell(newest.key, `✅ Restore test passed: the backup of ${day} restores, with ${found.events} events and ${found.sessions} sessions in it.`);
      return { ok: true, key: newest.key, ...found };
    } catch (e) {
      const error = (e as Error).message.slice(0, 300);
      await this.audit.record({ actor, action: "backup.drill.failed", entityType: "backup", entityId: newest.key, metadata: { error } });
      await this.tell(newest.key, `🔴 The restore test failed: the backup of ${day} can't be restored. ${error}`);
      return { ok: false, key: newest.key, error };
    }
  }

  /** Into the line for Telegram (AlertsService sends it; it can't be asked here, since it imports this file). */
  private tell(key: string, text: string) {
    return this.db.alert.create({ data: { key: `drill:${key}`, kind: "SYSTEM", text, clearedAt: new Date() } });
  }

  private async daily() {
    try {
      const newest = (await this.storage.list(BACKUP_PREFIX))[0];
      if (!newest || Date.now() - newest.at.getTime() > DAY_MS) await this.run("system");
      const tested = await this.db.auditLog.count({ where: { action: { startsWith: "backup.drill" }, at: { gt: new Date(Date.now() - DRILL_DAYS * DAY_MS) } } });
      if (!tested) await this.drill("system");
    } catch (e) {
      this.log.error(`daily backup or restore test failed: ${(e as Error).message}`);
    }
  }
}
