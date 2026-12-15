import { App, TFile, normalizePath } from "obsidian";
import { counter } from "./api";
import {
  formatBytes,
  formatCpuMs,
  formatDateUtc,
  formatDelta,
  formatNumber,
  formatPercent,
} from "./format";
import type { BillingData, DirectoryData, Period, TrafficData, UsageData } from "./types";

export interface SnapshotContext {
  accountName: string;
  period: Period;
  accountTraffic?: TrafficData;
  directory?: DirectoryData;
  usageData?: UsageData;
  billingData?: BillingData;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function resolveSnapshotPath(template: string, now: Date): string {
  const yyyy = now.getFullYear();
  const mm = pad2(now.getMonth() + 1);
  const dd = pad2(now.getDate());
  const dateStr = `${yyyy}-${mm}-${dd}`;
  let resolved = (template || "Cloudflare 监控日报.md").trim().replace(/\{\{date\}\}/g, dateStr);
  if (!resolved.endsWith(".md")) resolved += ".md";
  return normalizePath(resolved);
}

async function ensureParentFolders(app: App, filePath: string): Promise<void> {
  const parts = filePath.split("/");
  if (parts.length <= 1) return;
  let current = "";
  for (let i = 0; i < parts.length - 1; i++) {
    current = current ? `${current}/${parts[i]}` : parts[i];
    if (!app.vault.getAbstractFileByPath(current)) {
      await app.vault.createFolder(current);
    }
  }
}

export function buildSnapshotMarkdown(ctx: SnapshotContext, now = new Date()): string {
  const dateLabel = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const periodText = ctx.period === 1 ? "过去 24 小时" : `过去 ${ctx.period} 天`;
  const t = ctx.accountTraffic;
  const totalHits = t?.hits?.total;
  const delta = ctx.period !== 30 ? formatDelta(totalHits, t?.previous) : null;
  const deltaSuffix = delta ? ` (${delta.text})` : "";

  const cacheHitStr =
    t?.cacheHits !== undefined && t?.cacheTotal !== undefined
      ? `${formatPercent(t.cacheHits, t.cacheTotal)}（缓存流量 ${formatBytes(t.cachedBytes)}）`
      : "—";

  const billText =
    ctx.billingData?.status === "ok"
      ? `${ctx.billingData.bill.amount}（UTC ${formatDateUtc(ctx.billingData.bill.from)}–${formatDateUtc(ctx.billingData.bill.through)}）`
      : ctx.billingData?.status === "empty"
        ? "$0.00"
        : "—";

  const lines: string[] = [];
  lines.push(`## ${dateLabel} · ${ctx.accountName}（${periodText}）`);
  lines.push("");
  lines.push("| 指标 | 数值 |");
  lines.push("| :--- | :--- |");
  lines.push(`| 边缘请求数 | ${formatNumber(totalHits)}${deltaSuffix} |`);
  lines.push(`| 总流量传输 | ${formatBytes(t?.transfer?.total)} |`);
  lines.push(`| 缓存命中率 | ${cacheHitStr} |`);
  lines.push(`| 4xx 错误率 | ${formatPercent(t?.clientErrors?.total, totalHits)} (${formatNumber(t?.clientErrors?.total)}) |`);
  lines.push(`| 5xx 错误率 | ${formatPercent(t?.errors?.total, totalHits)} (${formatNumber(t?.errors?.total)}) |`);
  lines.push(`| WAF 安全拦截 | ${formatNumber(t?.wafBlocked)} |`);
  lines.push(`| 当前账期费用 | ${billText} |`);
  lines.push(`| Workers 请求 / CPU | ${formatNumber(ctx.usageData?.workerRequests)} / ${formatCpuMs(ctx.usageData?.cpuMs)} |`);
  lines.push(`| Workers 部署数 | ${formatNumber(ctx.directory?.workers)} |`);
  lines.push("");

  if (t?.ranks && t.ranks.length > 0) {
    lines.push("### Top 域名流量");
    lines.push("");
    lines.push("| 域名 | 请求数 |");
    lines.push("| :--- | ---: |");
    for (const r of t.ranks) {
      const rawId = String(r.label ?? "");
      const zoneName = ctx.directory?.zones.find((z) => z.id === rawId)?.name || rawId;
      const val = counter(r.hits) ?? 0;
      lines.push(`| ${zoneName} | ${formatNumber(val)} |`);
    }
    lines.push("");
  }

  if (ctx.billingData?.status === "ok" && ctx.billingData.bill.allowances.length > 0) {
    lines.push("### 存储与数据库免费额度 (R2 / D1 / KV)");
    lines.push("");
    lines.push("| 服务项 | 已用 | 免费额度 | 占比 |");
    lines.push("| :--- | ---: | ---: | ---: |");
    for (const a of ctx.billingData.bill.allowances) {
      lines.push(`| ${a.label} | ${a.usedText} | ${a.limitText} | ${a.pct.toFixed(1)}% |`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export async function exportSnapshotToVault(
  app: App,
  pathTemplate: string,
  ctx: SnapshotContext,
): Promise<string> {
  const now = new Date();
  const targetPath = resolveSnapshotPath(pathTemplate, now);
  await ensureParentFolders(app, targetPath);

  const md = buildSnapshotMarkdown(ctx, now);
  const existing = app.vault.getAbstractFileByPath(targetPath);

  if (existing instanceof TFile) {
    await app.vault.append(existing, `\n${md}`);
  } else {
    const header = `# Cloudflare 监控日报\n\n`;
    await app.vault.create(targetPath, header + md);
  }

  return targetPath;
}
