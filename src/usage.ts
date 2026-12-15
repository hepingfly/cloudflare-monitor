import { type CloudflareApi, counter, optional } from "./api";
import type { Plan, UsageData } from "./types";

export const DAY_MS = 86_400_000;

export const ALLOWANCES = {
  unknown: { workerRequests: 0, cpuMs: 0, objectRequests: 0, deployments: 0 },
  free: { workerRequests: 100_000, cpuMs: 0, objectRequests: 100_000, deployments: 100 },
  paid: {
    workerRequests: 10_000_000,
    cpuMs: 30_000_000,
    objectRequests: 1_000_000,
    deployments: 500,
  },
} as const;

export function billingCycle(now: number, anchorDay: number): [number, number] {
  const safeAnchor = Math.max(1, Math.min(28, Math.floor(anchorDay || 1)));
  const d = new Date(now);
  const dateForMonth = (m: number) => {
    const y = d.getUTCFullYear();
    const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return Date.UTC(y, m, Math.min(safeAnchor, lastDay));
  };
  const m = d.getUTCMonth() - (dateForMonth(d.getUTCMonth()) > now ? 1 : 0);
  return [dateForMonth(m), dateForMonth(m + 1)];
}

export async function fetchUsage(
  api: CloudflareApi,
  accountId: string,
  plan: Plan,
  anchorDay: number,
): Promise<UsageData> {
  const at = Date.now();
  const today = Math.floor(at / DAY_MS) * DAY_MS;
  const [from, to] = plan === "paid" ? billingCycle(at, anchorDay) : [today, today + DAY_MS];

  const query = (kind: "workers" | "objects", ranking = false) => {
    const workers = kind === "workers";
    const field = workers ? "scriptName" : "namespaceId";
    const condition = workers
      ? "invocationType = 'fetch'"
      : "invocationType = 'http' OR invocationType = 'jsrpc' OR invocationType = 'alarm'";
    return optional(
      api.sql(
        { accountTag: accountId },
        workers ? "workersInvocations" : "durableObjectsInvocations",
        (ranking ? `${field} AS label, ` : "") +
          `countIf(${condition}) AS requests` +
          (workers && !ranking ? ", SUM(cpuTimeUs) AS cpu" : ""),
        from,
        at,
        ranking ? "GROUP BY label ORDER BY requests DESC LIMIT 5" : "",
        "isPreview = 0",
      ),
    );
  };

  const [workers, objects, topWorkers, topObjects] = await Promise.all([
    query("workers"),
    query("objects"),
    query("workers", true),
    query("objects", true),
  ]);

  const cpu = counter(workers?.[0]?.cpu);
  return {
    workerRequests: counter(workers?.[0]?.requests),
    objectRequests: counter(objects?.[0]?.requests),
    cpuMs: cpu === undefined ? undefined : cpu / 1000,
    topWorkers,
    topObjects,
    from,
    to,
    plan,
    at,
  };
}
