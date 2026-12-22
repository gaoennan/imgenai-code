<!-- 仓库首页。GitHub 优先显示 .github/README.md，根目录的 README.md 保持上游原样，合并上游更新时不冲突。 -->
<p align="center">
  <img src="imgenai/hero.svg" alt="imgenai Code：登录账户，Codex、Claude 与 Antigravity 一键接入。" width="100%">
</p>

<p align="center">
  <strong>Codex、Claude 与 Antigravity（Gemini 4）的桌面客户端，macOS 和 Windows 通用。</strong><br>
  不用复制密钥，也不用改配置文件和环境变量。登录后点一下就能用，额度、充值和用量都在客户端里。
</p>

<p align="center">
  <a href="https://api.imgenai.net/download/mac"><img src="imgenai/dl-mac.svg" alt="下载 macOS 版（国内直连）" width="260"></a>
  &nbsp;
  <a href="https://api.imgenai.net/download/win"><img src="imgenai/dl-win.svg" alt="下载 Windows 版（国内直连）" width="260"></a>
</p>

<p align="center">
  <a href="https://github.com/gaoennan/imgenai-code/releases/latest"><img src="https://img.shields.io/github/v/release/gaoennan/imgenai-code?display_name=release&label=%E6%9C%80%E6%96%B0%E7%89%88&style=flat-square&color=8b7cf6" alt="最新版本"></a>
  <a href="https://github.com/gaoennan/imgenai-code/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-8b7cf6?style=flat-square" alt="许可证 AGPL-3.0"></a>
  <img src="https://img.shields.io/badge/based%20on-Codex%2B%2B-838da8?style=flat-square" alt="基于 Codex++">
</p>

<p align="center">
  <a href="https://api.imgenai.net/download/win-zip">Windows 免安装版</a> &nbsp; · &nbsp;
  <a href="https://github.com/gaoennan/imgenai-code/releases">GitHub Releases</a> &nbsp; · &nbsp;
  <a href="#三步上手">三步上手</a> &nbsp; · &nbsp;
  <a href="#常见问题">常见问题</a> &nbsp; · &nbsp;
  <a href="https://imgenai.net">imgenai 官网</a> &nbsp; · &nbsp;
  <a href="README_EN.md">English</a>
</p>

imgenai Code 是 [imgenai](https://imgenai.net) 的桌面客户端，在开源项目 [Codex++](https://github.com/BigPizzaV3/CodexPlusPlus) 的基础上修改而来，源码全部公开。登录 imgenai 账户后，客户端自动取得专用密钥，Codex、Claude Code、Claude 桌面版和 Antigravity 都能一键接入。

## 三步上手

**1. 下载安装**：点上面的按钮，从国内下载站直接下载最新版。macOS 安装包已通过 Apple 公证，打开 .dmg 把 imgenai Code 拖进「应用程序」，双击即可。Windows 首次运行如果提示「Windows 已保护你的电脑」，点「更多信息」再点「仍要运行」。

**2. 登录账户**：打开客户端会弹出「上手指引」，一步步带着做，要点的按钮会直接圈出来。用 imgenai.net 的手机号和密码登录，还没有账号的话先到 [官网](https://imgenai.net) 注册。新用户可以在账户页开通免费试用，也可以扫码订阅。

**3. 一键接入**：在上手指引里点「一键接入」，再点「启动 Codex」。要用 Claude 的话，到侧栏「Claude Code」，点「用 imgenai 打开 Claude Code」，或者点「接入并打开」使用桌面版。要用 Gemini 的话，到侧栏「聚合网关 → Antigravity 接入」选启动方式后点启动，开通条件见下方说明。

## 能做什么

### Codex

| 功能 | 说明 |
| --- | --- |
| **登录即用** | 手机号登录后，客户端自动创建「桌面客户端」专用密钥并写进供应商池。可以同时登录多个账号，在账户页一键切换 |
| **额度与充值** | 查看订阅档位、今日已用和剩余额度；订阅和加油包扫码支付，重置卡和免费试用也在这里 |
| **用量对得上** | 「用量」页按 imgenai 的价格计费，和官网扣费一致，同时显示缓存命中率 |
| **Fast、Max 与 Ultra** | imgenai 的模型都支持 Codex 的 Fast，出字约快一倍，按普通价的 2.5 倍计费。推理强度里补上 Max 和 Ultra 两档 |
| **兼容新版 Codex** | 适配 Codex 26.1201 及以后的版本，续聊不再报「Codex 界面还没准备好」。以前用其他供应商建的对话照常打开 |
| **网络更省心** | 本机代理软件没开时，发往 imgenai 的请求自动改走直连；上游不支持 WebSocket 时自动改走 HTTP，首轮不再卡十几秒 |
| **站内信与公告** | 重要通知在客户端里弹出，可以顺手扫码绑定微信 |

### Claude Code 与 Claude 桌面版

| 功能 | 说明 |
| --- | --- |
| **Claude Code** | 没装过的可以在页面里一键安装，需要先装 Node.js。接入后在任何终端输入 `claude` 都走 imgenai，不开客户端也能用，关掉开关就恢复成原来的设置 |
| **Claude 桌面版** | 点「接入并打开」自动配好线路，不用登录 Anthropic 账号，随时可以恢复原设置 |
| **离线安装包** | 页面里提供 Claude 桌面版的官方离线安装包，约 2.5 GB，国内直连下载，对话要用的组件都在里面。装过普通版的先卸载再装 |
| **额度与渠道** | 查看今日剩余的 Claude 额度，切换渠道 |
| **开通条件** | 需要 1.4.5 及以上版本，并开通 Claude 专享档或 Claude 旗舰档，在客户端的「imgenai 账户」页或 imgenai.net 都可以开通 |

### Antigravity（Gemini 4）

| 功能 | 说明 |
| --- | --- |
| **三种启动方式** | Antigravity 桌面版、VS Code 里的 Google Antigravity 插件、终端命令 `agy`，都按 Google 官方企业网关模式启动，不用登录 Google 账号 |
| **独立窗口** | 勾选「独立窗口启动」后，用单独的配置目录打开，和你原来的 VS Code、Antigravity 并存，不影响已登录的 Google 账号，VS Code 里装过的插件照常可用 |
| **PDF 与图片** | 走原生 Gemini 协议，PDF、截图等附件可以直接拖进对话，多轮对话有缓存 |
| **开通条件** | Gemini 密钥目前面向专业档和白名单用户，在 imgenai.net「中转 API → Gemini 专区」一键创建，回到客户端点刷新即可启动。桌面版需要 Antigravity 2.15.0 及以上 |

继承自 Codex++ 的部分：50 多个 Agent 共用一份供应商池的本地网关、Codex 与 Claude Code 的会话管理、Codex 界面增强与多开、微信连接、Computer Use 共享等，介绍见 [Codex++ 项目主页](https://github.com/BigPizzaV3/CodexPlusPlus)。

## 常见问题

<details>
  <summary><strong>Windows 上 Codex 每跑一条命令都要我点授权，怎么办？</strong></summary>

弹窗里写着「受限环境无法启动」时，是 Codex 自带的 Windows 沙盒在这台电脑上没能启动，Codex 只好每条命令都申请到沙盒外执行。

最省事的办法是在 Codex 输入框下方的权限选项里改成「完全访问」。之后 Codex 改文件、跑命令都不再询问，适合在自己的项目目录里用。想保留沙盒的话，用管理员身份直接打开一次 Codex，在设置里把沙盒改成需要管理员授权的模式并完成初始化，之后再从 imgenai Code 启动。

</details>

<details>
  <summary><strong>Codex 报 502 怎么办？</strong></summary>

先看报错里写的是什么。

- **「目标计算机积极拒绝」或「tunnel error」**：电脑上开着系统代理，但代理软件当时没在运行。1.0.15 起客户端会自动改走直连，更新即可。旧版本可以在侧栏「供应商池」点 imgenai，把「代理」改成「不使用代理（直连）」。
- **「502 Bad Gateway: Unknown error」**：Codex 把发往本机网关（127.0.0.1）的请求也交给了代理软件。Windows 版客户端启动时会自动把 `localhost,127.0.0.1,::1` 加进当前用户的环境变量 `NO_PROXY`，完全退出并重新打开一次 Codex 即可，代理照常开着。

</details>

<details>
  <summary><strong>Antigravity 点了启动没反应，或者看不到 Gemini 模型？</strong></summary>

按顺序检查三件事。账户页登录的账号要已经创建 Gemini 密钥，创建后在 Antigravity 接入页点刷新。Antigravity 桌面版需要 2.15.0 及以上。Antigravity 或 VS Code 已经开着时，新的网关设置不会生效，请先完全退出它们，或者勾选「独立窗口启动」。

</details>

<details>
  <summary><strong>Claude 桌面版提示组件下载失败？</strong></summary>

说明装的是普通版，它第一次对话时要到官网下载组件。卸载后换成「Claude Code」页里的离线安装包，再点「接入并打开」即可。

</details>

<details>
  <summary><strong>想换回官方 ChatGPT 订阅怎么办？</strong></summary>

在「Codex → 连接与供应商」顶部把「连接方式」切到「直连」，选官方登录后从客户端重启 Codex。之后想再用 imgenai，切回「经网关」即可。

</details>

<details>
  <summary><strong>不开 imgenai Code，Codex 还能用吗？</strong></summary>

能。客户端默认开机启动并常驻托盘，关掉窗口也在后台运行。完全退出客户端时，Codex 会自动改为直连 imgenai，下次打开客户端再切回网关。客户端关着的这段时间只能用 imgenai 的模型，用量页等网关功能要等客户端打开后才有。

</details>

<details>
  <summary><strong>账号和密钥存在哪里？</strong></summary>

客户端只保存网站返回的登录令牌，不保存密码。令牌和中转密钥都只存在本机，界面里只显示打码后的样子。登录了多个账号时，供应商池里的 imgenai 用的是当前账号的密钥，切换账号会跟着换。退出最后一个账号后，imgenai 会从供应商池移除。

</details>

<details>
  <summary><strong>怎么更新？</strong></summary>

客户端会检查新版本并在侧栏提示，点「安装」即可。检查和下载先走国内下载站 api.imgenai.net，连不上时改走本仓库 Releases。也可以随时点本页顶部的下载按钮，下载新版覆盖安装，配置与会话会保留。

</details>

## 反馈

订阅、扣费、账户相关的问题请到 [imgenai 官网](https://imgenai.net) 联系客服。客户端的问题可以在本仓库提 [Issue](https://github.com/gaoennan/imgenai-code/issues)，附上系统、imgenai Code 版本和复现步骤，贴日志前请隐去密钥、令牌和手机号。

## 开源与许可

imgenai Code 基于 [Codex++](https://github.com/BigPizzaV3/CodexPlusPlus) 修改，按 [GNU AGPL v3.0](https://github.com/gaoennan/imgenai-code/blob/main/LICENSE) 公开全部源码，第三方组件的许可见 [THIRD_PARTY_NOTICES.md](https://github.com/gaoennan/imgenai-code/blob/main/THIRD_PARTY_NOTICES.md)。和上游的差别集中在 [scripts/imgenai](https://github.com/gaoennan/imgenai-code/tree/main/scripts/imgenai) 与 `assets/extensions/imgenai-account`。感谢 Codex++ 的作者与贡献者。

本项目与 OpenAI、Anthropic、Google 无关，不授予 OpenAI、ChatGPT、Codex、Anthropic、Claude、Google、Gemini、Antigravity 等商标的任何权利。
