import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import type { CloudflareClient } from "./cf/client";
import { FILTER_LIST_PREFIX, FILTER_RULE_NAME, processDnsFilterTick } from "./cf/dns-filter";
import { readAppData, updateAppData } from "./db/settings";
import { schema } from "./db/schema";
import type { AppData, Env } from "./types";

const db = drizzle(new Database(":memory:"), { schema });
const env = { DB: db } as unknown as Env;
const realFetch = globalThis.fetch;

type List = { id: string; name: string; items: string[] };
type Rule = { id: string; name: string; enabled: boolean; traffic: string };

/** In-memory Gateway that, like the real one, returns every list and rule at once. */
function fakeGateway(lists: List[] = []) {
  const state = { lists, rules: [] as Rule[], calls: [] as string[], nextId: 0 };
  const cf = {
    accountPath: (suffix: string) => suffix,
    async request(method: string, path: string, body?: any) {
      state.calls.push(`${method} ${path}`);
      const [, , kind, id] = path.split("/");
      const rows: any[] = kind === "lists" ? state.lists : state.rules;
      if (method === "GET") return { result: rows.map((r) => ({ ...r })) };
      if (method === "DELETE") {
        if (kind === "lists" && state.rules.some((r) => r.traffic.includes(`$${id})`))) {
          throw new Error(`deleted list ${id} while a rule uses it`);
        }
        rows.splice(rows.findIndex((r) => r.id === id), 1);
        return { result: null };
      }
      const items = body.items?.map((i: { value: string }) => i.value);
      if (method === "PUT") {
        Object.assign(rows.find((r) => r.id === id), body, items ? { items } : {});
        return { result: null };
      }
      const row = { ...body, id: `new-${++state.nextId}`, ...(items ? { items } : {}) };
      rows.push(row);
      return { result: row };
    },
  } as unknown as CloudflareClient;
  return { state, cf };
}

const oldChunks = (n: number): List[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `old-${i + 1}`,
    name: `${FILTER_LIST_PREFIX}-chunk-${i + 1}`,
    items: ["stale.example.com"],
  }));

const serve = (count: number) => {
  const body = Array.from({ length: count }, (_, i) => `||ad${i}.example.com^`).join("\n");
  globalThis.fetch = (async () => new Response(body)) as unknown as typeof fetch;
};

const setData = (patch: Partial<AppData>) =>
  updateAppData(db, {
    dnsFilterEnabled: true,
    dnsFilterStatus: "pending_enable",
    dnsFilterCursor: 0,
    dnsFilterLastSyncedAt: null,
    dnsFilterError: null,
    ...patch,
  });

async function tickUntil(cf: CloudflareClient, status: string, max = 30): Promise<void> {
  for (let i = 0; i < max; i++) {
    await processDnsFilterTick(cf, env);
    if ((await readAppData(db)).dnsFilterStatus === status) return;
  }
  throw new Error(`never reached ${status}`);
}

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
beforeEach(() => setData({}));
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("DNS filter tick", () => {
  it("recovers 99 stale lists without ever dropping the block rule", async () => {
    const { state, cf } = fakeGateway([
      { id: "other", name: "Only Bagas", items: [] },
      ...oldChunks(99),
    ]);
    // The state the pagination loop left behind in production.
    await setData({ dnsFilterStatus: "error", dnsFilterCursor: 99_000 });
    serve(91_018);

    await processDnsFilterTick(cf, env);
    expect(state.rules.map((r) => r.name)).toEqual([FILTER_RULE_NAME]);
    expect(state.calls.length).toBeLessThanOrEqual(15);
    expect(state.lists.find((l) => l.id === "old-1")!.items[0]).toBe("ad0.example.com");

    await tickUntil(cf, "enabled");
    expect(state.calls.filter((c) => c.startsWith("DELETE /gateway/rules"))).toHaveLength(0);
    expect(state.lists).toHaveLength(93); // 92 chunks + the unrelated list
    expect(state.rules[0]!.traffic.match(/\$old-/g)).toHaveLength(92);
    expect(state.lists.find((l) => l.id === "old-92")!.items).toHaveLength(18);
  });

  it("creates lists on first enable and blocks while still uploading", async () => {
    const { state, cf } = fakeGateway();
    serve(25_000);

    await processDnsFilterTick(cf, env);
    expect(state.rules[0]!.traffic.match(/\$new-/g)).toHaveLength(10);
    await tickUntil(cf, "enabled");
    expect(state.lists).toHaveLength(25);
    expect(state.rules[0]!.traffic.match(/\$new-/g)).toHaveLength(25);
  });

  it("keeps the current lists when the source no longer fits", async () => {
    const { state, cf } = fakeGateway(oldChunks(3));
    serve(100_001);

    await expect(processDnsFilterTick(cf, env)).rejects.toThrow("can hold 100000");
    expect(state.lists.map((l) => l.items[0])).toEqual(Array(3).fill("stale.example.com"));
    expect(state.rules).toHaveLength(1);
    expect((await readAppData(db)).dnsFilterError).toContain("100001 domains");
  });

  it("keeps the current lists when the download has no domains", async () => {
    const { state, cf } = fakeGateway(oldChunks(3));
    serve(0);

    await expect(processDnsFilterTick(cf, env)).rejects.toThrow("no domains");
    expect(state.lists).toHaveLength(3);
  });

  it("removes the rule first and then the lists over several ticks", async () => {
    const { state, cf } = fakeGateway(oldChunks(50));
    serve(50_000);
    await processDnsFilterTick(cf, env);

    await updateAppData(db, { dnsFilterStatus: "pending_disable" });
    await tickUntil(cf, "idle");
    expect(state.lists).toHaveLength(0);
    expect(state.rules).toHaveLength(0);
  });
});
