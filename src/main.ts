import { Notice, Plugin, WorkspaceLeaf } from "obsidian";
import { CloudflareApi } from "./api";
import { brand } from "./components";
import { formatNumber } from "./format";
import { CloudflareMonitorSettingTab } from "./settings";
import { type CloudflareMonitorSettings, DEFAULT_SETTINGS, type OpenLocation, type Period } from "./types";
import { CloudflareMonitorView, VIEW_TYPE_CLOUDFLARE_MONITOR } from "./view";

export default class CloudflareMonitorPlugin extends Plugin {
  settings: CloudflareMonitorSettings = { ...DEFAULT_SETTINGS };
  api: CloudflareApi = new CloudflareApi("");
  private statusBarEl: HTMLElement | null = null;
  private refreshTimerId: number | null = null;
  private lastSummary: { requests?: number; billing?: string; period: Period } = { period: 1 };

  async onload(): Promise<void> {
    await this.loadSettings();
    this.api.setToken(this.settings.apiToken);

    this.registerView(VIEW_TYPE_CLOUDFLARE_MONITOR, (leaf) => new CloudflareMonitorView(leaf, this));

    this.addRibbonIcon("cloud", "打开 Cloudflare 监控面板", () => {
      void this.activateView(this.settings.defaultOpenLocation);
    });

    this.addCommand({
      id: "open-cloudflare-monitor-sidebar",
      name: "打开 Cloudflare 监控面板（右侧边栏）",
      callback: () => {
        void this.activateView("right");
      },
    });

    this.addCommand({
      id: "open-cloudflare-monitor-tab",
      name: "打开 Cloudflare 监控面板（新标签页）",
      callback: () => {
        void this.activateView("tab");
      },
    });

    this.addCommand({
      id: "refresh-cloudflare-monitor",
      name: "立即刷新 Cloudflare 监控数据",
      callback: () => {
        void this.refreshAllViews(true);
      },
    });

    this.addCommand({
      id: "export-cloudflare-snapshot",
      name: "导出 Cloudflare 监控快照到笔记",
      callback: () => {
        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CLOUDFLARE_MONITOR);
        const view = leaves[0]?.view;
        if (view instanceof CloudflareMonitorView) {
          void view.exportCurrentSnapshot();
        } else {
          new Notice("请先打开 Cloudflare 监控面板加载数据后再导出快照。");
        }
      },
    });

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("cfm-status-bar-item");
    this.statusBarEl.addEventListener("click", () => {
      void this.activateView(this.settings.defaultOpenLocation);
    });
    this.refreshStatusBarAppearance();

    this.addSettingTab(new CloudflareMonitorSettingTab(this.app, this));
    this.restartAutoRefresh();
  }

  onunload(): void {
    this.clearAutoRefresh();
  }

  async loadSettings(): Promise<void> {
    const saved = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
  }

  async saveSettings(updateStatusBar = true): Promise<void> {
    await this.saveData(this.settings);
    if (updateStatusBar) {
      this.refreshStatusBarAppearance();
    }
  }

  async changeToken(apiToken: string): Promise<void> {
    const nextSettings = { ...this.settings, apiToken, selectedAccountId: "" };
    await this.saveData(nextSettings);
    this.settings = nextSettings;
    this.api = new CloudflareApi(apiToken);
    this.updateStatusBarFromData({ period: this.settings.defaultPeriod });
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CLOUDFLARE_MONITOR)) {
      if (leaf.view instanceof CloudflareMonitorView) leaf.view.resetConnection();
    }
  }

  async activateView(location: OpenLocation = "right"): Promise<void> {
    try {
      const { workspace } = this.app;
      const existingLeaves = workspace.getLeavesOfType(VIEW_TYPE_CLOUDFLARE_MONITOR);
      let targetLeaf: WorkspaceLeaf | null = null;

      if (location === "tab") {
        targetLeaf = existingLeaves.find((l) => l.getRoot() === workspace.rootSplit) ?? null;

        if (!targetLeaf) {
          targetLeaf = workspace.getLeaf("tab");
          await targetLeaf.setViewState({
            type: VIEW_TYPE_CLOUDFLARE_MONITOR,
            active: true,
          });
        }

        workspace.setActiveLeaf(targetLeaf, { focus: true });
        await workspace.revealLeaf(targetLeaf);
      } else {
        targetLeaf = existingLeaves.find((l) => l.getRoot() === workspace.rightSplit) ?? null;

        if (!targetLeaf) {
          targetLeaf = workspace.getRightLeaf(false) ?? workspace.getRightLeaf(true);
          if (targetLeaf) {
            await targetLeaf.setViewState({
              type: VIEW_TYPE_CLOUDFLARE_MONITOR,
              active: true,
            });
          }
        }

        if (targetLeaf) {
          if (workspace.rightSplit?.collapsed) {
            workspace.rightSplit.expand();
          }
          await workspace.revealLeaf(targetLeaf);
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      new Notice(`打开 Cloudflare 监控面板失败：${msg}`);
    }
  }

  async refreshAllViews(showNotice = false): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CLOUDFLARE_MONITOR);
    for (const leaf of leaves) {
      if (leaf.view instanceof CloudflareMonitorView) {
        await leaf.view.refreshAll(showNotice);
      }
    }
  }

  updateStatusBarFromData(summary: { requests?: number; billing?: string; period: Period }): void {
    this.lastSummary = summary;
    this.refreshStatusBarAppearance();
  }

  refreshStatusBarAppearance(): void {
    if (!this.statusBarEl) return;
    const mode = this.settings.statusBarMode;
    if (mode === "hidden") {
      this.statusBarEl.style.display = "none";
      return;
    }
    this.statusBarEl.style.display = "";

    const { period, requests, billing } = this.lastSummary;
    const periodLabel = period === 1 ? "24h" : `${period}d`;
    this.statusBarEl.empty();
    brand(this.statusBarEl);
    const showBill = mode === "billing" || (mode === "auto" && billing);
    const text = !this.api.hasToken()
      ? "未连接"
      : showBill
        ? (billing ?? "—")
        : requests === undefined
          ? "Cloudflare"
          : `${periodLabel} · ${formatNumber(requests)}`;
    this.statusBarEl.createSpan({ text });
    this.statusBarEl.setAttr(
      "aria-label",
      !this.api.hasToken() ? "连接 Cloudflare" : showBill ? "Cloudflare 本账期按量费用" : "Cloudflare 边缘请求数",
    );
  }

  restartAutoRefresh(): void {
    this.clearAutoRefresh();
    const mins = this.settings.refreshIntervalMinutes;
    if (mins > 0) {
      this.refreshTimerId = window.setInterval(() => {
        void this.refreshAllViews(false);
      }, mins * 60_000);
      this.registerInterval(this.refreshTimerId);
    }
  }

  private clearAutoRefresh(): void {
    if (this.refreshTimerId !== null) {
      window.clearInterval(this.refreshTimerId);
      this.refreshTimerId = null;
    }
  }
}
