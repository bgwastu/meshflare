export type MeshEntry = {
  kind: "node" | "device";
  id: string;
  deviceId?: string;
  name: string;
  meshHostname: string | null;
  /** Custom hostname label; null when the hostname is derived from the name. */
  meshLabel: string | null;
  ipv4: string | null;
  ipv6: string | null;
  status: string;
  lastSeenAt: string | null;
  createdAt: string;
  tunnelType?: string;
  isConnector: boolean;
};

export type MeshRoute = {
  id?: string;
  type: "cidr" | "hostname";
  network?: string;
  hostname?: string;
  comment?: string;
  created_at?: string;
};

export type SplitTunnelItem = {
  address?: string;
  host?: string;
  description?: string;
};

export type TunnelEntry = {
  id: string;
  name: string;
  status: "inactive" | "degraded" | "healthy" | "down";
  tun_type: "cfd_tunnel";
  config_src: "local" | "cloudflare";
  created_at: string;
  deleted_at: string | null;
  connections: TunnelConnection[];
  conns_active_at: string | null;
  conns_inactive_at: string | null;
  metadata?: Record<string, unknown>;
};

export type TunnelConnection = {
  id: string;
  uuid: string;
  colo_name: string;
  is_pending_reconnect: boolean;
  client_id: string;
  origin_ip: string;
  opened_at: string;
  version?: string;
};

export type TunnelIngressRule = {
  hostname?: string;
  path?: string;
  service: string;
  originRequest?: Record<string, unknown>;
};

export type SplitTunnelAudit = {
  meshIpsRouted: boolean;
  warning?: string;
};

export type SplitTunnelConfig = {
  mode: "include" | "exclude";
  include: SplitTunnelItem[];
  exclude: SplitTunnelItem[];
  audit?: SplitTunnelAudit;
};
export type DnsSyncStats = {
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  desired: number;
};

export type MeshEntryPatch = { name?: string; meshLabel?: string | null };

export type MeshEntryUpdate = {
  entry: MeshEntry;
  notice?: string;
  dns?: DnsSyncStats;
};

export type Settings = {
  offlineDays: number;
  dnsFilterEnabled: boolean;
  dnsFilterStatus: string;
  dnsFilterError?: string | null;
  dnsFilterUrl: string;
  dnsFilterLastSyncedAt?: string | null;
  meshSuffix: string;
  lastDnsSyncAt?: string | null;
  lastCleanupAt?: string | null;
  accountName?: string | null;
  accountEmail?: string | null;
  demo?: boolean;
  dnsLocation?: {
    id: string;
    name?: string;
    clientDefault: boolean;
    dohSubdomain?: string;
    ipv4Destination?: string;
    ipv4DestinationBackup?: string;
    ipv6Destination?: string;
    sourceNetworks: string[];
    endpoints: { ipv4: boolean; ipv6: boolean; doh: boolean };
  } | null;
};

export type SettingsPatch = Partial<{
  offlineDays: number;
  dnsFilterEnabled: boolean;
  dnsFilterUrl: string;
  meshSuffix: string;
}>;

export type MaintenanceHealth = {
  ok: boolean;
  dnsFilter: {
    configured: boolean;
    enabled: boolean;
    status: string;
    remoteListChunks: number;
    remoteRule: boolean;
    inSync: boolean;
    detail: string;
  };
  mesh?: {
    activeRules: number;
    desiredRules: number;
    inSync: boolean;
    detail: string;
  };
};

export type RoutingIssue = {
  code:
    | "mesh_not_routed"
    | "mesh_bypassed"
    | "resolved_ip_bypassed"
    | "resolved_ip_not_included"
    | "route_bypassed";
  severity: "error" | "warn";
  subject?: string;
  fix?: "ensure_mesh" | "ensure_resolved_ip";
};

export type RoutingProfile = SplitTunnelConfig & {
  id: string;
  name: string;
  isDefault: boolean;
  enabled: boolean;
  match: string | null;
  precedence: number | null;
  issues: RoutingIssue[];
};

export type RoutingRoute = {
  id: string;
  type: "cidr" | "hostname";
  value: string;
  comment: string;
  connectorId: string;
  createdAt: string | null;
};

export type RoutingConnector = {
  id: string;
  name: string;
  kind: "node" | "tunnel";
  status: string;
};

export type RoutingSnapshot = {
  profiles: RoutingProfile[];
  routes: RoutingRoute[];
  connectors: RoutingConnector[];
  /** Zero Trust dashboard page for device profiles; null in demo mode. */
  profilesDashUrl: string | null;
};

export type ProfileInput = { name: string; match: string; enabled: boolean };

export type CreateRoutesResult = {
  created: number;
  failed: Array<{ value: string; error: string }>;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      message = body.error || body.message || message;
    } catch {
      /* ignore */
    }
    const error = new Error(message) as Error & { status?: number };
    error.status = res.status;
    throw error;
  }

  if (res.status === 204) return undefined as T;
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return (await res.json()) as T;
  return (await res.text()) as T;
}

export const api = {
  authStatus: () => request<{ required: boolean; authenticated: boolean }>("/api/auth/status"),
  login: (password: string) =>
    request<{ required: boolean; authenticated: boolean }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  settings: () => request<Settings>("/api/settings"),
  patchSettings: (body: SettingsPatch) =>
    request<Settings>("/api/settings", { method: "PATCH", body: JSON.stringify(body) }),
  listMesh: () => request<{ entries: MeshEntry[] }>("/api/mesh"),
  createNode: (name: string) =>
    request<{ node: { id: string; name: string; created_at?: string }; notice?: string }>(
      "/api/mesh/nodes",
      {
        method: "POST",
        body: JSON.stringify({ name }),
      },
    ),
  getNodeToken: (id: string) =>
    request<{ token: string; decoded: unknown }>(`/api/mesh/nodes/${id}/token`),
  recreateNode: (id: string) =>
    request<{ node: { id: string; name: string; created_at?: string }; dns?: DnsSyncStats }>(
      `/api/mesh/nodes/${id}/regenerate`,
      { method: "POST" },
    ),
  listNodeRoutes: (id: string) =>
    request<{ routes: MeshRoute[] }>(`/api/mesh/nodes/${id}/routes`),
  createNodeRoute: (
    id: string,
    type: "cidr" | "hostname",
    value: string,
    comment: string,
  ) =>
    request<{ route: MeshRoute }>(`/api/mesh/nodes/${id}/routes`, {
      method: "POST",
      body: JSON.stringify({
        type,
        ...(type === "cidr" ? { network: value } : { hostname: value }),
        comment: comment || undefined,
      }),
    }),
  removeNodeRoute: (nodeId: string, routeId: string) =>
    request<{ ok: boolean }>(`/api/mesh/nodes/${nodeId}/routes/${routeId}`, {
      method: "DELETE",
    }),
  updateEntry: (kind: MeshEntry["kind"], id: string, patch: MeshEntryPatch) =>
    request<MeshEntryUpdate>(`/api/mesh/${kind}/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  remove: (kind: MeshEntry["kind"], id: string) =>
    request<{ ok: boolean; dns?: DnsSyncStats }>(`/api/mesh/${kind}/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  routing: () => request<RoutingSnapshot>("/api/routing"),
  createProfile: (body: ProfileInput) =>
    request<{ id: string | null }>("/api/profiles", { method: "POST", body: JSON.stringify(body) }),
  updateProfile: (id: string, body: ProfileInput) =>
    request<void>(`/api/profiles/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteProfile: (id: string) =>
    request<void>(`/api/profiles/${encodeURIComponent(id)}`, { method: "DELETE" }),
  saveProfileSplitTunnels: (profileId: string, mode: "include" | "exclude", items: SplitTunnelItem[]) =>
    request<void>(`/api/profiles/${encodeURIComponent(profileId)}/split-tunnels`, {
      method: "PUT",
      body: JSON.stringify({ mode, items }),
    }),
  fixProfile: (profileId: string, fix: NonNullable<RoutingIssue["fix"]>) =>
    request<void>(`/api/profiles/${encodeURIComponent(profileId)}/fix`, {
      method: "POST",
      body: JSON.stringify({ fix }),
    }),
  createRoutes: (body: { connectorId: string; values: string[]; comment?: string }) =>
    request<CreateRoutesResult>("/api/routes", { method: "POST", body: JSON.stringify(body) }),
  updateRouteComment: (type: RoutingRoute["type"], id: string, comment: string) =>
    request<{ ok: boolean }>(`/api/routes/${type}/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ comment }),
    }),
  deleteRoute: (type: RoutingRoute["type"], id: string) =>
    request<{ ok: boolean }>(`/api/routes/${type}/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listTunnelRoutes: (id: string) =>
    request<{ routes: RoutingRoute[] }>(`/api/tunnels/${encodeURIComponent(id)}/routes`),
  splitTunnels: () => request<SplitTunnelConfig>("/api/settings/split-tunnels"),
  saveSplitTunnels: (mode: "include" | "exclude", items: SplitTunnelItem[]) =>
    request<SplitTunnelConfig>("/api/settings/split-tunnels", {
      method: "PUT",
      body: JSON.stringify({ mode, items }),
    }),
  ensureMeshRouting: () =>
    request<SplitTunnelConfig>("/api/settings/split-tunnels/ensure-mesh", {
      method: "POST",
    }),
  syncDns: () =>
    request<{ dns: DnsSyncStats; lastDnsSyncAt?: string }>("/api/mesh/sync-dns", {
      method: "POST",
    }),
  maintenanceHealth: () => request<MaintenanceHealth>("/api/maintenance/health"),
  repairMaintenance: () =>
    request<MaintenanceHealth>("/api/maintenance/repair", { method: "POST" }),
  cleanup: () =>
    request<{
      cleanup: {
        scanned: number;
        deleted: number;
        skippedConnector: number;
        skippedRecent: number;
        deletedNames: string[];
      };
      lastCleanupAt?: string;
    }>("/api/mesh/cleanup", {
      method: "POST",
    }),
  // ── Cloudflare Tunnels ──────────────────────────────────────────────────
  listTunnels: () => request<{ tunnels: TunnelEntry[] }>("/api/tunnels"),
  createTunnel: (name: string, configSrc: "local" | "cloudflare" = "cloudflare") =>
    request<{ tunnel: TunnelEntry }>("/api/tunnels", {
      method: "POST",
      body: JSON.stringify({ name, config_src: configSrc }),
    }),
  getTunnel: (id: string) => request<TunnelEntry>(`/api/tunnels/${id}`),
  updateTunnel: (id: string, body: { name?: string; config_src?: "local" | "cloudflare" }) =>
    request<TunnelEntry>(`/api/tunnels/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteTunnel: (id: string) =>
    request<{ ok: boolean }>(`/api/tunnels/${id}`, { method: "DELETE" }),
  getTunnelToken: (id: string) =>
    request<{ token: string }>(`/api/tunnels/${id}/token`),
  getTunnelConfig: (id: string) =>
    request<{ config: { ingress: TunnelIngressRule[] } }>(`/api/tunnels/${id}/config`),
  setTunnelConfig: (id: string, config: { config: { ingress: TunnelIngressRule[] } }) =>
    request<{ config: { ingress: TunnelIngressRule[] } }>(`/api/tunnels/${id}/config`, {
      method: "PUT",
      body: JSON.stringify(config),
    }),
  getTunnelConnections: (id: string) =>
    request<TunnelConnection[]>(`/api/tunnels/${id}/connections`),

};
