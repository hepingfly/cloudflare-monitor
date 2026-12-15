import { ItemView, Notice, WorkspaceLeaf, setIcon } from "obsidian";
import { AuthError, counter } from "./api";
import { sparkline, trendChart } from "./chart";
import { action, brand, icon, sectionHeader, segmented } from "./components";
import { demoBilling, demoSites, demoTraffic, demoUsage, demoZones } from "./demo";
import { fetchBilling } from "./billing";
import { fetchAnalytics, fetchDirectory, fetchWebSites, resolveMissingZones } from "./data";
import {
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
  private accountRankMode: "requests" | "errors" = "requests";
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
  private loadingDetail = false;
  private refreshVersion = 0;
  private detailVersion = 0;
  private detailError = "";
  private trafficError = "";
  private sitesUnavailable = false;
  private demo = false;
  private demoPlan: Plan = "free";
  private webMetric: "visits" | "views" = "visits";
  private scrollOffsets: Partial<Record<TabId, number>> = {};
  private renderedTab?: TabId;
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

    await this.refreshAll(false);
  }

  async exportCurrentSnapshot(): Promise<void> {
    if (this.demo || !this.plugin.api.hasToken()) {
      new Notice("连接 Cloudflare 账号后即可导出真实数据。");
      return;
    }
    if (this.loading || (!this.accountTraffic && !this.billingData && !this.usageData)) {
      new Notice("暂无可导出的监控数据，请先刷新加载数据。");
      return;
    }
    try {
      const accountName =
        this.accounts.find((account) => account.id === this.selectedAccountId)?.name || "Cloudflare";
      const path = await exportSnapshotToVault(this.app, this.plugin.settings.snapshotPath, {
        accountName,
        period: this.period,
        accountTraffic: this.accountTraffic,
        directory: this.directory,
        usageData: this.usageData,
        billingData: this.billingData,
      });
      new Notice(`已写入监控快照：${path}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`导出快照失败：${message}`);
    }
  }

  async onClose(): Promise<void> {
    this.refreshVersion++;
    this.detailVersion++;
  }

  private async switchTab(tab: TabId): Promise<void> {
    if (this.activeTab === tab || (!this.demo && !this.plugin.api.hasToken())) return;
    this.activeTab = tab;
    if (tab !== "zone") this.cameFromAccount = false;
    await this.ensureTabData();
  }

  private clearAccountData(): void {
    this.directory = undefined;
    this.webSites = [];
    this.accountTraffic = this.webTraffic = this.zoneTraffic = undefined;
    this.usageData = this.billingData = undefined;
    this.selectedSiteId = this.selectedZoneId = this.domainFilter = "";
    this.cameFromAccount = false;
    this.trafficError = "";
    this.sitesUnavailable = false;
    this.accountRankMode = "requests";
    this.webMetric = "visits";
    this.chartMetric = "requests";
    this.lastUpdatedAt = 0;
    this.scrollOffsets = {};
    this.renderedTab = undefined;
  }

  resetConnection(): void {
    this.demo = false;
    this.accounts = [];
    this.selectedAccountId = "";
    this.activeTab = "account";
    this.period = this.plugin.settings.defaultPeriod;
    this.clearAccountData();
    void this.refreshAll();
  }

  private preview(): void {
    this.demo = true;
    this.selectedAccountId = "demo";
    this.accounts = [{ id: "demo", name: "Orbit Studio" }];
    this.directory = { zones: demoZones, workers: 12 };
    this.webSites = demoSites;
    this.selectedZoneId = demoZones[0].id;
    this.selectedSiteId = demoSites[0].id;
    this.usageData = demoUsage(this.demoPlan);
    this.billingData = demoBilling();
    void this.refreshAll();
  }

  async refreshAll(showNotice = false, periodOnly = false): Promise<void> {
    // Ignore responses that arrive after a new account, range or connection was selected.
    const version = ++this.refreshVersion;
    this.detailVersion++;
    this.loadingDetail = false;
    this.errorMsg = this.detailError = "";
    if (!this.plugin.api.hasToken()) {
      this.loading = false;
      if (this.demo) {
        this.accountTraffic = demoTraffic(this.period, "account");
        this.zoneTraffic = this.webTraffic = undefined;
        await this.ensureTabData();
      } else {
        this.render();
      }
      return;
    }
    this.loading = true;
    this.render();
    const api = this.plugin.api;
    try {
      if (!periodOnly || !this.directory) {
        const accounts = await api.listAccounts();
        if (version !== this.refreshVersion) return;
        this.accounts = accounts;
        if (!accounts.length) {
          this.clearAccountData();
          this.errorMsg = "没有可访问的账号，请检查 Account Settings 读取权限和账号范围。";
          return;
        }
        if (!accounts.some((account) => account.id === this.selectedAccountId)) {
          this.clearAccountData();
          this.selectedAccountId = accounts[0].id;
          this.plugin.settings.selectedAccountId = this.selectedAccountId;
          await this.plugin.saveSettings(false);
          if (version !== this.refreshVersion) return;
        }
      }
      const accountId = this.selectedAccountId;
      const directory =
        periodOnly && this.directory
          ? { ...this.directory, zones: [...this.directory.zones] }
          : await fetchDirectory(api, accountId);
      if (version !== this.refreshVersion) return;
      const { workersPlan, billingDayOfMonth } = this.plugin.settings;
      const zoneIds = directory.zones.map((zone) => zone.id);
      const [traffic, sites, usage, billing] = await Promise.all([
        fetchAnalytics(api, accountId, this.period, "", "", zoneIds).catch((error: Error) => error),
        periodOnly
          ? this.sitesUnavailable
            ? undefined
            : this.webSites
          : fetchWebSites(api, accountId).catch(() => undefined),
        periodOnly
          ? this.usageData
          : fetchUsage(api, accountId, workersPlan, billingDayOfMonth).catch(() => undefined),
        periodOnly ? this.billingData : fetchBilling(api, accountId, billingDayOfMonth),
      ]);
      if (version !== this.refreshVersion) return;
      if (traffic instanceof AuthError) throw traffic;
      if (!(traffic instanceof Error)) {
        const ids = [...(traffic.ranks ?? []), ...(traffic.other ?? [])].map((row) => String(row.label));
        await resolveMissingZones(api, accountId, directory, ids);
        if (version !== this.refreshVersion) return;
      }
      this.directory = directory;
      this.webSites = sites ?? [];
      this.sitesUnavailable = !sites;
      this.usageData = usage;
      this.billingData = billing;
      this.trafficError = traffic instanceof Error ? "无法读取账号流量。" + traffic.message : "";
      this.accountTraffic = traffic instanceof Error ? undefined : traffic;
      this.zoneTraffic = this.webTraffic = undefined;
      if (!directory.zones.some((zone) => zone.id === this.selectedZoneId)) {
        this.selectedZoneId = directory.zones[0]?.id ?? "";
      }
      if (!this.webSites.some((site) => site.id === this.selectedSiteId)) {
        this.selectedSiteId = this.webSites[0]?.id ?? "";
      }
      this.lastUpdatedAt = Date.now();
      this.plugin.updateStatusBarFromData({
        requests: this.accountTraffic?.hits?.total,
        billing: billing?.status === "ok" ? billing.bill.amount : undefined,
        period: this.period,
      });
    } catch (error) {
      if (version !== this.refreshVersion) return;
      if (error instanceof AuthError) {
        this.clearAccountData();
        this.accounts = [];
        this.errorMsg = "API Token 无效或已过期，请在插件设置中重新配置。";
      } else {
        this.errorMsg = error instanceof Error ? error.message : "加载 Cloudflare 数据失败";
      }
    } finally {
      if (version === this.refreshVersion) {
        this.loading = false;
        if (this.errorMsg) this.render();
        else await this.ensureTabData();
      }
    }
    if (showNotice && version === this.refreshVersion && !this.currentError()) {
      new Notice("Cloudflare 监控数据已刷新");
    }
  }

  private async ensureTabData(): Promise<void> {
    // Changing the detail selection must not cancel an account refresh.
    const version = ++this.detailVersion;
    const isZone = this.activeTab === "zone";
    const resourceId = isZone ? this.selectedZoneId : this.selectedSiteId;
    const cached = isZone ? this.zoneTraffic : this.webTraffic;
    this.detailError = "";
    this.loadingDetail = false;
    if (this.loading || !resourceId || cached || (!isZone && this.activeTab !== "web")) {
      this.render();
      return;
    }
    try {
      if (!this.demo) {
        this.loadingDetail = true;
        this.render();
      }
      const traffic = this.demo
        ? demoTraffic(this.period, isZone ? "zone" : "web", resourceId)
        : await fetchAnalytics(
            this.plugin.api,
            this.selectedAccountId,
            this.period,
            isZone ? resourceId : "",
            isZone ? "" : resourceId,
          );
      if (version !== this.detailVersion) return;
      if (isZone) this.zoneTraffic = traffic;
      else this.webTraffic = traffic;
    } catch (error) {
      if (version === this.detailVersion) {
        this.detailError = error instanceof Error ? error.message : "加载详情失败";
      }
    } finally {
      if (version === this.detailVersion) {
        this.loadingDetail = false;
        this.render();
      }
    }
  }

  private currentError(): string {
    if (this.errorMsg) return this.errorMsg;
    if (this.activeTab === "account") return this.trafficError;
    if (this.activeTab === "web" && this.sitesUnavailable)
      return "无法读取网站列表，请检查 Account Analytics 读取权限。";
    return this.detailError;
  }

  render(): void {
    const container = this.containerEl.children[1] as HTMLElement;
    const previousScroll = container.querySelector(".cfm-scroll-body");
    if (this.renderedTab && previousScroll) this.scrollOffsets[this.renderedTab] = previousScroll.scrollTop;
    const focused = container.ownerDocument.activeElement as HTMLElement | null;
    const focusKey = focused && container.contains(focused) ? focused.dataset.focus : undefined;
    const caret = focusKey === "filter" ? (focused as HTMLInputElement).selectionStart : null;
    const hadFocus = focused && container.contains(focused);
    this.renderedTab = this.activeTab;
    container.empty();
    container.addClass("cfm-root");
    const chrome = container.createDiv({ cls: "cfm-chrome" });
    const header = chrome.createDiv({ cls: "cfm-inner" });
    const connected = this.demo || this.plugin.api.hasToken();
    this.renderHeader(header, connected);
    if (connected) this.renderTabs(header);
    if (this.loading || this.loadingDetail) chrome.createDiv({ cls: "cfm-loading-bar" });

    const body = container.createDiv({ cls: "cfm-scroll-body" });
    const inner = body.createDiv({ cls: "cfm-inner" });
    if (connected) this.renderDashboard(inner);
    else this.renderOnboarding(inner);
    body.scrollTop = this.scrollOffsets[this.activeTab] ?? 0;
    if (hadFocus) {
      const target = focusKey ? container.querySelector<HTMLElement>(`[data-focus="${focusKey}"]`) : null;
      (target && !target.matches(":disabled") ? target : container).focus({ preventScroll: true });
      if (caret !== null && target) (target as HTMLInputElement).setSelectionRange(caret, caret);
    }
  }

  private renderDashboard(inner: HTMLElement): void {
    const heading = inner.createDiv({ cls: "cfm-page-heading" });
    const titles: Record<TabId, string> = {
      account: "流量概览",
      zone: "域名分析",
      web: "网站分析",
      usage: "用量与费用",
    };
    const title = heading.createDiv({ cls: "cfm-page-title" });
    title.createSpan({ text: titles[this.activeTab], attr: { role: "heading", "aria-level": "2" } });
    if (this.activeTab !== "usage") {
      const traffic =
        this.activeTab === "zone"
          ? this.zoneTraffic
          : this.activeTab === "web"
            ? this.webTraffic
            : this.accountTraffic;
      if (traffic?.times.length) {
        const formatLocal = (timestamp: number) => {
          const date = new Date(timestamp);
          return (
            `${date.getMonth() + 1}月${date.getDate()}日` +
            (this.period === 1 ? " " + formatTimeLocal(timestamp).slice(0, 5) : "")
          );
        };
        const range = title.createSpan({
          cls: "cfm-range",
          attr: { title: "本地时间，统计至上一个完整小时或自然日" },
        });
        icon(range, "calendar");
        range.createSpan({
          text: formatLocal(traffic.times[0]) + " – " + formatLocal(traffic.to - (this.period === 1 ? 0 : 1)),
        });
      }
      segmented<Period>(
        heading,
        "统计范围",
        [
          [1, "24h"],
          [7, "7d"],
          [30, "30d"],
        ],
        this.period,
        (period) => {
          this.period = period;
          this.accountTraffic = this.zoneTraffic = this.webTraffic = undefined;
          this.trafficError = "";
          void this.refreshAll(
            false,
            !!this.directory && !this.errorMsg && this.plugin.settings.workersPlan === this.usageData?.plan,
          );
        },
      );
    }
    const error = this.currentError();
    if (error) {
      const alert = inner.createDiv({ cls: "cfm-alert", attr: { role: "alert" } });
      icon(alert, "alert-triangle");
      alert.createSpan({ text: error });
      action(alert, "refresh-cw", "重试", () => void this.refreshAll(), "重试");
      if (!this.directory) return;
    }
    if (this.loading && (!this.directory || (this.activeTab === "account" && !this.accountTraffic))) {
      this.renderSkeleton(inner);
      return;
    }
    if (this.activeTab === "account" && this.accountTraffic) this.renderAccountTab(inner, this.accountTraffic);
    if (this.activeTab === "zone") this.renderZoneTab(inner);
    if (this.activeTab === "web" && !this.sitesUnavailable) this.renderWebTab(inner);
    if (this.activeTab === "usage") this.renderUsageTab(inner);
    this.renderFooter(inner);
  }

  private renderSkeleton(parent: HTMLElement): void {
    const grid = parent.createDiv({
      cls: "cfm-kpi-grid",
      attr: { role: "status", "aria-label": "正在加载监控数据" },
    });
    for (let index = 0; index < 3; index++) grid.createDiv({ cls: "cfm-skeleton" });
    parent.createDiv({ cls: "cfm-skeleton cfm-skeleton-chart" });
  }

  private openSettings(): void {
    const manager = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    manager?.open();
    manager?.openTabById(this.plugin.manifest.id);
  }

  private renderHeader(parent: HTMLElement, connected: boolean): void {
    const row = parent.createDiv({ cls: "cfm-header" });
    const identity = row.createDiv({ cls: "cfm-identity" });
    brand(identity);
    const title = identity.createDiv({ cls: "cfm-title" });
    title.createSpan({ text: "Cloudflare" });
    title.createSpan({ text: " Monitor" });
    if (this.accounts.length > 1) {
      this.resourceSelect(identity, "选择账号", this.accounts, this.selectedAccountId, (accountId) => {
        this.clearAccountData();
        this.selectedAccountId = accountId;
        this.plugin.settings.selectedAccountId = accountId;
        void this.plugin.saveSettings(false);
        void this.refreshAll();
      });
    } else if (this.accounts.length) {
      const name = this.accounts[0].name;
      identity.createSpan({ cls: "cfm-account", text: name, attr: { title: name } });
    }

    const controls = row.createDiv({ cls: "cfm-actions" });
    if (this.demo) {
      const exit = controls.createEl("button", { cls: "cfm-demo-exit", text: "退出演示" });
      exit.addEventListener("click", () => this.resetConnection());
    } else if (connected) {
      const busy = this.loading || this.loadingDetail;
      const status = controls.createSpan({ cls: "cfm-status", attr: { role: "status" } });
      if (this.currentError()) status.addClass("is-error");
      else if (busy) status.addClass("is-loading");
      status.setText(
        busy ? "更新中" : this.currentError() ? "更新异常" : formatTimeLocal(this.lastUpdatedAt) + " 更新",
      );
      const snapshot = action(
        controls,
        "file-plus",
        "将账号快照写入笔记",
        () => void this.exportCurrentSnapshot(),
        "导出快照",
      );
      snapshot.addClass("cfm-snapshot");
      snapshot.disabled = this.loading || !this.directory;
      const refresh = action(controls, "refresh-cw", "刷新数据 (R)", () => void this.refreshAll(true));
      if (busy) refresh.addClass("is-spinning");
      refresh.disabled = busy;
    }
    action(controls, "settings", "插件设置", () => this.openSettings());
  }

  private resourceSelect(
    parent: HTMLElement,
    label: string,
    resources: Resource[],
    selected: string,
    onChange: (value: string) => void,
  ) {
    const select = parent.createEl("select", {
      cls: "cfm-select dropdown",
      attr: { "aria-label": label, "data-focus": label },
    });
    for (const resource of resources) select.createEl("option", { value: resource.id, text: resource.name });
    select.value = selected;
    select.addEventListener("change", () => onChange(select.value));
  }

  private renderTabs(parent: HTMLElement): void {
    const nav = parent.createEl("nav", { cls: "cfm-tabs", attr: { "aria-label": "监控页面" } });
    const items: [TabId, string, string, number?][] = [
      ["account", "总览", "layout-dashboard"],
      ["zone", "域名", "globe", this.directory?.zones.length],
      ["web", "网站", "bar-chart-2", this.webSites.length],
      ["usage", "用量与费用", "credit-card"],
    ];
    items.forEach(([id, label, symbol, count], index) => {
      const button = nav.createEl("button", {
        attr: {
          "aria-current": this.activeTab === id ? "page" : "false",
          "data-focus": id,
          title: label + " (" + (index + 1) + ")",
        },
      });
      icon(button, symbol);
      button.createSpan({ text: label });
      if (count) button.createSpan({ cls: "cfm-count", text: String(count) });
      button.addEventListener("click", () => void this.switchTab(id));
    });
  }

  private renderOnboarding(parent: HTMLElement): void {
    const welcome = parent.createDiv({ cls: "cfm-welcome cfm-section" });
    const art = welcome.createDiv({ cls: "cfm-illustration" });
    brand(art);
    sparkline(art, demoTraffic(1, "account").hits?.points);
    welcome.createEl("h2", { text: "在笔记里掌握站点动态" });
    welcome.createEl("p", {
      text: "查看流量趋势、排查异常请求，跟踪云服务用量。随时把账号快照保存到今天的笔记。",
    });
    const buttons = welcome.createDiv({ cls: "cfm-welcome-actions" });
    action(buttons, "key", "配置 API Token", () => this.openSettings(), "连接 Cloudflare").addClass("cfm-primary");
    action(buttons, "play", "使用本地示例数据预览", () => this.preview(), "体验演示");
    const note = welcome.createDiv({ cls: "cfm-privacy" });
    icon(note, "shield-check");
    note.createSpan({ text: "使用只读 API Token，直连 Cloudflare" });
  }

  private renderAccountTab(parent: HTMLElement, data: TrafficData): void {
    const layout = this.renderTraffic(parent, data);
    const section = layout.createDiv({ cls: "cfm-section cfm-domain-ranking" });
    const head = sectionHeader(section, "域名排行", "globe");
    segmented<"requests" | "errors">(
      head,
      "排行指标",
      [
        ["requests", "请求数"],
        ["errors", "5xx"],
      ],
      this.accountRankMode,
      (mode) => {
        this.accountRankMode = mode;
        this.render();
      },
    );
    const rows = this.accountRankMode === "requests" ? data.ranks : data.other;
    if ((rows?.length ?? 0) <= 5) layout.addClass("cfm-short-list");
    if (this.accountRankMode === "errors") section.addClass("cfm-error-ranking");
    const search = section.createDiv({ cls: "cfm-search" });
    icon(search, "search");
    const input = search.createEl("input", {
      type: "search",
      value: this.domainFilter,
      placeholder: "筛选排行中的域名",
      attr: { "aria-label": "筛选排行中的域名", "data-focus": "filter" },
    });
    const list = section.createDiv({ cls: "cfm-rank-container" });
    const updateResults = () => {
      list.empty();
      this.domainFilter = input.value;
      const query = this.domainFilter.trim().toLowerCase();
      const filtered = rows?.filter((row) =>
        this.resolveZoneName(String(row.label)).toLowerCase().includes(query),
      );
      const empty = !rows
        ? "未能读取排行数据"
        : query
          ? "没有匹配的域名"
          : this.accountRankMode === "errors"
            ? "当前时段没有 5xx 错误"
            : "当前时段暂无请求";
      this.renderRankList(
        list,
        filtered,
        (id) => this.resolveZoneName(id),
        (id) => {
          this.selectedZoneId = id;
          this.zoneTraffic = undefined;
          this.cameFromAccount = true;
          this.scrollOffsets.zone = 0;
          void this.switchTab("zone");
        },
        empty,
      );
    };
    input.addEventListener("input", updateResults);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) list.querySelector("button")?.click();
    });
    updateResults();
  }

  private renderMetric(
    parent: HTMLElement,
    symbol: string,
    color: string,
    label: string,
    value: string,
    detail: string,
    exact?: string,
    points?: number[],
    comparison?: ReturnType<typeof formatDelta>,
  ) {
    const card = parent.createDiv({ cls: "cfm-section cfm-metric is-" + color });
    const heading = card.createDiv({ cls: "cfm-metric-label" });
    icon(heading, symbol);
    heading.createSpan({ text: label });
    const metricValue = card.createDiv({ cls: "cfm-metric-value", text: value });
    if (exact) metricValue.title = exact;
    const description = card.createDiv({ cls: "cfm-metric-detail" });
    if (comparison) {
      const badge = description.createSpan({ cls: "cfm-delta is-" + comparison.dir });
      if (comparison.dir !== "flat") icon(badge, comparison.dir === "up" ? "trending-up" : "trending-down");
      badge.createSpan({ text: comparison.text });
    }
    description.createSpan({ text: detail });
    sparkline(card, points);
    return card;
  }

  private renderTraffic(parent: HTMLElement, data: TrafficData): HTMLElement {
    const grid = parent.createDiv({ cls: "cfm-kpi-grid" });
    const requests = data.hits?.total;
    const delta = this.period === 30 ? null : formatDelta(requests, data.previous);
    this.renderMetric(
      grid,
      "mouse-pointer-2",
      "orange",
      "边缘请求数",
      formatNumber(requests),
      delta ? "较上期" : requests === undefined ? "暂无请求数据" : "本期请求",
      requests?.toLocaleString(),
      data.hits?.points,
      delta,
    );
    this.renderMetric(
      grid,
      "arrow-down-up",
      "blue",
      "传输流量",
      formatBytes(data.transfer?.total),
      "已缓存 " + formatBytes(data.cachedBytes),
      data.transfer ? data.transfer.total.toLocaleString() + " B" : undefined,
      data.transfer?.points,
    );
    const cache = this.renderMetric(
      grid,
      "layers",
      "teal",
      "缓存命中率",
      formatPercent(data.cacheHits, data.cacheTotal),
      data.cacheHits === undefined ? "暂无缓存数据" : formatNumber(data.cacheHits) + " 次命中",
      data.cacheTotal ? data.cacheHits?.toLocaleString() + " / " + data.cacheTotal.toLocaleString() : undefined,
    );
    if (data.cacheTotal && data.cacheHits !== undefined) {
      const ring = cache.createDiv({ cls: "cfm-ring" });
      ring.style.setProperty("--percent", (data.cacheHits / data.cacheTotal) * 100 + "%");
      icon(ring, "zap");
    }

    const layout = parent.createDiv({ cls: "cfm-analytics" });
    const column = layout.createDiv({ cls: "cfm-bento-col" });
    const metric = this.chartMetric;
    const clientErrors = data.clientErrors?.points;
    const errorPoints = clientErrors && data.errors?.points.map((value, index) => value + clientErrors[index]);
    trendChart(column, {
      title: "流量趋势",
      label: metric === "transfer" ? "传输流量" : metric === "errors" ? "错误" : "请求",
      color: metric === "transfer" ? "blue" : metric === "errors" ? "red" : "orange",
      points:
        metric === "transfer" ? data.transfer?.points : metric === "errors" ? errorPoints : data.hits?.points,
      times: data.times,
      period: data.period,
      short: metric === "transfer" ? formatBytes : formatNumber,
      exact: (value) =>
        metric === "transfer"
          ? formatBytes(value)
          : Math.round(value).toLocaleString() + (metric === "errors" ? " 次错误 (4xx + 5xx)" : " 次请求"),
      controls: (head) =>
        segmented<ChartMetric>(
          head,
          "趋势指标",
          [
            ["requests", "请求"],
            ["transfer", "流量"],
            ["errors", "错误"],
          ],
          metric,
          (value) => {
            this.chartMetric = value;
            this.render();
          },
        ),
    });
    const summary = column.createDiv({ cls: "cfm-section cfm-security" });
    const entries = [
      ["shield-check", "teal", "WAF 拦截", data.wafBlocked, "拦截及质询"],
      ["alert-circle", "amber", "4xx 错误率", data.clientErrors?.total, "客户端错误"],
      ["server", "red", "5xx 错误率", data.errors?.total, "服务端错误"],
    ] as const;
    for (const [symbol, color, label, count, explanation] of entries) {
      const item = summary.createDiv({
        cls: "is-" + color,
        attr: { title: explanation + " · " + (count?.toLocaleString() ?? "—") },
      });
      const heading = item.createDiv({ cls: "cfm-metric-label" });
      icon(heading, symbol);
      heading.createSpan({ text: label });
      item.createEl("strong", {
        text: symbol === "shield-check" ? formatNumber(count) : formatPercent(count, requests),
      });
      item.createSpan({ text: symbol === "shield-check" ? explanation : formatNumber(count) + " 次" });
    }
    return layout;
  }

  private renderZoneTab(parent: HTMLElement): void {
    const zones = this.directory?.zones ?? [];
    const selector = parent.createDiv({ cls: "cfm-sub-bar" });
    if (this.cameFromAccount)
      action(selector, "arrow-left", "返回总览", () => void this.switchTab("account"), "总览");
    if (!zones.length && !this.selectedZoneId) {
      selector.createDiv({
        cls: "cfm-hint",
        text: this.directory?.zonesUnavailable
          ? "请为 Token 添加 Zone → Read 权限，以便读取域名列表。"
          : "当前账号下暂无域名。",
      });
      return;
    }
    const options = zones.some((zone) => zone.id === this.selectedZoneId)
      ? zones
      : [{ id: this.selectedZoneId, name: this.selectedZoneId }, ...zones];
    this.resourceSelect(selector, "选择域名", options, this.selectedZoneId, (zoneId) => {
      this.selectedZoneId = zoneId;
      this.zoneTraffic = undefined;
      void this.ensureTabData();
    });
    const data = this.zoneTraffic;
    if (!data) {
      if (this.loading || this.loadingDetail) this.renderSkeleton(parent);
      return;
    }
    const layout = this.renderTraffic(parent, data);
    if ((data.other?.length ?? 0) <= 5) layout.addClass("cfm-short-list");
    const statusSection = layout.createDiv({ cls: "cfm-section cfm-response" });
    sectionHeader(statusSection, "HTTP 状态码分布", "pie-chart");
    if (data?.other && data.other.length > 0) {
      this.renderStatusStackedBar(statusSection, data.other);
    }
    this.renderRankList(
      statusSection,
      data?.other,
      (code) => `HTTP ${code}`,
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
    const hosts = parent.createDiv({ cls: "cfm-section cfm-hosts" });
    sectionHeader(hosts, "热门主机名", "globe");
    this.renderRankList(hosts, data.ranks, (host) => host || "(空)", undefined, "暂无主机名数据");
  }

  private renderStatusStackedBar(parent: HTMLElement, rows: Row[]): void {
    const groups = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 };
    let total = 0;
    for (const entry of rows) {
      const code = Number(entry.label);
      const count = counter(entry.hits) ?? 0;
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
      const value = groups[key];
      if (value <= 0) continue;
      const percentage = (value / total) * 100;
      const segment = bar.createDiv({
        cls: `cfm-stacked-seg ${cls}`,
        attr: { title: `${key}: ${value.toLocaleString()} (${percentage.toFixed(1)}%)` },
      });
      segment.style.width = `${Math.max(1.5, percentage).toFixed(2)}%`;

      const legendItem = legend.createSpan({ cls: "cfm-legend-item" });
      legendItem.createSpan({ cls: `cfm-legend-dot ${cls}` });
      legendItem.createSpan({ text: `${key} ${formatPercent(value, total)}` });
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

    this.resourceSelect(selectorRow, "选择网站", this.webSites, this.selectedSiteId, (siteId) => {
      this.selectedSiteId = siteId;
      this.webTraffic = undefined;
      void this.ensureTabData();
    });
    const data = this.webTraffic;
    if (!data) {
      if (this.loading || this.loadingDetail) this.renderSkeleton(parent);
      return;
    }
    const grid = parent.createDiv({ cls: "cfm-kpi-grid cfm-kpi-grid-2" });
    const visits = data.primary?.total;
    const delta = this.period === 30 ? null : formatDelta(visits, data.previous);
    this.renderMetric(
      grid,
      "users",
      "orange",
      "访问量 (Visits)",
      formatNumber(visits),
      delta ? "较上期" : "次访问",
      visits?.toLocaleString(),
      data.primary?.points,
      delta,
    );
    this.renderMetric(
      grid,
      "eye",
      "blue",
      "页面浏览量 (PV)",
      formatNumber(data.hits?.total),
      visits && data.hits ? `每次访问 ${(data.hits.total / visits).toFixed(1)} 页` : "浏览次数",
      data.hits?.total.toLocaleString(),
      data.hits?.points,
    );

    const visitsSelected = this.webMetric === "visits";
    trendChart(parent, {
      title: "访问趋势",
      label: visitsSelected ? "访问量" : "浏览量",
      color: visitsSelected ? "orange" : "blue",
      points: visitsSelected ? data.primary?.points : data.hits?.points,
      times: data.times,
      period: data.period,
      short: formatNumber,
      exact: (value) => Math.round(value).toLocaleString() + (visitsSelected ? " 次访问" : " 次浏览"),
      controls: (head) =>
        segmented<"visits" | "views">(
          head,
          "网站指标",
          [
            ["visits", "访问量"],
            ["views", "浏览量"],
          ],
          this.webMetric,
          (value) => {
            this.webMetric = value;
            this.render();
          },
        ),
    });

    const vitalsSection = parent.createDiv({ cls: "cfm-section" });
    const vitalsHeader = sectionHeader(vitalsSection, "Core Web Vitals (p75)", "gauge");
    vitalsHeader.createSpan({ cls: "cfm-badge", text: "第 75 百分位" });

    const vitalsGrid = vitalsSection.createDiv({ cls: "cfm-vitals-grid" });
    const lcpRaw = counter(data?.vitals?.lcp);
    const inpRaw = counter(data?.vitals?.inp);
    const clsRaw = counter(data?.vitals?.cls);
    const lcp = formatLcp(lcpRaw);
    const inp = formatInp(inpRaw);
    const cls = formatCls(clsRaw);

    this.renderVitalCard(
      vitalsGrid,
      "LCP",
      "最大内容绘制",
      lcp.text,
      lcp.level,
      lcpRaw ? Math.min(100, (lcpRaw / 5_000_000) * 100) : 0,
      "≤ 2.5s 优",
    );
    this.renderVitalCard(
      vitalsGrid,
      "INP",
      "交互响应延迟",
      inp.text,
      inp.level,
      inpRaw ? Math.min(100, (inpRaw / 600_000) * 100) : 0,
      "≤ 200ms 优",
    );
    this.renderVitalCard(
      vitalsGrid,
      "CLS",
      "累积布局偏移",
      cls.text,
      cls.level,
      clsRaw !== undefined ? Math.min(100, (clsRaw / 0.35) * 100) : 0,
      "≤ 0.1 优",
    );

    const bento = parent.createDiv({ cls: "cfm-bento-grid" });
    const pageSection = bento.createDiv({ cls: "cfm-section" });
    sectionHeader(pageSection, "热门页面", "file-text");
    this.renderRankList(pageSection, data?.ranks, (label) => label || "/", undefined, "暂无页面数据");

    const refSection = bento.createDiv({ cls: "cfm-section" });
    sectionHeader(refSection, "热门来源", "link");
    this.renderRankList(refSection, data?.other, (label) => label || "直接访问", undefined, "暂无来源数据");
  }

  private renderUsageTab(parent: HTMLElement): void {
    const bento = parent.createDiv({ cls: "cfm-bento-grid" });
    const leftCol = bento.createDiv({ cls: "cfm-bento-col" });
    const rightCol = bento.createDiv({ cls: "cfm-bento-col" });

    const billSection = leftCol.createDiv({ cls: "cfm-section cfm-bill-card" });
    const billHead = sectionHeader(billSection, "本期按量费用 (USD)", "credit-card");
    if (this.selectedAccountId && !this.demo) {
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
        heroRow.createSpan({ cls: "cfm-pill-good", text: "暂无按量费用" });
      }
      billSection.createDiv({
        cls: "cfm-bill-period",
        text: `UTC 统计周期：${formatDateUtc(bill.bill.from)} – ${formatDateUtc(bill.bill.through)}（不含固定月费与税费）`,
      });
      if (bill.bill.products.length > 0) {
        const list = billSection.createDiv({ cls: "cfm-rank-list" });
        for (const product of bill.bill.products) {
          const row = list.createDiv({ cls: "cfm-rank-row cfm-rank-simple" });
          const content = row.createDiv({ cls: "cfm-rank-content" });
          content.createSpan({ cls: "cfm-rank-label", text: product.name, attr: { title: product.name } });
          content.createSpan({
            cls: "cfm-rank-val",
            text: product.consumed ? `${product.consumed} · ${product.amount}` : product.amount,
          });
        }
      }
    } else if (bill?.status === "denied") {
      billSection.createDiv({
        cls: "cfm-hint",
        text:
          "请为 API Token 添加 Account → Billing → Read 权限以查看账单。" +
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

    if (bill?.status === "ok" && bill.bill.allowances.length > 0) {
      const storageSection = leftCol.createDiv({ cls: "cfm-section" });
      const storageHeader = sectionHeader(storageSection, "存储与数据库免费额度", "database");
      storageHeader.createSpan({ cls: "cfm-badge", text: "R2 / D1 / KV" });

      for (const allowance of bill.bill.allowances) {
        this.renderQuotaItem(
          storageSection,
          allowance.label,
          allowance.usedText,
          allowance.used,
          allowance.limit,
          allowance.limitText,
        );
      }
    }

    const plan = this.demo ? this.demoPlan : this.plugin.settings.workersPlan;
    const usage = this.usageData?.plan === plan ? this.usageData : undefined;
    const limits = ALLOWANCES[plan];

    const usageSection = rightCol.createDiv({ cls: "cfm-section" });
    const usageHeader = sectionHeader(usageSection, "Workers & Durable Objects", "cpu");

    segmented<Plan>(
      usageHeader,
      "Workers 套餐",
      [
        ["unknown", "今日"],
        ["free", "Free"],
        ["paid", "Paid"],
      ],
      plan,
      (value) => {
        if (this.demo) {
          this.demoPlan = value;
          this.usageData = demoUsage(value);
          this.render();
          return;
        }
        this.plugin.settings.workersPlan = value;
        void this.plugin.saveSettings(false);
        void this.plugin.refreshAllViews();
      },
    );
    usageSection.createDiv({
      cls: "cfm-bill-period",
      text: (plan === "paid" ? "本账期" : "今日") + " · UTC · 套餐仅用于估算额度",
    });

    this.renderQuotaItem(
      usageSection,
      "Workers 请求数",
      formatNumber(usage?.workerRequests),
      usage?.workerRequests,
      limits.workerRequests,
      limits.workerRequests ? formatNumber(limits.workerRequests) : undefined,
    );
    this.renderQuotaItem(
      usageSection,
      "Workers CPU 耗时",
      formatCpuMs(usage?.cpuMs),
      usage?.cpuMs,
      limits.cpuMs,
      limits.cpuMs ? formatCpuMs(limits.cpuMs) : undefined,
    );
    this.renderQuotaItem(
      usageSection,
      "Durable Objects 调用",
      formatNumber(usage?.objectRequests),
      usage?.objectRequests,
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

    if (usage?.topWorkers && usage.topWorkers.length > 0) {
      const workerRanking = rightCol.createDiv({ cls: "cfm-section" });
      workerRanking.createDiv({ cls: "cfm-section-title", text: "Workers 请求排行" });
      this.renderRankList(
        workerRanking,
        usage.topWorkers,
        (label) => label || "(未命名)",
        undefined,
        "暂无 Workers 调用",
        "requests",
      );
    }

    if (usage?.topObjects && usage.topObjects.length > 0) {
      const objectRanking = rightCol.createDiv({ cls: "cfm-section" });
      objectRanking.createDiv({ cls: "cfm-section-title", text: "Durable Objects 调用排行" });
      this.renderRankList(
        objectRanking,
        usage.topObjects,
        (id) => this.resolveNamespaceName(id),
        undefined,
        "暂无 DO 调用",
        "requests",
      );
    }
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
      const percentage = Math.min(100, rawPct);
      const pctLabel = rawPct > 0 && rawPct < 0.1 ? "<0.1%" : `${rawPct.toFixed(rawPct >= 10 ? 0 : 1)}%`;
      const pctBadge = rightWrap.createSpan({ cls: "cfm-quota-pct", text: pctLabel });
      if (rawPct >= 100) pctBadge.addClass("is-danger");
      else if (rawPct >= 80) pctBadge.addClass("is-warn");

      const track = item.createDiv({ cls: "cfm-progress-track" });
      const fill = track.createDiv({ cls: "cfm-progress-fill" });
      fill.style.width = `${Math.max(used > 0 ? 1.5 : 0, percentage).toFixed(1)}%`;
      if (rawPct >= 100) fill.addClass("is-danger");
      else if (rawPct >= 80) fill.addClass("is-warn");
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
    const statusLabel =
      level === "good" ? "良好" : level === "warn" ? "需优化" : level === "bad" ? "较差" : "暂无样本";
    top.createSpan({ cls: `cfm-vital-status is-${level}`, text: statusLabel });

    card.createDiv({ cls: "cfm-vital-value", text: value });
    card.createDiv({ cls: "cfm-vital-desc", text: `${desc} · ${targetText}` });

    const track = card.createDiv({ cls: "cfm-vital-track" });
    const fill = track.createDiv({ cls: `cfm-vital-fill is-${level}` });
    fill.style.width = `${Math.max(0, barPct).toFixed(1)}%`;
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

    const maximumValue = Math.max(...rows.map((entry) => counter(entry[valueKey]) ?? 0), 1);
    const list = parent.createDiv({ cls: "cfm-rank-list" });

    for (const [index, entry] of rows.entries()) {
      const raw = String(entry.label ?? "");
      const value = counter(entry[valueKey]) ?? 0;
      const percentage = (value / maximumValue) * 100;
      const label = formatLabel(raw);
      const tone = toneFn ? toneFn(raw) : "default";

      const row = onClickItem
        ? list.createEl("button", { cls: "cfm-rank-row", attr: { "data-focus": "rank-" + index } })
        : list.createDiv({ cls: "cfm-rank-row" });
      row.createSpan({ cls: "cfm-position", text: String(index + 1).padStart(2, "0") });

      const content = row.createDiv({ cls: "cfm-rank-content" });
      content.createSpan({
        cls: "cfm-rank-label",
        text: label,
        attr: { title: label },
      });

      const right = content.createDiv({ cls: "cfm-rank-right" });
      right.createSpan({
        cls: "cfm-rank-val",
        text: formatNumber(value),
        attr: { title: value.toLocaleString() },
      });
      if (onClickItem) {
        const chevron = right.createSpan({ cls: "cfm-rank-chev" });
        setIcon(chevron, "chevron-right");
      }

      const track = row.createDiv({ cls: "cfm-rank-track" });
      const fill = track.createDiv({ cls: `cfm-rank-fill is-${tone}` });
      fill.style.width = `${Math.max(value > 0 ? 1.5 : 0, percentage).toFixed(1)}%`;

      if (onClickItem) {
        row.addEventListener("click", () => onClickItem(raw));
      }
    }
  }

  private renderFooter(parent: HTMLElement): void {
    const footer = parent.createDiv({ cls: "cfm-footer" });
    const interval = this.plugin.settings.refreshIntervalMinutes;
    const refresh = interval ? `每 ${interval} 分钟刷新` : "手动刷新";
    const updated = this.lastUpdatedAt ? formatTimeLocal(this.lastUpdatedAt) + " 更新 · " : "";
    footer.createSpan({ text: this.demo ? "本地演示数据" : updated + refresh });
    footer.createSpan({ text: "1–4 切换页面" + (this.demo ? "" : "　R 刷新") });
  }

  private resolveZoneName(zoneId: string): string {
    const found = this.directory?.zones.find((zone) => zone.id === zoneId);
    return found ? found.name : zoneId;
  }

  private resolveNamespaceName(nsId: string): string {
    const found = this.directory?.namespaces?.find((namespace) => namespace.id === nsId);
    if (!found) return nsId;
    return found.name || (found.script && found.class ? `${found.script}/${found.class}` : nsId);
  }
}
