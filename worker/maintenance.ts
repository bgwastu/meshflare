import { cleanupOfflineDevices } from "./cf/cleanup";
import { createCfClient } from "./cf/client";
import { syncMeshDns } from "./cf/dns";
import { processDnsFilterTick } from "./cf/dns-filter";
import { getSettings, markCleanupRan, markDnsSynced } from "./settings";
import type { Env } from "./types";

export async function runMaintenance(env: Env): Promise<void> {
  if (env.DEMO_MODE === "true" || env.DEMO_MODE === "1") return;

  const cf = createCfClient(env);
  const settings = await getSettings(env);
  // Every step runs even if an earlier one fails; the run then fails as a whole.
  const failures: unknown[] = [];
  const failed = (step: string, error: unknown) => {
    console.error(step, error);
    failures.push(error);
  };
  try {
    const dns = await syncMeshDns(cf, env);
    console.log("meshflare dns sync", dns);
    await markDnsSynced(env);
  } catch (error) {
    failed("meshflare dns sync", error);
  }

  try {
    const cleanup = await cleanupOfflineDevices(cf, settings.offlineDays);
    await markCleanupRan(env);
    if (cleanup.deleted > 0) {
      console.log("meshflare offline cleanup", cleanup);
      await syncMeshDns(cf, env);
    }
  } catch (error) {
    failed("meshflare offline cleanup", error);
  }

  try {
    const filter = await processDnsFilterTick(cf, env);
    console.log("meshflare dns filter", filter);
  } catch (error) {
    failed("meshflare dns filter", error);
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, `meshflare maintenance: ${failures.map(String).join("; ")}`);
  }
  // Dead man's switch: an uptime monitor alerts when these pings stop.
  if (env.HEARTBEAT_URL) {
    await fetch(env.HEARTBEAT_URL, { signal: AbortSignal.timeout(10_000) }).catch((error) =>
      console.error("meshflare heartbeat", error),
    );
  }
}
