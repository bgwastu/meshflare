import { CloudflareApiError, type CloudflareClient } from "./client";
import {
  createGatewayDomainList,
  deleteGatewayList,
  deleteGatewayRule,
  listGatewayLists,
  listGatewayRules,
  replaceGatewayList,
  upsertGatewayRule,
  type GatewayList,
} from "./gateway";
import type { Env } from "../types";
import { readAppData, updateAppData } from "../db/settings";
import { settingsFromData } from "../settings";

export const FILTER_LIST_PREFIX = "meshflare-dns-filter";
export const FILTER_RULE_NAME = "meshflare DNS filter";
const LEGACY_LIST_PREFIX = "meshflare-oisd";
const LEGACY_RULE_NAME = "meshflare OISD Small";
const LIST_CHUNK = 1000;
// ponytail: Gateway's Free/Standard list limit; raise it for plans that allow more.
const ACCOUNT_LIST_LIMIT = 100;
// Workers Free allows 50 subrequests per invocation, shared with DNS sync and cleanup.
const WRITES_PER_TICK = 10;
const DELETES_PER_TICK = 20;
const FILTER_REFRESH_MS = 24 * 60 * 60 * 1000;

function normalizeDomain(line: string): string | null {
  let s = line.trim().toLowerCase();
  if (!s || s.startsWith("#") || s.startsWith("!") || s.startsWith("//")) return null;
  if (s.includes("://")) {
    try {
      s = new URL(s).hostname;
    } catch {
      return null;
    }
  }
  s = s.replace(/^\|\|/, "").replace(/\^.*$/, "").replace(/^\*\./, "");
  s = s.split(/\s+/).pop() ?? s;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(s)) {
    return null;
  }
  return s;
}

async function downloadFilterDomains(url: string): Promise<string[]> {
  const res = await fetch(url, {
    headers: { "User-Agent": "meshflare/0.1" },
  });
  if (!res.ok) throw new Error(`Failed to download DNS filter list: HTTP ${res.status}`);
  const text = await res.text();
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const d = normalizeDomain(line);
    if (d) seen.add(d);
  }
  // Never replace working lists with nothing (error page, wrong format).
  if (seen.size === 0) throw new Error("DNS filter list contains no domains");
  return [...seen];
}

/** Managed chunk lists keyed by chunk number; duplicates are reported separately. */
function chunkLists(lists: GatewayList[]) {
  const chunks = new Map<number, GatewayList>();
  const duplicates: GatewayList[] = [];
  for (const list of lists) {
    if (!list.name.startsWith(FILTER_LIST_PREFIX)) continue;
    const index = Number(list.name.match(/chunk-(\d+)$/)?.[1]);
    if (!index || chunks.has(index)) duplicates.push(list);
    else chunks.set(index, list);
  }
  return { chunks, duplicates };
}

/** Point the block rule at these chunks, writing only when it differs. */
async function ensureBlockRule(cf: CloudflareClient, chunks: Map<number, GatewayList>): Promise<void> {
  const expression = [...chunks]
    .sort(([a], [b]) => a - b)
    .map(([, list]) => `any(dns.domains[*] in $${list.id})`)
    .join(" or ");
  if (!expression) return;

  const existing = (await listGatewayRules(cf)).find((r) => r.name === FILTER_RULE_NAME);
  if (existing?.enabled && existing.traffic === expression) return;
  await upsertGatewayRule(
    cf,
    {
      name: FILTER_RULE_NAME,
      description: "meshflare DNS filter block rule",
      enabled: true,
      action: "block",
      filters: ["dns"],
      traffic: expression,
      rule_settings: {
        block_page_enabled: false,
        block_reason: "Blocked by meshflare DNS filter",
      },
      precedence: existing?.precedence,
    },
    existing,
  );
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function deleteList(cf: CloudflareClient, list: GatewayList): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await deleteGatewayList(cf, list.id);
      return;
    } catch (e) {
      if (e instanceof CloudflareApiError && e.status === 404) return;
      const busy = e instanceof CloudflareApiError && /in use|gateway policies/i.test(e.message);
      if (!busy || attempt === 2) throw e;
      await sleep(1000 * (attempt + 1));
    }
  }
}

async function deleteSomeLists(cf: CloudflareClient, lists: GatewayList[]): Promise<void> {
  const batch = lists.slice(0, DELETES_PER_TICK);
  // Workers allow six open connections at once.
  for (let i = 0; i < batch.length; i += 5) {
    await Promise.all(batch.slice(i, i + 5).map((list) => deleteList(cf, list)));
  }
}

/** Delete the block rule, then the lists. Returns false while lists remain. */
async function removeFilter(cf: CloudflareClient): Promise<boolean> {
  const rules = (await listGatewayRules(cf)).filter(
    (r) => r.name === FILTER_RULE_NAME || r.name === LEGACY_RULE_NAME,
  );
  for (const rule of rules) await deleteGatewayRule(cf, rule.id);
  // Gateway still reports lists "in use" briefly after the rule delete.
  if (rules.length > 0) await sleep(2000);

  const managed = (await listGatewayLists(cf)).filter(
    (l) => l.name.startsWith(FILTER_LIST_PREFIX) || l.name.startsWith(LEGACY_LIST_PREFIX),
  );
  await deleteSomeLists(cf, managed);
  return managed.length <= DELETES_PER_TICK;
}

/**
 * Bring the chunk lists in line with the source, a few per tick. Lists are
 * replaced in place and the block rule stays on, so filtering never stops.
 */
async function syncFilterLists(
  cf: CloudflareClient,
  env: Env,
  url: string,
  savedCursor: number,
): Promise<string> {
  const lists = await listGatewayLists(cf);
  const { chunks, duplicates } = chunkLists(lists);
  // Whatever is already uploaded keeps blocking while this pass replaces it.
  await ensureBlockRule(cf, chunks);

  const domains = await downloadFilterDomains(url);
  const needed = Math.ceil(domains.length / LIST_CHUNK);
  const available = ACCOUNT_LIST_LIMIT - (lists.length - chunks.size - duplicates.length);
  if (needed > available) {
    throw new Error(
      `DNS filter list has ${domains.length} domains but this account can hold ${available * LIST_CHUNK}. Use a smaller list.`,
    );
  }

  let cursor = savedCursor < domains.length ? savedCursor : 0;
  let created = 0;
  try {
    for (let i = 0; i < WRITES_PER_TICK && cursor < domains.length; i++) {
      const index = Math.floor(cursor / LIST_CHUNK) + 1;
      const slice = domains.slice(cursor, cursor + LIST_CHUNK);
      const name = `${FILTER_LIST_PREFIX}-chunk-${index}`;
      const description = `meshflare DNS filter (${url})`;
      const existing = chunks.get(index);
      if (existing) {
        await replaceGatewayList(cf, existing.id, name, description, slice);
      } else {
        chunks.set(index, await createGatewayDomainList(cf, name, description, slice));
        created += 1;
      }
      cursor += slice.length;
    }
  } finally {
    await updateAppData(env.DB, { dnsFilterCursor: cursor });
  }

  if (cursor < domains.length) {
    if (created > 0) await ensureBlockRule(cf, chunks);
    return `dns_filter_syncing ${cursor}/${domains.length}`;
  }

  const surplus = [...chunks].filter(([index]) => index > needed);
  for (const [index] of surplus) chunks.delete(index);
  await ensureBlockRule(cf, chunks);
  // Leftovers beyond this batch are unreferenced and go on the next refresh.
  await deleteSomeLists(cf, [...surplus.map(([, list]) => list), ...duplicates]);

  await updateAppData(env.DB, {
    dnsFilterStatus: "enabled",
    dnsFilterEnabled: true,
    dnsFilterCursor: 0,
    dnsFilterLastSyncedAt: new Date().toISOString(),
  });
  return `dns_filter_enabled chunks=${chunks.size}`;
}

/** Progressive DNS-filter enable/disable/refresh from any domain-list URL. */
async function processDnsFilterTickInternal(cf: CloudflareClient, env: Env): Promise<string> {
  const data = await readAppData(env.DB);
  const settings = settingsFromData(data);
  let status = settings.dnsFilterStatus;
  let cursor = data.dnsFilterCursor || 0;

  if (status === "error") {
    status = settings.dnsFilterEnabled ? "syncing" : "pending_disable";
  }

  if (status === "enabled" && settings.dnsFilterEnabled) {
    const last = settings.dnsFilterLastSyncedAt ? Date.parse(settings.dnsFilterLastSyncedAt) : 0;
    if (!last || Date.now() - last >= FILTER_REFRESH_MS) status = "pending_refresh";
  }

  if (status === "pending_enable" || status === "pending_refresh") {
    status = "syncing";
    cursor = 0;
  }

  if (status === "syncing") {
    await updateAppData(env.DB, { dnsFilterStatus: status, dnsFilterCursor: cursor });
    const result = await syncFilterLists(cf, env, settings.dnsFilterUrl, cursor);
    await updateAppData(env.DB, { dnsFilterError: null });
    return result;
  }

  if (status === "pending_disable") {
    await updateAppData(env.DB, { dnsFilterStatus: status });
    if (!(await removeFilter(cf))) return "dns_filter_disabling";
    await updateAppData(env.DB, {
      dnsFilterStatus: "idle",
      dnsFilterEnabled: false,
      dnsFilterCursor: 0,
      dnsFilterLastSyncedAt: null,
      dnsFilterError: null,
    });
    return "dns_filter_disabled";
  }

  return `dns_filter_${status}`;
}

export async function processDnsFilterTick(cf: CloudflareClient, env: Env): Promise<string> {
  try {
    return await processDnsFilterTickInternal(cf, env);
  } catch (error) {
    await updateAppData(env.DB, {
      dnsFilterStatus: "error",
      dnsFilterError: error instanceof Error ? error.message : String(error),
    }).catch(() => undefined);
    throw error;
  }
}
