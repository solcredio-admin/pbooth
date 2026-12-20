import "reflect-metadata";
import { Logger, StandardSchemaValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { IoAdapter } from "@nestjs/platform-socket.io";
import helmet from "@fastify/helmet";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import { AppModule } from "./app.module.js";
import { loadConfig } from "./config.js";
import { ApiError } from "./common/errors.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

async function bootstrap() {
  const cfg = loadConfig();
  const log = new Logger("Boot");
  if (!cfg.cookieSecure && cfg.NODE_ENV === "production") {
    log.warn(`APP_ORIGIN is ${cfg.APP_ORIGIN} (not https): session cookies are NOT marked Secure.`);
  }

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(cfg),
    new FastifyAdapter({
      trustProxy: (_addr: string, hop: number) => hop < cfg.TRUST_PROXY_HOPS,
      bodyLimit: 300 * 1024, // an event's logo (a small PNG) is the biggest thing sent
      // Fastify's request log has method, URL, status and IP; no headers, so no cookies or tokens.
      logger: { level: cfg.NODE_ENV === "test" ? "warn" : "info" },
    }),
  );

  // Event frames are uploaded as the PNG itself: bigger than anything else, and only on that route.
  app.getHttpAdapter().getInstance().addContentTypeParser("image/png", { parseAs: "buffer", bodyLimit: 12 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  await app.register(helmet, { contentSecurityPolicy: false }); // JSON API; the web app sets the page CSP
  await app.register(cookie);
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });

  // CSRF & content-type guard:
  // 1. A browser always sends Origin on POST/PATCH/DELETE. If it isn't our own site, refuse.
  // 2. The 12 MB image/png parser is only for event frame uploads; refuse image/png everywhere else before buffering.
  const FRAME_UPLOAD_PATH = /^\/api\/v1\/events\/[0-9a-f-]{36}\/frames\/(landscape|strip|grid)\/[1-4]$/i;
  app.getHttpAdapter().getInstance().addHook("onRequest", async (req, reply) => {
    if (SAFE_METHODS.has(req.method)) return;
    const origin = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    if (origin ? origin !== cfg.APP_ORIGIN : site !== undefined && site !== "same-origin") {
      return reply.code(403).send({ error: { code: "BAD_ORIGIN", message: "Request blocked: unexpected origin" } });
    }
    const ct = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (ct === "image/png" && !(req.method === "PUT" && FRAME_UPLOAD_PATH.test(req.url.split("?")[0]))) {
      return reply.code(415).send({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "PNG uploads are only accepted on frame routes" } });
    }
  });

  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(new StandardSchemaValidationPipe({
    exceptionFactory: (issues) => new ApiError(400, "VALIDATION_ERROR", "Some fields are invalid",
      issues.map((i) => ({ path: (i.path ?? []).map((p) => (typeof p === "object" ? p.key : p)).join("."), message: i.message }))),
  }));
  app.useWebSocketAdapter(new IoAdapter(app)); // Socket.IO on the same port, path /socket.io
  app.enableShutdownHooks();

  await app.listen(cfg.API_PORT, cfg.API_HOST);
  log.log(`API listening on http://${cfg.API_HOST}:${cfg.API_PORT}/api/v1`);
}

bootstrap().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
