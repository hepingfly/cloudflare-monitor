# Cloudflare Monitor for Obsidian

在 Obsidian 内部实时监控 Cloudflare 账号与域名流量、Web Analytics、Workers / Durable Objects 用量及官方账单费用的原生插件（参考 [miantiao-me/cloudflare.bar](https://github.com/miantiao-me/cloudflare.bar) 的接口与展示设计）。

## 功能一览

- **总览（Account）**：24h / 7d / 30d 边缘请求数（含环比）、总流量、4xx/5xx 错误率、趋势柱状图、Top 域名排行（支持按流量或 5xx 错误切换，点击域名直达详情）。
- **域名（Zone）**：按域名查看请求数、流量、4xx/5xx、趋势图、热门主机名（Hostnames）和 HTTP 状态码分布。
- **网站（Web Analytics）**：自动识别过去 7 天有数据的站点，查看 Visits、PV、趋势图、Core Web Vitals（p75 LCP / INP / CLS 健康色标识）、热门页面与来源（Referrers）。
- **用量与费用（Usage & Cost）**：读取 Cloudflare 官方 Billable Usage 当前账期 USD 费用与分产品明细，展示 Workers 请求数、CPU 耗时、Durable Objects 调用数、部署数，并支持 Free / Paid Standard 套餐额度进度条。
- **原生体验**：支持在右侧边栏常驻或主编辑区新标签页打开、底部状态栏快捷显示、自动定时刷新、原生适配 Obsidian 明暗主题。

## 安装到 Obsidian（开箱即用）

本目录已经预编译好了 `main.js`、`manifest.json` 和 `styles.css`，无需重新打包：

1. 将整个 `cloudflare-monitor` 文件夹复制（或软链接）到你的 Obsidian 仓库插件目录下：
   ```bash
   # 方式 A：直接复制
   cp -R cloudflare-monitor "<你的Obsidian仓库路径>/.obsidian/plugins/cloudflare-monitor"

   # 方式 B：创建软链接（方便后续直接修改代码并生效）
   ln -s "$(pwd)" "<你的Obsidian仓库路径>/.obsidian/plugins/cloudflare-monitor"
   ```
2. 打开 Obsidian → **设置（Settings）→ 第三方插件（Community plugins）**，点击刷新按钮后启用 **Cloudflare Monitor**。
3. 进入 **Cloudflare Monitor** 设置页，填入你的 Cloudflare 只读 API Token，点击**测试连接**。
4. 点击 Obsidian 左侧功能栏的**云朵图标**（或命令面板搜索 `Cloudflare`）即可打开监控面板。

## 创建 Cloudflare 只读 API Token

前往 [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens) → **Create Token** → **Create Custom Token**，配置以下只读权限：

| 范围 | 权限 | 是否必填 | 用途 |
| :--- | :--- | :--- | :--- |
| Account | Account Settings → Read | 必填 | 获取可访问的账号列表 |
| Account | Account Analytics → Read | 必填 | 查询账号/域名流量、Web Analytics、Workers 与 DO 用量 |
| Account | Billing → Read | 可选 | 显示当前账期官方 USD 用量费用与产品明细 |
| Account | Workers → Metadata Read-only | 可选 | 统计 Workers 部署数与 Durable Objects 名称 |
| Zone | Zone → Read | 可选 | 显示域名名称并支持单域名切换 |

- **Account Resources**：选择要监控的账号（或 All accounts）。
- **Zone Resources**：选择对应账号下的 All zones（或 All zones）。
- 无需任何写入权限，数据直连 Cloudflare 官方 API，不经过任何第三方服务器。

## 二次开发与重新构建

如果你想修改源码并重新编译 `main.js`：

```bash
npm install
npm run build
```
