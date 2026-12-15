import { type CloudflareApi, counter, optional } from "./api";
import type { DirectoryData, Period, Resource, Row, Scope, TrafficData } from "./types";
import { DAY_MS } from "./usage";

const HOUR_MS = DAY_MS / 24;

export function periodEnd(now: number, period: Period): number {
  const d = new Date(now);
  return period === 1
    ? now - (d.getMinutes() * 60_000 + d.getSeconds() * 1_000 + d.getMilliseconds())
    : new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function bucketTime(end: number, period: Period, back: number): number {
  if (period === 1) return end - back * HOUR_MS;
  const d = new Date(end);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime();
}

function getLocalTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && /^[a-zA-Z0-9_+/-]+$/.test(tz)) return tz;
  } catch {
    // ignore
  }
  return "UTC";
}

export function aggregate(rows: Row[], period: Period, end: number, web = false) {
  const n = period === 1 ? 24 : period;
  const times = Array.from({ length: n }, (_, i) => bucketTime(end, period, n - i));
  const since = bucketTime(end, period, period === 30 ? n : 2 * n);
  const current = new Map<number, Row>();
  let previous: number | undefined = 0;

  for (const row of rows) {
    const time = Number(row.bucket) * 1000;
    if (!Number.isFinite(time)) continue;
    if (time >= end || time < since) continue;
    if (time < times[0]) {
      const value = counter(web ? row.visits : row.hits);
      previous = previous !== undefined && value !== undefined ? previous + value : undefined;
      continue;
    }
    if (times.includes(time) && !current.has(time)) {
      current.set(time, row);
    }
  }

  function series(field: string) {
    if (!current.size) return undefined;
    const points: number[] = [];
    for (const time of times) {
      const row = current.get(time);
      const value = row ? counter(row[field]) : 0;
      if (value === undefined) return undefined;
      points.push(value);
    }
    return { points, total: points.reduce((sum, v) => sum + v, 0) };
  }

  const hits = series("hits");
  return {
    times,
    previous,
    primary: web ? series("visits") : hits,
    hits,
    transfer: web ? undefined : series("transfer"),
    errors: web ? undefined : series("errors"),
    clientErrors: web ? undefined : series("clientErrors"),
  };
}

export async function fetchWebSites(api: CloudflareApi, accountId: string): Promise<Resource[]> {
  const end = Date.now();
  const data = await api.sql(
    { accountTag: accountId },
    "rumPageloadEvents",
    "siteTag, requestHost, COUNT(*) AS hits",
    end - 7 * DAY_MS,
    end,
    "GROUP BY siteTag, requestHost ORDER BY hits DESC LIMIT 500",
  );
  const names = new Map<string, string>();
  for (const r of data) {
    if (r.siteTag && !names.has(String(r.siteTag))) {
      names.set(String(r.siteTag), String(r.requestHost || r.siteTag));
    }
  }
  return Array.from(names, ([id, name]) => ({ id, name }));
}

async function fetchCacheStats(
  api: CloudflareApi,
  scope: Scope,
  period: Period,
  from: number,
  to: number,
  httpFilter: string,
  zoneIds: string[],
): Promise<{ cacheHits: number; cacheTotal: number; cachedBytes: number } | undefined> {
  const hitStatuses = new Set(["hit", "stale", "revalidated", "updating"]);

  // 1. Try SQL API using dynamically discovered cache status column (if exposed on this plan)
  const discoveredCol = api.findHttpColumn(/cache.*status/i);
  const candidateCols = discoveredCol ? [discoveredCol] : ["cacheStatus"];
  for (const col of candidateCols) {
    const rows = await optional(
      api.sql(
        scope,
        "httpRequests",
        `${col} AS label, COUNT(*) AS hits, SUM(edgeResponseBytes) AS bytes`,
        from,
        to,
        "GROUP BY label LIMIT 32",
        httpFilter,
      ),
    );
    if (rows && rows.length > 0) {
      let cacheHits = 0;
      let cacheTotal = 0;
      let cachedBytes = 0;
      for (const r of rows) {
        const h = counter(r.hits) ?? 0;
        const b = counter(r.bytes) ?? 0;
        cacheTotal += h;
        const status = String(r.label ?? "").toLowerCase();
        if (hitStatuses.has(status)) {
          cacheHits += h;
          cachedBytes += b;
        }
      }
      if (cacheTotal > 0) return { cacheHits, cacheTotal, cachedBytes };
    }
  }

  // 2. Fallback to Cloudflare GraphQL API (httpRequests1hGroups / httpRequests1dGroups),
  //    which provides cachedRequests and cachedBytes across all Cloudflare plans including Free.
  const targetZones = zoneIds.slice(0, 100);
  if (!targetZones.length) return undefined;

  type GqlGroup = { sum?: { requests?: number; cachedRequests?: number; cachedBytes?: number } };
  type GqlResp = {
    viewer?: {
      zones?: {
        httpRequests1hGroups?: GqlGroup[];
        httpRequests1dGroups?: GqlGroup[];
      }[];
    };
  };

  if (period === 1) {
    const query = `query($zones: [String!], $since: Time!, $until: Time!) {
      viewer {
        zones(filter: { zoneTag_in: $zones }) {
          httpRequests1hGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
            sum { requests cachedRequests cachedBytes }
          }
        }
      }
    }`;
    const fmtIso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
    const data = await optional(
      api.graphql<GqlResp>(query, { zones: targetZones, since: fmtIso(from), until: fmtIso(to) }),
    );
    const zones = data?.viewer?.zones;
    if (zones?.length) {
      let cacheHits = 0;
      let cacheTotal = 0;
      let cachedBytes = 0;
      for (const z of zones) {
        for (const g of z.httpRequests1hGroups ?? []) {
          cacheTotal += Number(g.sum?.requests ?? 0);
          cacheHits += Number(g.sum?.cachedRequests ?? 0);
          cachedBytes += Number(g.sum?.cachedBytes ?? 0);
        }
      }
      if (cacheTotal > 0) return { cacheHits, cacheTotal, cachedBytes };
    }
  } else {
    const query = `query($zones: [String!], $since: Date!, $until: Date!) {
      viewer {
        zones(filter: { zoneTag_in: $zones }) {
          httpRequests1dGroups(limit: 1000, filter: { date_geq: $since, date_lt: $until }) {
            sum { requests cachedRequests cachedBytes }
          }
        }
      }
    }`;
    const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const data = await optional(
      api.graphql<GqlResp>(query, { zones: targetZones, since: fmtDate(from), until: fmtDate(to) }),
    );
    const zones = data?.viewer?.zones;
    if (zones?.length) {
      let cacheHits = 0;
      let cacheTotal = 0;
      let cachedBytes = 0;
      for (const z of zones) {
        for (const g of z.httpRequests1dGroups ?? []) {
          cacheTotal += Number(g.sum?.requests ?? 0);
          cacheHits += Number(g.sum?.cachedRequests ?? 0);
          cachedBytes += Number(g.sum?.cachedBytes ?? 0);
        }
      }
      if (cacheTotal > 0) return { cacheHits, cacheTotal, cachedBytes };
    }
  }

  return undefined;
}

async function fetchWafBlocked(
  api: CloudflareApi,
  scope: Scope,
  from: number,
  to: number,
  httpFilter: string,
): Promise<number | undefined> {
  const fw = await optional(
    api.sql(
      scope,
      "firewallEvents",
      "countIf(action IN ('block', 'managed_challenge', 'jschallenge', 'challenge', 'drop')) AS blocked",
      from,
      to,
    ),
  );
  const fwBlocked = counter(fw?.[0]?.blocked);
  if (fwBlocked !== undefined) return fwBlocked;

  const httpSec = await optional(
    api.sql(
      scope,
      "httpRequests",
      "countIf(securityAction IN ('block', 'managed_challenge', 'jschallenge', 'challenge', 'drop', 'connection_close')) AS blocked",
      from,
      to,
      "",
      httpFilter,
    ),
  );
  return counter(httpSec?.[0]?.blocked);
}

export async function fetchAnalytics(
  api: CloudflareApi,
  accountId: string,
  period: Period,
  zoneId = "",
  siteId = "",
  zoneIds: string[] = [],
): Promise<TrafficData> {
  const web = !!siteId;
  const scope: Scope = zoneId ? { zoneTag: zoneId } : { accountTag: accountId };
  const table = web ? "rumPageloadEvents" : "httpRequests";
  const to = periodEnd(Date.now(), period);
  const n = period === 1 ? 24 : period;
  const from = bucketTime(to, period, n);
  const tz = getLocalTimeZone();
  const unit = period === 1 ? "HOUR" : "DAY";
  const filter = web ? "siteTag = $site" : "requestSource = 'eyeball'";
  const params: Record<string, string> = web ? { site: siteId } : {};

  const fields = web
    ? "countIf(refererHost != requestHost OR refererHost = '') AS visits"
    : "SUM(edgeResponseBytes) AS transfer, countIf(edgeResponseStatus >= 500) AS errors, countIf(edgeResponseStatus >= 400 AND edgeResponseStatus < 500) AS clientErrors";

  const trendPromise = api.sql(
    scope,
    table,
    `toUnixTimestamp(toStartOfInterval(timestamp, INTERVAL '1' ${unit}, '${tz}')) AS bucket, COUNT(*) AS hits, ` +
      fields,
    period === 30 ? from : bucketTime(from, period, n),
    to,
    "GROUP BY bucket ORDER BY bucket LIMIT 64",
    filter,
    params,
  );

  const rank = (key: string) =>
    api.sql(
      scope,
      table,
      `${key} AS label, COUNT(*) AS hits`,
      from,
      to,
      "GROUP BY label ORDER BY hits DESC LIMIT 10",
      filter,
      params,
    );

  const primaryKey = web ? "requestPath" : zoneId ? "clientRequestHttpHost" : "zoneTag";

  const cachePromise = web
    ? Promise.resolve(undefined)
    : fetchCacheStats(api, scope, period, from, to, filter, zoneId ? [zoneId] : zoneIds);

  const wafPromise = web
    ? Promise.resolve(undefined)
    : fetchWafBlocked(api, scope, from, to, filter);

  const [series, ranks, other, vital, cacheRows, wafBlocked] = await Promise.all([
    trendPromise,
    optional(rank(primaryKey)),
    web || zoneId
      ? optional(rank(web ? "refererHost" : "edgeResponseStatus"))
      : optional(
          api.sql(
            scope,
            table,
            "zoneTag AS label, COUNT(*) AS hits",
            from,
            to,
            "GROUP BY label ORDER BY hits DESC LIMIT 10",
            filter + " AND edgeResponseStatus >= 500",
          ),
        ),
    web
      ? optional(
          api.sql(
            scope,
            "rumWebvitalsEvents",
            "quantileWeighted(0.75, largestContentfulPaintUs, if(largestContentfulPaintUs > 0, sampleInterval, 0)) AS lcp, quantileWeighted(0.75, interactionToNextPaintUs, if(interactionToNextPaintUs > 0, sampleInterval, 0)) AS inp, quantileWeighted(0.75, cumulativeLayoutShift, sampleInterval) AS cls, COUNT(*) AS hits",
            from,
            to,
            "",
            filter,
            params,
          ),
        )
      : Promise.resolve(undefined),
    cachePromise,
    wafPromise,
  ]);

  return {
    ...aggregate(series, period, to, web),
    cacheHits: cacheRows?.cacheHits,
    cacheTotal: cacheRows?.cacheTotal,
    cachedBytes: cacheRows?.cachedBytes,
    wafBlocked,
    period,
    to,
    ranks,
    other,
    vitals: Number(vital?.[0]?.hits) > 0 ? vital?.[0] : undefined,
    at: Date.now(),
  };
}

export async function fetchDirectory(api: CloudflareApi, accountId: string): Promise<DirectoryData> {
  const root = "/accounts/" + accountId + "/workers/";
  const [zones, workers, namespaces] = await Promise.all([
    optional(api.list("/zones?account.id=" + accountId + "&per_page=50")),
    optional(api.list(root + "scripts")),
    optional(api.list(root + "durable_objects/namespaces?per_page=100")),
    optional(api.inspect(accountId)),
  ]);
  const classes = namespaces?.every((n) => n.script && n.class)
    ? new Set(namespaces.map((n) => `${n.script}/${n.class}`)).size
    : undefined;
  return {
    zones: zones ?? [],
    zonesUnavailable: !zones,
    workers: workers?.length,
    classes,
    namespaces,
  };
}

export async function resolveMissingZones(
  api: CloudflareApi,
  accountId: string,
  dir: DirectoryData,
  ids: string[],
): Promise<void> {
  if (dir.zonesUnavailable) return;
  const missing = [...new Set(ids)].filter(
    (id) => /^[a-f0-9]{32}$/.test(id) && !dir.zones.some((z) => z.id === id),
  );
  if (!missing.length) return;
  const details = await Promise.all(missing.map((id) => optional(api.zone(accountId, id))));
  for (const z of details) {
    if (z) dir.zones.push(z);
  }
}
