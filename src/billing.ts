import type { CloudflareApi } from "./api";
import { formatNumber } from "./format";
import type { BillAllowanceItem, BillDetail, BillProductLine, BillingData } from "./types";
import { billingCycle } from "./usage";

interface ChargeRow {
  BillingAccountId?: string | null;
  BillingCurrency?: string | null;
  BillingPeriodStart?: string | null;
  BillingPeriodEnd?: string | null;
  ChargePeriodStart?: string | null;
  ChargePeriodEnd?: string | null;
  ChargeCategory?: string | null;
  BilledCost?: string | number | null;
  ContractedCost?: string | number | null;
  CumulatedContractedCost?: string | number | null;
  ConsumedQuantity?: number | string | null;
  ConsumedUnit?: string | null;
  ServiceName?: string | null;
  ServiceFamilyName?: string | null;
  x_ProductFamilyName?: string | null;
}

interface AllowanceRule {
  match: RegExp;
  label: string;
  limit: number;
  limitText: string;
  unit?: string;
}

// Published Cloudflare included allowances for R2, D1, and KV
const STORAGE_ALLOWANCE_RULES: AllowanceRule[] = [
  { match: /r2.*data\s*storage/i, label: "R2 存储", limit: 10, limitText: "10 GB-mo", unit: "GB-mo" },
  { match: /r2.*class\s*a/i, label: "R2 Class A 操作", limit: 1_000_000, limitText: "1M" },
  { match: /r2.*class\s*b/i, label: "R2 Class B 操作", limit: 10_000_000, limitText: "10M" },
  { match: /d1.*rows?\s*read/i, label: "D1 行读取", limit: 25_000_000_000, limitText: "25B" },
  { match: /d1.*rows?\s*written/i, label: "D1 行写入", limit: 50_000_000, limitText: "50M" },
  { match: /d1.*storage/i, label: "D1 存储", limit: 5, limitText: "5 GB-mo", unit: "GB-mo" },
  { match: /kv.*read/i, label: "KV 读取", limit: 10_000_000, limitText: "10M" },
  { match: /kv.*write/i, label: "KV 写入", limit: 1_000_000, limitText: "1M" },
  { match: /kv.*list/i, label: "KV 列表", limit: 1_000_000, limitText: "1M" },
  { match: /kv.*storage/i, label: "KV 存储", limit: 1, limitText: "1 GB-mo", unit: "GB-mo" },
];

function toUnits(value: string | number): bigint {
  const str = typeof value === "number" ? value.toString() : value.trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(str);
  if (!m) return 0n;
  const precision = 18 + Number(m[4] ?? 0) - (m[3]?.length ?? 0);
  if (precision < 0 || precision > 36) return 0n;
  return BigInt(m[1] + m[2] + (m[3] ?? "")) * 10n ** BigInt(precision);
}

function formatUsd(value: bigint): string {
  const cents = ((value < 0n ? -value : value) + 5n * 10n ** 15n) / 10n ** 16n;
  if (cents === 0n && value !== 0n) return value < 0n ? ">-$0.01" : "<$0.01";
  return (value < 0n ? "-$" : "$") + cents / 100n + "." + String(cents % 100n).padStart(2, "0");
}

function formatConsumed(qty: number, unit?: string | null): string {
  const numStr = qty < 10 && qty % 1 !== 0 ? qty.toFixed(2).replace(/\.?0+$/, "") : formatNumber(qty);
  const cleanUnit = (unit || "").trim();
  return cleanUnit ? `${numStr} ${cleanUnit}` : numStr;
}

export function parseBill(raw: string, accountId: string, now: number): BillDetail | undefined {
  const body = JSON.parse(
    raw.replace(
      /("(?:BilledCost|ContractedCost|CumulatedContractedCost)"\s*:\s*)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
      '$1"$2"',
    ),
  );
  const rows: ChargeRow[] = body.result;
  if (!body.success || !Array.isArray(rows)) {
    const errMsg = body.errors?.[0]?.message;
    throw new Error(errMsg || "响应格式异常");
  }
  if (!rows.length) return undefined;

  const costByFamily = new Map<string, bigint>();
  const serviceUsage = new Map<string, { qty: number; unit: string; cost: bigint }>();
  let total = 0n;
  let from = 0;
  let through = 0;
  let matchedCount = 0;

  for (const r of rows) {
    if (r.BillingAccountId && r.BillingAccountId !== accountId) continue;
    if (r.ChargeCategory && r.ChargeCategory !== "Usage") continue;
    if (r.BillingCurrency && r.BillingCurrency !== "USD") continue;

    if (r.BillingPeriodEnd) {
      const periodEnd = Date.parse(r.BillingPeriodEnd);
      if (Number.isFinite(periodEnd) && periodEnd <= now) continue;
    }

    const start = Date.parse(r.BillingPeriodStart || r.ChargePeriodStart || "");
    const end = Date.parse(r.ChargePeriodEnd || r.BillingPeriodEnd || "");
    if (Number.isFinite(start)) {
      from = from ? Math.min(from, start) : start;
    }
    if (Number.isFinite(end)) {
      through = Math.max(through, end);
    }

    const rawCost = r.BilledCost ?? r.ContractedCost ?? "0";
    const amount = toUnits(rawCost);
    const family = r.ServiceFamilyName || r.x_ProductFamilyName || r.ServiceName || "Cloudflare";
    costByFamily.set(family, (costByFamily.get(family) ?? 0n) + amount);
    total += amount;
    matchedCount++;

    const qty = Number(r.ConsumedQuantity);
    if (r.ServiceName && Number.isFinite(qty) && qty >= 0) {
      const prev = serviceUsage.get(r.ServiceName);
      if (prev) {
        prev.qty += qty;
        prev.cost += amount;
      } else {
        serviceUsage.set(r.ServiceName, {
          qty,
          unit: r.ConsumedUnit || "",
          cost: amount,
        });
      }
    }
  }

  if (!matchedCount) return undefined;

  const paidProducts: BillProductLine[] = [...costByFamily]
    .filter(([, v]) => v !== 0n)
    .sort((a, b) => (a[1] === b[1] ? 0 : a[1] > b[1] ? -1 : 1))
    .map(([name, value]) => ({ name, amount: formatUsd(value) }));

  const products: BillProductLine[] =
    paidProducts.length > 0
      ? paidProducts
      : [...serviceUsage.entries()]
          .filter(([, info]) => info.qty > 0)
          .sort((a, b) => b[1].qty - a[1].qty)
          .slice(0, 8)
          .map(([name, info]) => ({
            name,
            amount: formatUsd(info.cost),
            consumed: formatConsumed(info.qty, info.unit),
          }));

  // Build R2 / D1 / KV allowance progress items from metered consumption
  const allowances: BillAllowanceItem[] = [];
  for (const rule of STORAGE_ALLOWANCE_RULES) {
    let matchedQty: number | undefined;
    for (const [serviceName, info] of serviceUsage.entries()) {
      if (rule.match.test(serviceName)) {
        matchedQty = (matchedQty ?? 0) + info.qty;
      }
    }
    if (matchedQty !== undefined && matchedQty > 0) {
      const pct = Math.min(100, (matchedQty / rule.limit) * 100);
      allowances.push({
        label: rule.label,
        used: matchedQty,
        limit: rule.limit,
        usedText: formatConsumed(matchedQty, rule.unit),
        limitText: rule.limitText,
        pct,
      });
    }
  }

  return {
    from: from || now,
    through: through || now,
    amount: formatUsd(total),
    products,
    allowances,
  };
}

function extractApiError(text: string, status: number): string {
  try {
    const parsed = JSON.parse(text);
    const msg = parsed?.errors?.[0]?.message;
    if (msg) return `HTTP ${status}: ${msg}`;
  } catch {
    // ignore
  }
  return `HTTP ${status}`;
}

export async function fetchBilling(
  api: CloudflareApi,
  accountId: string,
  anchorDay: number,
): Promise<BillingData> {
  const at = Date.now();
  const base = "/accounts/" + accountId;
  try {
    let response = await api.rawRequest(base + "/billable-usage");
    const shouldFallback = [401, 403, 404].includes(response.status);
    const [from] = billingCycle(at, anchorDay);
    if (shouldFallback) {
      const v2 = await api.rawRequest(base + "/billable/usage", {
        Metric: "cost",
        TimePeriod: { From: new Date(from).toISOString(), To: new Date(at).toISOString() },
      });
      if (v2.status >= 200 && v2.status < 300) {
        response = v2;
      } else if (response.status === 401 || response.status === 403) {
        return {
          at,
          status: "denied",
          detail: extractApiError(response.text, response.status),
        };
      } else {
        return {
          at,
          status: "unavailable",
          detail: extractApiError(response.text, response.status),
        };
      }
    }

    if (response.status < 200 || response.status >= 300) {
      return {
        at,
        status: [401, 403].includes(response.status) ? "denied" : "unavailable",
        detail: extractApiError(response.text, response.status),
      };
    }

    const bill = parseBill(response.text, accountId, at);
    if (!bill) return { at, status: "empty" };
    return { at, bill, status: "ok" };
  } catch (e) {
    return {
      at,
      status: "unavailable",
      detail: e instanceof Error ? e.message : String(e),
    };
  }
}
