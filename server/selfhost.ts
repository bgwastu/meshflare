import { mkdirSync } from "node:fs";
import { Database } from "bun:sqlite";
import { serveStatic } from "hono/bun";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Cron } from "croner";
import { createApp } from "../worker/app";
import { demoApi } from "../worker/demo/api";
import { Hono } from "hono";
import { runMaintenance } from "../worker/maintenance";
import type { Env } from "../worker/types";
import { schema } from "../worker/db/schema";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { migrateLegacyJson } from "../worker/legacy";

const dataDir = process.env.DATA_DIR?.trim() || "./data";
mkdirSync(dataDir, { recursive: true });
const sqlite = new Database(`${dataDir}/meshflare.sqlite`);
const db = drizzle(sqlite, { schema });
migrate(db, { migrationsFolder: "./drizzle" });
await migrateLegacyJson(db, dataDir);

const env = {
  DB: db,
  DATA_DIR: dataDir,
  PORT: process.env.PORT?.trim() || "3000",
  DEMO_MODE: process.env.DEMO_MODE?.trim(),
  CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || "demo",
  CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
  MESHFLARE_PASSWORD: process.env.MESHFLARE_PASSWORD,
  HEARTBEAT_URL: process.env.HEARTBEAT_URL?.trim(),
} satisfies Env;

const app = new Hono<{ Bindings: Env }>();
app.get("/healthz", (c) => c.json({ ok: true, service: "meshflare" }));
if (env.DEMO_MODE === "true" || env.DEMO_MODE === "1") {
  app.route("/api", demoApi as unknown as typeof app);
} else {
  app.route("/", createApp());
}
app.use("/*", serveStatic({ root: "./dist" }));
app.get("*", serveStatic({ path: "./dist/index.html" }));

const port = Number(env.PORT) || 3000;
Bun.serve({
  port,
  fetch: (request) => app.fetch(request, env),
});

if (env.DEMO_MODE !== "true" && env.DEMO_MODE !== "1" && process.env.MAINTENANCE_ENABLED !== "false") {
  const run = () => runMaintenance(env).catch((error) => console.error("meshflare maintenance", error));
  const cron = new Cron("*/15 * * * *", run);
  void cron;
}

console.log(`meshflare listening on :${port}`);
