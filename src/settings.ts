import { App, PluginSettingTab, Setting } from "obsidian";
import { brand } from "./components";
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

    containerEl.addClass("cfm-settings");
    const title = containerEl.createDiv({ cls: "cfm-settings-title" });
    brand(title);
    title.createEl("h2", { text: "Cloudflare Monitor" });
    const connection = containerEl.createDiv({ cls: "cfm-connection" });
    const heading = connection.createDiv({ cls: "cfm-connection-title" });
    heading.createEl("strong", { text: "账号连接" });
    heading.createEl("a", {
      text: "创建 API Token ↗",
      href: "https://dash.cloudflare.com/profile/api-tokens",
      attr: { target: "_blank", rel: "noopener noreferrer" },
    });
    const setting = new Setting(connection)
      .setName("只读 API Token")
      .setDesc("Token 保存在当前仓库的插件配置中。请勿使用 Global API Key。");
    const feedback = connection.createDiv({ cls: "cfm-feedback", attr: { role: "status" } });
    const showMessage = (message: string, state = "") => {
      feedback.textContent = message;
      feedback.dataset.state = state;
    };
    const guide = connection.createEl("details", { cls: "cfm-settings-guide" });
    guide.createEl("summary", { text: "需要哪些读取权限？" });
    const permissions = [
      ["必填", "Account Settings", "获取账号列表"],
      ["必填", "Account Analytics", "查看流量、网站及 Workers 分析"],
      ["可选", "Billing", "查看账单及存储额度"],
      ["可选", "Workers Metadata", "获取部署数量和 Durable Objects 名称"],
      ["可选", "Zone", "查看域名并切换详情"],
      ["可选", "Zone Analytics", "查看域名缓存统计"],
    ];
    for (const [requirement, permission, description] of permissions) {
      const row = guide.createDiv();
      row.createSpan({ text: requirement });
      row.createEl("strong", { text: permission });
      row.createSpan({ text: description });
    }
    guide.createEl("p", {
      text: "在 Cloudflare 中选择 Read 或 Metadata Read-only，资源范围选中要监控的账号和域名。",
    });

    let tokenInput: HTMLInputElement;
    setting.addText((text) => {
      tokenInput = text.inputEl;
      tokenInput.type = "password";
      tokenInput.autocomplete = "off";
      tokenInput.spellcheck = false;
      tokenInput.setAttribute("aria-label", "Cloudflare 只读 API Token");
      text.setPlaceholder("粘贴只读 API Token").setValue(this.plugin.settings.apiToken);
    });
    setting.addExtraButton((button) =>
      button
        .setIcon("eye")
        .setTooltip("显示或隐藏 Token")
        .onClick(() => {
          const reveal = tokenInput.type === "password";
          tokenInput.type = reveal ? "text" : "password";
          button.setIcon(reveal ? "eye-off" : "eye");
        }),
    );
    setting.addButton((button) => {
      const updateAction = () => {
        const token = tokenInput.value.trim();
        const changed = token !== this.plugin.settings.apiToken;
        button.setDisabled(!token && !changed);
        button.setButtonText(!token && changed ? "确认清除" : changed ? "测试并保存" : "测试连接");
        if (!changed) showMessage(token ? "已保存 Token，可测试账号访问权限。" : "连接后可直接在面板中查看数据。");
        else showMessage(token ? "通过连接测试后才会保存。" : "清除后将断开此仓库的 Cloudflare 连接。");
      };
      updateAction();
      tokenInput.addEventListener("input", updateAction);
      tokenInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && tokenInput.value.trim()) button.buttonEl.click();
      });
      button.setCta().onClick(async () => {
        const token = tokenInput.value.trim();
        button.setDisabled(true).setButtonText(token ? "测试中…" : "清除中…");
        tokenInput.disabled = true;
        try {
          const accounts = token ? await new CloudflareApi(token).listAccounts() : [];
          if (token && !accounts.length) {
            showMessage("没有可访问的账号，请检查 Account Resources 范围。", "error");
            return;
          }
          if (token !== this.plugin.settings.apiToken) await this.plugin.changeToken(token);
          else void this.plugin.refreshAllViews();
          updateAction();
          showMessage(
            token ? `已连接 · ${accounts.map((account) => account.name).join("、")}` : "已断开连接",
            "ok",
          );
        } catch (error) {
          showMessage(error instanceof Error ? error.message : "连接失败，请检查 Token 后重试。", "error");
        } finally {
          tokenInput.disabled = false;
          button.setDisabled(!token && !this.plugin.settings.apiToken);
          button.setButtonText(
            token === this.plugin.settings.apiToken ? "测试连接" : token ? "测试并保存" : "确认清除",
          );
        }
      });
    });

    containerEl.createEl("h3", { text: "面板与刷新" });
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
          .addOption("auto", "自动 · 账单优先")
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

    containerEl.createEl("h3", { text: "快照与用量" });
    new Setting(containerEl)
      .setName("日报快照保存路径")
      .setDesc(
        "点击面板右上角「导出快照」按钮时写入的笔记路径，支持 {{date}} 占位符（例如：日志/Cloudflare-{{date}}.md）。",
      )
      .addText((text) => {
        text.inputEl.addClass("cfm-path");
        text
          .setPlaceholder("Cloudflare 监控日报.md")
          .setValue(this.plugin.settings.snapshotPath)
          .onChange(async (val) => {
            this.plugin.settings.snapshotPath = val.trim() || "Cloudflare 监控日报.md";
            await this.plugin.saveSettings(false);
          });
      });

    new Setting(containerEl)
      .setName("Workers 套餐类型")
      .setDesc("仅用于面板内进度条展示，不会改动你的 Cloudflare 订阅。")
      .addDropdown((dd) =>
        dd
          .addOption("unknown", "仅显示今日用量")
          .addOption("free", "Free · 每日额度")
          .addOption("paid", "Paid · Standard 月度额度")
          .setValue(this.plugin.settings.workersPlan)
          .onChange(async (val) => {
            this.plugin.settings.workersPlan = val as Plan;
            await this.plugin.saveSettings();
            await this.plugin.refreshAllViews();
          }),
      );

    new Setting(containerEl)
      .setName("每月结算日 (UTC)")
      .setDesc("用于计算账单及 Paid 套餐的统计周期，范围为 1–28。")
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
  }
}
