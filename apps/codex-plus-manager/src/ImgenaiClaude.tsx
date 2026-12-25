/**
 * imgenai：侧栏「Claude Code」专属页面。
 *
 * 和 `ImgenaiAntigravity.tsx` 一样走内置拓展 `imgenai-account` 的 Rust 后台，不新增 Tauri 命令。
 * 入口和 Codex、Antigravity 一样一直显示，没开通时引导到账户页；价格、额度、渠道都以网站返回的为准。
 */
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Copy, Download, ExternalLink, FolderOpen, Loader2, Play, RefreshCw } from "lucide-react";
import { getLanguage } from "./i18n";
import { AGENT_ICONS, type Notify } from "./gateway-ui";
import { enhancementPlatformFromUserAgent } from "./enhancement-catalog";
import { requestPlan } from "./imgenai-account-model";
import { IMGENAI_ACCOUNT_KEY } from "./imgenai-guide-model";
import { ImgenaiModelSource, yuanText, type CnWalletStatus, type ModelSource } from "./ImgenaiModelSource";
import "./ImgenaiAntigravity.css";

const L = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);
const TITLE = "Claude Code";
const FOLDER_KEY = "imgenai-claude-folder";
const NODE_URL = "https://nodejs.org/zh-cn/download";
/** Claude 桌面版官方离线安装包，放在 imgenai 下载站，地址固定指向最新版；自带对话要用的组件，国内不用再连官网下载。 */
const DESKTOP_INSTALLER = "https://api.imgenai.net/download/imgenai-code/claude/Claude-";
/** 只列当前系统能装的包。Mac 上浏览器标识看不出芯片，两个都列。 */
const DESKTOP_PACKAGES = enhancementPlatformFromUserAgent(navigator.userAgent) === "windows"
  ? [
      { file: "win-x64-offline.msix", zh: "下载 Windows 版", en: "Download for Windows" },
      { file: "win-arm64-offline.msix", zh: "ARM64 版", en: "ARM64" },
    ]
  : [
      { file: "mac-arm64-offline.dmg", zh: "下载 Apple 芯片版", en: "Download for Apple silicon" },
      { file: "mac-intel-offline.dmg", zh: "Intel 版", en: "Intel" },
    ];

export const claudeConnectSubtitle = () =>
  L(
    "用 imgenai 账号直接使用 Claude Code，不用注册或登录 Anthropic 账号",
    "Use Claude Code with your imgenai account, no Anthropic sign-in needed",
  );

type ClaudeChannel = { key: string; label: string; ratio: number };

type ClaudePlan = {
  canBuy?: boolean;
  /** Claude 额度来自当前档位（如 Claude 旗舰档），名称和代号由网站返回。 */
  bundled?: boolean;
  planKey?: string | null;
  planLabel?: string | null;
  /** 单独开通的专享档还剩几天，等当前档位到期后接着用。 */
  reservedDays?: number | null;
  price?: number | null;
  days?: number | null;
  capUsd?: number | null;
  remainingUsd?: number | null;
  expireAt?: string | null;
  channel?: string;
  channels?: ClaudeChannel[] | null;
};

export type ClaudeStatus = {
  ok?: boolean;
  loggedIn?: boolean;
  /** 现在选的那一边（Claude 或国产模型）能用。 */
  available?: boolean;
  /** Claude 已开通且没到期。 */
  planActive?: boolean;
  source?: ModelSource;
  cn?: CnWalletStatus;
  plan?: ClaudePlan;
  models?: string[];
  baseUrl?: string;
  /** 「一直使用 imgenai 线路」开关。 */
  keepLine?: boolean;
  /** Claude Code 的配置文件里现在是不是 imgenai 线路。 */
  lineActive?: boolean;
  settingsPath?: string;
  /** Claude 桌面版现在用的是不是 imgenai 线路。 */
  desktopConnected?: boolean;
  /** 桌面版自己选的那一边，和上面的 source 互不影响。 */
  desktopSource?: ModelSource;
  cliPath?: string | null;
  installCommand?: string;
  code?: string;
  message?: string;
};

type ActionResult = {
  ok?: boolean;
  keepLine?: boolean;
  lineActive?: boolean;
  desktopConnected?: boolean;
  code?: string;
  message?: string;
};

function callAccount<T>(method: string, params: Record<string, unknown> = {}) {
  return invoke<T>("extension_manager_backend_call", { key: IMGENAI_ACCOUNT_KEY, method, params });
}

function readFolder(): string {
  try {
    return localStorage.getItem(FOLDER_KEY) ?? "";
  } catch {
    return "";
  }
}

/** 装好 Claude Code 后通知侧栏，`detail` 是可执行文件路径。 */
const CLI_FOUND_EVENT = "imgenai-claude-cli-found";
/** 点了安装后每隔几秒看一次装好没有；终端被关掉的话，过了这个时间按钮重新可点。 */
const INSTALL_CHECK_MS = 3000;
const INSTALL_WAIT_MS = 3 * 60 * 1000;

export type ClaudeSidebarRun = {
  /** 当前账号能用 Claude Code：有 Claude 额度，或选了国产模型。 */
  available: boolean;
  busy: boolean;
  canLaunch: boolean;
  hint: string;
  onStart: () => void;
};

/** 侧栏和账户页 Claude Code 行的状态与快捷启动。行本身一直显示，只在切到这些页面或账号变了时刷新，不轮询。 */
export function useClaudeSidebarRun(
  notify: (title: string, message: string, status?: Parameters<Notify>[2]) => void | Promise<void>,
  route: string,
  accountRevision = 0,
): ClaudeSidebarRun {
  const [status, setStatus] = useState<ClaudeStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const result = await callAccount<ClaudeStatus>("claudeStatus");
      // 断网时保留上一次的结果，状态不要一会儿有一会儿没有。
      if (result?.ok) setStatus(result);
    } catch {
      // 同上，保留上一次的结果。
    }
  }, []);

  useEffect(() => {
    if (route === "home" || route === "account" || route === "claudeConnect" || route === "extension") {
      void refresh();
    }
  }, [route, accountRevision, refresh]);

  useEffect(() => {
    const found = (event: Event) => {
      const cliPath = (event as CustomEvent<string>).detail;
      setStatus((current) => (current ? { ...current, cliPath } : current));
    };
    window.addEventListener(CLI_FOUND_EVENT, found);
    return () => window.removeEventListener(CLI_FOUND_EVENT, found);
  }, []);

  const loggedIn = status?.loggedIn === true;
  const available = loggedIn && status?.available === true;
  const canLaunch = available && Boolean(status?.cliPath);

  const hint = !status
    ? TITLE
    : !loggedIn
      ? L("请先登录 imgenai 账号", "Sign in to imgenai first")
      : !available
        ? L("当前账号未开通 Claude，点此查看", "Claude plan not active — open details")
        : !status.cliPath
          ? L("未检测到 Claude Code，点此安装或使用桌面版", "Claude Code not found — open setup")
          : L("启动 Claude Code（imgenai 线路）", "Launch Claude Code (imgenai)");

  const onStart = useCallback(() => {
    if (busy || !canLaunch) return;
    setBusy(true);
    void (async () => {
      try {
        const result = await callAccount<ActionResult>("launchClaude", { cwd: readFolder() });
        void notify(TITLE, result?.message || (result?.ok ? L("已启动", "Launched") : L("启动失败", "Failed to launch")), result?.ok ? "ok" : "failed");
      } catch (error) {
        void notify(TITLE, String((error as Error)?.message || error), "failed");
      } finally {
        setBusy(false);
        void refresh();
      }
    })();
  }, [busy, canLaunch, notify, refresh]);

  return { available, busy, canLaunch, hint, onStart };
}

export function ImgenaiClaudePage({ notify, onOpenAccount }: { notify: Notify; onOpenAccount: () => void }) {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"launch" | "install" | "line" | "channel" | "source" | "desktop" | null>(null);
  const [askChannel, setAskChannel] = useState<ClaudeChannel | null>(null);
  const [askRestart, setAskRestart] = useState<{ source: ModelSource | null } | null>(null);
  const [status, setStatus] = useState<ClaudeStatus | null>(null);
  const [errorText, setErrorText] = useState("");
  const [needNode, setNeedNode] = useState(false);
  const [folder, setFolder] = useState(readFolder);
  const [installing, setInstalling] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await callAccount<ClaudeStatus>("claudeStatus");
      if (result?.ok) {
        setStatus(result);
        setErrorText("");
      } else {
        setErrorText(result?.message || L("读取状态失败", "Failed to load status"));
      }
    } catch (error) {
      setErrorText(String((error as Error)?.message || error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 安装在另一个终端窗口里跑：装好了页面自己更新，不用用户回来点刷新。自己在终端装的，切回窗口时也会认出来。
  const missingCli = status?.loggedIn === true && !status.cliPath;
  useEffect(() => {
    if (!missingCli) return;
    let stopped = false;
    const check = async () => {
      const result = await callAccount<{ cliPath?: string | null }>("claudeCli").catch(() => null);
      const cliPath = result?.cliPath;
      if (stopped || !cliPath) return;
      setInstalling(false);
      setStatus((current) => (current ? { ...current, cliPath } : current));
      window.dispatchEvent(new CustomEvent(CLI_FOUND_EVENT, { detail: cliPath }));
    };
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    const timer = installing ? window.setInterval(() => void check(), INSTALL_CHECK_MS) : undefined;
    const giveUp = installing ? window.setTimeout(() => setInstalling(false), INSTALL_WAIT_MS) : undefined;
    return () => {
      stopped = true;
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
      window.clearTimeout(giveUp);
    };
  }, [missingCli, installing]);

  // 桌面版正开着：换成一句确认，由用户决定要不要现在重启它。`source` 是要换成的那一边，没有就是直接打开。
  const askToRestart = (code: string | undefined, source: ModelSource | null = null) => {
    setAskRestart(code === "DESKTOP_RUNNING" ? { source } : null);
    return code === "DESKTOP_RUNNING";
  };

  const run = async (kind: "launch" | "install" | "line" | "desktop", method: string, params: Record<string, unknown>, done?: string) => {
    if (busy) return;
    setBusy(kind);
    try {
      const result = await callAccount<ActionResult>(method, params);
      setNeedNode(result?.code === "NODE_NOT_INSTALLED");
      if (askToRestart(result?.code)) return;
      if (result?.ok) {
        if (kind === "install") setInstalling(true);
        if (typeof result.desktopConnected === "boolean") {
          setStatus((current) => (current ? { ...current, desktopConnected: result.desktopConnected } : current));
        }
        if (typeof result.keepLine === "boolean") {
          setStatus((current) => (current ? { ...current, keepLine: result.keepLine, lineActive: result.lineActive } : current));
        }
        void notify(TITLE, done ?? result.message ?? L("完成", "Done"), "ok");
      } else {
        void notify(TITLE, result?.message || L("操作失败", "Failed"), "failed");
      }
    } catch (error) {
      void notify(TITLE, String((error as Error)?.message || error), "failed");
    } finally {
      setBusy(null);
    }
  };

  const switchChannel = async (target: ClaudeChannel) => {
    if (busy) return;
    setBusy("channel");
    try {
      const result = await callAccount<ClaudeStatus>("claudeChannel", { channel: target.key });
      if (result?.ok) {
        setStatus(result);
        setAskChannel(null);
        void notify(TITLE, L(`已切到${target.label}，新请求立即生效`, `Switched to ${target.label}`), "ok");
      } else {
        void notify(TITLE, result?.message || L("切换失败", "Failed to switch"), "failed");
      }
    } catch (error) {
      void notify(TITLE, String((error as Error)?.message || error), "failed");
    } finally {
      setBusy(null);
    }
  };

  const chooseSource = async (source: ModelSource, model?: string) => {
    if (busy) return false;
    setBusy("source");
    try {
      const result = await callAccount<ClaudeStatus>("claudeSource", { source, model });
      if (!result?.ok) {
        void notify(TITLE, result?.message || L("切换失败", "Failed to switch"), "failed");
        return false;
      }
      setStatus(result);
      const name = source === "plan" ? "Claude" : result.cn?.models?.find((item) => item.id === result.cn?.model)?.name ?? L("国产模型", "domestic models");
      void notify(TITLE, result.lineActive ? L(`已换成 ${name}，重新打开 Claude Code 后生效`, `Switched to ${name}. Reopen Claude Code to apply`) : L(`已换成 ${name}`, `Switched to ${name}`), "ok");
      return true;
    } catch (error) {
      void notify(TITLE, String((error as Error)?.message || error), "failed");
      return false;
    } finally {
      setBusy(null);
    }
  };

  const chooseDesktopSource = async (source: ModelSource, restart = false) => {
    if (busy) return false;
    setBusy("desktop");
    try {
      const result = await callAccount<ClaudeStatus>("claudeDesktopSource", { source, restart });
      if (askToRestart(result?.code, source)) return false;
      if (!result?.ok) {
        void notify(TITLE, result?.message || L("切换失败", "Failed to switch"), "failed");
        return false;
      }
      setStatus(result);
      const name = source === "plan" ? "Claude" : L("国产模型", "domestic models");
      void notify(TITLE, L(`桌面版已换成 ${name}`, `Desktop app switched to ${name}`), "ok");
      return true;
    } catch (error) {
      void notify(TITLE, String((error as Error)?.message || error), "failed");
      return false;
    } finally {
      setBusy(null);
    }
  };

  const openPlanPage = () => {
    requestPlan((plan.bundled && plan.planKey) || "claude");
    onOpenAccount();
  };

  const pickFolder = async () => {
    try {
      const picked = await openDialog({ directory: true, multiple: false, title: L("选择项目文件夹", "Choose a project folder") });
      if (typeof picked !== "string") return;
      setFolder(picked);
      localStorage.setItem(FOLDER_KEY, picked);
    } catch (error) {
      void notify(TITLE, String((error as Error)?.message || error), "failed");
    }
  };

  const copyInstall = async () => {
    try {
      await navigator.clipboard.writeText(status?.installCommand ?? "");
      void notify(TITLE, L("安装命令已复制", "Install command copied"), "ok");
    } catch (error) {
      void notify(TITLE, String((error as Error)?.message || error), "failed");
    }
  };

  const loggedIn = status?.loggedIn === true;
  const available = loggedIn && status?.available === true;
  const installed = Boolean(status?.cliPath);
  const keepLine = status?.keepLine !== false;
  const lineActive = status?.lineActive === true;
  const desktopLinks = DESKTOP_PACKAGES.map((item) => (
    <button
      className="imgenai-agy-link"
      key={item.file}
      onClick={() => void callAccount("openUrl", { url: DESKTOP_INSTALLER + item.file }).catch(() => {})}
      type="button"
    >
      <span>{L(item.zh, item.en)}</span>
      <ExternalLink size={13} />
    </button>
  ));
  const models = status?.models ?? [];
  const plan = status?.plan ?? {};
  const usingCn = status?.source === "cn";
  const planActive = loggedIn && status?.planActive === true;
  // 桌面版自己选一边，不跟着上面的选择走。
  const desktopCn = status?.desktopSource === "cn";
  const desktopReady = desktopCn ? loggedIn && status?.cn?.ready === true : planActive;
  const desktopConnected = desktopReady && status?.desktopConnected === true;
  const channels = plan.channels ?? [];
  const expireText = plan.expireAt ? new Date(plan.expireAt).toLocaleDateString("zh-CN") : "";
  const planName = (plan.bundled && plan.planLabel) || L("Claude 专享档", "Claude plan");
  const reservedText = plan.bundled && Number(plan.reservedDays) > 0
    ? L(`；Claude 专享档剩余 ${plan.reservedDays} 天，到期后接着用`, `; ${plan.reservedDays} days of the Claude plan saved for later`)
    : "";
  const planOffer = plan.canBuy
    ? L(
        `Claude 专享档 ¥${plan.price} / ${plan.days} 天，每天 $${plan.capUsd} 独立额度。`,
        `Claude plan: ¥${plan.price} / ${plan.days} days, $${plan.capUsd} per day.`,
      )
    : L("当前账号暂未开通 Claude。", "Claude is not enabled for this account.");
  const usd = (value?: number | null) => `$${Number(value ?? 0).toFixed(2)}`;

  const badge = !status
    ? null
    : !loggedIn
      ? { cls: "", text: L("未登录", "Signed out") }
      : !available
        ? { cls: "is-warn", text: L("暂未开通", "Not enabled") }
        : lineActive
          ? { cls: "is-ok", text: L("已走 imgenai 线路", "Using imgenai") }
          : { cls: "is-ok", text: L("已开通", "Enabled") };

  const subtitle = errorText
    ? errorText
    : !status
      ? L("正在检查账号与本机 Claude Code…", "Checking account and local Claude Code…")
      : !loggedIn
        ? L("请先登录 imgenai 账号。", "Sign in to imgenai first.")
        : usingCn
          ? L(`国产模型，按量付费，余额 ${yuanText(status.cn?.balanceRmb)}。`, `Domestic models, pay as you go. Balance ${yuanText(status.cn?.balanceRmb)}.`)
        : !available
          ? plan.canBuy
            ? L(
                `Claude 专享档 ¥${plan.price} / ${plan.days} 天，每天 $${plan.capUsd} 独立额度，可以和现有档位同时用。`,
                `Claude plan: ¥${plan.price} / ${plan.days} days, $${plan.capUsd} per day, separate from your other plan.`,
              )
            : L("当前账号暂未开通 Claude。", "Claude is not enabled for this account.")
          : L(`${planName}，有效期至 ${expireText}`, `${planName}, valid until ${expireText}`) + reservedText;

  const icon = (kind: "launch" | "install", Icon: typeof Play) =>
    busy === kind ? <Loader2 className="spin" size={14} /> : <Icon size={14} />;

  return (
    <div className="imgenai-agy-page">
      <div className="imgenai-agy-card">
        <div className="imgenai-agy-head">
          <div className="imgenai-agy-identity">
            <div aria-hidden="true" className="imgenai-agy-logo">
              <img alt="" height={20} src={AGENT_ICONS.claude} width={20} />
            </div>
            <div className="imgenai-agy-row-main">
              <div className="imgenai-agy-title-row">
                <strong>{TITLE}</strong>
                {badge ? <span className={`imgenai-agy-badge ${badge.cls}`}>{badge.text}</span> : null}
              </div>
              <div className="imgenai-agy-sub">{subtitle}</div>
            </div>
          </div>
          <div className="imgenai-agy-actions">
            {status && !loggedIn ? (
              <button className="imgenai-agy-btn is-primary" onClick={onOpenAccount} type="button">
                {L("去登录 imgenai 账户", "Sign in to imgenai")}
              </button>
            ) : null}
            {status && loggedIn && !usingCn && (plan.canBuy || plan.bundled) ? (
              <button className={available ? "imgenai-agy-btn" : "imgenai-agy-btn is-primary"} onClick={openPlanPage} type="button">
                {available ? L("续费", "Renew") : L("去开通", "Subscribe")}
              </button>
            ) : null}
            {available && installed ? (
              <button
                className="imgenai-agy-btn is-primary"
                disabled={busy !== null}
                onClick={() => void run("launch", "launchClaude", { cwd: folder })}
                type="button"
              >
                {icon("launch", Play)}
                <span>{L("用 imgenai 打开 Claude Code", "Open Claude Code")}</span>
              </button>
            ) : null}
            {available && !installed ? (
              <button
                className="imgenai-agy-btn is-primary"
                disabled={busy !== null || installing}
                onClick={() => void run("install", "installClaude", {})}
                type="button"
              >
                {installing ? <Loader2 className="spin" size={14} /> : icon("install", Download)}
                <span>{installing ? L("正在安装…", "Installing…") : L("安装 Claude Code", "Install Claude Code")}</span>
              </button>
            ) : null}
            <button
              aria-label={L("重新检测", "Refresh")}
              className="imgenai-agy-icon-btn"
              disabled={loading || busy !== null}
              onClick={() => void load()}
              title={L("重新检测", "Refresh")}
              type="button"
            >
              <RefreshCw size={14} />
            </button>
          </div>
        </div>

        {needNode ? (
          <div className="imgenai-agy-warn" role="status">
            {L(
              "安装 Claude Code 需要 Node.js。请先下载安装 Node.js（选 LTS 版，一路下一步），再回来点「安装 Claude Code」。",
              "Installing Claude Code needs Node.js. Install the LTS version first, then come back and click Install.",
            )}{" "}
            <button className="imgenai-agy-link" onClick={() => void callAccount("openUrl", { url: NODE_URL }).catch(() => {})} type="button">
              <span>{L("下载 Node.js", "Download Node.js")}</span>
              <ExternalLink size={13} />
            </button>
          </div>
        ) : null}

        {loggedIn ? (
          <ImgenaiModelSource
            busy={busy !== null}
            cn={status?.cn}
            modelHint={L("打开后默认用它，在 Claude Code 里输入 /model 也能换。", "Used by default. You can also switch with /model in Claude Code.")}
            onChoose={chooseSource}
            onOpenAccount={onOpenAccount}
            onOpenPlan={openPlanPage}
            planName="Claude"
            planOffer={planOffer}
            planReady={planActive}
            source={usingCn ? "cn" : "plan"}
          />
        ) : null}

        {available && !usingCn ? (
          <>
            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("今日 Claude 额度", "Claude quota today")}</div>
                <div className="imgenai-agy-row-detail">
                  {L("和 GPT、Gemini 分开算，北京时间 0 点恢复", "Separate from GPT and Gemini, resets at 00:00 Beijing time")}
                </div>
              </div>
              <div className="imgenai-claude-quota">
                {usd(plan.remainingUsd)}
                <span> / ${plan.capUsd ?? 0}</span>
              </div>
            </div>

            {channels.length > 1 ? (
              <div className="imgenai-agy-row">
                <div className="imgenai-agy-row-main">
                  <div className="imgenai-agy-row-label">{L("渠道", "Channel")}</div>
                  <div className="imgenai-agy-row-detail">
                    {askChannel
                      ? L(
                          `切到${askChannel.label}后，每次请求按 ${askChannel.ratio} 倍扣额度。`,
                          `${askChannel.label} uses quota at ${askChannel.ratio}×.`,
                        )
                      : plan.channel === "pure"
                        ? L("适合难题和长任务，全部型号可用。", "For hard problems and long tasks. All models available.")
                        : L("额度耐用，适合日常使用。", "Quota lasts longer. Good for everyday use.")}
                  </div>
                </div>
                {askChannel ? (
                  <div className="imgenai-agy-actions">
                    <button className="imgenai-agy-btn is-primary" disabled={busy !== null} onClick={() => void switchChannel(askChannel)} type="button">
                      {busy === "channel" ? <Loader2 className="spin" size={14} /> : null}
                      <span>{L("确认切换", "Switch")}</span>
                    </button>
                    <button className="imgenai-agy-btn" disabled={busy !== null} onClick={() => setAskChannel(null)} type="button">
                      {L("取消", "Cancel")}
                    </button>
                  </div>
                ) : (
                  <div aria-label={L("渠道", "Channel")} className="imgenai-claude-channels" role="group">
                    {channels.map((item) => (
                      <button
                        aria-pressed={item.key === plan.channel}
                        disabled={busy !== null}
                        key={item.key}
                        onClick={() => {
                          if (item.key === plan.channel) return;
                          // 扣得更快的渠道先说明再切，切回来不用问。
                          if (item.ratio > 1) setAskChannel(item);
                          else void switchChannel(item);
                        }}
                        type="button"
                      >
                        {item.label}
                        <span>{item.ratio}×</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </>
        ) : null}

        {available ? (
          <>
            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("一直使用 imgenai 线路", "Always use the imgenai line")}</div>
                <div className="imgenai-agy-row-detail">
                  {!keepLine
                    ? L(
                        "已关闭：Claude Code 用的是你原来的设置。",
                        "Off: Claude Code uses your original settings.",
                      )
                    : lineActive
                      ? L(
                          "已生效：在任何终端输入 claude 都走 imgenai，不开本客户端也能用。关掉就恢复成你原来的设置。",
                          "Active: claude uses imgenai in any terminal, even when this app is closed. Turn off to restore your original settings.",
                        )
                      : L(
                          "还没写入：从这里打开一次 Claude Code 就会自动写入，也可以现在点「立即生效」。",
                          "Not written yet: it is saved the first time you open Claude Code from here, or click Apply now.",
                        )}
                </div>
              </div>
              {keepLine && !lineActive ? (
                <button
                  className="imgenai-agy-btn"
                  disabled={busy !== null}
                  onClick={() => void run("line", "claudeKeepLine", { keep: true }, L("线路已保存，新打开的 Claude Code 就走 imgenai", "Saved. New Claude Code sessions use imgenai"))}
                  type="button"
                >
                  {L("立即生效", "Apply now")}
                </button>
              ) : (
                <label className="imgenai-agy-checkbox">
                  <input
                    checked={keepLine}
                    disabled={busy !== null}
                    onChange={(event) =>
                      void run(
                        "line",
                        "claudeKeepLine",
                        { keep: event.target.checked },
                        event.target.checked
                          ? L("线路已保存，新打开的 Claude Code 就走 imgenai", "Saved. New Claude Code sessions use imgenai")
                          : L("已恢复成你原来的设置，重新打开 Claude Code 后生效", "Original settings restored. Reopen Claude Code to apply"),
                      )
                    }
                    type="checkbox"
                  />
                  <span>{keepLine ? L("已开启", "On") : L("已关闭", "Off")}</span>
                </label>
              )}
            </div>

            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("项目文件夹", "Project folder")}</div>
                <div className="imgenai-agy-row-detail imgenai-agy-mono">
                  {folder || L("没有选，会在你的用户目录里打开", "Not set — opens in your home folder")}
                </div>
              </div>
              <button className="imgenai-agy-btn" onClick={() => void pickFolder()} type="button">
                <FolderOpen size={14} />
                <span>{L("选择", "Choose")}</span>
              </button>
            </div>

            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("本机的 Claude Code", "Local Claude Code")}</div>
                <div className="imgenai-agy-row-detail imgenai-agy-mono">
                  {status?.cliPath || L("没有找到。点上面的「安装 Claude Code」，或自己在终端运行下面的命令", "Not found. Click Install above, or run the command below")}
                </div>
                {!installed ? <div className="imgenai-agy-row-detail imgenai-agy-mono">{status?.installCommand}</div> : null}
              </div>
              {installed ? (
                <span className="imgenai-agy-badge is-ok">{L("已安装", "Installed")}</span>
              ) : (
                <button className="imgenai-agy-btn" onClick={() => void copyInstall()} type="button">
                  <Copy size={14} />
                  <span>{L("复制命令", "Copy")}</span>
                </button>
              )}
            </div>
          </>
        ) : null}

        <div className="imgenai-agy-row">
          <div className="imgenai-agy-row-main">
            <div className="imgenai-agy-title-row">
              <div className="imgenai-agy-row-label">{L("Claude 桌面版", "Claude desktop app")}</div>
              {desktopConnected ? <span className="imgenai-agy-badge is-ok">{L("已接入", "Connected")}</span> : null}
            </div>
            <div className="imgenai-agy-row-detail">
              {askRestart
                ? askRestart.source
                  ? L(
                      "桌面版正开着，要关掉重开才能换，没发出去的内容会丢。",
                      "The desktop app is open. It has to restart to switch, and unsent text will be lost.",
                    )
                  : L(
                      "桌面版正开着，要关掉重开才能接入，没发出去的内容会丢。",
                      "The desktop app is open. It has to restart to connect, and unsent text will be lost.",
                    )
                : !desktopReady
                  ? L("官方离线安装包，国内直连下载，约 2.5 GB，下载后双击安装。", "Official offline installer, about 2.5 GB. Double-click it to install.")
                  : desktopConnected
                    ? L(
                        "直接打开桌面版就走 imgenai，不用登录 Anthropic 账号。",
                        "Open the desktop app as usual. It uses imgenai with no Anthropic sign-in.",
                      )
                    : L(
                        "先下载安装，再点「接入并打开」，线路会自动配好，不用登录 Anthropic 账号。",
                        "Install it first, then click Connect and open. No Anthropic sign-in needed.",
                      )}
            </div>
            {desktopReady && !askRestart ? (
              <div className="imgenai-agy-row-detail">
                {desktopConnected
                  ? L(
                      "对话时提示组件下载失败，说明装的是普通版，卸载后换成离线安装包：",
                      "If a chat can't download its components, uninstall the app and use the offline installer:",
                    )
                  : L(
                      "离线安装包约 2.5 GB，自带对话要用的组件。之前装过普通版的，先卸载再装。",
                      "The offline installer is about 2.5 GB and includes every component. Uninstall the standard version first.",
                    )}
                {desktopConnected ? <span style={{ display: "inline-flex", gap: 10, marginLeft: 4 }}>{desktopLinks}</span> : null}
              </div>
            ) : null}
          </div>
          {askRestart ? (
            <div className="imgenai-agy-actions">
              <button
                className="imgenai-agy-btn is-primary"
                disabled={busy !== null}
                onClick={() => void (askRestart.source
                  ? chooseDesktopSource(askRestart.source, true)
                  : run("desktop", "openClaudeDesktop", { restart: true }))}
                type="button"
              >
                {busy === "desktop" ? <Loader2 className="spin" size={14} /> : null}
                <span>{askRestart.source ? L("重启并切换", "Restart and switch") : L("重启并接入", "Restart and connect")}</span>
              </button>
              <button className="imgenai-agy-btn" disabled={busy !== null} onClick={() => setAskRestart(null)} type="button">
                {L("取消", "Cancel")}
              </button>
            </div>
          ) : (
            <div className="imgenai-agy-actions">
              {desktopConnected ? (
                <button
                  className="imgenai-agy-link"
                  disabled={busy !== null}
                  onClick={() => void run("desktop", "restoreClaudeDesktop", {})}
                  type="button"
                >
                  {L("恢复原设置", "Restore original settings")}
                </button>
              ) : (
                desktopLinks
              )}
              {desktopReady ? (
                <button
                  className="imgenai-agy-btn"
                  disabled={busy !== null}
                  onClick={() => void run("desktop", "openClaudeDesktop", {})}
                  type="button"
                >
                  {busy === "desktop" ? <Loader2 className="spin" size={14} /> : <Play size={14} />}
                  <span>{desktopConnected ? L("打开桌面版", "Open desktop app") : L("接入并打开", "Connect and open")}</span>
                </button>
              ) : null}
            </div>
          )}
        </div>

        {loggedIn && status?.cn?.desktop ? (
          <ImgenaiModelSource
            busy={busy !== null}
            cn={status.cn}
            compact
            label={L("桌面版使用的模型", "Desktop app models")}
            modelHint={L("型号在桌面版的模型菜单里换。", "Pick a model in the desktop app's model menu.")}
            onChoose={(source) => chooseDesktopSource(source)}
            onOpenAccount={onOpenAccount}
            onOpenPlan={openPlanPage}
            planName="Claude"
            planOffer={planOffer}
            planReady={planActive}
            source={desktopCn ? "cn" : "plan"}
          />
        ) : null}
      </div>

      {available ? (
        <div className="imgenai-agy-card">
          <div className="imgenai-agy-head" style={{ paddingBottom: 12 }}>
            <div>
              <div className="imgenai-agy-row-label">{L("可用模型", "Available models")}</div>
              <div className="imgenai-agy-sub">
                {L(
                  `在 Claude Code 里输入 /model 切换，也可以直接输入下面的型号名，例如 /model ${models[0] ?? "claude-opus-5-5"}`,
                  `Switch with /model in Claude Code, or type a model name such as /model ${models[0] ?? "claude-opus-5-5"}`,
                )}
              </div>
            </div>
          </div>
          <div className="imgenai-agy-models">
            {models.map((model) => (
              <span className="imgenai-agy-model-chip" key={model}>{model}</span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
