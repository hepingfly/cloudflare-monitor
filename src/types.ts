export type Period = 1 | 7 | 30;
export type TabId = "account" | "zone" | "web" | "usage";
export type Plan = "unknown" | "free" | "paid";
export type StatusBarMode = "auto" | "requests" | "billing" | "hidden";
export type OpenLocation = "right" | "tab";

export interface CloudflareMonitorSettings {
  apiToken: string;
  refreshIntervalMinutes: number;
  statusBarMode: StatusBarMode;
  defaultOpenLocation: OpenLocation;
  defaultPeriod: Period;
  selectedAccountId: string;
  workersPlan: Plan;
  billingDayOfMonth: number;
  snapshotPath: string;
}

export const DEFAULT_SETTINGS: CloudflareMonitorSettings = {
  apiToken: "",
  refreshIntervalMinutes: 5,
  statusBarMode: "auto",
  defaultOpenLocation: "right",
  defaultPeriod: 1,
  selectedAccountId: "",
  workersPlan: "unknown",
  billingDayOfMonth: 1,
  snapshotPath: "Cloudflare 监控日报.md",
};

export interface Resource {
  id: string;
  name: string;
  class?: string;
  script?: string;
}

export type Row = Record<string, string | number>;
export type Scope = { accountTag: string } | { zoneTag: string };

export type AnalyticsTable =
  | "httpRequests"
  | "firewallEvents"
  | "rumPageloadEvents"
  | "rumWebvitalsEvents"
  | "workersInvocations"
  | "durableObjectsInvocations";

export interface SeriesData {
  points: number[];
  total: number;
}

export interface TrafficData {
  times: number[];
  previous?: number;
  primary?: SeriesData;
  hits?: SeriesData;
  transfer?: SeriesData;
  errors?: SeriesData;
  clientErrors?: SeriesData;
  cacheHits?: number;
  cacheTotal?: number;
  cachedBytes?: number;
  wafBlocked?: number;
  period: Period;
  to: number;
  ranks?: Row[];
  other?: Row[];
  vitals?: Row;
  at: number;
}

export interface DirectoryData {
  zones: Resource[];
  zonesUnavailable?: boolean;
  workers?: number;
  classes?: number;
  namespaces?: Resource[];
}

export interface UsageData {
  workerRequests?: number;
  objectRequests?: number;
  cpuMs?: number;
  topWorkers?: Row[];
  topObjects?: Row[];
  from: number;
  to: number;
  plan: Plan;
  at: number;
}

export interface BillProductLine {
  name: string;
  amount: string;
  consumed?: string;
}

export interface BillAllowanceItem {
  label: string;
  used: number;
  limit: number;
  usedText: string;
  limitText: string;
  pct: number;
}

export interface BillDetail {
  from: number;
  through: number;
  amount: string;
  products: BillProductLine[];
  allowances: BillAllowanceItem[];
}

export type BillingData =
  | { status: "ok"; at: number; bill: BillDetail; detail?: never }
  | { status: "denied" | "empty" | "unavailable"; at: number; bill?: never; detail?: string };
