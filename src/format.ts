export function formatNumber(n?: number): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return (n / 1_000_000_000).toFixed(2).replace(/\.?0+$/, "") + "B";
  if (abs >= 1_000_000) return (n / 1_000_000).toFixed(2).replace(/\.?0+$/, "") + "M";
  if (abs >= 10_000) return (n / 1_000).toFixed(1).replace(/\.0$/, "") + "K";
  if (abs >= 1_000) return (n / 1_000).toFixed(2).replace(/\.?0+$/, "") + "K";
  return Math.round(n).toLocaleString();
}

export function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  const digits = val >= 100 ? 0 : val >= 10 ? 1 : 2;
  return `${val.toFixed(digits).replace(/\.0+$/, "")} ${units[i]}`;
}

export function formatPercent(part?: number, total?: number): string {
  if (part === undefined || total === undefined || !Number.isFinite(part) || !Number.isFinite(total)) {
    return "—";
  }
  if (total <= 0) return "0%";
  const pct = (part / total) * 100;
  if (pct === 0) return "0%";
  if (pct < 0.01) return "<0.01%";
  return `${pct.toFixed(pct >= 10 ? 1 : 2)}%`;
}

export function formatDelta(current?: number, previous?: number): { text: string; dir: "up" | "down" | "flat" } | null {
  if (current === undefined || previous === undefined || previous <= 0) return null;
  const diff = ((current - previous) / previous) * 100;
  if (!Number.isFinite(diff)) return null;
  if (Math.abs(diff) < 0.05) return { text: "0%", dir: "flat" };
  const sign = diff > 0 ? "+" : "";
  return {
    text: `${sign}${diff.toFixed(Math.abs(diff) >= 10 ? 0 : 1)}%`,
    dir: diff > 0 ? "up" : "down",
  };
}

export function formatCpuMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms >= 1_000_000) return `${(ms / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M ms`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1).replace(/\.0$/, "")}s`;
  return `${Math.round(ms)} ms`;
}

export function formatDateUtc(ms: number): string {
  const d = new Date(ms);
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${m}/${day}`;
}

export function formatTimeLocal(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function formatBucketLabel(ms: number, period: 1 | 7 | 30): string {
  const d = new Date(ms);
  if (period === 1) {
    return `${String(d.getHours()).padStart(2, "0")}:00`;
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatLcp(us?: number): { text: string; level: "good" | "warn" | "bad" | "none" } {
  if (us === undefined || !Number.isFinite(us) || us <= 0) return { text: "—", level: "none" };
  const sec = us / 1_000_000;
  const level = sec <= 2.5 ? "good" : sec <= 4.0 ? "warn" : "bad";
  return { text: `${sec.toFixed(2)}s`, level };
}

export function formatInp(us?: number): { text: string; level: "good" | "warn" | "bad" | "none" } {
  if (us === undefined || !Number.isFinite(us) || us <= 0) return { text: "—", level: "none" };
  const ms = us / 1_000;
  const level = ms <= 200 ? "good" : ms <= 500 ? "warn" : "bad";
  return { text: `${Math.round(ms)}ms`, level };
}

export function formatCls(val?: number): { text: string; level: "good" | "warn" | "bad" | "none" } {
  if (val === undefined || !Number.isFinite(val) || val < 0) return { text: "—", level: "none" };
  const level = val <= 0.1 ? "good" : val <= 0.25 ? "warn" : "bad";
  return { text: val.toFixed(3), level };
}
