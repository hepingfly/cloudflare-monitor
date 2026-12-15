import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import { CloudflareApi } from "./api";
import type CloudflareMonitorPlugin from "./main";
import type { OpenLocation, Period, Plan, StatusBarMode } from "./types";

export class CloudflareMonitorSettingTab extends PluginSettingTab {
  plugin: CloudflareMonitorPlugin;

  constructor(app: App, plugin: CloudflareMonitorPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Cloudflare Monitor 设置" });

    // API Token
    let tokenVisible = false;
    let tokenInputEl: HTMLInputElement | null = null;

    new Setting(containerEl)
      .setName("Cloudflare 只读 API Token")
      .setDesc("直接粘贴原始 Token（无需 Bearer 前缀，切勿使用 Global API Key）。")
      .addText((text) => {
        tokenInputEl = text.inputEl;
        text.inputEl.type = "password";
        text.inputEl.style.width = "260px";
        text
          .setPlaceholder("粘贴你的 Cloudflare API Token")
          .setValue(this.plugin.settings.apiToken)
          .onChange(async (value) => {
            this.plugin.settings.apiToken = value.trim();
            this.plugin.api.setToken(this.plugin.settings.apiToken);
            await this.plugin.saveSettings();
          });
      })
      .addExtraButton((btn) =>
        btn
          .setIcon("eye")
          .setTooltip("显示/隐藏 Token")
          .onClick(() => {
            tokenVisible = !tokenVisible;
            if (tokenInputEl) {
              tokenInputEl.type = tokenVisible ? "text" : "password";
            }
          }),
      )
      .addButton((btn) =>
        btn
          .setButtonText("测试连接")
          .onClick(async () => {
            const raw = this.plugin.settings.apiToken.trim();
            if (!raw) {
              new Notice("请先输入 Cloudflare API Token");
              return;
            }
            btn.setDisabled(true);
            btn.setButtonText("测试中...");
            try {
              const testApi = new CloudflareApi(raw);
              const accounts = await testApi.listAccounts();
              if (accounts.length > 0) {
                new Notice(`连接成功！检测到 ${accounts.length} 个账号：${accounts.map((a) => a.name).join("、")}`);
                await this.plugin.refreshAllViews();
              } else {
                new Notice("Token 有效，但未检测到可访问账号，请检查 Account Resources 范围。");
              }
            } catch (e) {
              const msg = e instanceof Error ? e.message : "未知错误";
              new Notice(`连接失败：${msg}`);
            } finally {
              btn.setDisabled(false);
              btn.setButtonText("测试连接");
            }
          }),
      );

    // Default open location
    new Setting(containerEl)
      .setName("默认打开位置")
      .setDesc("点击左侧栏云朵图标时，监控面板打开的位置。")
      .addDropdown((dd) =>
        dd
          .addOption("right", "右侧边栏（常驻）")
          .addOption("tab", "主编辑区标签页")
          .setValue(this.plugin.settings.defaultOpenLocation)
          .onChange(async (val) => {
            this.plugin.settings.defaultOpenLocation = val as OpenLocation;
            await this.plugin.saveSettings();
          }),
      );

    // Default period
    new Setting(containerEl)
      .setName("默认时间范围")
      .setDesc("打开面板时默认展示的统计区间。")
      .addDropdown((dd) =>
        dd
          .addOption("1", "过去 24 小时")
          .addOption("7", "过去 7 天")
          .addOption("30", "过去 30 天")
          .setValue(String(this.plugin.settings.defaultPeriod))
          .onChange(async (val) => {
            this.plugin.settings.defaultPeriod = Number(val) as Period;
            await this.plugin.saveSettings();
          }),
      );

    // Auto refresh interval
    new Setting(containerEl)
      .setName("自动刷新频率")
      .setDesc("后台定时拉取最新 Cloudflare 指标并更新面板与底部状态栏。")
      .addDropdown((dd) =>
        dd
          .addOption("0", "仅手动刷新")
          .addOption("5", "每 5 分钟")
          .addOption("15", "每 15 分钟")
          .addOption("30", "每 30 分钟")
          .setValue(String(this.plugin.settings.refreshIntervalMinutes))
          .onChange(async (val) => {
            this.plugin.settings.refreshIntervalMinutes = Number(val);
            await this.plugin.saveSettings();
            this.plugin.restartAutoRefresh();
          }),
      );

    // Status bar mode
    new Setting(containerEl)
      .setName("底部状态栏显示")
      .setDesc("在 Obsidian 窗口右下角状态栏快速预览核心数据，点击可直接打开面板。")
      .addDropdown((dd) =>
        dd
          .addOption("auto", "优先显示账单费用，否则显示请求数")
          .addOption("requests", "始终显示总请求数")
          .addOption("billing", "始终显示账单费用")
          .addOption("hidden", "隐藏状态栏项")
          .setValue(this.plugin.settings.statusBarMode)
          .onChange(async (val) => {
            this.plugin.settings.statusBarMode = val as StatusBarMode;
            await this.plugin.saveSettings();
            this.plugin.refreshStatusBarAppearance();
          }),
      );

    // Snapshot export path
    new Setting(containerEl)
      .setName("日报快照保存路径")
      .setDesc("点击面板右上角「导出快照」按钮时写入的笔记路径，支持 {{date}} 占位符（例如：日志/Cloudflare-{{date}}.md）。")
      .addText((text) => {
        text.inputEl.style.width = "260px";
        text
          .setPlaceholder("Cloudflare 监控日报.md")
          .setValue(this.plugin.settings.snapshotPath)
          .onChange(async (val) => {
            this.plugin.settings.snapshotPath = val.trim() || "Cloudflare 监控日报.md";
            await this.plugin.saveSettings(false);
          });
      });

    containerEl.createEl("h3", { text: "Workers 套餐与额度参考" });

    new Setting(containerEl)
      .setName("Workers 套餐类型")
      .setDesc("仅用于面板内进度条展示，不会改动你的 Cloudflare 订阅。")
      .addDropdown((dd) =>
        dd
          .addOption("unknown", "仅显示今日用量（无进度条）")
          .addOption("free", "Free（每日 10 万次请求 / 100 部署）")
          .addOption("paid", "Paid · Standard（每月 1000 万次请求 / 3000 万 ms CPU）")
          .setValue(this.plugin.settings.workersPlan)
          .onChange(async (val) => {
            this.plugin.settings.workersPlan = val as Plan;
            await this.plugin.saveSettings();
            await this.plugin.refreshAllViews();
          }),
      );

    new Setting(containerEl)
      .setName("每月结算日 (UTC)")
      .setDesc("仅 Paid · Standard 模式生效，填写你的 Cloudflare 账单周期起始日（1–28）。")
      .addText((text) =>
        text
          .setPlaceholder("1")
          .setValue(String(this.plugin.settings.billingDayOfMonth))
          .onChange(async (val) => {
            const num = Math.max(1, Math.min(28, Number.parseInt(val, 10) || 1));
            this.plugin.settings.billingDayOfMonth = num;
            await this.plugin.saveSettings();
          }),
      );

    containerEl.createEl("h3", { text: "推荐的只读 API Token 权限" });
    const guide = containerEl.createDiv({ cls: "cfm-settings-guide" });
    guide.createEl("p", {
      text: "前往 Cloudflare Dashboard → Profile → API Tokens → Create Custom Token，勾选以下只读权限：",
    });
    const ul = guide.createEl("ul");
    ul.createEl("li", { text: "Account → Account Settings → Read（必填：获取账号列表）" });
    ul.createEl("li", { text: "Account → Account Analytics → Read（必填：查询流量、缓存、WAF、网站分析、Workers/DO）" });
    ul.createEl("li", { text: "Account → Billing → Read（可选：显示当前账期 USD 费用与 R2/D1/KV 额度）" });
    ul.createEl("li", { text: "Account → Workers → Metadata Read-only（可选：统计部署数与 DO 名称）" });
    ul.createEl("li", { text: "Zone → Zone → Read（可选：显示域名名称并支持单域名切换）" });
  }
}
