/**
 * imgenai：Codex（GPT）专属接入页，与 `ImgenaiAntigravity.tsx` 形成 1:1 对称体验。
 *
 * 用户从「imgenai 账户 → Codex（GPT）→ 接入配置」进入本页，可直接完成：
 * - 一键接入 imgenai 网关 / 启动或重启挂载 Codex 桌面版；
 * - 原地切换 Codex 默认 GPT 模型（下拉或点击下方模型标签），不再跳入上游复杂的「本地服务」页；
 * - 查看本机 Codex 桌面版检测状态与可用 GPT 模型清单。
 */
import { useCallback, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Cpu, ExternalLink, Loader2, Play, Plug, RefreshCw, RotateCcw } from "lucide-react";
import { getLanguage } from "./i18n";
import { AppSelect } from "./AppSelect";
import { useGatewayPayload } from "./hub-shared";
import { publishGatewayPayload, refreshGateway } from "./gateway-store";
import {
  bindingFromDraft,
  draftFromBinding,
  pickerSections,
  validateDraft,
  type GatewayPayload,
  type GatewayPoolEntry,
  type GatewayResult,
} from "./gateway-model";
import { codexUsesImgenai, imgenaiCnEntry, imgenaiCodexBinding, imgenaiEntry } from "./imgenai-guide-model";
import { callImgenaiAccount, type ImgenaiAccountSnapshot } from "./ImgenaiAccountStore";
import type { CodexAccountRun } from "./ImgenaiAccountScreen";
import type { Notify } from "./gateway-ui";
import type { OverviewResult } from "./app-types";
import type { Route } from "./routes";
import "./ImgenaiAntigravity.css";

const L = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);
const CODEX_DOWNLOAD_URL = "https://chatgpt.com/codex";

export const imgenaiCodexTitle = () => L("Codex 接入", "Codex Setup");
export const imgenaiCodexSubtitle = () =>
  L(
    "一键将 Codex 桌面版接入 imgenai 网关、切换默认 GPT 模型并直接启动，退出客户端后自动回退直连",
    "Connect Codex Desktop to imgenai in one click, pick your default GPT model, and launch directly",
  );

function chatModelsOf(entry: GatewayPoolEntry | undefined): string[] {
  if (!entry) return [];
  const images = new Set((entry.imageModels ?? []).map((item) => item.toLowerCase()));
  return entry.models.filter((model) => {
    const lower = model.trim().toLowerCase();
    return Boolean(lower) && !images.has(lower) && !lower.includes("auto-review");
  });
}

function stripProviderPrefix(model: string, providerId: string | undefined): string {
  const trimmed = model.trim();
  if (!trimmed) return "";
  if (providerId && trimmed.startsWith(`${providerId}/`)) {
    return trimmed.slice(providerId.length + 1);
  }
  const slash = trimmed.indexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function ImgenaiCodexPage({
  account,
  apiKey,
  overview,
  codexRun,
  notify,
  onOpenAccount,
  onNavigate,
}: {
  account: ImgenaiAccountSnapshot;
  apiKey: string;
  overview: OverviewResult | null;
  codexRun: CodexAccountRun;
  notify: Notify;
  onOpenAccount: () => void;
  onNavigate: (route: Route) => void;
}) {
  const gatewayPayload = useGatewayPayload(5000);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const entry = imgenaiEntry(gatewayPayload);
  const models = chatModelsOf(entry);
  const cnEntry = imgenaiCnEntry(gatewayPayload);
  /** 默认模型可选的：GPT 在前，充过值的账号后面跟着国产模型。 */
  const modelOptions = [
    ...models.map((model) => ({ value: `${entry?.id}/${model}`, label: model })),
    ...chatModelsOf(cnEntry).map((model) => ({ value: `${cnEntry?.id}/${model}`, label: L(`国产 · ${model}`, `CN · ${model}`) })),
  ];
  const loggedIn = account.loggedIn;
  const hasKey = Boolean(apiKey.trim()) || Boolean(entry) || Boolean(cnEntry);
  const connected = codexUsesImgenai(gatewayPayload);
  const codexAgent = gatewayPayload?.agents.find((item) => item.agent === "codex") ?? null;
  const currentModelFull = codexAgent?.defaultModel?.trim() || "";
  const currentModelOption = !connected ? undefined
    : modelOptions.find((option) => option.value === currentModelFull)
      ?? modelOptions.find((option) => stripProviderPrefix(option.value, undefined) === stripProviderPrefix(currentModelFull, entry?.id));

  const codexFound = overview?.codex_app?.status === "found";
  const codexPath = overview?.codex_app?.path || "";
  const codexUnattached = codexRun.running && codexRun.unattached;

  const badge = !loggedIn
    ? { cls: "", text: L("未登录", "Signed out") }
    : !hasKey
      ? { cls: "is-warn", text: L("暂未开通 GPT", "GPT not enabled") }
      : connected
        ? { cls: "is-ok", text: codexRun.running ? L("已接入 · 运行中", "Connected · Running") : L("已接入 imgenai", "Connected") }
        : { cls: "is-warn", text: L("待接入", "Not connected") };

  const loadLatestPayload = useCallback(async (): Promise<GatewayPayload | null> => {
    const refreshed = await refreshGateway().catch(() => null);
    if (refreshed && refreshed.gateway && Array.isArray(refreshed.pool)) {
      return refreshed as GatewayPayload;
    }
    return gatewayPayload;
  }, [gatewayPayload]);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refreshGateway();
    } finally {
      setRefreshing(false);
    }
  };

  const applyModelBinding = async (targetModel?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const entryOf = (payload: GatewayPayload | null) => {
        const cn = imgenaiCnEntry(payload);
        return cn && (targetModel ? targetModel.startsWith(`${cn.id}/`) : !imgenaiEntry(payload)) ? cn : imgenaiEntry(payload);
      };
      const current = !entryOf(gatewayPayload) ? await loadLatestPayload() : gatewayPayload;
      const targetEntry = entryOf(current);
      if (!current || !targetEntry) {
        void notify(L("还不能接入 Codex", "Can't connect Codex yet"), L("没找到 imgenai 供应商，请先在「imgenai 账户」确认 GPT 订阅已开通。", "imgenai provider not found — verify your GPT subscription in imgenai Account."), "warning");
        return;
      }

      let bindingToSave;
      let chosenLabel = "";
      if (targetModel) {
        const previous = current.gateway.bindings.codex;
        const draft = draftFromBinding(previous);
        draft.poolExclude = draft.poolExclude.filter((id) => id !== targetEntry.id);
        const model = stripProviderPrefix(targetModel, targetEntry.id);
        const qualified = `${targetEntry.id}/${model}`;
        const item = pickerSections(current, "", () => "", draft.poolExclude)
          .flatMap((section) => section.items)
          .find((candidate) => candidate.providerModel === qualified || candidate.model === model);
        if (!item) {
          void notify(L("切换模型失败", "Failed to switch model"), L(`模型列表里未找到 ${model}`, `${model} not found in model list`), "warning");
          return;
        }
        const nextDraft = { ...draft, model: item.providerModel ?? item.model };
        const validationError = validateDraft(nextDraft, current);
        if (validationError) {
          void notify(L("切换模型失败", "Failed to switch model"), validationError, "warning");
          return;
        }
        bindingToSave = bindingFromDraft(nextDraft, previous, item);
        chosenLabel = model;
      } else {
        const plan = imgenaiCodexBinding(current);
        if ("error" in plan) {
          void notify(L("还不能接入 Codex", "Can't connect Codex yet"), plan.error, "warning");
          return;
        }
        bindingToSave = plan.binding;
        chosenLabel = plan.model;
      }

      const drift = Boolean(current.agents.find((agent) => agent.agent === "codex")?.drift);
      const res = await invoke<GatewayResult>("save_gateway_binding", {
        agent: "codex",
        binding: bindingToSave,
        reconnect: drift,
      });
      publishGatewayPayload(res);
      if (res.status === "ok") {
        void notify("Codex", targetModel
          ? L(`默认模型已切换为 ${chosenLabel}`, `Default model switched to ${chosenLabel}`)
          : L(`Codex 已一键接入 imgenai（默认模型 ${chosenLabel}）`, `Connected Codex to imgenai (${chosenLabel})`), "ok");
      } else {
        void notify(L("写入 Codex 配置失败", "Failed to save Codex binding"), res.message || L("请稍后重试", "Please try again"), "failed");
      }
    } catch (error) {
      void notify(L("操作失败", "Action failed"), String((error as Error)?.message || error), "failed");
    } finally {
      setBusy(false);
    }
  };

  const modelCards = [
    {
      id: entry?.id,
      models,
      title: L("可用 GPT 模型（点击直接设为默认）", "Available GPT models (click to set default)"),
      detail: L("全部支持原生 Responses 协议、高缓存命中率与 Fast 加速档位", "Supports native Responses protocol, prompt caching, and Fast mode"),
    },
    {
      id: cnEntry?.id,
      models: chatModelsOf(cnEntry),
      title: L("可用国产模型（点击直接设为默认）", "Available Chinese models (click to set default)"),
      detail: L("按实际用量扣国产模型余额，不占用套餐额度，使用时保持 imgenai Code 打开", "Billed to your separate balance; keep imgenai Code open while using them"),
    },
  ];

  const maskedKey = apiKey.trim() ? `${apiKey.trim().slice(0, 6)}…${apiKey.trim().slice(-4)}` : "";

  const desktopBadgeText = !overview
    ? L("检测中…", "Checking…")
    : !codexFound
      ? L("未检测到 Codex 桌面版", "Codex Desktop not found")
      : codexUnattached
        ? L("运行中（未挂载增强）", "Running (unattached)")
        : codexRun.running
          ? L("已安装（运行中）", "Installed (running)")
          : L("已安装", "Installed");

  return (
    <div className="imgenai-agy-page is-codex">
      <div className="imgenai-agy-card">
        <div className="imgenai-agy-head">
          <div className="imgenai-agy-identity">
            <div className="imgenai-agy-logo" aria-hidden="true">
              <Cpu size={18} />
            </div>
            <div className="imgenai-agy-row-main">
              <div className="imgenai-agy-title-row">
                <strong>Codex（GPT）</strong>
                <span className={`imgenai-agy-badge ${badge.cls}`}>{badge.text}</span>
              </div>
              <div className="imgenai-agy-sub">
                {!loggedIn
                  ? L("请先登录 imgenai 账号，再一键将 Codex 桌面版接入 imgenai 网关。", "Sign in to your imgenai account to connect Codex Desktop.")
                  : !hasKey
                    ? L("当前账号暂未开通 GPT 档位，请先在「imgenai 账户」开通订阅或领取免费试用。", "Subscribe to a GPT plan or claim a free trial in imgenai Account first.")
                    : L(
                        `${maskedKey ? `密钥（${maskedKey}） · ` : ""}网关 ${entry?.baseUrl || "https://api.imgenai.net/v1"} · ${models.length} 个模型`,
                        `${maskedKey ? `Key (${maskedKey}) · ` : ""}Gateway ${entry?.baseUrl || "https://api.imgenai.net/v1"} · ${models.length} models`,
                      )}
              </div>
            </div>
          </div>

          <div className="imgenai-agy-actions">
            {!loggedIn ? (
              <button className="imgenai-agy-btn is-primary" onClick={onOpenAccount} type="button">
                {L("去登录 imgenai 账户", "Sign in to imgenai")}
              </button>
            ) : !hasKey ? (
              <button className="imgenai-agy-btn" onClick={onOpenAccount} type="button">
                {L("打开 imgenai 账户", "Open imgenai Account")}
              </button>
            ) : !connected ? (
              <button
                className="imgenai-agy-btn is-primary"
                disabled={busy}
                onClick={() => void applyModelBinding()}
                type="button"
              >
                {busy ? <Loader2 size={14} className="animate-spin" /> : <Plug size={14} />}
                <span>{L("一键接入 Codex", "Connect Codex")}</span>
              </button>
            ) : (
              <button
                className="imgenai-agy-btn is-primary"
                disabled={codexRun.busy || (!codexRun.running && Boolean(codexRun.unavailableReason))}
                onClick={() => (codexRun.running ? codexRun.onRestart() : codexRun.onStart())}
                title={codexRun.unavailableReason ?? undefined}
                type="button"
              >
                {codexRun.busy ? <Loader2 size={14} className="animate-spin" /> : codexRun.running ? <RotateCcw size={14} /> : <Play size={14} />}
                <span>
                  {codexUnattached
                    ? L("重启并挂载 Codex", "Restart & Attach Codex")
                    : codexRun.running
                      ? L("重启 Codex", "Restart Codex")
                      : L("用 imgenai 打开 Codex", "Launch Codex")}
                </span>
              </button>
            )}
            <button
              aria-label={L("重新检测", "Refresh")}
              className="imgenai-agy-icon-btn"
              disabled={refreshing || busy}
              onClick={() => void handleRefresh()}
              title={L("重新检测", "Refresh")}
              type="button"
            >
              <RefreshCw size={14} className={refreshing ? "animate-spin" : undefined} />
            </button>
          </div>
        </div>

        {codexUnattached ? (
          <div className="imgenai-agy-warn" role="status">
            {L(
              "检测到 Codex 不是经 imgenai Code 启动的，增强脚本与热切换未挂载；点上方「重启并挂载 Codex」即可一步修复。",
              "Codex was started outside imgenai Code without enhancement hooks attached. Click Restart & Attach Codex above.",
            )}
          </div>
        ) : null}

        {hasKey ? (
          <>
            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("默认模型", "Default model")}</div>
                <div className="imgenai-agy-row-detail">
                  {connected
                    ? L("新对话默认使用该模型，在 Codex 输入框下方也可随时切换其它 imgenai 模型。", "Used for new chats in Codex; you can also switch models inside Codex anytime.")
                    : L("选择任意模型后会自动将 Codex 接入 imgenai 网关。", "Picking a model automatically connects Codex to imgenai.")}
                </div>
              </div>
              <AppSelect
                ariaLabel={L("默认模型", "Default model")}
                className="imgenai-agy-select imgenai-agy-mono"
                disabled={busy || modelOptions.length === 0}
                menuWidth={220}
                onChange={(chosen) => {
                  if (chosen) void applyModelBinding(chosen);
                }}
                options={modelOptions}
                placeholder={L("请选择默认模型…", "Select a default model…")}
                size="sm"
                value={currentModelOption?.value ?? ""}
              />
            </div>

            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("Codex 桌面版", "Codex Desktop")}</div>
                <div className="imgenai-agy-row-detail imgenai-agy-mono">
                  {codexPath || L("未在本机默认应用目录找到 Codex.app，可在设置中指定路径或前往官网下载", "Codex.app not found in default paths")}
                </div>
              </div>
              <span className={`imgenai-agy-badge ${codexFound && !codexUnattached ? "is-ok" : codexUnattached ? "is-warn" : ""}`}>
                {desktopBadgeText}
              </span>
            </div>

            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("接入方式", "Connection mode")}</div>
                <div className="imgenai-agy-row-detail">
                  {L(
                    "经本机 imgenai 网关转发，支持免翻墙直连、Fast 模式强制解锁与热切换模型；退出本客户端后自动回退直连 imgenai。",
                    "Routes through local imgenai gateway with Fast unlock and live model switching; falls back to direct imgenai on exit.",
                  )}
                </div>
              </div>
              <span className={`imgenai-agy-badge ${connected ? "is-ok" : ""}`}>
                {connected ? L("imgenai 网关", "imgenai Gateway") : L("尚未绑定", "Unbound")}
              </span>
            </div>
          </>
        ) : null}

        <div className="imgenai-agy-row">
          <div className="imgenai-agy-row-detail" style={{ marginTop: 0 }}>
            {L(
              "需要多供应商分流或自定义路由规则时，可在高级本地服务中配置。",
              "Need multi-provider routing or custom model groups? Open advanced local service settings.",
            )}
          </div>
          <div className="imgenai-agy-actions">
            <button className="imgenai-agy-link" onClick={() => onNavigate("gateway")} type="button">
              <span>{L("高级本地服务", "Advanced Gateway")}</span>
            </button>
            <button
              className="imgenai-agy-link"
              onClick={() => void callImgenaiAccount("openUrl", { url: CODEX_DOWNLOAD_URL })}
              type="button"
            >
              <span>{L("下载 Codex 桌面版", "Download Codex")}</span>
              <ExternalLink size={13} />
            </button>
          </div>
        </div>
      </div>

      {modelCards.map((card) => card.models.length > 0 ? (
        <div className="imgenai-agy-card" key={card.title}>
          <div className="imgenai-agy-head" style={{ paddingBottom: 12 }}>
            <div>
              <div className="imgenai-agy-row-label">{card.title}</div>
              <div className="imgenai-agy-sub">{card.detail}</div>
            </div>
          </div>
          <div className="imgenai-agy-models">
            {card.models.map((model) => {
              const value = `${card.id}/${model}`;
              return (
                <button
                  className={`imgenai-agy-model-chip is-interactive ${currentModelOption?.value === value ? "is-selected" : ""}`.trim()}
                  disabled={busy}
                  key={model}
                  onClick={() => void applyModelBinding(value)}
                  type="button"
                >
                  {model}
                </button>
              );
            })}
          </div>
        </div>
      ) : null)}
    </div>
  );
}
