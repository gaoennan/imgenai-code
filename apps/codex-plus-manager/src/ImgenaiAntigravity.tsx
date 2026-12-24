/**
 * imgenai：侧栏「聚合网关 → Antigravity 接入」专属页面。
 *
 * 复用内置拓展 `imgenai-account` 的 Rust 后台方法（`antigravityStatus` / `launchAntigravity` / `openUrl`），
 * 不新增 Tauri 命令、不改上游翻译表，合并上游更新时冲突极小。
 */
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Code2, ExternalLink, Loader2, Play, RefreshCw, Sparkles, Terminal } from "lucide-react";
import { getLanguage } from "./i18n";
import type { Notify } from "./gateway-ui";
import { requestPlan } from "./imgenai-account-model";
import { IMGENAI_ACCOUNT_KEY } from "./imgenai-guide-model";
import { ImgenaiModelSource, yuanText, type CnWalletStatus, type ModelSource } from "./ImgenaiModelSource";
import "./ImgenaiAntigravity.css";

const L = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);

export const antigravityLabel = () => L("Antigravity", "Antigravity");
export const antigravitySubtitle = () =>
  L(
    "按 Google 官方企业网关模式启动 Antigravity 桌面版、VS Code（Antigravity 插件）或命令行 agy，不用登录 Google 账号，直接使用 Gemini 4 全系模型",
    "Launch Antigravity Desktop, VS Code (Antigravity extension), or agy CLI via the official enterprise gateway mode using your imgenai Gemini key",
  );

export type AntigravitySidebarRun = {
  /** 现在选的那一边（Gemini 或国产模型）能用。 */
  available: boolean;
  running: boolean;
  busy: boolean;
  canLaunch: boolean;
  hint: string;
  onStart: () => void;
};

/** 侧栏 Agent 区 Antigravity 行的轻量状态与快捷启动（仅在初始化与切页时刷新，不增加后台轮询）。 */
export function useAntigravitySidebarRun(
  notify: (title: string, message: string, status?: Parameters<Notify>[2]) => void | Promise<void>,
  route: string,
  accountRevision = 0,
): AntigravitySidebarRun {
  const [status, setStatus] = useState<AntigravityStatusResult | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const result = await callAccount<AntigravityStatusResult>("antigravityStatus");
      setStatus(result);
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    if (route === "home" || route === "account" || route === "antigravity" || route === "extension") {
      void refresh();
    }
  }, [route, accountRevision, refresh]);

  const env = status?.env ?? {};
  const loggedIn = status?.ok === true && status.loggedIn === true;
  const available = loggedIn && status?.available === true;
  const desktopInstalled = Boolean(env.desktopInstalled);
  const desktopSupported = Boolean(env.desktopVersionSupported);
  const running = Boolean(env.desktopRunning);
  const canLaunch = available && desktopInstalled && desktopSupported;

  const hint = !loggedIn
    ? L("请先登录 imgenai 账号", "Sign in to imgenai first")
    : !available
      ? L("当前账号未开通 Gemini 4 套餐", "Gemini 4 plan not active")
      : !desktopInstalled
        ? L("未检测到 Antigravity 桌面版，点此查看接入指引", "Antigravity Desktop not found — open setup")
        : !desktopSupported
          ? L("Antigravity 桌面版版本过低，请更新至 2.15.0+", "Update Antigravity Desktop to 2.15.0+")
          : running
            ? L("以独立窗口启动 Antigravity（imgenai 网关）", "Launch Antigravity in isolated window (imgenai gateway)")
            : L("启动 Antigravity（imgenai 网关）", "Launch Antigravity (imgenai gateway)");

  const onStart = useCallback(() => {
    if (busy || !canLaunch) return;
    setBusy(true);
    void (async () => {
      try {
        const result = await callAccount<LaunchResult>("launchAntigravity", {
          mode: "desktop",
          isolated: running,
        });
        if (result?.ok) {
          void notify("Antigravity", result.message || L("已启动", "Launched"), "ok");
        } else {
          void notify("Antigravity", result?.message || L("启动失败", "Failed to launch"), "failed");
        }
      } catch (error) {
        void notify("Antigravity", String((error as Error)?.message || error), "failed");
      } finally {
        setBusy(false);
        void refresh();
      }
    })();
  }, [busy, canLaunch, running, notify, refresh]);

  return { available, running, busy, canLaunch, hint, onStart };
}

type AntigravityEnv = {
  desktopInstalled?: boolean;
  desktopPath?: string | null;
  desktopVersion?: string | null;
  desktopVersionSupported?: boolean;
  desktopRunning?: boolean;
  cliInstalled?: boolean;
  cliPath?: string | null;
  vscodeInstalled?: boolean;
  vscodePath?: string | null;
  vscodeRunning?: boolean;
  vscodeExtensionInstalled?: boolean;
  gatewayUrl?: string;
  models?: string[];
};

type AntigravityStatusResult = {
  ok?: boolean;
  loggedIn?: boolean;
  hasGeminiKey?: boolean;
  /** 现在选的那一边能用。 */
  available?: boolean;
  source?: ModelSource;
  cn?: CnWalletStatus;
  keyName?: string;
  keyMasked?: string;
  /** 「一直使用 imgenai 线路」开关。 */
  keepLine?: boolean;
  /** Antigravity 的配置文件里现在是不是 imgenai 线路。 */
  lineActive?: boolean;
  env?: AntigravityEnv;
  code?: string;
  message?: string;
};

type LaunchResult = {
  ok?: boolean;
  mode?: string;
  isolated?: boolean;
  code?: string;
  message?: string;
};

function callAccount<T>(method: string, params: Record<string, unknown> = {}) {
  return invoke<T>("extension_manager_backend_call", { key: IMGENAI_ACCOUNT_KEY, method, params });
}

export function ImgenaiAntigravityPage({
  notify,
  onOpenAccount,
}: {
  notify: Notify;
  onOpenAccount: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [busyMode, setBusyMode] = useState<"desktop" | "vscode" | "cli" | null>(null);
  const [isolated, setIsolated] = useState(false);
  const [savingLine, setSavingLine] = useState(false);
  const [status, setStatus] = useState<AntigravityStatusResult | null>(null);
  const [errorText, setErrorText] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setErrorText("");
    try {
      const result = await callAccount<AntigravityStatusResult>("antigravityStatus");
      setStatus(result);
      if (result && result.ok === false) {
        setErrorText(result.message || L("读取 Antigravity 状态失败", "Failed to load Antigravity status"));
      }
    } catch (error) {
      setStatus(null);
      setErrorText(String((error as Error)?.message || error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleLaunch = async (mode: "desktop" | "vscode" | "cli") => {
    if (busyMode) return;
    setBusyMode(mode);
    try {
      const result = await callAccount<LaunchResult>("launchAntigravity", {
        mode,
        isolated: mode === "desktop" || mode === "vscode" ? isolated : false,
      });
      if (result?.ok) {
        void notify("Antigravity", result.message || L("已启动", "Launched"), "ok");
      } else {
        void notify("Antigravity", result?.message || L("启动失败", "Failed to launch"), "failed");
      }
    } catch (error) {
      void notify("Antigravity", String((error as Error)?.message || error), "failed");
    } finally {
      setBusyMode(null);
      void load();
    }
  };

  const handleKeepLine = async (keep: boolean) => {
    if (savingLine) return;
    setSavingLine(true);
    try {
      const result = await callAccount<AntigravityStatusResult>("antigravityKeepLine", { keep });
      if (result?.ok) {
        setStatus((current) => (current ? { ...current, keepLine: result.keepLine, lineActive: result.lineActive } : current));
        void notify(
          "Antigravity",
          keep
            ? L("已保存 imgenai 线路，重新打开 Antigravity 后生效", "imgenai line saved. Reopen Antigravity to apply")
            : L("已恢复为 Google 登录，重新打开 Antigravity 后生效", "Google sign-in restored. Reopen Antigravity to apply"),
          "ok",
        );
      } else {
        void notify("Antigravity", result?.message || L("保存失败", "Failed to save"), "failed");
      }
    } catch (error) {
      void notify("Antigravity", String((error as Error)?.message || error), "failed");
    } finally {
      setSavingLine(false);
    }
  };

  const chooseSource = async (source: ModelSource, model?: string) => {
    if (savingLine) return false;
    setSavingLine(true);
    try {
      const result = await callAccount<AntigravityStatusResult>("antigravitySource", { source, model });
      if (!result?.ok) {
        void notify("Antigravity", result?.message || L("切换失败", "Failed to switch"), "failed");
        return false;
      }
      setStatus(result);
      const name = source === "plan" ? "Gemini" : result.cn?.models?.find((item) => item.id === result.cn?.model)?.name ?? L("国产模型", "domestic models");
      void notify("Antigravity", result.lineActive ? L(`已换成 ${name}，重新打开 Antigravity 后生效`, `Switched to ${name}. Reopen Antigravity to apply`) : L(`已换成 ${name}`, `Switched to ${name}`), "ok");
      return true;
    } catch (error) {
      void notify("Antigravity", String((error as Error)?.message || error), "failed");
      return false;
    } finally {
      setSavingLine(false);
    }
  };

  const openPlanPage = () => {
    requestPlan("gemini");
    onOpenAccount();
  };

  const openDocs = () => {
    void callAccount("openUrl", { url: "https://antigravity.google/docs" }).catch(() => {});
  };

  const openVscodeMarketplace = () => {
    void callAccount("openUrl", {
      url: "https://marketplace.visualstudio.com/items?itemName=Google.google-antigravity",
    }).catch(() => {});
  };

  const env = status?.env ?? {};
  const loggedIn = status?.ok === true && status.loggedIn === true;
  const available = loggedIn && status?.available === true;
  const models = Array.isArray(env.models) ? env.models : [];
  const usingCn = status?.source === "cn";
  const keepLine = status?.keepLine !== false;
  const lineActive = status?.lineActive === true;

  const desktopText = !env.desktopInstalled
    ? L("未检测到 Antigravity 桌面版", "Antigravity Desktop not detected")
    : !env.desktopVersionSupported
      ? L(
          `版本 v${env.desktopVersion ?? ""} 过低（企业网关模式需要 2.15.0 及以上）`,
          `Version v${env.desktopVersion ?? ""} is too old (2.15.0+ required)`,
        )
      : L(
          `已安装${env.desktopVersion ? ` v${env.desktopVersion}` : ""}${env.desktopRunning ? "（运行中）" : ""}`,
          `Installed${env.desktopVersion ? ` v${env.desktopVersion}` : ""}${env.desktopRunning ? " (running)" : ""}`,
        );

  const cliText = env.cliInstalled
    ? L("已安装", "Installed")
    : L("未安装（可选，终端命令行版）", "Not installed (optional CLI)");

  const vscodeText = !env.vscodeInstalled
    ? L("未检测到 VS Code", "VS Code not detected")
    : env.vscodeExtensionInstalled
      ? L(
          `已安装 · 插件就绪${env.vscodeRunning ? "（运行中）" : ""}`,
          `Installed · Extension ready${env.vscodeRunning ? " (running)" : ""}`,
        )
      : L(
          `已安装 · 待装 Antigravity 插件${env.vscodeRunning ? "（运行中）" : ""}`,
          `Installed · Install Antigravity extension${env.vscodeRunning ? " (running)" : ""}`,
        );

  // 第一次读到状态之前不知道登没登录，不能先显示「未登录」。
  const checking = loading && !status;
  const badge = checking
    ? null
    : !loggedIn
      ? { cls: "", text: L("未登录", "Signed out") }
      : available
        ? { cls: "is-ok", text: usingCn ? L("国产模型", "Domestic models") : L("Gemini 已开通", "Gemini enabled") }
        : { cls: "is-warn", text: L("暂未开通 Gemini", "Gemini not enabled") };

  const warnings: string[] = [];
  if (available && env.desktopInstalled && !env.desktopVersionSupported) {
    warnings.push(
      L(
        "当前 Antigravity 桌面版低于 2.15.0，企业网关模式不可用，请先更新到最新版。",
        "Antigravity Desktop must be 2.15.0 or newer for enterprise gateway mode.",
      ),
    );
  } else if (available && env.desktopInstalled && env.desktopRunning && !isolated && !lineActive) {
    warnings.push(
      L(
        "检测到 Antigravity 桌面版正在运行：直接启动不会应用网关配置。请先完全退出 Antigravity，或勾选下方「独立窗口启动」。",
        "Antigravity Desktop is currently running. Quit it first so gateway environment variables take effect, or tick Isolated window mode below.",
      ),
    );
  }
  if (available && env.vscodeInstalled && env.vscodeRunning && !isolated && !lineActive) {
    warnings.push(
      L(
        "检测到 VS Code 正在运行：直接启动 VS Code 不会应用新环境变量，请先完全退出 VS Code，或勾选「独立窗口启动」。",
        "VS Code is currently running. Quit VS Code completely first or tick Isolated window mode so gateway env vars take effect.",
      ),
    );
  }

  return (
    <div className="imgenai-agy-page">
      <div className="imgenai-agy-card">
        <div className="imgenai-agy-head">
          <div className="imgenai-agy-identity">
            <div className="imgenai-agy-logo" aria-hidden="true">
              <Sparkles size={18} />
            </div>
            <div className="imgenai-agy-row-main">
              <div className="imgenai-agy-title-row">
                <strong>Antigravity</strong>
                {badge ? <span className={`imgenai-agy-badge ${badge.cls}`}>{badge.text}</span> : null}
              </div>
              <div className="imgenai-agy-sub">
                {checking
                  ? L("正在检查账号与本机 Antigravity 环境…", "Checking account and local Antigravity installation…")
                  : errorText
                    ? errorText
                    : !loggedIn
                      ? L("请先登录 imgenai 账号，再使用官方企业网关模式一键启动 Antigravity。", "Sign in to your imgenai account to launch Antigravity via the enterprise gateway.")
                      : usingCn
                        ? L(`国产模型，按量付费，余额 ${yuanText(status?.cn?.balanceRmb)}。`, `Domestic models, pay as you go. Balance ${yuanText(status?.cn?.balanceRmb)}.`)
                      : !available
                        ? L("当前账号暂未创建 Gemini 密钥；专业档或白名单用户可先在 imgenai.net「中转 API → Gemini 专区」一键创建，然后点右侧刷新即可启动。", "This account does not have a Gemini key yet. Pro or whitelisted users can create one on imgenai.net, then refresh here.")
                        : L(
                            `密钥${status?.keyName ? `「${status.keyName}」` : ""}（${status?.keyMasked || "已配置"}） · 网关 ${env.gatewayUrl || "https://api.imgenai.net"} · ${models.length} 个模型`,
                            `Key ${status?.keyName || "gemini"} (${status?.keyMasked || "ready"}) · ${env.gatewayUrl || "https://api.imgenai.net"} · ${models.length} models`,
                          )}
              </div>
            </div>
          </div>

          <div className="imgenai-agy-actions">
            {checking ? null : !loggedIn ? (
              <button className="imgenai-agy-btn is-primary" onClick={onOpenAccount} type="button">
                {L("去登录 imgenai 账户", "Sign in to imgenai")}
              </button>
            ) : !available ? (
              <button className="imgenai-agy-btn" onClick={onOpenAccount} type="button">
                {L("打开 imgenai 账户", "Open imgenai account")}
              </button>
            ) : (
              <>
                <button
                  className="imgenai-agy-btn is-primary"
                  disabled={busyMode !== null || !env.desktopInstalled || !env.desktopVersionSupported}
                  onClick={() => void handleLaunch("desktop")}
                  type="button"
                >
                  {busyMode === "desktop" ? <Loader2 size={14} className="spin" /> : <Play size={14} />}
                  <span>{L("用 imgenai 打开 Antigravity", "Launch Antigravity")}</span>
                </button>
                <button
                  className={`imgenai-agy-btn ${!env.desktopInstalled && env.vscodeInstalled ? "is-primary" : ""}`.trim()}
                  disabled={busyMode !== null || !env.vscodeInstalled}
                  onClick={() => void handleLaunch("vscode")}
                  type="button"
                >
                  {busyMode === "vscode" ? <Loader2 size={14} className="spin" /> : <Code2 size={14} />}
                  <span>{L("用 imgenai 打开 VS Code", "Launch VS Code")}</span>
                </button>
                <button
                  className="imgenai-agy-btn"
                  disabled={busyMode !== null || !env.cliInstalled}
                  onClick={() => void handleLaunch("cli")}
                  type="button"
                >
                  {busyMode === "cli" ? <Loader2 size={14} className="spin" /> : <Terminal size={14} />}
                  <span>{L("在终端启动 agy", "Launch agy CLI")}</span>
                </button>
              </>
            )}
            <button
              aria-label={L("重新检测", "Refresh")}
              className="imgenai-agy-icon-btn"
              disabled={loading || busyMode !== null}
              onClick={() => void load()}
              title={L("重新检测", "Refresh")}
              type="button"
            >
              <RefreshCw size={14} />
            </button>
          </div>
        </div>

        {warnings.length > 0 ? (
          <div className="imgenai-agy-warn" role="status">
            {warnings.join(" ")}
          </div>
        ) : null}

        {loggedIn ? (
          <ImgenaiModelSource
            busy={savingLine || busyMode !== null}
            cn={status?.cn}
            modelHint={L("打开后默认用它，在 Antigravity 的模型菜单里也能换。", "Used by default. You can also switch in the Antigravity model menu.")}
            onChoose={chooseSource}
            onOpenAccount={onOpenAccount}
            onOpenPlan={openPlanPage}
            planName="Gemini"
            planOffer={L("当前账号还没有开通 Gemini，可以到账户页选一个含 Gemini 的套餐。", "Gemini is not enabled. Pick a plan with Gemini on the account page.")}
            planReady={status?.hasGeminiKey === true}
            source={usingCn ? "cn" : "plan"}
          />
        ) : null}

        {available ? (
          <>
            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("一直使用 imgenai 线路", "Always use the imgenai line")}</div>
                <div className="imgenai-agy-row-detail">
                  {!keepLine
                    ? L(
                        "已关闭：只有从这里启动时走 imgenai，直接打开 Antigravity 用你自己的 Google 账号。",
                        "Off: only launches from here use imgenai. Opening Antigravity directly uses your Google account.",
                      )
                    : lineActive
                      ? L(
                          "已生效：直接双击打开 Antigravity、VS Code 插件或 agy 都走 imgenai，不开本客户端也能用。想用回自己的 Google 账号，关掉即可。",
                          "Active: Antigravity, the VS Code extension and agy use imgenai even when this app is closed. Turn off to go back to your Google account.",
                        )
                      : L(
                          "从这里启动一次后自动生效：以后直接打开 Antigravity 也走 imgenai，不开本客户端也能用。",
                          "Takes effect after launching once from here. Antigravity then keeps using imgenai even when this app is closed.",
                        )}
                </div>
              </div>
              <label className="imgenai-agy-checkbox">
                <input
                  checked={keepLine}
                  disabled={savingLine}
                  onChange={(event) => void handleKeepLine(event.target.checked)}
                  type="checkbox"
                />
                <span>{keepLine ? L("已开启", "On") : L("已关闭", "Off")}</span>
              </label>
            </div>

            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("独立窗口", "Isolated window")}</div>
                <div className="imgenai-agy-row-detail">
                  {L(
                    "用一套独立的数据启动，可以和正在运行的 Antigravity 同时开着，不改动它的设置。",
                    "Launches with separate data alongside a running Antigravity without changing its settings.",
                  )}
                </div>
              </div>
              <label className="imgenai-agy-checkbox">
                <input
                  checked={isolated}
                  onChange={(event) => setIsolated(event.target.checked)}
                  type="checkbox"
                />
                <span>{L("独立窗口启动", "Isolated window mode")}</span>
              </label>
            </div>

            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("Antigravity 桌面版", "Antigravity Desktop")}</div>
                <div className="imgenai-agy-row-detail imgenai-agy-mono">{env.desktopPath || L("未在本机默认应用目录找到", "Not found in default application paths")}</div>
              </div>
              <span className={`imgenai-agy-badge ${env.desktopInstalled && env.desktopVersionSupported ? "is-ok" : ""}`}>
                {desktopText}
              </span>
            </div>

            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("VS Code（Google Antigravity 插件）", "VS Code (Google Antigravity extension)")}</div>
                <div className="imgenai-agy-row-detail imgenai-agy-mono">
                  {env.vscodePath
                    ? `${env.vscodePath}${env.vscodeExtensionInstalled ? "" : L(" · 请先在扩展市场安装 Google Antigravity 插件", " · Install the Google Antigravity extension in VS Code")}`
                    : L("未在本机默认应用目录找到 Visual Studio Code", "Visual Studio Code not found in default paths")}
                </div>
              </div>
              <span className={`imgenai-agy-badge ${env.vscodeInstalled ? (env.vscodeExtensionInstalled ? "is-ok" : "is-warn") : ""}`}>
                {vscodeText}
              </span>
            </div>

            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("命令行 agy", "Antigravity CLI (agy)")}</div>
                <div className="imgenai-agy-row-detail imgenai-agy-mono">{env.cliPath || L("可前往官方文档一键安装", "Install from official docs if needed")}</div>
              </div>
              <span className={`imgenai-agy-badge ${env.cliInstalled ? "is-ok" : ""}`}>
                {cliText}
              </span>
            </div>
          </>
        ) : null}

        <div className="imgenai-agy-row">
          <div className="imgenai-agy-row-detail" style={{ marginTop: 0 }}>
            {L(
              "支持 Antigravity 桌面版（2.15.0+）、VS Code 官方 Google Antigravity 插件，或 agy 命令行。",
              "Supports Antigravity Desktop (2.15.0+), the official VS Code Google Antigravity extension, or the agy CLI.",
            )}
          </div>
          <div className="imgenai-agy-actions">
            <button className="imgenai-agy-link" onClick={openVscodeMarketplace} type="button">
              <span>{L("安装 VS Code 插件", "VS Code extension")}</span>
              <ExternalLink size={13} />
            </button>
            <button className="imgenai-agy-link" onClick={openDocs} type="button">
              <span>{L("下载 Antigravity / agy", "Get Antigravity / agy")}</span>
              <ExternalLink size={13} />
            </button>
          </div>
        </div>
      </div>

      {models.length > 0 ? (
        <div className="imgenai-agy-card">
          <div className="imgenai-agy-head" style={{ paddingBottom: 12 }}>
            <div>
              <div className="imgenai-agy-row-label">{usingCn ? L("可用国产模型", "Available domestic models") : L("可用 Gemini 模型", "Available Gemini models")}</div>
              <div className="imgenai-agy-sub">
                {usingCn ? L("启动时自动加进 Antigravity 的模型菜单。", "Added to the Antigravity model menu automatically.") : L("启动时自动注入官方企业网关模型列表（原生 Gemini 协议 · 支持 Low / Medium / High / Extra 思考深度切换与 PDF/多模态附件）", "Injected automatically via AGY_LLM_GATEWAY_MODELS (native Gemini genai protocol, supports Low / Medium / High / Extra thinking levels & PDF/multimodal attachments)")}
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
