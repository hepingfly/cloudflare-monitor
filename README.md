# Cloudflare Monitor for Obsidian

在 Obsidian 内部实时监控 Cloudflare 账号与域名流量、缓存与安全、Web Analytics、Workers / Durable Objects / R2 / D1 / KV 用量及官方账单费用的原生插件（参考 [miantiao-me/cloudflare.bar](https://github.com/miantiao-me/cloudflare.bar) 的接口与设计规范）。

## 先体验，再连接

还没有 Token 时，打开面板，点击 **体验演示** 即可浏览四个页面。演示仅使用本地示例数据，不会访问 Cloudflare、写入快照或更改套餐设置。点击 **退出演示** 可回到连接页。

连接账号后，流量统计按本地时间展示最近 24 个完整小时或 7 / 30 个完整自然日。用量与费用按 UTC 当日或账期单独统计。切换域名后，点击 **总览** 可返回原来的筛选结果。

## 功能一览

- **总览（Account）**：24h / 7d / 30d 边缘请求数（含环比）、总流量、缓存命中率、WAF 安全拦截、4xx/5xx 错误率；多指标交互趋势图（支持切换请求 / 流量 / 错误，悬停、触摸或按方向键查看各时段数据）；Top 域名排行（支持按请求数 / 5xx 切换，筛选前十名后按 Enter 或点击直达详情）。
- **域名（Zone）**：按域名查看请求、流量、缓存命中率、WAF 拦截、趋势图、热门主机名（Hostnames），以及 2xx/3xx/4xx/5xx 彩色堆叠条与状态码分布。
- **网站（Web Analytics）**：自动识别过去 7 天有数据的站点，展示 Visits、PV、访问量 / 浏览量趋势、Core Web Vitals 仪表卡（p75 LCP / INP / CLS）、热门页面与来源（Referrers）。
- **用量与费用（Usage & Cost）**：读取 Cloudflare 官方 Billable Usage 当前账期 USD 费用与产品明细；展示 **R2 / D1 / KV 免费额度进度条**，以及 Workers 请求数、CPU 耗时、Durable Objects 调用与部署数（面板内可直接切换 今日 / Free / Paid 套餐）。
- **Obsidian 原生体验**：一键导出 **Markdown 监控日报快照**（支持 `{{date}}` 路径占位符）；自适应右侧边栏与宽屏标签页布局、底部状态栏预览、定时自动刷新、明暗主题自适应；面板聚焦时支持快捷键 `1`–`4` 切页签、`R` 刷新。

## 安装到 Obsidian（开箱即用）

本目录已预编译 `main.js`、`manifest.json` 和 `styles.css`，无需重新打包：

1. 将 `cloudflare-monitor` 文件夹复制或软链接到 Obsidian 仓库插件目录：
   ```bash
   # 方式 A：直接复制
   cp -R cloudflare-monitor "<你的Obsidian仓库路径>/.obsidian/plugins/cloudflare-monitor"

   # 方式 B：创建软链接（方便后续直接修改生效）
   ln -s "$(pwd)" "<你的Obsidian仓库路径>/.obsidian/plugins/cloudflare-monitor"
   ```
2. 打开 Obsidian → **设置 → 第三方插件**，刷新列表后启用 **Cloudflare Monitor**。
3. 进入插件设置页填入 Cloudflare 只读 API Token，点击**测试并保存**，再点击左侧栏**云朵图标**（或命令面板搜索 `Cloudflare`）打开面板。

更新现有安装时，只需替换插件目录中的 `main.js`、`manifest.json` 和 `styles.css`，保留存放设置的 `data.json`，然后重新启用插件。更换 Token 时，插件会先验证账号访问权限，失败后保留原配置。要断开连接，清空输入框并点击 **确认清除**。

## 创建 Cloudflare 只读 API Token

前往 Cloudflare 后台 **User settings → API credentials → [API tokens](https://dash.cloudflare.com/profile/api-tokens)**（请勿使用 Global API Key），点击 **Create Token → Start from scratch** 配置以下只读权限：

| 策略范围 | 权限 | 是否必填 | 用途 |
| :--- | :--- | :--- | :--- |
| Account | Account Settings → Read | 必填 | 获取可访问的账号列表 |
| Account | Account Analytics → Read | 必填 | 查询流量、WAF、Web Analytics、Workers 与 DO 用量 |
| Account | Billing → Read | 可选 | 显示当前账期 USD 费用与 R2 / D1 / KV 免费额度 |
| Account | Workers → Metadata Read-only | 可选 | 统计 Workers 部署数与 Durable Objects 名称 |
| Zone | Zone → Read | 可选 | 显示域名名称并支持单域名切换 |
| Zone | Analytics → Read | 可选 | 显示缓存命中率与已缓存流量（Free 域名必需） |

- **Account Resources**：选择要监控的账号（或 `All accounts`）。
- **Zone Resources**：选择 `All zones`（或指定账号下的全部域名）。
- 全程仅需只读权限，数据直连 Cloudflare 官方 API，不经过任何第三方服务器。

## 二次开发与构建

```bash
npm install
npm run build
```
