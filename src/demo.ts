import { bucketTime, periodEnd } from "./data";
import type { BillingData, Period, Plan, Row, TrafficData, UsageData } from "./types";
import { billingCycle, DAY_MS } from "./usage";

const domains = [
  "orbit.example",
  "atlas.example",
  "northwind.example",
  "paper.example",
  "cove.example",
  "delta.example",
  "relay.example",
  "arc.example",
];
export const demoZones = domains.map((name) => ({ id: name, name }));
export const demoSites = demoZones.slice(0, 3);
const weights = [34, 23, 16, 11, 7, 5, 3, 1];

function ranking(labels: string[], total: number, shares = weights): Row[] {
  return labels.map((label, index) => ({ label, hits: Math.round((total * shares[index]) / 100) }));
}

function series(points: number[]) {
  return { points, total: points.reduce((sum, value) => sum + value, 0) };
}

export function demoTraffic(period: Period, scope: "account" | "zone" | "web", id = ""): TrafficData {
  const at = Date.now();
  const to = periodEnd(at, period);
  const count = period === 1 ? 24 : period;
  const times = Array.from({ length: count }, (_, index) => bucketTime(to, period, count - index));
  const domainIndex = Math.max(0, domains.indexOf(id));
  const scale = (period === 1 ? 1 : 24) * (scope === "account" ? 1 : weights[domainIndex] / 100);
  const profile = [
    32, 38, 35, 48, 46, 42, 52, 76, 65, 67, 53, 44, 51, 49, 61, 72, 69, 92, 77, 71, 52, 56, 49, 63, 64, 78, 54, 61,
    59, 79,
  ];
  const hits = series(
    times.map((_, index) =>
      Math.round(profile[(index + domainIndex * 3) % profile.length] * scale * (scope === "web" ? 120 : 1000)),
    ),
  );
  if (scope === "web") {
    const primary = series(hits.points.map((value) => Math.round(value * 0.53)));
    return {
      period,
      times,
      at,
      to,
      hits,
      primary,
      previous: Math.round(primary.total / 1.086),
      vitals: { lcp: 1820000, inp: 234000, cls: 0.048 },
      ranks: ranking(["/", "/docs", "/blog", "/pricing", "/changelog"], hits.total),
      other: ranking(["google.com", "", "github.com", "bing.com"], hits.total),
    };
  }
  const transfer = series(
    hits.points.map((value, index) => value * Math.round(96800 + 31500 * Math.cos(index * 1.37))),
  );
  const clientErrors = series(
    hits.points.map((value, index) => Math.round(value * (0.012 + 0.006 * Math.sin(index)))),
  );
  const errors = series(hits.points.map((value, index) => Math.round(value * (index % 7 ? 0.0003 : 0.0019))));
  const cacheHits = Math.round(hits.total * 0.847);
  const redirected = Math.round(hits.total * 0.065);
  return {
    period,
    times,
    at,
    to,
    hits,
    primary: hits,
    transfer,
    errors,
    clientErrors,
    previous: Math.round(hits.total / 1.184),
    cacheTotal: hits.total,
    cacheHits,
    cachedBytes: Math.round(transfer.total * 0.76),
    wafBlocked: Math.round(hits.total * 0.00249),
    ranks:
      scope === "account"
        ? ranking(domains, hits.total)
        : ranking([id, "www." + id, "api." + id, "cdn." + id], hits.total, [54, 24, 16, 6]),
    other:
      scope === "account"
        ? ranking(domains, errors.total)
        : [
            { label: "200", hits: hits.total - redirected - clientErrors.total - errors.total },
            { label: "301", hits: redirected },
            { label: "404", hits: clientErrors.total },
            { label: "502", hits: errors.total },
          ],
  };
}

export function demoUsage(plan: Plan): UsageData {
  const at = Date.now();
  const today = Math.floor(at / DAY_MS) * DAY_MS;
  const [from, to] = plan === "paid" ? billingCycle(at, 1) : [today, today + DAY_MS];
  const workerRequests = plan === "paid" ? 3480000 : 68300;
  return {
    at,
    from,
    to,
    plan,
    workerRequests,
    objectRequests: 28400,
    cpuMs: workerRequests * 3.4,
    topWorkers: ["image-proxy", "edge-router", "search-api"].map((label, index) => ({
      label,
      requests: Math.round(workerRequests * [0.54, 0.32, 0.14][index]),
    })),
    topObjects: [{ label: "sessions", requests: 28400 }],
  };
}

export function demoBilling(): BillingData {
  const at = Date.now();
  return {
    status: "ok",
    at,
    bill: {
      from: billingCycle(at, 1)[0],
      through: at,
      amount: "$3.42",
      products: [{ name: "R2 Class A", amount: "$3.42", consumed: "1.76M" }],
      allowances: [
        { label: "R2 存储", used: 6.4, limit: 10, usedText: "6.4 GB-mo", limitText: "10 GB-mo", pct: 64 },
        { label: "D1 存储", used: 1.4, limit: 5, usedText: "1.4 GB-mo", limitText: "5 GB-mo", pct: 28 },
        { label: "KV 读取", used: 8320000, limit: 10000000, usedText: "8.32M", limitText: "10M", pct: 83.2 },
      ],
    },
  };
}
