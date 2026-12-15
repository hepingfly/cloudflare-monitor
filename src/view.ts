import { ItemView, Notice, WorkspaceLeaf, setIcon } from "obsidian";
import { AuthError, counter } from "./api";
import { fetchBilling } from "./billing";
import { fetchAnalytics, fetchDirectory, fetchWebSites, resolveMissingZones } from "./data";
import {
  formatBucketLabel,
  formatBytes,
  formatCls,
  formatCpuMs,
  formatDateUtc,
  formatDelta,
  formatInp,
  formatLcp,
  formatNumber,
  formatPercent,
  formatTimeLocal,
} from "./format";
import type CloudflareMonitorPlugin from "./main";
import { exportSnapshotToVault } from "./snapshot";
import type {
  BillingData,
  DirectoryData,
  Period,
  Plan,
  Resource,
  Row,
  TabId,
  TrafficData,
  UsageData,
} from "./types";
import { ALLOWANCES, fetchUsage } from "./usage";

export const VIEW_TYPE_CLOUDFLARE_MONITOR = "cloudflare-monitor-view";

type ChartMetric = "requests" | "transfer" | "errors";

export class CloudflareMonitorView extends ItemView {
  private plugin: CloudflareMonitorPlugin;
  private activeTab: TabId = "account";
  private period: Period;
  private accountRankMode: "traffic" | "errors" = "traffic";
  private chartMetric: ChartMetric = "requests";
  private domainFilter = "";

  private accounts: Resource[] = [];
  private selectedAccountId = "";
  private selectedZoneId = "";
  private selectedSiteId = "";
  private cameFromAccount = false;

  private directory?: DirectoryData;
  private webSites: Resource[] = [];
  private accountTraffic?: TrafficData;
  private zoneTraffic?: TrafficData;
  private webTraffic?: TrafficData;
  private usageData?: UsageData;
  private billingData?: BillingData;

  private loading = false;
  private errorMsg = "";
  private lastUpdatedAt = 0;

  constructor(leaf: WorkspaceLeaf, plugin: CloudflareMonitorPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.period = plugin.settings.defaultPeriod || 1;
    this.selectedAccountId = plugin.settings.selectedAccountId || "";
  }

  getViewType(): string {
    return VIEW_TYPE_CLOUDFLARE_MONITOR;
  }

  getDisplayText(): string {
    return "Cloudflare 监控";
  }

  getIcon(): string {
    return "cloud";
  }

  async onOpen(): Promise<void> {
    const root = this.containerEl.children[1] as HTMLElement;
    root.setAttr("tabindex", "-1");
    this.registerDomEvent(root, "keydown", (evt: KeyboardEvent) => {
      const target = evt.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA")) {
        return;
      }
      if (evt.metaKey || evt.ctrlKey || evt.altKey) return;
      const tabMap: Record<string, TabId> = { "1": "account", "2": "zone", "3": "web", "4": "usage" };
      if (tabMap[evt.key]) {
        evt.preventDefault();
        void this.switchTab(tabMap[evt.key]);
      } else if (evt.key === "r" || evt.key === "R") {
        evt.preventDefault();
        void this.refreshAll(true);
      }
    });

    this.render();
    await this.refreshAll(false);
  }

  async onClose(): Promise<void> {
    // Cleanup handled by Obsidian
  }

  private async switchTab(tab: TabId): Promise<void> {
    if (this.activeTab === tab) return;
    this.activeTab = tab;
    if (tab !== "zone") this.cameFromAccount = false;
    this.render();
    await this.ensureTabData();
  }

  async refreshAll(showNotice = false): Promise<void> {
    if (!this.plugin.api.hasToken()) {
      this.errorMsg = "";
      this.loading = false;
      this.render();
      return;
    }

    this.loading = true;
    this.errorMsg = "";
    this.render();

    try {
      this.accounts = await this.plugin.api.listAccounts();
      if (!this.accounts.length) {
        this.errorMsg =
          "当前 API Token 未关联任何可访问的 Cloudflare 账号，请检查 Account Settings → Read 权限与账号范围。";
        this.loading = false;
        this.render();
        return;
      }

      if (!this.selectedAccountId || !this.accounts.some((a) => a.id === this.selectedAccountId)) {
        this.selectedAccountId = this.accounts[0].id;
        this.plugin.settings.selectedAccountId = this.selectedAccountId;
        await this.plugin.saveSettings(false);
      }

      await this.loadAccountData();
      this.lastUpdatedAt = Date.now();

      this.plugin.updateStatusBarFromData({
        requests: this.accountTraffic?.hits?.total,
        billing: this.billingData?.status === "ok" ? this.billingData.bill.amount : undefined,
        period: this.period,
      });

      if (showNotice) {
        new Notice("Cloudflare 监控数据已刷新");
      }
    } catch (e) {
      if (e instanceof AuthError) {
        this.errorMsg = "API Token 无效或已过期，请在插件设置中检查 Token。";
      } else {
        this.errorMsg = e instanceof Error ? e.message : "加载 Cloudflare 数据失败";
      }
    } finally {
      this.loading = false;
      this.render();
    }
  }

  async exportCurrentSnapshot(): Promise<void> {
    if (!this.accountTraffic && !this.billingData && !this.usageData) {
      new Notice("暂无可导出的监控数据，请先刷新加载数据。");
      return;
    }
    try {
      const accountName =
        this.accounts.find((a) => a.id === this.selectedAccountId)?.name || "Cloudflare";
      const path = await exportSnapshotToVault(this.app, this.plugin.settings.snapshotPath, {
        accountName,
        period: this.period,
        accountTraffic: this.accountTraffic,
        directory: this.directory,
        usageData: this.usageData,
        billingData: this.billingData,
      });
      new Notice(`已写入监控快照：${path}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      new Notice(`导出快照失败：${msg}`);
    }
  }

  private async loadAccountData(): Promise<void> {
    const accountId = this.selectedAccountId;
    if (!accountId) return;

    const dir = await fetchDirectory(this.plugin.api, accountId);
    const zoneIds = dir.zones.map((z) => z.id);
    const [sites, acctTraffic, usage, bill] = await Promise.all([
      fetchWebSites(this.plugin.api, accountId).catch(() => []),
      fetchAnalytics(this.plugin.api, accountId, this.period, "", "", zoneIds).catch(() => undefined),
      fetchUsage(
        this.plugin.api,
        accountId,
        this.plugin.settings.workersPlan,
        this.plugin.settings.billingDayOfMonth,
      ).catch(() => undefined),
      fetchBilling(this.plugin.api, accountId, this.plugin.settings.billingDayOfMonth),
    ]);

    this.directory = dir;
    this.webSites = sites;
    this.accountTraffic = acctTraffic;
    this.usageData = usage;
    this.billingData = bill;

    if (acctTraffic) {
      const rankIds = [
        ...(acctTraffic.ranks ?? []).map((r) => String(r.label ?? "")),
        ...(acctTraffic.other ?? []).map((r) => String(r.label ?? "")),
      ];
      await resolveMissingZones(this.plugin.api, accountId, dir, rankIds);
    }

    if (this.selectedZoneId && !dir.zones.some((z) => z.id === this.selectedZoneId)) {
      this.selectedZoneId = "";
    }
    if (!this.selectedZoneId && dir.zones.length > 0) {
      this.selectedZoneId = dir.zones[0].id;
    }

    if (this.selectedSiteId && !sites.some((s) => s.id === this.selectedSiteId)) {
      this.selectedSiteId = "";
    }
    if (!this.selectedSiteId && sites.length > 0) {
      this.selectedSiteId = sites[0].id;
    }

    if (this.activeTab === "zone" && this.selectedZoneId) {
      this.zoneTraffic = await fetchAnalytics(
        this.plugin.api,
        accountId,
        this.period,
        this.selectedZoneId,
      ).catch(() => undefined);
    } else {
      this.zoneTraffic = undefined;
    }

    if (this.activeTab === "web" && this.selectedSiteId) {
      this.webTraffic = await fetchAnalytics(
        this.plugin.api,
        accountId,
        this.period,
        "",
        this.selectedSiteId,
      ).catch(() => undefined);
    } else {
      this.webTraffic = undefined;
    }
  }

  private async ensureTabData(): Promise<void> {
    if (!this.selectedAccountId || !this.plugin.api.hasToken()) return;

    if (this.activeTab === "zone" && this.selectedZoneId && !this.zoneTraffic) {
      this.loading = true;
      this.render();
      try {
        this.zoneTraffic = await fetchAnalytics(
          this.plugin.api,
          this.selectedAccountId,
          this.period,
          this.selectedZoneId,
        );
      } catch (e) {
        this.errorMsg = e instanceof Error ? e.message : "加载域名数据失败";
      } finally {
        this.loading = false;
        this.render();
      }
    } else if (this.activeTab === "web" && this.selectedSiteId && !this.webTraffic) {
      this.loading = true;
      this.render();
      try {
        this.webTraffic = await fetchAnalytics(
          this.plugin.api,
          this.selectedAccountId,
          this.period,
          "",
          this.selectedSiteId,
        );
      } catch (e) {
        this.errorMsg = e instanceof Error ? e.message : "加载 Web Analytics 数据失败";
      } finally {
        this.loading = false;
        this.render();
      }
    }
  }

  render(): void {
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass("cfm-root");

    // Sticky top chrome (header + tabs + hairline loading progress bar)
    const chrome = container.createDiv({ cls: "cfm-sticky-chrome" });
    if (this.loading) {
      chrome.createDiv({ cls: "cfm-loading-bar" });
    }

    this.renderHeader(chrome);

    if (!this.plugin.api.hasToken()) {
      const body = container.createDiv({ cls: "cfm-scroll-body" });
      this.renderOnboarding(body);
      return;
    }

    this.renderTabs(chrome);

    const scrollBody = container.createDiv({ cls: "cfm-scroll-body" });
    const inner = scrollBody.createDiv({ cls: "cfm-inner" });

    if (this.errorMsg) {
      const errBox = inner.createDiv({ cls: "cfm-alert cfm-alert-error" });
      const errIcon = errBox.createSpan({ cls: "cfm-alert-icon" });
      setIcon(errIcon, "alert-triangle");
      errBox.createDiv({ cls: "cfm-alert-text", text: this.errorMsg });
      const retryBtn = errBox.createEl("button", { cls: "cfm-alert-retry", text: "重试" });
      retryBtn.addEventListener("click", () => void this.refreshAll(false));
    }

    if (this.loading && !this.accountTraffic && !this.usageData && !this.billingData) {
      this.renderSkeleton(inner);
      return;
    }

    if (this.activeTab === "account") {
      this.renderAccountTab(inner);
    } else if (this.activeTab === "zone") {
      this.renderZoneTab(inner);
    } else if (this.activeTab === "web") {
      this.renderWebTab(inner);
    } else if (this.activeTab === "usage") {
      this.renderUsageTab(inner);
    }

    this.renderFooter(inner);
  }

  private renderSkeleton(parent: HTMLElement): void {
    const grid = parent.createDiv({ cls: "cfm-kpi-grid" });
    for (let i = 0; i < 6; i++) {
      const card = grid.createDiv({ cls: "cfm-kpi-card cfm-skel-card" });
      card.createDiv({ cls: "cfm-skel cfm-skel-sm" });
      card.createDiv({ cls: "cfm-skel cfm-skel-lg" });
      card.createDiv({ cls: "cfm-skel cfm-skel-xs" });
    }
    const chartBox = parent.createDiv({ cls: "cfm-section" });
    chartBox.createDiv({ cls: "cfm-skel cfm-skel-sm" });
    chartBox.createDiv({ cls: "cfm-skel cfm-skel-chart" });
  }

  private renderHeader(parent: HTMLElement): void {
    const header = parent.createDiv({ cls: "cfm-header" });

    const topRow = header.createDiv({ cls: "cfm-header-row" });
    const brandWrap = topRow.createDiv({ cls: "cfm-brand-wrap" });

    const logoBadge = brandWrap.createSpan({ cls: "cfm-logo-badge" });
    setIcon(logoBadge, "cloud");

    const titleCol = brandWrap.createDiv({ cls: "cfm-title-col" });
    titleCol.createSpan({ cls: "cfm-title", text: "Cloudflare" });
    if (this.accounts.length === 1) {
      titleCol.createSpan({
        cls: "cfm-subtitle",
        text: this.accounts[0].name,
        attr: { title: this.accounts[0].name },
      });
    }

    const rightControls = topRow.createDiv({ cls: "cfm-header-right" });

    if (this.plugin.api.hasToken()) {
      if (this.accounts.length > 1) {
        const acctSelect = rightControls.createEl("select", { cls: "cfm-select cfm-account-select" });
        for (const a of this.accounts) {
          const opt = acctSelect.createEl("option", { value: a.id, text: a.name });
          if (a.id === this.selectedAccountId) opt.selected = true;
        }
        acctSelect.addEventListener("change", async () => {
          this.selectedAccountId = acctSelect.value;
          this.selectedZoneId = "";
          this.selectedSiteId = "";
          this.plugin.settings.selectedAccountId = this.selectedAccountId;
          await this.plugin.saveSettings(false);
          await this.refreshAll(false);
        });
      }

      const periodGroup = rightControls.createDiv({ cls: "cfm-segmented" });
      const periods: { value: Period; label: string }[] = [
        { value: 1, label: "24h" },
        { value: 7, label: "7d" },
        { value: 30, label: "30d" },
      ];
      for (const p of periods) {
        const btn = periodGroup.createEl("button", {
          cls: "cfm-seg-btn" + (this.period === p.value ? " is-active" : ""),
          text: p.label,
        });
        btn.addEventListener("click", async () => {
          if (this.period === p.value) return;
          this.period = p.value;
          this.zoneTraffic = undefined;
          this.webTraffic = undefined;
          await this.refreshAll(false);
        });
      }
    }

    const actions = rightControls.createDiv({ cls: "cfm-actions" });

    if (this.plugin.api.hasToken()) {
      const snapBtn = actions.createEl("button", {
        cls: "cfm-icon-btn",
        attr: { "aria-label": "写入监控快照到笔记", title: "写入监控快照到笔记" },
      });
      setIcon(snapBtn, "file-plus");
      snapBtn.addEventListener("click", () => void this.exportCurrentSnapshot());
    }

    const refreshBtn = actions.createEl("button", {
      cls: "cfm-icon-btn" + (this.loading ? " is-spinning" : ""),
      attr: { "aria-label": "刷新数据 (R)", title: "刷新数据 (快捷键 R)" },
    });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.addEventListener("click", () => void this.refreshAll(true));

    const settingsBtn = actions.createEl("button", {
      cls: "cfm-icon-btn",
      attr: { "aria-label": "插件设置", title: "打开插件设置" },
    });
    setIcon(settingsBtn, "settings");
    settingsBtn.addEventListener("click", () => {
      const settingManager = (
        this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }
      ).setting;
      settingManager?.open();
      settingManager?.openTabById(this.plugin.manifest.id);
    });
  }

  private renderTabs(parent: HTMLElement): void {
    const nav = parent.createDiv({ cls: "cfm-tabs" });
    const items: { id: TabId; label: string; icon: string; badge?: string }[] = [
      { id: "account", label: "总览", icon: "activity" },
      {
        id: "zone",
        label: "域名",
        icon: "globe",
        badge: this.directory?.zones.length ? String(this.directory.zones.length) : undefined,
      },
      {
        id: "web",
        label: "网站",
        icon: "bar-chart-2",
        badge: this.webSites.length ? String(this.webSites.length) : undefined,
      },
      {
        id: "usage",
        label: "用量与费用",
        icon: "credit-card",
        badge: this.billingData?.status === "ok" ? this.billingData.bill.amount : undefined,
      },
    ];
    for (const item of items) {
      const btn = nav.createEl("button", {
        cls: "cfm-tab" + (this.activeTab === item.id ? " is-active" : ""),
      });
      const ic = btn.createSpan({ cls: "cfm-tab-icon" });
      setIcon(ic, item.icon);
      btn.createSpan({ cls: "cfm-tab-label", text: item.label });
      if (item.badge) {
        btn.createSpan({ cls: "cfm-tab-badge", text: item.badge });
      }
      btn.addEventListener("click", () => void this.switchTab(item.id));
    }
  }

  private renderOnboarding(parent: HTMLElement): void {
    const box = parent.createDiv({ cls: "cfm-onboarding" });
    const badge = box.createDiv({ cls: "cfm-onboarding-icon" });
    setIcon(badge, "cloud");
    box.createEl("h3", { text: "连接你的 Cloudflare 账号" });
    box.createEl("p", {
      text: "填入 Cloudflare 只读 API Token 后，即可在 Obsidian 内实时监控全部站点的边缘流量、缓存命中率、WAF 拦截、Web Analytics 以及 Workers / R2 / D1 / KV 用量与官方账单。",
    });
    const list = box.createEl("ul", { cls: "cfm-perm-list" });
    list.createEl("li", { text: "必填：Account Settings → Read · Account Analytics → Read" });
    list.createEl("li", { text: "推荐：Billing → Read · Workers Metadata → Read" });
    list.createEl("li", { text: "推荐：Zone → Read · Zone Analytics → Read（缓存命中率）" });

    const btn = box.createEl("button", { cls: "cfm-primary-btn", text: "前往配置 API Token" });
    btn.addEventListener("click", () => {
      const settingManager = (
        this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }
      ).setting;
      settingManager?.open();
      settingManager?.openTabById(this.plugin.manifest.id);
    });
  }

  private renderAccountTab(parent: HTMLElement): void {
    const data = this.accountTraffic;
    this.renderTrafficKpiGrid(parent, data, false);

    const bento = parent.createDiv({ cls: "cfm-bento-grid" });

    // Left column: Interactive multi-metric chart
    const leftCol = bento.createDiv({ cls: "cfm-bento-col" });
    if (data && data.times.length > 0) {
      this.renderInteractiveTrafficChart(leftCol, data);
    }

    // Right column: Ranked domains with quick filter & traffic/5xx switch
    const rightCol = bento.createDiv({ cls: "cfm-bento-col" });
    const section = rightCol.createDiv({ cls: "cfm-section" });
    const secHead = section.createDiv({ cls: "cfm-section-head" });
    secHead.createSpan({ cls: "cfm-section-title", text: "域名排行" });

    const toggle = secHead.createDiv({ cls: "cfm-mini-toggle" });
    const trafficBtn = toggle.createEl("button", {
      cls: "cfm-mini-btn" + (this.accountRankMode === "traffic" ? " is-active" : ""),
      text: "按流量",
    });
    const errorBtn = toggle.createEl("button", {
      cls: "cfm-mini-btn" + (this.accountRankMode === "errors" ? " is-active" : ""),
      text: "按 5xx",
    });
    trafficBtn.addEventListener("click", () => {
      this.accountRankMode = "traffic";
      this.render();
    });
    errorBtn.addEventListener("click", () => {
      this.accountRankMode = "errors";
      this.render();
    });

    const rawRows = this.accountRankMode === "traffic" ? data?.ranks : data?.other;
    if (rawRows && rawRows.length > 5) {
      const searchWrap = section.createDiv({ cls: "cfm-search-wrap" });
      const searchIcon = searchWrap.createSpan({ cls: "cfm-search-icon" });
      setIcon(searchIcon, "search");
      const input = searchWrap.createEl("input", {
        cls: "cfm-search-input",
        type: "text",
        placeholder: "筛选域名...",
        value: this.domainFilter,
      });
      input.addEventListener("input", () => {
        this.domainFilter = input.value;
        this.renderDomainRankRows(listContainer, rawRows);
      });
    }

    const listContainer = section.createDiv({ cls: "cfm-rank-container" });
    this.renderDomainRankRows(listContainer, rawRows);
  }

  private renderDomainRankRows(container: HTMLElement, rawRows?: Row[]): void {
    container.empty();
    const q = this.domainFilter.trim().toLowerCase();
    const filtered = rawRows?.filter((r) => {
      if (!q) return true;
      const name = this.resolveZoneName(String(r.label ?? "")).toLowerCase();
      return name.includes(q);
    });
    this.renderRankList(
      container,
      filtered,
      (rawId) => this.resolveZoneName(rawId),
      (rawId) => {
        this.selectedZoneId = rawId;
        this.zoneTraffic = undefined;
        this.cameFromAccount = true;
        this.activeTab = "zone";
        this.render();
        void this.ensureTabData();
      },
      this.accountRankMode === "errors"
        ? "当前时间范围内无 5xx 错误"
        : q
          ? "没有匹配的域名"
          : "暂无域名流量数据",
    );
  }

  private renderZoneTab(parent: HTMLElement): void {
    const zones = this.directory?.zones ?? [];
    const selectorBar = parent.createDiv({ cls: "cfm-sub-bar" });

    if (this.cameFromAccount) {
      const backBtn = selectorBar.createEl("button", { cls: "cfm-back-btn" });
      const backIcon = backBtn.createSpan({ cls: "cfm-back-icon" });
      setIcon(backIcon, "arrow-left");
      backBtn.createSpan({ text: "总览" });
      backBtn.addEventListener("click", () => {
        this.cameFromAccount = false;
        void this.switchTab("account");
      });
    }

    if (zones.length > 0) {
      const sel = selectorBar.createEl("select", { cls: "cfm-select cfm-full-select" });
      for (const z of zones) {
        const opt = sel.createEl("option", { value: z.id, text: z.name });
        if (z.id === this.selectedZoneId) opt.selected = true;
      }
      sel.addEventListener("change", async () => {
        this.selectedZoneId = sel.value;
        this.zoneTraffic = undefined;
        await this.ensureTabData();
      });
    } else {
      selectorBar.createDiv({
        cls: "cfm-hint",
        text: this.directory?.zonesUnavailable
          ? "未获取到域名列表（请为 Token 添加 Zone → Read 权限）。"
          : "当前账号下暂无域名。",
      });
      return;
    }

    const data = this.zoneTraffic;
    if (!data && this.loading) {
      this.renderSkeleton(parent);
      return;
    }

    this.renderTrafficKpiGrid(parent, data, true);

    const bento = parent.createDiv({ cls: "cfm-bento-grid" });
    const leftCol = bento.createDiv({ cls: "cfm-bento-col" });
    const rightCol = bento.createDiv({ cls: "cfm-bento-col" });

    if (data && data.times.length > 0) {
      this.renderInteractiveTrafficChart(leftCol, data);
    }

    const hostSection = leftCol.createDiv({ cls: "cfm-section" });
    hostSection.createDiv({ cls: "cfm-section-title", text: "热门主机名 (Hostnames)" });
    this.renderRankList(hostSection, data?.ranks, (l) => l || "(空)", undefined, "暂无主机名数据");

    const statusSection = rightCol.createDiv({ cls: "cfm-section" });
    statusSection.createDiv({ cls: "cfm-section-title", text: "HTTP 状态码分布" });
    if (data?.other && data.other.length > 0) {
      this.renderStatusStackedBar(statusSection, data.other);
    }
    this.renderRankList(
      statusSection,
      data?.other,
      (l) => `HTTP ${l}`,
      undefined,
      "暂无状态码数据",
      "hits",
      (raw) => {
        const code = Number(raw);
        if (code >= 500) return "danger";
        if (code >= 400) return "warn";
        if (code >= 300) return "info";
        if (code >= 200) return "good";
        return "default";
      },
    );
  }

  private renderStatusStackedBar(parent: HTMLElement, rows: Row[]): void {
    const groups = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 };
    let total = 0;
    for (const r of rows) {
      const code = Number(r.label);
      const count = counter(r.hits) ?? 0;
      total += count;
      if (code >= 200 && code < 300) groups["2xx"] += count;
      else if (code >= 300 && code < 400) groups["3xx"] += count;
      else if (code >= 400 && code < 500) groups["4xx"] += count;
      else if (code >= 500) groups["5xx"] += count;
    }
    if (total <= 0) return;

    const bar = parent.createDiv({ cls: "cfm-stacked-bar" });
    const legend = parent.createDiv({ cls: "cfm-stacked-legend" });
    const entries: { key: keyof typeof groups; cls: string }[] = [
      { key: "2xx", cls: "is-2xx" },
      { key: "3xx", cls: "is-3xx" },
      { key: "4xx", cls: "is-4xx" },
      { key: "5xx", cls: "is-5xx" },
    ];
    for (const { key, cls } of entries) {
      const val = groups[key];
      if (val <= 0) continue;
      const pct = (val / total) * 100;
      const seg = bar.createDiv({
        cls: `cfm-stacked-seg ${cls}`,
        attr: { title: `${key}: ${val.toLocaleString()} (${pct.toFixed(1)}%)` },
      });
      seg.style.width = `${Math.max(1.5, pct).toFixed(2)}%`;

      const leg = legend.createSpan({ cls: "cfm-legend-item" });
      leg.createSpan({ cls: `cfm-legend-dot ${cls}` });
      leg.createSpan({ text: `${key} ${pct.toFixed(pct >= 10 ? 0 : 1)}%` });
    }
  }

  private renderWebTab(parent: HTMLElement): void {
    const selectorRow = parent.createDiv({ cls: "cfm-sub-bar" });
    if (!this.webSites.length) {
      selectorRow.createDiv({
        cls: "cfm-hint",
        text: "过去 7 天内未检测到 Cloudflare Web Analytics 站点流量。",
      });
      return;
    }

    const sel = selectorRow.createEl("select", { cls: "cfm-select cfm-full-select" });
    for (const s of this.webSites) {
      const opt = sel.createEl("option", { value: s.id, text: s.name });
      if (s.id === this.selectedSiteId) opt.selected = true;
    }
    sel.addEventListener("change", async () => {
      this.selectedSiteId = sel.value;
      this.webTraffic = undefined;
      await this.ensureTabData();
    });

    const data = this.webTraffic;
    if (!data && this.loading) {
      this.renderSkeleton(parent);
      return;
    }

    const grid = parent.createDiv({ cls: "cfm-kpi-grid cfm-kpi-grid-2" });
    const visits = data?.primary?.total;
    const delta = this.period !== 30 ? formatDelta(visits, data?.previous) : null;
    this.renderKpiCard(
      grid,
      "访问量 (Visits)",
      formatNumber(visits),
      delta?.text,
      delta?.dir,
      visits !== undefined ? visits.toLocaleString() : undefined,
    );
    this.renderKpiCard(
      grid,
      "页面浏览 (PV)",
      formatNumber(data?.hits?.total),
      visits && data?.hits?.total ? `人均 ${(data.hits.total / visits).toFixed(1)} 页` : undefined,
      undefined,
      data?.hits?.total !== undefined ? data.hits.total.toLocaleString() : undefined,
    );

    if (data?.primary && data.times.length > 0) {
      this.renderInteractiveChart(
        parent,
        "访问趋势",
        data.primary.points,
        data.times,
        this.period,
        (v) => formatNumber(v),
        (v) => `${Math.round(v).toLocaleString()} Visits`,
      );
    }

    // Core Web Vitals with gauge bars
    const vitalsSection = parent.createDiv({ cls: "cfm-section" });
    const vHead = vitalsSection.createDiv({ cls: "cfm-section-head" });
    vHead.createSpan({ cls: "cfm-section-title", text: "Core Web Vitals (p75)" });
    vHead.createSpan({ cls: "cfm-badge", text: "75% 真实用户体验" });

    const vGrid = vitalsSection.createDiv({ cls: "cfm-vitals-grid" });
    const lcpRaw = counter(data?.vitals?.lcp);
    const inpRaw = counter(data?.vitals?.inp);
    const clsRaw = counter(data?.vitals?.cls);
    const lcp = formatLcp(lcpRaw);
    const inp = formatInp(inpRaw);
    const cls = formatCls(clsRaw);

    this.renderVitalCard(
      vGrid,
      "LCP",
      "最大内容绘制",
      lcp.text,
      lcp.level,
      lcpRaw ? Math.min(100, (lcpRaw / 5_000_000) * 100) : 0,
      "≤ 2.5s 优",
    );
    this.renderVitalCard(
      vGrid,
      "INP",
      "交互响应延迟",
      inp.text,
      inp.level,
      inpRaw ? Math.min(100, (inpRaw / 600_000) * 100) : 0,
      "≤ 200ms 优",
    );
    this.renderVitalCard(
      vGrid,
      "CLS",
      "累积布局偏移",
      cls.text,
      cls.level,
      clsRaw !== undefined ? Math.min(100, (clsRaw / 0.35) * 100) : 0,
      "≤ 0.1 优",
    );

    const bento = parent.createDiv({ cls: "cfm-bento-grid" });
    const pageSection = bento.createDiv({ cls: "cfm-section" });
    pageSection.createDiv({ cls: "cfm-section-title", text: "热门页面" });
    this.renderRankList(pageSection, data?.ranks, (l) => l || "/", undefined, "暂无页面数据");

    const refSection = bento.createDiv({ cls: "cfm-section" });
    refSection.createDiv({ cls: "cfm-section-title", text: "热门来源 (Referrers)" });
    this.renderRankList(refSection, data?.other, (l) => l || "直接访问", undefined, "暂无来源数据");
  }

  private renderUsageTab(parent: HTMLElement): void {
    const bento = parent.createDiv({ cls: "cfm-bento-grid" });
    const leftCol = bento.createDiv({ cls: "cfm-bento-col" });
    const rightCol = bento.createDiv({ cls: "cfm-bento-col" });

    // 1. Billing hero card
    const billSection = leftCol.createDiv({ cls: "cfm-section cfm-bill-card" });
    const billHead = billSection.createDiv({ cls: "cfm-section-head" });
    billHead.createSpan({ cls: "cfm-section-title", text: "当前账期用量费用 (USD)" });
    if (this.selectedAccountId) {
      const link = billHead.createEl("a", {
        cls: "cfm-ext-link",
        text: "Cloudflare 账单 ↗",
        href: `https://dash.cloudflare.com/${this.selectedAccountId}/billing`,
      });
      link.setAttr("target", "_blank");
    }

    const bill = this.billingData;
    if (bill?.status === "ok") {
      const heroRow = billSection.createDiv({ cls: "cfm-bill-hero-row" });
      heroRow.createDiv({ cls: "cfm-bill-amount", text: bill.bill.amount });
      if (bill.bill.amount === "$0.00") {
        heroRow.createSpan({ cls: "cfm-pill-good", text: "免费额度内" });
      }
      billSection.createDiv({
        cls: "cfm-bill-period",
        text: `UTC 统计周期：${formatDateUtc(bill.bill.from)} – ${formatDateUtc(bill.bill.through)}（不含固定月费与税费）`,
      });
      if (bill.bill.products.length > 0) {
        const list = billSection.createDiv({ cls: "cfm-rank-list" });
        for (const p of bill.bill.products) {
          const row = list.createDiv({ cls: "cfm-rank-row cfm-rank-simple" });
          const content = row.createDiv({ cls: "cfm-rank-content" });
          content.createSpan({ cls: "cfm-rank-label", text: p.name, attr: { title: p.name } });
          content.createSpan({
            cls: "cfm-rank-val",
            text: p.consumed ? `${p.consumed} · ${p.amount}` : p.amount,
          });
        }
      }
    } else if (bill?.status === "denied") {
      billSection.createDiv({
        cls: "cfm-hint",
        text:
          "无账单读取权限：请确保 API Token 已勾选 Account → Billing → Read。" +
          (bill.detail ? ` (${bill.detail})` : ""),
      });
    } else if (bill?.status === "empty") {
      billSection.createDiv({ cls: "cfm-bill-amount", text: "$0.00" });
      billSection.createDiv({ cls: "cfm-hint", text: "当前账期暂无按量计费记录。" });
    } else {
      billSection.createDiv({
        cls: "cfm-hint",
        text:
          "暂未获取到官方按量账单数据" +
          (bill?.detail ? `（${bill.detail}）` : "（部分账号可能尚未开放 Billable Usage API）。"),
      });
    }

    // 1.5 R2 / D1 / KV included allowances
    if (bill?.status === "ok" && bill.bill.allowances.length > 0) {
      const storageSection = leftCol.createDiv({ cls: "cfm-section" });
      const sHead = storageSection.createDiv({ cls: "cfm-section-head" });
      sHead.createSpan({ cls: "cfm-section-title", text: "存储与数据库免费额度 (R2 / D1 / KV)" });
      sHead.createSpan({ cls: "cfm-badge", text: "当期计费周期" });

      for (const a of bill.bill.allowances) {
        this.renderQuotaItem(storageSection, a.label, a.usedText, a.used, a.limit, a.limitText);
      }
    }

    // 2. Workers & Durable Objects usage with inline plan switcher
    const u = this.usageData;
    const plan = this.plugin.settings.workersPlan;
    const limits = ALLOWANCES[plan];

    const usageSection = rightCol.createDiv({ cls: "cfm-section" });
    const uHead = usageSection.createDiv({ cls: "cfm-section-head" });
    uHead.createSpan({ cls: "cfm-section-title", text: "Workers & Durable Objects" });

    const planToggle = uHead.createDiv({ cls: "cfm-mini-toggle" });
    const planOpts: { id: Plan; label: string }[] = [
      { id: "unknown", label: "今日" },
      { id: "free", label: "Free" },
      { id: "paid", label: "Paid" },
    ];
    for (const po of planOpts) {
      const btn = planToggle.createEl("button", {
        cls: "cfm-mini-btn" + (plan === po.id ? " is-active" : ""),
        text: po.label,
      });
      btn.addEventListener("click", async () => {
        if (this.plugin.settings.workersPlan === po.id) return;
        this.plugin.settings.workersPlan = po.id;
        await this.plugin.saveSettings(false);
        await this.refreshAll(false);
      });
    }

    this.renderQuotaItem(
      usageSection,
      "Workers 请求数",
      formatNumber(u?.workerRequests),
      u?.workerRequests,
      limits.workerRequests,
      limits.workerRequests ? formatNumber(limits.workerRequests) : undefined,
    );
    this.renderQuotaItem(
      usageSection,
      "Workers CPU 耗时",
      formatCpuMs(u?.cpuMs),
      u?.cpuMs,
      limits.cpuMs,
      limits.cpuMs ? formatCpuMs(limits.cpuMs) : undefined,
    );
    this.renderQuotaItem(
      usageSection,
      "Durable Objects 调用",
      formatNumber(u?.objectRequests),
      u?.objectRequests,
      limits.objectRequests,
      limits.objectRequests ? formatNumber(limits.objectRequests) : undefined,
    );
    this.renderQuotaItem(
      usageSection,
      "Workers 部署数",
      formatNumber(this.directory?.workers),
      this.directory?.workers,
      limits.deployments,
      limits.deployments ? formatNumber(limits.deployments) : undefined,
    );

    if (u?.topWorkers && u.topWorkers.length > 0) {
      const tw = rightCol.createDiv({ cls: "cfm-section" });
      tw.createDiv({ cls: "cfm-section-title", text: "Top Workers 脚本" });
      this.renderRankList(tw, u.topWorkers, (l) => l || "(未命名)", undefined, "暂无 Workers 调用", "requests");
    }

    if (u?.topObjects && u.topObjects.length > 0) {
      const to = rightCol.createDiv({ cls: "cfm-section" });
      to.createDiv({ cls: "cfm-section-title", text: "Top Durable Objects" });
      this.renderRankList(
        to,
        u.topObjects,
        (l) => this.resolveNamespaceName(l),
        undefined,
        "暂无 DO 调用",
        "requests",
      );
    }
  }

  private renderTrafficKpiGrid(parent: HTMLElement, data: TrafficData | undefined, isZone: boolean): void {
    const grid = parent.createDiv({ cls: "cfm-kpi-grid" });
    const totalHits = data?.hits?.total;
    const delta = this.period !== 30 ? formatDelta(totalHits, data?.previous) : null;

    this.renderKpiCard(
      grid,
      isZone ? "域名请求数" : "边缘请求数",
      formatNumber(totalHits),
      delta?.text,
      delta?.dir,
      totalHits !== undefined ? `${totalHits.toLocaleString()} 次请求` : undefined,
    );
    this.renderKpiCard(
      grid,
      "总流量传输",
      formatBytes(data?.transfer?.total),
      data?.cachedBytes !== undefined ? `缓存 ${formatBytes(data.cachedBytes)}` : undefined,
      undefined,
      data?.transfer?.total !== undefined ? `${data.transfer.total.toLocaleString()} Bytes` : undefined,
    );
    this.renderKpiCard(
      grid,
      "缓存命中率",
      formatPercent(data?.cacheHits, data?.cacheTotal),
      data?.cacheHits !== undefined ? `${formatNumber(data.cacheHits)} 次命中` : undefined,
      data?.cacheHits !== undefined && data?.cacheTotal && data.cacheHits / data.cacheTotal >= 0.5 ? "up" : undefined,
      data?.cacheHits !== undefined && data?.cacheTotal !== undefined
        ? `${data.cacheHits.toLocaleString()} / ${data.cacheTotal.toLocaleString()}`
        : undefined,
    );
    this.renderKpiCard(
      grid,
      "WAF 安全拦截",
      formatNumber(data?.wafBlocked),
      data?.wafBlocked !== undefined ? (data.wafBlocked > 0 ? "拦截 / 质询" : "无拦截") : undefined,
      (data?.wafBlocked ?? 0) > 0 ? "bad" : undefined,
      data?.wafBlocked !== undefined ? `${data.wafBlocked.toLocaleString()} 次` : undefined,
    );
    this.renderKpiCard(
      grid,
      "4xx 错误率",
      formatPercent(data?.clientErrors?.total, totalHits),
      data?.clientErrors?.total !== undefined ? `${formatNumber(data.clientErrors.total)} 次` : undefined,
      undefined,
      data?.clientErrors?.total !== undefined ? `${data.clientErrors.total.toLocaleString()} 次` : undefined,
    );
    this.renderKpiCard(
      grid,
      "5xx 错误率",
      formatPercent(data?.errors?.total, totalHits),
      data?.errors?.total !== undefined ? `${formatNumber(data.errors.total)} 次` : undefined,
      (data?.errors?.total ?? 0) > 0 ? "bad" : undefined,
      data?.errors?.total !== undefined ? `${data.errors.total.toLocaleString()} 次` : undefined,
    );
  }

  private renderInteractiveTrafficChart(parent: HTMLElement, data: TrafficData): void {
    let points: number[] = data.hits?.points ?? [];
    let formatShort = (v: number) => formatNumber(v);
    let formatExact = (v: number) => `${Math.round(v).toLocaleString()} 请求`;

    if (this.chartMetric === "transfer" && data.transfer) {
      points = data.transfer.points;
      formatShort = (v: number) => formatBytes(v);
      formatExact = (v: number) => formatBytes(v);
    } else if (this.chartMetric === "errors" && data.errors) {
      points = data.errors.points.map((e, i) => e + (data.clientErrors?.points[i] ?? 0));
      formatShort = (v: number) => formatNumber(v);
      formatExact = (v: number) => `${Math.round(v).toLocaleString()} 错误 (4xx+5xx)`;
    }

    if (!points.length) return;

    this.renderInteractiveChart(
      parent,
      "趋势图表",
      points,
      data.times,
      this.period,
      formatShort,
      formatExact,
      (head) => {
        const toggle = head.createDiv({ cls: "cfm-mini-toggle" });
        const opts: { id: ChartMetric; label: string }[] = [
          { id: "requests", label: "请求" },
          { id: "transfer", label: "流量" },
          { id: "errors", label: "错误" },
        ];
        for (const o of opts) {
          const btn = toggle.createEl("button", {
            cls: "cfm-mini-btn" + (this.chartMetric === o.id ? " is-active" : ""),
            text: o.label,
          });
          btn.addEventListener("click", () => {
            if (this.chartMetric === o.id) return;
            this.chartMetric = o.id;
            this.render();
          });
        }
      },
    );
  }

  private renderInteractiveChart(
    parent: HTMLElement,
    title: string,
    points: number[],
    times: number[],
    period: Period,
    formatAxis: (v: number) => string,
    formatExact: (v: number) => string,
    renderHeaderExtra?: (head: HTMLElement) => void,
  ): void {
    const section = parent.createDiv({ cls: "cfm-section cfm-chart-section" });
    const head = section.createDiv({ cls: "cfm-section-head" });
    const headLeft = head.createDiv({ cls: "cfm-chart-head-left" });
    headLeft.createSpan({ cls: "cfm-section-title", text: title });
    const peakVal = Math.max(...points, 0);
    headLeft.createSpan({ cls: "cfm-chart-peak", text: `峰值 ${formatAxis(peakVal)}` });

    if (renderHeaderExtra) {
      renderHeaderExtra(head);
    }

    const chartWrap = section.createDiv({ cls: "cfm-chart-wrap" });
    const tooltip = chartWrap.createDiv({ cls: "cfm-chart-tooltip" });

    const maxVal = Math.max(...points, 1);
    const width = 420;
    const height = 112;
    const padTop = 8;
    const padBottom = 2;
    const usableH = height - padTop - padBottom;
    const gap = points.length > 24 ? 2 : 3;
    const barW = Math.max(3, (width - gap * (points.length - 1)) / points.length);

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("class", "cfm-chart-svg");
    svg.setAttribute("preserveAspectRatio", "none");

    // Subtle horizontal gridlines
    for (const ratio of [0, 0.5, 1]) {
      const y = padTop + usableH * (1 - ratio);
      const line = document.createElementNS(svgNS, "line");
      line.setAttribute("x1", "0");
      line.setAttribute("x2", String(width));
      line.setAttribute("y1", y.toFixed(1));
      line.setAttribute("y2", y.toFixed(1));
      line.setAttribute("class", "cfm-chart-gridline");
      svg.appendChild(line);
    }

    points.forEach((val, idx) => {
      const barH = Math.max(val > 0 ? 4 : 1.5, (val / maxVal) * usableH);
      const x = idx * (barW + gap);
      const y = height - padBottom - barH;

      // Full-height invisible hover column for effortless mouse targeting
      const hitRect = document.createElementNS(svgNS, "rect");
      hitRect.setAttribute("x", (x - gap / 2).toFixed(2));
      hitRect.setAttribute("y", "0");
      hitRect.setAttribute("width", (barW + gap).toFixed(2));
      hitRect.setAttribute("height", String(height));
      hitRect.setAttribute("class", "cfm-chart-hit");

      const rect = document.createElementNS(svgNS, "rect");
      rect.setAttribute("x", x.toFixed(2));
      rect.setAttribute("y", y.toFixed(2));
      rect.setAttribute("width", barW.toFixed(2));
      rect.setAttribute("height", barH.toFixed(2));
      rect.setAttribute("rx", "2");
      rect.setAttribute("class", "cfm-chart-bar" + (val === 0 ? " is-zero" : ""));

      const timeStr = formatBucketLabel(times[idx], period);
      const valStr = formatExact(val);

      const showTip = () => {
        rect.addClass("is-hovered");
        tooltip.empty();
        tooltip.createSpan({ cls: "cfm-tip-time", text: timeStr });
        tooltip.createSpan({ cls: "cfm-tip-val", text: valStr });
        tooltip.addClass("is-visible");
        const pctX = ((x + barW / 2) / width) * 100;
        tooltip.style.left = `${Math.max(14, Math.min(86, pctX))}%`;
      };
      const hideTip = () => {
        rect.removeClass("is-hovered");
        tooltip.removeClass("is-visible");
      };

      hitRect.addEventListener("mouseenter", showTip);
      hitRect.addEventListener("mouseleave", hideTip);
      rect.addEventListener("mouseenter", showTip);
      rect.addEventListener("mouseleave", hideTip);

      svg.appendChild(rect);
      svg.appendChild(hitRect);
    });

    chartWrap.appendChild(svg);

    const axis = section.createDiv({ cls: "cfm-chart-axis" });
    axis.createSpan({ text: formatBucketLabel(times[0], period) });
    axis.createSpan({ text: formatBucketLabel(times[Math.floor(times.length / 2)], period) });
    axis.createSpan({ text: formatBucketLabel(times[times.length - 1], period) });
  }

  private renderQuotaItem(
    parent: HTMLElement,
    label: string,
    displayVal: string,
    used?: number,
    limit?: number,
    limitDisplay?: string,
  ): void {
    const item = parent.createDiv({ cls: "cfm-quota-item" });
    const row = item.createDiv({ cls: "cfm-quota-row" });
    row.createSpan({ cls: "cfm-quota-label", text: label });

    const rightWrap = row.createDiv({ cls: "cfm-quota-right" });
    const valText = limitDisplay ? `${displayVal} / ${limitDisplay}` : displayVal;
    rightWrap.createSpan({ cls: "cfm-quota-val", text: valText });

    if (limit && limit > 0 && used !== undefined) {
      const rawPct = (used / limit) * 100;
      const pct = Math.min(100, rawPct);
      const pctLabel = rawPct > 0 && rawPct < 0.1 ? "<0.1%" : `${rawPct.toFixed(rawPct >= 10 ? 0 : 1)}%`;
      const pctBadge = rightWrap.createSpan({ cls: "cfm-quota-pct", text: pctLabel });
      if (rawPct >= 100) pctBadge.addClass("is-danger");
      else if (rawPct >= 80) pctBadge.addClass("is-warn");

      const track = item.createDiv({ cls: "cfm-progress-track" });
      const fill = track.createDiv({ cls: "cfm-progress-fill" });
      fill.style.width = `${Math.max(used > 0 ? 1.5 : 0, pct).toFixed(1)}%`;
      if (rawPct >= 100) fill.addClass("is-danger");
      else if (rawPct >= 80) fill.addClass("is-warn");
    }
  }

  private renderKpiCard(
    parent: HTMLElement,
    label: string,
    value: string,
    sub?: string,
    tone?: "up" | "down" | "flat" | "bad",
    exactTooltip?: string,
  ): void {
    const card = parent.createDiv({ cls: "cfm-kpi-card" });
    card.createDiv({ cls: "cfm-kpi-label", text: label });
    const valEl = card.createDiv({
      cls: "cfm-kpi-value",
      text: value,
      attr: exactTooltip ? { title: exactTooltip } : {},
    });
    if (tone === "bad") valEl.addClass("is-bad");
    if (sub) {
      const subEl = card.createDiv({ cls: "cfm-kpi-sub", text: sub });
      if (tone === "up") subEl.addClass("is-up");
      else if (tone === "down") subEl.addClass("is-down");
      else if (tone === "bad") subEl.addClass("is-bad");
    }
  }

  private renderVitalCard(
    parent: HTMLElement,
    code: string,
    desc: string,
    value: string,
    level: "good" | "warn" | "bad" | "none",
    barPct: number,
    targetText: string,
  ): void {
    const card = parent.createDiv({ cls: `cfm-vital-card is-${level}` });
    const top = card.createDiv({ cls: "cfm-vital-top" });
    top.createSpan({ cls: "cfm-vital-code", text: code });
    const statusLabel = level === "good" ? "良好" : level === "warn" ? "需优化" : level === "bad" ? "较差" : "—";
    top.createSpan({ cls: `cfm-vital-status is-${level}`, text: statusLabel });

    card.createDiv({ cls: "cfm-vital-value", text: value });
    card.createDiv({ cls: "cfm-vital-desc", text: `${desc} · ${targetText}` });

    const track = card.createDiv({ cls: "cfm-vital-track" });
    const fill = track.createDiv({ cls: `cfm-vital-fill is-${level}` });
    fill.style.width = `${Math.max(value !== "—" ? 6 : 0, barPct).toFixed(1)}%`;
  }

  private renderRankList(
    parent: HTMLElement,
    rows: Row[] | undefined,
    formatLabel: (raw: string) => string,
    onClickItem?: (raw: string) => void,
    emptyText = "暂无数据",
    valueKey = "hits",
    toneFn?: (raw: string) => "good" | "info" | "warn" | "danger" | "default",
  ): void {
    if (!rows || !rows.length) {
      parent.createDiv({ cls: "cfm-hint", text: emptyText });
      return;
    }

    const maxVal = Math.max(...rows.map((r) => counter(r[valueKey]) ?? 0), 1);
    const list = parent.createDiv({ cls: "cfm-rank-list" });

    for (const r of rows) {
      const raw = String(r.label ?? "");
      const val = counter(r[valueKey]) ?? 0;
      const pct = (val / maxVal) * 100;
      const label = formatLabel(raw);
      const tone = toneFn ? toneFn(raw) : "default";

      const row = list.createDiv({
        cls: "cfm-rank-row" + (onClickItem ? " is-clickable" : ""),
      });

      const content = row.createDiv({ cls: "cfm-rank-content" });
      content.createSpan({
        cls: "cfm-rank-label",
        text: label,
        attr: { title: label },
      });

      const right = content.createDiv({ cls: "cfm-rank-right" });
      right.createSpan({
        cls: "cfm-rank-val",
        text: formatNumber(val),
        attr: { title: val.toLocaleString() },
      });
      if (onClickItem) {
        const chev = right.createSpan({ cls: "cfm-rank-chev" });
        setIcon(chev, "chevron-right");
      }

      // Linear Precision bottom proportional hairline track
      const track = row.createDiv({ cls: "cfm-rank-track" });
      const fill = track.createDiv({ cls: `cfm-rank-fill is-${tone}` });
      fill.style.width = `${Math.max(val > 0 ? 1.5 : 0, pct).toFixed(1)}%`;

      if (onClickItem) {
        row.addEventListener("click", () => onClickItem(raw));
      }
    }
  }

  private renderFooter(parent: HTMLElement): void {
    const footer = parent.createDiv({ cls: "cfm-footer" });
    const left = footer.createDiv({ cls: "cfm-footer-left" });
    const dot = left.createSpan({ cls: "cfm-live-dot" + (this.loading ? " is-loading" : "") });
    dot.setAttr("aria-hidden", "true");
    const timeText = this.lastUpdatedAt
      ? `更新于 ${formatTimeLocal(this.lastUpdatedAt)}`
      : "等待加载";
    left.createSpan({ text: timeText });

    const interval = this.plugin.settings.refreshIntervalMinutes;
    const rightText =
      (interval > 0 ? `每 ${interval} 分钟自动刷新` : "手动刷新") + " · 快捷键 1-4 / R";
    footer.createSpan({ cls: "cfm-footer-right", text: rightText });
  }

  private resolveZoneName(zoneId: string): string {
    const found = this.directory?.zones.find((z) => z.id === zoneId);
    return found ? found.name : zoneId;
  }

  private resolveNamespaceName(nsId: string): string {
    const found = this.directory?.namespaces?.find((n) => n.id === nsId);
    if (!found) return nsId;
    return found.name || (found.script && found.class ? `${found.script}/${found.class}` : nsId);
  }
}
