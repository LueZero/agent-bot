import Fastify from "fastify";
import fastifyCors from "@fastify/cors";
import { config } from "./config.js";
import { initPgSchema, pool } from "./services/pg.js";
import { cleanupExpiredTokens } from "./services/memberDb.js";
import { registerMemberRoutes } from "./routes/members/index.js";
import { registerAmsRoutes } from "./routes/ams/index.js";
import { registerDcbRoutes } from "./routes/dcb/index.js";
import { registerDutyRoutes } from "./routes/duty/index.js";
import { registerFcsRoutes } from "./routes/fcs/index.js";
import fastifyMultipart from "@fastify/multipart";

process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason instanceof Error ? reason.stack ?? reason.message : reason);
});
process.on("uncaughtException", (err: Error) => {
  console.error("[uncaughtException]", err?.stack ?? err?.message ?? err);
});

const app = Fastify({
  logger: {
    level: "info",
    ...(process.env.NODE_ENV !== "production"
      ? { transport: { target: "pino-pretty", options: { colorize: true } } }
      : {}),
  },
  bodyLimit: 200 * 1024 * 1024, // 200 MB (FCS image uploads)
});

await app.register(fastifyCors, {
  origin: config.corsOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type', 'x-admin-role'],
});

// ── DB Init ────────────────────────────────────────────────────────────────
await initPgSchema();
console.log("[nanoclaw-pi-api] PG schema ready");

// ── Plugins ─────────────────────────────────────────────────────────────────
await app.register(fastifyMultipart, { limits: { fileSize: 200 * 1024 * 1024 } });

// ── Routes ─────────────────────────────────────────────────────────────────
await registerMemberRoutes(app);
await registerAmsRoutes(app);
await registerDcbRoutes(app);
await registerDutyRoutes(app);
await registerFcsRoutes(app);

// ── Health ─────────────────────────────────────────────────────────────────
app.get("/health", async () => ({
  ok: true,
  service: "nanoclaw-pi-api",
  uptime: process.uptime(),
}));

// ── Cleanup tasks ──────────────────────────────────────────────────────────
setInterval(() => {
  cleanupExpiredTokens().catch((e: Error) => console.warn("[cleanup] tokens:", e.message));
}, 60 * 60 * 1000); // hourly

// ── Start ──────────────────────────────────────────────────────────────────
try {
  await app.listen({ port: config.port, host: config.host });
  console.log(`[nanoclaw-pi-api] Listening on ${config.host}:${config.port}`);
} catch (err) {
  app.log.error(err);
  await pool.end().catch(() => {});
  process.exit(1);
}
