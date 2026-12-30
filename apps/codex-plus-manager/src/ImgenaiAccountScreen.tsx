/**
 * imgenai 原生账户与订阅页面 + 侧栏原生账号胶囊。
 *
 * 彻底替代原先嵌套在沙箱 iframe 里的 `assets/extensions/imgenai-account/manager.html`：
 * - 直接复用 `crates/codex-plus-core/src/imgenai_account.rs` 的全部 Rust 异步方法；
 * - 密钥同步继续写入内置拓展 `bundled:imgenai-account` 的 `apiKey` 配置，与供应商池、
 *   退出直连切换、上手指引、Antigravity 完全兼容；
 * - 确认框走宿主原生 `appConfirm`，扫码支付与多账号切换走原生 Modal，深浅主题 100% 跟随宿主。
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import {
  Building2,
  ChevronRight,
  ExternalLink,
  KeyRound,
  Loader2,
  LogOut,
  Play,
  Plug,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Sparkles,
  User,
  Users,
  X,
} from "lucide-react";
import { APP_LOGO_URL } from "./app-shared";
import { appConfirm } from "./app-dialog";
import { getLanguage } from "./i18n";
import { useGatewayPayload } from "./hub-shared";
import { publishGatewayPayload, refreshGateway } from "./gateway-store";
import type { GatewayPayload, GatewayResult } from "./gateway-model";
import { codexUsesImgenai, IMGENAI_ACCOUNT_KEY, imgenaiCnEntry, imgenaiCodexBinding, imgenaiEntry } from "./imgenai-guide-model";
import type { AntigravitySidebarRun } from "./ImgenaiAntigravity";
import type { ClaudeSidebarRun } from "./ImgenaiClaude";
import {
  accountDisplayName,
  cnModelsFor,
  cnStateOf,
  cnTopupAmounts,
  claudePackNote,
  defaultSelectedPlan,
  describePlanAction,
  describePlanCardSubtitle,
  describeSwitchEffect,
  describeSwitchLimit,
  formatCnDate,
  formatCompactUsd,
  formatRmb,
  formatRmbPrice,
  formatUsd,
  frozenClaudePack,
  hasClaudePool,
  hasGemPool,
  hasGptPool,
  isCurrentPlan,
  packsFor,
  plansFor,
  takeRequestedCnTopup,
  takeRequestedPlan,
  NO_SUBSCRIPTION_CODES,
  planSwitchOf,
  planUpgradeOf,
  quotaPercent,
  quotaPools,
  shouldAutoSyncKey,
  sidebarAccountTitle,
  type ImgenaiApiKeyItem,
  type ImgenaiPackTarget,
  type ImgenaiPlanKey,
  type ImgenaiPool,
  type ImgenaiSavedAccount,
  type ImgenaiSubscription,
  type ImgenaiUser,
} from "./imgenai-account-model";
import {
  callImgenaiAccount,
  ensureImgenaiKey,
  publishImgenaiAccount,
  type ImgenaiAccountSnapshot,
} from "./ImgenaiAccountStore";
import { ImgenaiImageCard } from "./ImgenaiImageCard";
import type { ImgenaiImage } from "./useImgenaiImage";
import type { Route } from "./routes";
import "./ImgenaiAccount.css";

const L = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);

const PACK_NAMES: Record<ImgenaiPackTarget, string> = { gpt: "GPT", gemini: "Gemini", claude: "Claude" };

export const imgenaiAccountTitle = () => L("imgenai 账户", "imgenai Account");
export const imgenaiAccountSubtitle = () =>
  L(
    "管理 imgenai 账号、今日双池额度、订阅续费、加油包与客户端中转密钥",
    "Manage your imgenai account, daily quotas, subscription plans, boost packs, and API keys",
  );

type PaymentModalState = {
  tradeOrderId: string;
  paymentUrl: string;
  qrDataUrl: string;
  kind: "subscription" | "pack" | "cn_topup";
  title: string;
  amount: number | null;
  statusText: string;
  timedOut: boolean;
};

type OverviewResult = {
  loggedIn?: boolean;
  user?: ImgenaiUser;
  accounts?: ImgenaiSavedAccount[];
  sub?: ImgenaiSubscription;
};

type KeysResult = {
  keys?: ImgenaiApiKeyItem[];
};

type EnsureKeyResult = {
  key?: string;
  name?: string;
};

type CreateOrderResult = {
  tradeOrderId?: string;
  paymentUrl?: string;
  qrDataUrl?: string;
};

type LoginTab = "wechat" | "phone" | "enterprise";
type PhoneMode = "login" | "register" | "reset";
type WechatBindStep = "choose" | "bind";

type WechatConfigResult = {
  enabled?: boolean;
  name?: string;
};

type WechatQrResult = {
  scene?: string;
  qrDataUrl?: string;
  expiresIn?: number;
};

type WechatLoginCheckResult = {
  status?: string;
  user?: ImgenaiUser;
  accounts?: ImgenaiSavedAccount[];
  bindTicket?: string;
  message?: string;
};

/** 侧栏底部原生账号胶囊（取代原先藏在最底部「拓展页面」里的入口）。 */
export function ImgenaiSidebarAccount({
  snapshot,
  active,
  onClick,
}: {
  snapshot: ImgenaiAccountSnapshot;
  active: boolean;
  onClick: () => void;
}) {
  const sub = snapshot.sub;
  const showGpt = hasGptPool(sub);
  const showGem = hasGemPool(sub);
  const showClaude = hasClaudePool(sub);
  const subActive = Boolean(sub?.active) || showClaude;
  const tierLabel = (sub?.active ? sub.tier_label : showClaude ? L("Claude 专享档", "Claude") : "") || L("已订阅", "Active");
  const pools = quotaPools(sub);
  // 今日额度用完、在扣加油包时写加油包余额。三个额度同时有时一行放不下总额，只写剩余。
  const poolText = (pool: ImgenaiPool) => pool.usingPack
    ? `${L("包", "Pack ")}${formatCompactUsd(pool.pack)}`
    : `${formatCompactUsd(pool.remaining)}${pools.length < 3 ? `/${formatCompactUsd(pool.cap)}` : ""}`;

  return (
    <button
      aria-current={active ? "page" : undefined}
      className={`imgenai-side-account ${active ? "is-active" : ""}`.trim()}
      data-extension-page={IMGENAI_ACCOUNT_KEY}
      data-nav="account"
      onClick={onClick}
      title={snapshot.loggedIn ? `${accountDisplayName(snapshot.user)} · ${subActive ? tierLabel : L("未订阅", "No plan")}` : L("登录 imgenai 账号", "Sign in to imgenai")}
      type="button"
    >
      {!snapshot.loggedIn ? (
        <div className="imgenai-side-account-top">
          <div className="imgenai-side-account-user">
            <span className="imgenai-side-account-avatar" aria-hidden="true">
              <User size={13} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div className="imgenai-side-account-name">
                {snapshot.loading ? L("读取账号中…", "Loading…") : L("登录 imgenai 账号", "Sign in to imgenai")}
              </div>
              <div className="imgenai-side-account-sub">
                {L("登录后自动配置密钥", "Auto-sync relay keys")}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="imgenai-side-account-top">
            <div className="imgenai-side-account-user">
              <span className="imgenai-side-account-avatar" aria-hidden="true">im</span>
              <span className="imgenai-side-account-name imgenai-acct-tabular">
                {sidebarAccountTitle(snapshot.user)}
              </span>
            </div>
            <span className={`imgenai-side-account-tier ${!subActive ? "is-off" : sub?.claude_bundled ? "is-claude" : showGem ? "is-gem" : showGpt ? "" : "is-claude"}`.trim()}>
              {subActive ? tierLabel : L("未订阅", "Free")}
            </span>
          </div>
          {pools.length ? (
            <div className="imgenai-side-account-quota">
              <div className="imgenai-side-account-nums imgenai-acct-tabular">
                {pools.map((pool) => (
                  <span key={pool.id}>{pool.id === "gpt" ? "GPT" : pool.id === "gemini" ? "Gem" : "Claude"} {poolText(pool)}</span>
                ))}
                {pools.length === 1 && !pools[0].usingPack ? <span>{Math.round(quotaPercent(pools[0].remaining, pools[0].cap))}%</span> : null}
              </div>
              <div className="imgenai-side-account-bars" aria-hidden="true">
                {pools.map((pool) => (
                  <div className={`imgenai-side-account-track ${pool.id === "gpt" ? "" : pool.id === "gemini" ? "is-gem" : "is-claude"}`.trim()} key={pool.id}>
                    <i style={{ width: `${quotaPercent(pool.remaining, pool.cap)}%` }} />
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="imgenai-side-account-sub">
              {L("点击查看订阅与免费试用", "Open plans & free trial")}
            </div>
          )}
        </>
      )}
    </button>
  );
}

export type CodexAccountRun = {
  running: boolean;
  unattached: boolean;
  busy: boolean;
  unavailableReason: string | null;
  onStart: () => void;
  onRestart: () => void;
};

/** 充值窗口默认选中的金额。 */
const defaultCnAmount = (amounts: number[]) => (amounts.includes(50) ? 50 : amounts[0]);

export function ImgenaiAccountScreen({
  apiKey,
  codexRun,
  antigravityRun,
  claudeCodeRun,
  onSaveApiKey,
  onClearCnKey,
  image,
  onNavigate,
  onNotify,
}: {
  apiKey: string;
  codexRun: CodexAccountRun;
  antigravityRun: AntigravitySidebarRun;
  claudeCodeRun: ClaudeSidebarRun;
  onSaveApiKey: (key: string) => Promise<boolean>;
  /** 退出登录时清掉国产模型的密钥；取和换由宿主按账户状态自动做。 */
  onClearCnKey: () => Promise<void>;
  image: ImgenaiImage;
  onNavigate: (route: Route) => void;
  onNotify: (title: string, message: string, status?: "ok" | "warning" | "failed") => void;
}) {
  const gatewayPayload = useGatewayPayload(8000);
  const [view, setView] = useState<"loading" | "login" | "account">("loading");
  const [addingAccount, setAddingAccount] = useState(false);
  const [user, setUser] = useState<ImgenaiUser | null>(null);
  const [accounts, setAccounts] = useState<ImgenaiSavedAccount[]>([]);
  const [sub, setSub] = useState<ImgenaiSubscription | null>(null);
  const [keys, setKeys] = useState<ImgenaiApiKeyItem[]>([]);
  const [keysLoaded, setKeysLoaded] = useState(false);
  const [keysExpanded, setKeysExpanded] = useState(false);

  const [selectedPlan, setSelectedPlan] = useState<ImgenaiPlanKey>("paid");
  const plans = plansFor(sub);
  const planPickedRef = useRef(false);

  const [phoneInput, setPhoneInput] = useState("");
  const [passwordInput, setPasswordInput] = useState("");
  const [smsCodeInput, setSmsCodeInput] = useState("");
  const [inviteCodeInput, setInviteCodeInput] = useState("");
  const [enterpriseUserInput, setEnterpriseUserInput] = useState("");
  const [loginTab, setLoginTab] = useState<LoginTab>("wechat");
  const [phoneMode, setPhoneMode] = useState<PhoneMode>("login");
  const [smsCountdown, setSmsCountdown] = useState(0);

  const [wxEnabled, setWxEnabled] = useState<boolean | null>(null);
  const [wxName, setWxName] = useState("");
  const [wxPhase, setWxPhase] = useState<"loading" | "scan" | "expired" | "need_bind" | "error">("loading");
  const [wxScene, setWxScene] = useState("");
  const [wxQrDataUrl, setWxQrDataUrl] = useState("");
  const [wxBindTicket, setWxBindTicket] = useState("");
  const [wxBindStep, setWxBindStep] = useState<WechatBindStep>("choose");
  const [wxBindVerifyMode, setWxBindVerifyMode] = useState<"password" | "sms">("password");
  const [wxError, setWxError] = useState("");

  const [loginError, setLoginError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [newKeyName, setNewKeyName] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [paymentModal, setPaymentModal] = useState<PaymentModalState | null>(null);
  const [packPicker, setPackPicker] = useState<{ target: ImgenaiPackTarget; key: string } | null>(null);
  /** 国产模型的弹窗：选充值金额，或看价格表。 */
  const [cnDialog, setCnDialog] = useState<{ kind: "topup"; amount: number } | { kind: "prices" } | null>(null);

  const latestApiKeyRef = useRef(apiKey);
  latestApiKeyRef.current = apiKey;

  const persistApiKey = useCallback(async (nextKey: string): Promise<boolean> => {
    try {
      const ok = await onSaveApiKey(nextKey);
      if (ok) {
        latestApiKeyRef.current = nextKey;
        void refreshGateway().catch(() => {});
      } else if (nextKey) {
        onNotify(imgenaiAccountTitle(), L("保存客户端密钥失败，请检查内置拓展是否已启用", "Failed to save API key"), "failed");
      }
      return ok;
    } catch {
      if (nextKey) {
        onNotify(imgenaiAccountTitle(), L("保存客户端密钥失败", "Failed to save API key"), "failed");
      }
      return false;
    }
  }, [onSaveApiKey, onNotify]);

  const openLoginView = useCallback(async (options: { adding?: boolean; message?: string; phone?: string } = {}) => {
    const adding = Boolean(options.adding);
    setAddingAccount(adding);
    setLoginError(options.message ?? "");
    setPhoneInput(options.phone ?? "");
    setPasswordInput("");
    setSmsCodeInput("");
    setInviteCodeInput("");
    setEnterpriseUserInput("");
    setPhoneMode("login");
    setWxBindTicket("");
    setWxBindStep("choose");
    setWxError("");
    if (options.phone) {
      setLoginTab("phone");
    }
    if (!adding) {
      const stateRes = await callImgenaiAccount<{ accounts?: ImgenaiSavedAccount[] }>("state");
      const saved = stateRes.ok && Array.isArray(stateRes.accounts) ? stateRes.accounts : [];
      setAccounts(saved);
      publishImgenaiAccount({ loggedIn: false, user: null, accounts: saved, sub: null });
    }
    setView("login");
  }, []);

  const loadKeys = useCallback(async () => {
    const result = await callImgenaiAccount<KeysResult>("keys");
    if (result.ok) {
      setKeys(Array.isArray(result.keys) ? result.keys : []);
      setKeysLoaded(true);
      return;
    }
    if (result.code === "SESSION_EXPIRED") {
      await openLoginView({ message: result.message || L("登录已过期，请重新登录", "Session expired"), phone: user?.phone || "" });
    }
  }, [openLoginView, user?.phone]);

  const syncKey = useCallback(async (options: { quiet?: boolean; clearOnFail?: boolean } = {}): Promise<boolean> => {
    const result = await ensureImgenaiKey();
    if (!result.ok) {
      if (options.clearOnFail && result.code && NO_SUBSCRIPTION_CODES.has(result.code)) {
        await persistApiKey("");
      }
      if (!options.quiet || !(result.code && NO_SUBSCRIPTION_CODES.has(result.code))) {
        onNotify(imgenaiAccountTitle(), result.message || L("获取密钥失败", "Failed to fetch API key"), "warning");
      }
      await loadKeys();
      return false;
    }
    const nextKey = (result.key ?? "").trim();
    if (nextKey && nextKey !== latestApiKeyRef.current) {
      if (!(await persistApiKey(nextKey))) return false;
    }
    if (!options.quiet) {
      onNotify(imgenaiAccountTitle(), L("中转密钥已配置", "API key configured"), "ok");
    }
    await loadKeys();
    return true;
  }, [loadKeys, onNotify, persistApiKey]);

  const refreshAccount = useCallback(async (options: { quietError?: boolean } = {}) => {
    setLoadError("");
    const result = await callImgenaiAccount<OverviewResult>("overview");
    if (!result.ok) {
      if (result.code === "SESSION_EXPIRED" || result.code === "NOT_LOGGED_IN") {
        await openLoginView({ message: result.message || "", phone: user?.phone || "" });
        return;
      }
      setLoadError(result.message || L("读取账户信息失败，请稍后重试", "Failed to load account"));
      setView("account");
      if (!options.quietError) {
        onNotify(imgenaiAccountTitle(), result.message || L("读取账户信息失败", "Failed to load account"), "failed");
      }
      return;
    }
    if (!result.loggedIn) {
      await openLoginView();
      return;
    }
    const nextUser = result.user ?? null;
    const nextAccounts = Array.isArray(result.accounts) ? result.accounts : [];
    const nextSub = result.sub ?? {};
    setUser(nextUser);
    setAccounts(nextAccounts);
    setSub(nextSub);
    const wantedPlan = takeRequestedPlan();
    if (wantedPlan) {
      planPickedRef.current = true;
      setSelectedPlan(wantedPlan);
    } else if (!planPickedRef.current) {
      setSelectedPlan(defaultSelectedPlan(nextSub));
    }
    if (takeRequestedCnTopup() && ["unused", "ready"].includes(cnStateOf(nextSub))) {
      setCnDialog({ kind: "topup", amount: defaultCnAmount(cnTopupAmounts(nextSub)) });
    }
    publishImgenaiAccount({ loggedIn: true, user: nextUser, accounts: nextAccounts, sub: nextSub });
    setView("account");

    // 已登录且有有效 GPT 订阅，但本地拓展尚未写入密钥时（例如刚在微信/官网开通），自动补同步。
    if (shouldAutoSyncKey(nextSub, latestApiKeyRef.current)) {
      await syncKey({ quiet: true });
    } else {
      await loadKeys();
    }
  }, [loadKeys, onNotify, openLoginView, syncKey, user?.phone]);

  // 首次挂载拉取账户状态。
  useEffect(() => {
    let active = true;
    void (async () => {
      const stateRes = await callImgenaiAccount<{ loggedIn?: boolean; accounts?: ImgenaiSavedAccount[] }>("state");
      if (!active) return;
      if (stateRes.ok && stateRes.loggedIn) {
        await refreshAccount({ quietError: true });
      } else {
        await openLoginView();
      }
    })();
    return () => {
      active = false;
    };
    // 仅在首次挂载时初始化，避免因 prop 变化重复 boot。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 支付弹窗轮询订单状态（每 3 秒查一次，5 分钟超时自动停止）。
  const activeOrderId = paymentModal?.tradeOrderId ?? null;
  const activeOrderKind = paymentModal?.kind ?? "subscription";
  useEffect(() => {
    if (!activeOrderId) return;
    let disposed = false;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (disposed) return;
      if (Date.now() - startedAt > 5 * 60 * 1000) {
        window.clearInterval(timer);
        setPaymentModal((prev) => (
          prev && prev.tradeOrderId === activeOrderId
            ? { ...prev, timedOut: true, statusText: L("等待超时。如已付款，关闭弹窗后点「刷新」即可，订单会自动到账。", "Timed out. If paid, close this dialog and refresh.") }
            : prev
        ));
        return;
      }
      void callImgenaiAccount<{ status?: string }>("orderStatus", { tradeOrderId: activeOrderId }).then(async (res) => {
        if (disposed) return;
        if (res.ok === false && res.code === "SESSION_EXPIRED") {
          window.clearInterval(timer);
          setPaymentModal(null);
          await openLoginView({ message: L("登录已过期，重新登录后订单会自动到账", "Session expired — sign in again to sync your order"), phone: user?.phone || "" });
          return;
        }
        if (res.ok && res.status === "paid") {
          window.clearInterval(timer);
          setPaymentModal(null);
          onNotify(imgenaiAccountTitle(), activeOrderKind === "pack" ? L("加油包已到账", "Boost pack credited")
            : activeOrderKind === "cn_topup" ? L("国产模型余额已到账", "Balance credited")
            : L("订阅已开通", "Subscription activated"), "ok");
          if (activeOrderKind === "cn_topup") {
            await refreshAccount();
            return;
          }
          planPickedRef.current = false;
          await refreshAccount();
          await syncKey({ quiet: true });
        }
      });
    }, 3000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [activeOrderId, activeOrderKind, onNotify, openLoginView, refreshAccount, syncKey, user?.phone]);

  // Esc 关闭原生弹窗。
  useEffect(() => {
    if (!paymentModal && !packPicker && !cnDialog && !switcherOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (paymentModal) {
        setPaymentModal(null);
        void refreshAccount({ quietError: true });
      } else if (packPicker) {
        setPackPicker(null);
      } else if (cnDialog) {
        setCnDialog(null);
      } else if (switcherOpen) {
        setSwitcherOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paymentModal, packPicker, cnDialog, switcherOpen, refreshAccount]);

  const afterAccountChange = useCallback(async (toastMessage?: string) => {
    planPickedRef.current = false;
    await refreshAccount();
    await syncKey({ quiet: true, clearOnFail: true });
    if (toastMessage) onNotify(imgenaiAccountTitle(), toastMessage, "ok");
  }, [onNotify, refreshAccount, syncKey]);

  // 短信验证码 60 秒倒计时。
  useEffect(() => {
    if (smsCountdown <= 0) return;
    const timer = window.setTimeout(() => setSmsCountdown((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [smsCountdown]);

  const loadWechatLoginQr = useCallback(async () => {
    setWxPhase("loading");
    setWxError("");
    setWxScene("");
    setWxQrDataUrl("");
    setWxBindTicket("");
    setWxBindStep("choose");
    const res = await callImgenaiAccount<WechatQrResult>("wechatLoginQrcode");
    if (!res.ok || !res.scene || !res.qrDataUrl) {
      setWxError(res.message || L("二维码加载失败，请重试或改用手机号登录", "Failed to load QR code"));
      setWxPhase("error");
      return;
    }
    setWxScene(res.scene);
    setWxQrDataUrl(res.qrDataUrl);
    setWxPhase("scan");
  }, []);

  // 进入登录页时探测服务号微信登录是否开放；开放时默认拉取二维码，未开放则自动切到手机号登录。
  useEffect(() => {
    if (view !== "login") return;
    let cancelled = false;
    void (async () => {
      if (wxEnabled === null) {
        const cfg = await callImgenaiAccount<WechatConfigResult>("wechatConfig");
        if (cancelled) return;
        const enabled = Boolean(cfg.ok && cfg.enabled);
        setWxEnabled(enabled);
        setWxName(cfg.name || "");
        if (!enabled) {
          setLoginTab((prev) => (prev === "wechat" ? "phone" : prev));
          return;
        }
        if (loginTab === "wechat") {
          await loadWechatLoginQr();
        }
      } else if (wxEnabled && loginTab === "wechat" && !wxScene && wxPhase !== "need_bind" && wxPhase !== "error") {
        await loadWechatLoginQr();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [view, loginTab, wxEnabled, wxScene, wxPhase, loadWechatLoginQr]);

  // 微信扫码登录轮询（每 2 秒查一次，扫完或切走 Tab 立即停止）。
  useEffect(() => {
    if (view !== "login" || loginTab !== "wechat" || wxPhase !== "scan" || !wxScene) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      if (stopped || document.visibilityState === "hidden") return;
      void callImgenaiAccount<WechatLoginCheckResult>("wechatLoginCheck", { scene: wxScene }).then(async (res) => {
        if (stopped || !res.ok) return;
        if (res.status === "confirmed") {
          stopped = true;
          window.clearInterval(timer);
          setAddingAccount(false);
          const multiple = (res.accounts?.length ?? 0) > 1;
          await afterAccountChange(
            multiple
              ? L(`微信登录成功，已切换到 ${accountDisplayName(res.user)}`, `Signed in as ${accountDisplayName(res.user)}`)
              : L("微信登录成功，已自动同步密钥", "Signed in with WeChat and synced key"),
          );
          return;
        }
        if (res.status === "need_bind" && res.bindTicket) {
          stopped = true;
          window.clearInterval(timer);
          setWxBindTicket(res.bindTicket);
          setWxBindStep("choose");
          setWxPhase("need_bind");
          return;
        }
        if (res.status === "expired") {
          stopped = true;
          window.clearInterval(timer);
          setWxPhase("expired");
          return;
        }
        if (res.status === "error") {
          stopped = true;
          window.clearInterval(timer);
          setWxError(res.message || L("微信扫码失败，请刷新重试", "WeChat sign-in failed"));
          setWxPhase("error");
        }
      });
    }, 2000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [view, loginTab, wxPhase, wxScene, afterAccountChange]);

  const handleSendSmsCode = async () => {
    const phone = phoneInput.trim();
    setLoginError("");
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      setLoginError(L("请先输入有效的 11 位手机号", "Please enter a valid 11-digit phone number"));
      return;
    }
    setBusyAction("sms");
    const res = await callImgenaiAccount("sendCode", { phone });
    setBusyAction(null);
    if (!res.ok) {
      setLoginError(res.message || L("发送验证码失败", "Failed to send verification code"));
      return;
    }
    setSmsCountdown(60);
    onNotify(imgenaiAccountTitle(), res.message || L("验证码已发送，请注意查收短信", "Verification code sent"), "ok");
  };

  const handleLoginSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setLoginError("");

    if (loginTab === "enterprise") {
      const username = enterpriseUserInput.trim();
      const password = passwordInput;
      if (!username || !password) {
        setLoginError(L("请填写企业用户名和密码", "Please enter enterprise username and password"));
        return;
      }
      setBusyAction("login");
      const result = await callImgenaiAccount<{ user?: ImgenaiUser; accounts?: ImgenaiSavedAccount[] }>("enterpriseLogin", { username, password });
      setBusyAction(null);
      setPasswordInput("");
      if (!result.ok) {
        setLoginError(result.message || L("企业登录失败", "Enterprise sign-in failed"));
        return;
      }
      setAddingAccount(false);
      await afterAccountChange(L(`已登录企业账号 ${accountDisplayName(result.user)}`, `Signed in as ${accountDisplayName(result.user)}`));
      return;
    }

    const phone = phoneInput.trim();
    const password = passwordInput;
    if (phoneMode === "register") {
      const smsCode = smsCodeInput.trim();
      const inviteCode = inviteCodeInput.trim();
      if (!/^1[3-9]\d{9}$/.test(phone)) {
        setLoginError(L("请输入有效的 11 位手机号", "Please enter a valid phone number"));
        return;
      }
      if (!smsCode) {
        setLoginError(L("请输入短信验证码", "Please enter the SMS code"));
        return;
      }
      if (password.length < 6) {
        setLoginError(L("请设置至少 6 位登录密码", "Password must be at least 6 characters"));
        return;
      }
      setBusyAction("login");
      const result = await callImgenaiAccount<{ user?: ImgenaiUser; accounts?: ImgenaiSavedAccount[]; message?: string }>("register", {
        phone,
        password,
        smsCode,
        ...(inviteCode ? { inviteCode } : {}),
      });
      setBusyAction(null);
      setPasswordInput("");
      if (!result.ok) {
        setLoginError(result.message || L("注册失败", "Registration failed"));
        return;
      }
      setAddingAccount(false);
      await afterAccountChange(result.message || L("注册成功，已自动登录", "Registered and signed in"));
      return;
    }

    if (phoneMode === "reset") {
      const code = smsCodeInput.trim();
      if (!/^1[3-9]\d{9}$/.test(phone) || !code || password.length < 6) {
        setLoginError(L("请填写手机号、短信验证码及至少 6 位新密码", "Enter phone, SMS code, and a new password (6+ chars)"));
        return;
      }
      setBusyAction("login");
      const result = await callImgenaiAccount<{ message?: string }>("resetPassword", {
        phone,
        code,
        newPassword: password,
      });
      setBusyAction(null);
      setPasswordInput("");
      setSmsCodeInput("");
      if (!result.ok) {
        setLoginError(result.message || L("重置密码失败", "Password reset failed"));
        return;
      }
      setPhoneMode("login");
      onNotify(imgenaiAccountTitle(), result.message || L("密码重置成功，请使用新密码登录", "Password reset — sign in with your new password"), "ok");
      return;
    }

    if (!phone || !password) {
      setLoginError(L("请填写手机号和密码", "Please enter phone number and password"));
      return;
    }
    setBusyAction("login");
    const result = await callImgenaiAccount<{ user?: ImgenaiUser; accounts?: ImgenaiSavedAccount[] }>("login", { phone, password });
    setBusyAction(null);
    setPasswordInput("");
    if (!result.ok) {
      setLoginError(result.message || L("登录失败", "Sign in failed"));
      return;
    }
    setAddingAccount(false);
    const multiple = (result.accounts?.length ?? 0) > 1;
    await afterAccountChange(multiple ? L(`已登录并切换到 ${accountDisplayName(result.user)}`, `Switched to ${accountDisplayName(result.user)}`) : L("登录成功，已自动同步密钥", "Signed in and synced key"));
  };

  const handleWechatRegister = async () => {
    setLoginError("");
    setBusyAction("wx-register");
    const inviteCode = inviteCodeInput.trim();
    const res = await callImgenaiAccount<{ user?: ImgenaiUser; message?: string }>("wechatRegister", {
      bindTicket: wxBindTicket,
      ...(inviteCode ? { inviteCode } : {}),
    });
    setBusyAction(null);
    if (!res.ok) {
      if (res.code === "BIND_EXPIRED") {
        setWxPhase("expired");
      }
      setLoginError(res.message || L("微信创建账号失败，请重新扫码", "Failed to create account with WeChat"));
      return;
    }
    setAddingAccount(false);
    await afterAccountChange(res.message || L("登录成功，已自动同步密钥", "Signed in with WeChat"));
  };

  const handleWechatBindSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setLoginError("");
    const phone = phoneInput.trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      setLoginError(L("请输入有效的 11 位手机号", "Please enter a valid phone number"));
      return;
    }
    const payload: Record<string, unknown> = { bindTicket: wxBindTicket, phone };
    if (wxBindVerifyMode === "password") {
      if (!passwordInput) {
        setLoginError(L("请输入原账号密码", "Please enter your account password"));
        return;
      }
      payload.password = passwordInput;
    } else {
      if (!smsCodeInput.trim()) {
        setLoginError(L("请输入短信验证码", "Please enter the SMS code"));
        return;
      }
      payload.smsCode = smsCodeInput.trim();
    }
    setBusyAction("wx-bind");
    const res = await callImgenaiAccount<{ user?: ImgenaiUser; message?: string }>("wechatBindLogin", payload);
    setBusyAction(null);
    setPasswordInput("");
    if (!res.ok) {
      if (res.code === "BIND_EXPIRED") {
        setWxPhase("expired");
      }
      setLoginError(res.message || L("关联账号失败", "Failed to link account"));
      return;
    }
    setAddingAccount(false);
    await afterAccountChange(res.message || L("已关联原账号并登录", "Account linked and signed in"));
  };

  const handleSwitchAccount = async (id: string) => {
    setSwitcherOpen(false);
    setBusyAction("switch");
    const result = await callImgenaiAccount<{ user?: ImgenaiUser }>("switchAccount", { id });
    setBusyAction(null);
    if (!result.ok) {
      onNotify(imgenaiAccountTitle(), result.message || L("切换账号失败", "Failed to switch account"), "failed");
      return;
    }
    await afterAccountChange(L(`已切换到 ${accountDisplayName(result.user)}`, `Switched to ${accountDisplayName(result.user)}`));
  };

  const handleLogout = async () => {
    const leaving = accountDisplayName(user);
    const confirmed = await appConfirm(
      L("退出当前账号后将清除本地客户端密钥；本机已保存的其它账号不受影响。", "Signing out clears the local client API key. Other saved accounts remain available."),
      { title: L(`退出 ${leaving}？`, `Sign out ${leaving}?`), confirmText: L("退出登录", "Sign out"), danger: true },
    );
    if (!confirmed) return;
    setBusyAction("logout");
    try {
      const result = await callImgenaiAccount<{ loggedIn?: boolean; user?: ImgenaiUser }>("logout");
      setSub(null);
      setKeys([]);
      setKeysLoaded(false);
      setKeysExpanded(false);
      if (result.ok && result.loggedIn) {
        await afterAccountChange(L(`已退出 ${leaving}，切换到 ${accountDisplayName(result.user)}`, `Signed out and switched to ${accountDisplayName(result.user)}`));
        return;
      }
      setUser(null);
      await openLoginView();
      await persistApiKey("");
      await onClearCnKey();
      await image.clear();
      onNotify(imgenaiAccountTitle(), L("已退出登录，客户端密钥已清除，imgenai 已移出供应商池", "Signed out and cleared local API key"), "ok");
    } finally {
      setBusyAction(null);
    }
  };

  const handleFreeTrial = async () => {
    setBusyAction("trial");
    const result = await callImgenaiAccount("freeTrial");
    setBusyAction(null);
    if (!result.ok) {
      onNotify(imgenaiAccountTitle(), result.message || L("领取免费试用失败", "Failed to start trial"), "failed");
      return;
    }
    onNotify(imgenaiAccountTitle(), result.message || L("已开通免费试用", "Free trial activated"), "ok");
    await refreshAccount();
    await syncKey({ quiet: true });
  };

  const handleUseResetCard = async (channel: "gpt" | "gemini") => {
    const isGem = channel === "gemini";
    const cap = isGem ? sub?.gemini_daily_cap_usd : sub?.daily_cap_usd;
    const count = isGem ? Number(sub?.gemini_reset_cards) || 0 : Number(sub?.reset_cards) || 0;
    const confirmed = await appConfirm(
      L(
        `将立即把今日${isGem ? " Gemini 独立" : " GPT / Codex "}额度恢复至 ${formatUsd(cap)}（当前剩余 ${count} 张，每日限用 1 次）。`,
        `Restore today's ${isGem ? "Gemini" : "GPT / Codex"} quota to ${formatUsd(cap)} (${count} remaining, 1 per day).`,
      ),
      {
        title: isGem ? L("使用 Gemini 重置卡？", "Use Gemini reset card?") : L("使用 GPT 重置卡？", "Use GPT reset card?"),
        confirmText: L("确认重置", "Reset now"),
      },
    );
    if (!confirmed) return;
    setBusyAction(`reset-${channel}`);
    const result = await callImgenaiAccount("useResetCard", { channel });
    setBusyAction(null);
    if (!result.ok) {
      onNotify(imgenaiAccountTitle(), result.message || L("使用重置卡失败", "Failed to use reset card"), "failed");
      if (result.code === "SESSION_EXPIRED") await openLoginView({ message: result.message || "", phone: user?.phone || "" });
      return;
    }
    onNotify(imgenaiAccountTitle(), result.message || L("已使用重置卡", "Reset card applied"), "ok");
    await refreshAccount();
  };

  const showPayment = (order: CreateOrderResult, kind: PaymentModalState["kind"], title: string, amount: number | null) => {
    setPaymentModal({
      tradeOrderId: String(order.tradeOrderId ?? ""),
      paymentUrl: String(order.paymentUrl ?? ""),
      qrDataUrl: String(order.qrDataUrl ?? ""),
      kind,
      title,
      amount,
      statusText: L("请使用微信扫码，支付完成后会自动刷新到账。", "Scan with WeChat to pay — status refreshes automatically."),
      timedOut: false,
    });
  };

  const startPayment = async (params: { kind: "subscription"; plan: ImgenaiPlanKey } | { kind: "pack"; packTarget: ImgenaiPackTarget; packKey?: string }) => {
    const actionKey = params.kind === "pack" ? `pack-${params.packTarget}` : "buy-plan";
    setBusyAction(actionKey);
    const result = await callImgenaiAccount<CreateOrderResult>("createOrder", params);
    setBusyAction(null);
    if (!result.ok) {
      onNotify(imgenaiAccountTitle(), result.message || L("创建订单失败", "Failed to create order"), "failed");
      if (result.code === "SESSION_EXPIRED") await openLoginView({ message: result.message || "", phone: user?.phone || "" });
      return;
    }
    const chosen = params.kind === "subscription"
      ? (plans.find((plan) => plan.key === params.plan) ?? plans[0])
      : plans[0];
    const upgrade = params.kind === "subscription" ? planUpgradeOf(sub, chosen.key) : null;
    const packs = params.kind === "pack" ? packsFor(sub, params.packTarget) : [];
    const pack = params.kind === "pack" ? (packs.find((item) => item.key === (params.packKey ?? "")) ?? packs[0]) : undefined;
    const packUsd = pack ? `$${pack.usd} ` : "";
    const amount = params.kind === "pack"
      ? (pack?.price ?? null)
      : upgrade ? upgrade.price : chosen.price;
    const title = params.kind === "pack"
      ? L(`购买 ${packUsd}${PACK_NAMES[params.packTarget]} 加油包`, `${packUsd}${PACK_NAMES[params.packTarget]} Boost Pack`)
      : describePlanAction(sub, chosen).payLabel;

    setPackPicker(null);
    showPayment(result, params.kind, title, amount);
  };

  const topupCn = async (amount: number) => {
    setBusyAction("cn-topup");
    const result = await callImgenaiAccount<CreateOrderResult>("createOrder", { kind: "cn_topup", amount });
    setBusyAction(null);
    if (!result.ok) {
      onNotify(imgenaiAccountTitle(), result.message || L("创建订单失败", "Failed to create order"), "failed");
      if (result.code === "SESSION_EXPIRED") await openLoginView({ message: result.message || "", phone: user?.phone || "" });
      return;
    }
    setCnDialog(null);
    showPayment(result, "cn_topup", L("国产模型充值", "Top up"), amount);
  };

  const buyPack = (target: ImgenaiPackTarget, key: string) =>
    startPayment({ kind: "pack", packTarget: target, ...(key ? { packKey: key } : {}) });

  /** 只有一种规格时直接下单，有多种时先让用户选。 */
  const openPackPicker = (target: ImgenaiPackTarget) => {
    const packs = packsFor(sub, target);
    if (packs.length > 1) setPackPicker({ target, key: packs[0].key });
    else void buyPack(target, packs[0]?.key ?? "");
  };

  const handlePlanSubmit = async () => {
    const chosen = plans.find((plan) => plan.key === selectedPlan) ?? plans[0];
    const action = describePlanAction(sub, chosen);
    if (action.disabled) return;
    if (action.kind === "switch") {
      const sw = planSwitchOf(sub, chosen.key);
      if (!sw?.allowed) return;
      const confirmed = await appConfirm(
        L(
          `${describeSwitchEffect(sub, chosen)}（${describeSwitchLimit(sw)}）。`,
          `Expiry stays unchanged; today's quota is prorated and existing packs are preserved (once every ${sw.cooldown_days || 30} days).`,
        ),
        {
          title: L(`免费切换为${chosen.name}？`, `Switch to ${chosen.name}?`),
          confirmText: L("确认切换", "Confirm switch"),
        },
      );
      if (!confirmed) return;
      setBusyAction("buy-plan");
      const result = await callImgenaiAccount("switchPlan", { targetPlan: chosen.key });
      setBusyAction(null);
      if (!result.ok) {
        onNotify(imgenaiAccountTitle(), result.message || L("切换套餐失败", "Failed to switch plan"), "failed");
        if (result.code === "SESSION_EXPIRED") await openLoginView({ message: result.message || "", phone: user?.phone || "" });
        return;
      }
      onNotify(imgenaiAccountTitle(), result.message || L(`已切换为${chosen.name}`, `Switched to ${chosen.name}`), "ok");
      planPickedRef.current = false;
      await refreshAccount();
      await syncKey({ quiet: true, clearOnFail: true });
      return;
    }
    await startPayment({ kind: "subscription", plan: chosen.key });
  };

  const handleSelectKey = async (item: ImgenaiApiKeyItem) => {
    setBusyAction(`use-key-${item.id}`);
    const result = await callImgenaiAccount<EnsureKeyResult>("selectKey", { id: item.id });
    setBusyAction(null);
    if (!result.ok) {
      onNotify(imgenaiAccountTitle(), result.message || L("改用密钥失败", "Failed to switch key"), "failed");
    } else if (result.key && (await persistApiKey(result.key))) {
      onNotify(imgenaiAccountTitle(), L(`已改用密钥「${result.name || "未命名"}」`, `Now using key "${result.name || "Untitled"}"`), "ok");
    }
    await loadKeys();
  };

  const handleDeleteKey = async (item: ImgenaiApiKeyItem) => {
    const label = item.name || L("未命名", "Untitled");
    const confirmed = await appConfirm(
      L("使用这把密钥的脚本或第三方客户端会立即失效，且无法恢复。", "Any client or script using this key will stop working immediately."),
      { title: L(`删除密钥「${label}」？`, `Delete key "${label}"?`), confirmText: L("确认删除", "Delete"), danger: true },
    );
    if (!confirmed) return;
    setBusyAction(`del-key-${item.id}`);
    const result = await callImgenaiAccount("deleteKey", { id: item.id });
    setBusyAction(null);
    if (result.ok) {
      onNotify(imgenaiAccountTitle(), L(`已删除密钥「${label}」`, `Deleted key "${label}"`), "ok");
    } else {
      onNotify(imgenaiAccountTitle(), result.message || L("删除密钥失败", "Failed to delete key"), "failed");
    }
    await loadKeys();
  };

  const handleCreateKey = async (event: FormEvent) => {
    event.preventDefault();
    const name = newKeyName.trim();
    if (!name) {
      onNotify(imgenaiAccountTitle(), L("请填写密钥名称", "Please enter a key name"), "warning");
      return;
    }
    setBusyAction("create-key");
    const result = await callImgenaiAccount<{ id?: string | number; name?: string }>("createKey", { name });
    setBusyAction(null);
    if (!result.ok) {
      onNotify(imgenaiAccountTitle(), result.message || L("新建密钥失败", "Failed to create key"), "failed");
      return;
    }
    setNewKeyName("");
    if (!latestApiKeyRef.current && result.id != null) {
      const chosen = await callImgenaiAccount<EnsureKeyResult>("selectKey", { id: result.id });
      if (chosen.ok && chosen.key && (await persistApiKey(chosen.key))) {
        onNotify(imgenaiAccountTitle(), L(`已新建并改用密钥「${result.name || name}」`, `Created and selected "${result.name || name}"`), "ok");
        await loadKeys();
        return;
      }
    }
    onNotify(imgenaiAccountTitle(), L(`已新建密钥「${result.name || name}」，点「改用」即可切换`, `Created "${result.name || name}"`), "ok");
    await loadKeys();
  };

  const handleConnectCodex = async () => {
    if (busyAction !== null) return;
    setBusyAction("connect-codex");
    try {
      let current = gatewayPayload;
      if (!imgenaiEntry(current) && !imgenaiCnEntry(current)) {
        const refreshed = await refreshGateway().catch(() => null);
        if (refreshed && refreshed.gateway && Array.isArray(refreshed.pool)) {
          current = refreshed as GatewayPayload;
        }
      }
      const plan = imgenaiCodexBinding(current);
      if ("error" in plan) {
        onNotify(L("还不能接入 Codex", "Can't connect Codex yet"), plan.error, "warning");
        if (plan.manual) onNavigate("codexConnect");
        return;
      }
      const drift = Boolean(current?.agents.find((agent) => agent.agent === "codex")?.drift);
      const res = await invoke<GatewayResult>("save_gateway_binding", {
        agent: "codex",
        binding: plan.binding,
        reconnect: drift,
      });
      publishGatewayPayload(res);
      if (res.status === "ok") {
        onNotify("Codex", L(`已一键接入 imgenai（默认模型 ${plan.binding.model}）`, `Connected Codex to imgenai (${plan.binding.model})`), "ok");
      } else {
        onNotify(L("接入 Codex 失败", "Failed to connect Codex"), res.message || L("请前往接入配置查看", "Check connection settings"), "failed");
      }
    } catch (error) {
      onNotify(L("接入 Codex 失败", "Failed to connect Codex"), String((error as Error)?.message || error), "failed");
    } finally {
      setBusyAction(null);
    }
  };

  const openSite = (hash = "") => {
    void callImgenaiAccount("openSite", { hash });
  };

  /* ── 加载中 ──────────────────────────────────────────────── */
  if (view === "loading") {
    return (
      <div className="imgenai-acct-page">
        <div className="imgenai-acct-card imgenai-acct-block" style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <Loader2 size={16} className="animate-spin" />
          <span className="imgenai-acct-sub">{L("正在读取 imgenai 账户信息…", "Loading imgenai account…")}</span>
        </div>
      </div>
    );
  }

  /* ── 原生登录 / 注册 / 微信扫码 / 企业账号 ───────────────── */
  if (view === "login") {
    const showWechatTab = wxEnabled !== false;
    return (
      <div className="imgenai-acct-page">
        <div className="imgenai-acct-login-wrap">
          <div className="imgenai-acct-login-card">
            <div className="imgenai-acct-login-hero">
              <img alt="" className="imgenai-acct-login-logo" draggable={false} src={APP_LOGO_URL} />
              <h2>
                {addingAccount
                  ? L("添加 imgenai 账号", "Add imgenai Account")
                  : loginTab === "phone" && phoneMode === "register"
                    ? L("注册 imgenai 账号", "Create imgenai Account")
                    : loginTab === "phone" && phoneMode === "reset"
                      ? L("重置登录密码", "Reset Password")
                      : L("登录 imgenai 账号", "Sign in to imgenai")}
              </h2>
              <p>
                {addingAccount
                  ? L("登录后切换到这个账号，原账号仍保存在本机，可随时切回。", "Switches to the new account while keeping existing accounts saved locally.")
                  : L("登录后自动配置中转密钥，直接启动 Codex、Antigravity 与 Claude Code。", "Automatically configures relay keys for Codex, Antigravity and Claude Code.")}
              </p>
            </div>

            {!addingAccount && accounts.length > 0 ? (
              <div className="imgenai-acct-saved">
                <span className="imgenai-acct-saved-label">{L("本机已保存的账号（一键切回）", "Saved accounts on this device")}</span>
                <div className="imgenai-acct-saved-list">
                  {accounts.map((acc) => (
                    <button
                      key={acc.id}
                      className="imgenai-acct-btn is-sm imgenai-acct-tabular"
                      disabled={busyAction !== null}
                      onClick={() => void handleSwitchAccount(acc.id)}
                      type="button"
                    >
                      {accountDisplayName(acc)}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {/* 原生登录方式切换条 */}
            <div className="imgenai-acct-tabs" role="tablist" aria-label={L("登录方式", "Sign-in method")}>
              {showWechatTab ? (
                <button
                  aria-selected={loginTab === "wechat"}
                  className={`imgenai-acct-tab ${loginTab === "wechat" ? "is-active" : ""}`.trim()}
                  onClick={() => {
                    setLoginError("");
                    setLoginTab("wechat");
                    if (wxEnabled && (wxPhase === "expired" || wxPhase === "error" || !wxScene)) {
                      void loadWechatLoginQr();
                    }
                  }}
                  role="tab"
                  type="button"
                >
                  <QrCode size={13} />
                  {L("微信扫码", "WeChat")}
                </button>
              ) : null}
              <button
                aria-selected={loginTab === "phone"}
                className={`imgenai-acct-tab ${loginTab === "phone" ? "is-active" : ""}`.trim()}
                onClick={() => {
                  setLoginError("");
                  setLoginTab("phone");
                }}
                role="tab"
                type="button"
              >
                <Smartphone size={13} />
                {L("手机号", "Phone")}
              </button>
              <button
                aria-selected={loginTab === "enterprise"}
                className={`imgenai-acct-tab ${loginTab === "enterprise" ? "is-active" : ""}`.trim()}
                onClick={() => {
                  setLoginError("");
                  setLoginTab("enterprise");
                }}
                role="tab"
                type="button"
              >
                <Building2 size={13} />
                {L("企业账号", "Enterprise")}
              </button>
            </div>

            {/* Tab 1：微信服务号扫码登录 */}
            {loginTab === "wechat" ? (
              <div className="imgenai-acct-wx-panel">
                {wxPhase === "need_bind" ? (
                  <div className="imgenai-acct-wx-bind-box">
                    <div className="imgenai-acct-wx-bind-banner">
                      {L("扫码成功！这是该微信首次登录，可直接免手机号新建账号，或关联你已有的手机号账号。", "WeChat scanned! Create a new account instantly or link your existing phone account.")}
                    </div>
                    {wxBindStep === "choose" ? (
                      <>
                        <div className="imgenai-acct-field">
                          <label htmlFor="imgenai-wx-invite">{L("邀请码（选填）", "Invite code (optional)")}</label>
                          <input
                            id="imgenai-wx-invite"
                            className="imgenai-acct-input is-sm"
                            placeholder={L("没有可留空", "Leave blank if none")}
                            value={inviteCodeInput}
                            onChange={(event) => setInviteCodeInput(event.target.value)}
                          />
                        </div>
                        {loginError ? <div className="imgenai-acct-error">{loginError}</div> : null}
                        <button
                          className="imgenai-acct-btn is-brand"
                          disabled={busyAction !== null}
                          onClick={() => void handleWechatRegister()}
                          style={{ width: "100%", height: 36 }}
                          type="button"
                        >
                          {busyAction === "wx-register" ? <Loader2 size={14} className="animate-spin" /> : null}
                          {L("直接进入（免手机号新建账号）", "Continue as New Account")}
                        </button>
                        <button
                          className="imgenai-acct-btn"
                          disabled={busyAction !== null}
                          onClick={() => {
                            setLoginError("");
                            setWxBindStep("bind");
                          }}
                          style={{ width: "100%", height: 34 }}
                          type="button"
                        >
                          {L("关联已有手机号账号", "Link Existing Phone Account")}
                        </button>
                        <div style={{ textAlign: "center" }}>
                          <button className="imgenai-acct-link is-muted" onClick={() => void loadWechatLoginQr()} type="button">
                            {L("返回重新扫码", "Scan again")}
                          </button>
                        </div>
                      </>
                    ) : (
                      <form className="imgenai-acct-form" onSubmit={(event) => void handleWechatBindSubmit(event)}>
                        <div className="imgenai-acct-field">
                          <label htmlFor="imgenai-wx-bind-phone">{L("原账号手机号", "Existing phone number")}</label>
                          <input
                            id="imgenai-wx-bind-phone"
                            className="imgenai-acct-input"
                            inputMode="numeric"
                            placeholder={L("请输入原注册手机号", "Registered phone number")}
                            value={phoneInput}
                            onChange={(event) => setPhoneInput(event.target.value)}
                          />
                        </div>
                        <div className="imgenai-acct-inline-toggle">
                          <button
                            className={wxBindVerifyMode === "password" ? "is-active" : undefined}
                            onClick={() => { setWxBindVerifyMode("password"); setLoginError(""); }}
                            type="button"
                          >
                            {L("用密码验证", "Verify by password")}
                          </button>
                          <span>·</span>
                          <button
                            className={wxBindVerifyMode === "sms" ? "is-active" : undefined}
                            onClick={() => { setWxBindVerifyMode("sms"); setLoginError(""); }}
                            type="button"
                          >
                            {L("用短信验证码", "Verify by SMS")}
                          </button>
                        </div>
                        {wxBindVerifyMode === "password" ? (
                          <div className="imgenai-acct-field">
                            <label htmlFor="imgenai-wx-bind-pwd">{L("原账号密码", "Password")}</label>
                            <input
                              id="imgenai-wx-bind-pwd"
                              className="imgenai-acct-input"
                              placeholder={L("请输入登录密码", "Password")}
                              type="password"
                              value={passwordInput}
                              onChange={(event) => setPasswordInput(event.target.value)}
                            />
                          </div>
                        ) : (
                          <div className="imgenai-acct-field">
                            <label htmlFor="imgenai-wx-bind-sms">{L("短信验证码", "SMS code")}</label>
                            <div className="imgenai-acct-code-row">
                              <input
                                id="imgenai-wx-bind-sms"
                                className="imgenai-acct-input"
                                inputMode="numeric"
                                placeholder={L("6 位验证码", "6-digit code")}
                                value={smsCodeInput}
                                onChange={(event) => setSmsCodeInput(event.target.value)}
                              />
                              <button
                                className="imgenai-acct-btn"
                                disabled={busyAction !== null || smsCountdown > 0}
                                onClick={() => void handleSendSmsCode()}
                                type="button"
                              >
                                {smsCountdown > 0 ? `${smsCountdown}s` : L("获取验证码", "Send")}
                              </button>
                            </div>
                          </div>
                        )}
                        {loginError ? <div className="imgenai-acct-error">{loginError}</div> : null}
                        <button
                          className="imgenai-acct-btn is-brand"
                          disabled={busyAction !== null}
                          style={{ width: "100%", height: 36 }}
                          type="submit"
                        >
                          {busyAction === "wx-bind" ? <Loader2 size={14} className="animate-spin" /> : null}
                          {L("关联并登录", "Link & Sign in")}
                        </button>
                        <div className="imgenai-acct-login-foot">
                          <button className="imgenai-acct-link is-muted" onClick={() => setWxBindStep("choose")} type="button">
                            {L("返回上一步", "Back")}
                          </button>
                          <button className="imgenai-acct-link is-muted" onClick={() => void loadWechatLoginQr()} type="button">
                            {L("重新扫码", "New QR")}
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="imgenai-acct-wx-qr-wrap">
                      {wxPhase === "loading" ? (
                        <Loader2 size={22} className="animate-spin" style={{ color: "#64748b" }} />
                      ) : wxQrDataUrl ? (
                        <img alt={L("微信扫码登录二维码", "WeChat Sign-in QR")} src={wxQrDataUrl} />
                      ) : null}
                      {wxPhase === "expired" ? (
                        <div className="imgenai-acct-wx-overlay">
                          <span>{L("二维码已过期", "QR expired")}</span>
                          <button className="imgenai-acct-btn is-sm is-brand" onClick={() => void loadWechatLoginQr()} type="button">
                            {L("点击刷新", "Refresh")}
                          </button>
                        </div>
                      ) : null}
                      {wxPhase === "error" ? (
                        <div className="imgenai-acct-wx-overlay">
                          <span>{L("加载失败", "Load failed")}</span>
                          <button className="imgenai-acct-btn is-sm is-brand" onClick={() => void loadWechatLoginQr()} type="button">
                            {L("重试", "Retry")}
                          </button>
                        </div>
                      ) : null}
                    </div>
                    <div className="imgenai-acct-wx-hint">
                      {wxPhase === "error" && wxError
                        ? wxError
                        : wxName
                          ? L(`打开微信扫一扫，关注服务号「${wxName}」即可登录或注册`, `Scan with WeChat (${wxName}) to sign in or register`)
                          : L("打开微信扫一扫，关注服务号即可一键登录或注册", "Scan with WeChat to sign in or register")}
                    </div>
                    <div className="imgenai-acct-login-foot" style={{ width: "100%" }}>
                      <button
                        className="imgenai-acct-link is-muted"
                        disabled={wxPhase === "loading"}
                        onClick={() => void loadWechatLoginQr()}
                        type="button"
                      >
                        <RefreshCw size={12} />
                        {L("刷新二维码", "Refresh QR")}
                      </button>
                      {addingAccount ? (
                        <button className="imgenai-acct-btn is-sm" onClick={() => void refreshAccount()} type="button">
                          {L("返回", "Back")}
                        </button>
                      ) : null}
                    </div>
                  </>
                )}
              </div>
            ) : (
              /* Tab 2（手机号登录 / 注册 / 找回密码） & Tab 3（企业账号） */
              <form className="imgenai-acct-form" onSubmit={(event) => void handleLoginSubmit(event)}>
                {loginTab === "enterprise" ? (
                  <>
                    <div className="imgenai-acct-field">
                      <label htmlFor="imgenai-ent-user">{L("企业用户名", "Enterprise username")}</label>
                      <input
                        id="imgenai-ent-user"
                        className="imgenai-acct-input"
                        autoComplete="username"
                        placeholder={L("管理员分配的企业用户名", "Enterprise username")}
                        value={enterpriseUserInput}
                        onChange={(event) => setEnterpriseUserInput(event.target.value)}
                      />
                    </div>
                    <div className="imgenai-acct-field">
                      <label htmlFor="imgenai-ent-password">{L("密码", "Password")}</label>
                      <input
                        id="imgenai-ent-password"
                        className="imgenai-acct-input"
                        autoComplete="current-password"
                        placeholder={L("请输入登录密码", "Password")}
                        type="password"
                        value={passwordInput}
                        onChange={(event) => setPasswordInput(event.target.value)}
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <div className="imgenai-acct-field">
                      <label htmlFor="imgenai-login-phone">{L("手机号", "Phone")}</label>
                      <input
                        id="imgenai-login-phone"
                        className="imgenai-acct-input"
                        autoComplete="username"
                        inputMode="numeric"
                        placeholder={phoneMode === "register" ? L("输入 11 位手机号", "11-digit phone number") : L("注册时用的手机号", "Registered phone number")}
                        value={phoneInput}
                        onChange={(event) => setPhoneInput(event.target.value)}
                      />
                    </div>

                    {phoneMode !== "login" ? (
                      <div className="imgenai-acct-field">
                        <label htmlFor="imgenai-login-sms">{L("短信验证码", "SMS code")}</label>
                        <div className="imgenai-acct-code-row">
                          <input
                            id="imgenai-login-sms"
                            className="imgenai-acct-input"
                            inputMode="numeric"
                            placeholder={L("请输入 6 位验证码", "6-digit code")}
                            value={smsCodeInput}
                            onChange={(event) => setSmsCodeInput(event.target.value)}
                          />
                          <button
                            className="imgenai-acct-btn"
                            disabled={busyAction !== null || smsCountdown > 0}
                            onClick={() => void handleSendSmsCode()}
                            type="button"
                          >
                            {busyAction === "sms" ? <Loader2 size={12} className="animate-spin" /> : null}
                            {smsCountdown > 0 ? `${smsCountdown}s` : L("获取验证码", "Send")}
                          </button>
                        </div>
                      </div>
                    ) : null}

                    <div className="imgenai-acct-field">
                      <label htmlFor="imgenai-login-password">
                        {phoneMode === "reset" ? L("新密码（至少 6 位）", "New password (6+ chars)") : phoneMode === "register" ? L("设置密码（至少 6 位）", "Password (6+ chars)") : L("密码", "Password")}
                      </label>
                      <input
                        id="imgenai-login-password"
                        className="imgenai-acct-input"
                        autoComplete={phoneMode === "login" ? "current-password" : "new-password"}
                        placeholder={phoneMode === "login" ? L("请输入登录密码", "Password") : L("至少 6 位字符", "At least 6 characters")}
                        type="password"
                        value={passwordInput}
                        onChange={(event) => setPasswordInput(event.target.value)}
                      />
                    </div>

                    {phoneMode === "register" ? (
                      <div className="imgenai-acct-field">
                        <label htmlFor="imgenai-register-invite">{L("邀请码（选填）", "Invite code (optional)")}</label>
                        <input
                          id="imgenai-register-invite"
                          className="imgenai-acct-input"
                          placeholder={L("没有可留空", "Leave blank if none")}
                          value={inviteCodeInput}
                          onChange={(event) => setInviteCodeInput(event.target.value)}
                        />
                      </div>
                    ) : null}
                  </>
                )}

                {loginError ? <div className="imgenai-acct-error">{loginError}</div> : null}

                <button
                  className="imgenai-acct-btn is-brand"
                  disabled={busyAction !== null}
                  style={{ width: "100%", height: 36 }}
                  type="submit"
                >
                  {busyAction === "login" ? <Loader2 size={14} className="animate-spin" /> : null}
                  {loginTab === "enterprise"
                    ? L("企业账号登录", "Enterprise Sign in")
                    : phoneMode === "register"
                      ? L("注册并自动配置", "Register & configure")
                      : phoneMode === "reset"
                        ? L("确认重置密码", "Reset password")
                        : addingAccount
                          ? L("登录并切换", "Sign in & switch")
                          : L("登录并自动配置", "Sign in & configure")}
                </button>

                <div className="imgenai-acct-login-foot">
                  {loginTab === "phone" ? (
                    <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                      {phoneMode === "login" ? (
                        <>
                          <button className="imgenai-acct-link" onClick={() => { setLoginError(""); setPhoneMode("register"); }} type="button">
                            {L("注册账号", "Register")}
                          </button>
                          <button className="imgenai-acct-link is-muted" onClick={() => { setLoginError(""); setPhoneMode("reset"); }} type="button">
                            {L("忘记密码", "Forgot password")}
                          </button>
                        </>
                      ) : (
                        <button className="imgenai-acct-link" onClick={() => { setLoginError(""); setPhoneMode("login"); }} type="button">
                          {L("返回手机号登录", "Back to Sign in")}
                        </button>
                      )}
                    </div>
                  ) : (
                    <span className="imgenai-acct-sub">{L("使用管理员分配的企业账号密码登录", "Sign in with enterprise credentials")}</span>
                  )}
                  {addingAccount ? (
                    <button className="imgenai-acct-btn is-sm" onClick={() => void refreshAccount()} type="button">
                      {L("返回", "Back")}
                    </button>
                  ) : null}
                </div>
              </form>
            )}
          </div>
        </div>
      </div>
    );
  }

  /* ── 已登录：原生账户中心 ────────────────────────────────── */
  const active = Boolean(sub?.active);
  const showGpt = hasGptPool(sub);
  const showGem = hasGemPool(sub);
  const showClaude = hasClaudePool(sub);
  const pools = quotaPools(sub);
  const claudeFrozen = frozenClaudePack(sub);
  const gptCap = Number(sub?.daily_cap_usd) || 0;
  const gptRem = Number(sub?.daily_remaining_usd);
  const gptUsed = Number(sub?.daily_used_usd);
  const gptCards = Number(sub?.reset_cards) || 0;
  const gptPct = quotaPercent(gptRem, gptCap);

  const gemCap = Number(sub?.gemini_daily_cap_usd) || 0;
  const gemRem = Number(sub?.gemini_daily_remaining_usd);
  const gemUsed = Number(sub?.gemini_daily_used_usd);
  const gemCards = Number(sub?.gemini_reset_cards) || 0;
  const gemPct = quotaPercent(gemRem, gemCap);

  const poolOf = (id: ImgenaiPackTarget) => pools.find((pool) => pool.id === id);
  /** 每份额度右下角那句：在用加油包、有加油包、加油包冻结了；都没有就返回空串。 */
  const packNoteOf = (id: ImgenaiPackTarget) => {
    const pool = poolOf(id);
    if (!pool?.pack) return "";
    const name = PACK_NAMES[id];
    const left = formatUsd(pool.pack);
    if (pool.packFrozen) return L(`${name} 加油包余 ${left}（已冻结，切回或续费 ${name} 档后恢复）`, `${name} pack ${left} (frozen)`);
    return pool.usingPack
      ? L(`今日额度已用完，正在用 ${name} 加油包，余 ${left}`, `Using ${name} pack, ${left} left`)
      : L(`${name} 加油包余 ${left}（0 点不清零）`, `${name} pack ${left}`);
  };

  const canPack = Boolean(sub?.can_buy_pack);
  const hasGptPackBtn = active && sub?.gpt_included !== false && gptCap > 0 && (canPack || Boolean(sub?.pack_eligible));
  const hasGemPackBtn = active && Boolean(sub?.gemini_eligible) && (canPack || Boolean(sub?.pack_eligible));
  const hasClaudePackBtn = showClaude && packsFor(sub, "claude").length > 0;
  const canClaudePack = Boolean(sub?.claude_can_buy_pack);
  const packPriceText = packsFor(sub).map((pack) => L(`¥${pack.price} 得 $${pack.usd}`, `¥${pack.price} / $${pack.usd}`)).join(L("，", ", "));
  const pickerPacks = packPicker ? packsFor(sub, packPicker.target) : [];
  const pickedPack = packPicker ? (pickerPacks.find((pack) => pack.key === packPicker.key) ?? pickerPacks[0]) : undefined;
  const canPickPack = packPicker?.target === "claude" ? canClaudePack : canPack;
  const packWeeklyText = sub?.pack_week_limit && sub.pack_week_limit < 100
    ? L(`近 7 天已买 ${Number(sub.pack_week_bought) || 0}/${sub.pack_week_limit} 次`, `${Number(sub.pack_week_bought) || 0}/${sub.pack_week_limit} bought in 7d`)
    : "";

  const cnState = cnStateOf(sub);
  const cnModels = cnModelsFor(sub);
  const cnAmounts = cnTopupAmounts(sub);
  const cnBalance = Number(sub?.cn_balance_rmb) || 0;
  const cnUsed = Number(sub?.cn_used_rmb) || 0;
  const cnPooled = Boolean(imgenaiCnEntry(gatewayPayload));
  const cnNote = cnState === "locked"
    ? L("需要先开通订阅，开通后就能充值使用", "Available once you have a paid plan")
    : cnState === "frozen" ? L("订阅已到期，余额先冻结，续费后恢复", "Balance is frozen until you renew")
    : cnState === "unused" ? L("充值后，Codex、Claude Code、Antigravity 里都能用国产模型", "Top up to use these models in Codex, Claude Code and Antigravity")
    : cnBalance <= 0 ? L("余额用完了，充值后接着用", "Balance used up — top up to continue")
    : cnPooled ? L("已加到 Codex 的模型列表，使用时保持 imgenai Code 打开", "Added to Codex — keep imgenai Code open while using them")
    : L("正在加到 Codex 的模型列表…", "Adding to Codex…");

  const chosenPlan = plans.find((plan) => plan.key === selectedPlan) ?? plans[0];
  const planAction = describePlanAction(sub, chosenPlan);
  const currentKeyItem = keys.find((item) => item.current);
  const hasConfiguredKey = Boolean(apiKey.trim());
  const codexConnected = codexUsesImgenai(gatewayPayload);
  const codexModel = gatewayPayload?.agents.find((item) => item.agent === "codex")?.defaultModel?.trim() || "";
  /** 没有 GPT 额度、但国产模型能用：也可以接入 Codex。 */
  const cnOnlyReady = !hasConfiguredKey && !showGpt && cnPooled && cnState === "ready";
  const codexUnattached = codexRun.running && codexRun.unattached;
  const agyReady = antigravityRun.canLaunch;

  return (
    <div className="imgenai-acct-page">
      {/* 顶部账号概要条 */}
      <div className="imgenai-acct-head">
        <div className="imgenai-acct-identity">
          <div className="imgenai-acct-title-row">
            <h2 className="imgenai-acct-phone imgenai-acct-tabular">{accountDisplayName(user)}</h2>
            {active || !showClaude ? (
              <span className={`imgenai-acct-pill ${!active ? "is-muted" : sub?.claude_bundled ? "is-claude" : showGem ? "is-gem" : ""}`.trim()}>
                {active ? (sub?.tier_label || L("已订阅", "Active")) : L("未订阅", "No plan")}
              </span>
            ) : null}
            {active && sub?.expire_at ? (
              <span className="imgenai-acct-sub imgenai-acct-tabular">
                {L(`到期 ${formatCnDate(sub.expire_at)}`, `Expires ${formatCnDate(sub.expire_at)}`)}
              </span>
            ) : null}
            {sub?.claude_bundled && Number(sub.claude_reserved_days) > 0 ? (
              <span className="imgenai-acct-sub imgenai-acct-tabular">
                {L(`Claude 专享档剩余 ${sub.claude_reserved_days} 天，到期后接着用`, `Claude plan: ${sub.claude_reserved_days} days saved for later`)}
              </span>
            ) : null}
            {showClaude && !sub?.claude_bundled ? (
              <>
                <span className="imgenai-acct-pill is-claude">{L("Claude 专享档", "Claude plan")}</span>
                <span className="imgenai-acct-sub imgenai-acct-tabular">
                  {L(`到期 ${formatCnDate(sub?.claude_expire_at ?? "")}`, `Expires ${formatCnDate(sub?.claude_expire_at ?? "")}`)}
                </span>
              </>
            ) : null}
          </div>
          <p className="imgenai-acct-sub">
            {L("中转密钥与额度实时同步至 Codex、Antigravity 与 Claude Code", "Relay keys and quotas sync automatically with Codex, Antigravity and Claude Code")}
          </p>
        </div>

        <div className="imgenai-acct-head-actions">
          <button
            className="imgenai-acct-btn"
            disabled={busyAction !== null}
            onClick={() => void refreshAccount()}
            type="button"
          >
            <RefreshCw size={13} className={busyAction === "refresh" ? "animate-spin" : undefined} />
            {L("刷新", "Refresh")}
          </button>
          <button
            className="imgenai-acct-btn"
            disabled={busyAction !== null}
            onClick={() => setSwitcherOpen(true)}
            type="button"
          >
            <Users size={13} />
            {accounts.length > 1 ? L(`切换账号 (${accounts.length})`, `Switch (${accounts.length})`) : L("添加账号", "Add account")}
          </button>
          <button
            className="imgenai-acct-btn is-muted"
            disabled={busyAction !== null}
            onClick={() => void handleLogout()}
            type="button"
          >
            <LogOut size={13} />
            {L("退出", "Sign out")}
          </button>
        </div>
      </div>

      {loadError ? <div className="imgenai-acct-error">{loadError}</div> : null}

      {/* 免费试用（仅未订阅且未领取过） */}
      {!active && !sub?.free_trial_used ? (
        <section className="imgenai-acct-section">
          <div className="imgenai-acct-card">
            <div className="imgenai-acct-row">
              <div className="imgenai-acct-row-main">
                <div className="imgenai-acct-row-title">
                  <Sparkles size={14} style={{ color: "hsl(var(--imgenai-brand-fg))" }} />
                  <span>{L("免费体验 1 天试用", "Start 1-Day Free Trial")}</span>
                </div>
                <div className="imgenai-acct-row-desc">
                  {L("每个账号可免费领取 1 次 1 天试用（每日 $10），领取后自动配置客户端密钥。", "Includes $10 daily quota for 1 day and auto-configures your client key.")}
                </div>
              </div>
              <button
                className="imgenai-acct-btn is-brand"
                disabled={busyAction !== null}
                onClick={() => void handleFreeTrial()}
                type="button"
              >
                {busyAction === "trial" ? <Loader2 size={13} className="animate-spin" /> : null}
                {L("领取免费试用", "Claim Free Trial")}
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {/* 今日额度（GPT / Gemini / Claude 各算各的） */}
      {pools.length || claudeFrozen > 0 ? (
        <section className="imgenai-acct-section">
          <div className="imgenai-acct-section-head">
            <span>{pools.length ? L("今日额度", "Today's Quota") : L("加油包", "Boost Pack")}</span>
            {pools.length ? <span>{L("北京时间每日 00:00 自动恢复", "Resets daily at 00:00 UTC+8")}</span> : null}
          </div>
          <div className="imgenai-acct-card">
            {showGpt ? (
              <div className="imgenai-acct-block">
                <div className="imgenai-acct-quota-top">
                  <div className="imgenai-acct-quota-stat">
                    <span className="imgenai-acct-pill">GPT / Codex</span>
                    <span className="imgenai-acct-quota-amount imgenai-acct-tabular">{formatUsd(gptRem)}</span>
                    {gptCap > 0 ? (
                      <span className="imgenai-acct-quota-cap imgenai-acct-tabular">/ {formatUsd(gptCap)}</span>
                    ) : null}
                  </div>
                  <div className="imgenai-acct-row-actions">
                    {hasGptPackBtn ? (
                      <button
                        className="imgenai-acct-btn is-sm"
                        disabled={!canPack || busyAction !== null}
                        onClick={() => openPackPicker("gpt")}
                        title={!canPack && sub?.pack_next_available_at ? L(`下次可买：${formatCnDate(sub.pack_next_available_at)}`, `Next available: ${formatCnDate(sub.pack_next_available_at)}`) : undefined}
                        type="button"
                      >
                        {busyAction === "pack-gpt" ? <Loader2 size={12} className="animate-spin" /> : null}
                        {showGem || showClaude ? L("买 GPT 加油包", "Buy GPT Pack") : L("买加油包", "Buy Boost Pack")}
                      </button>
                    ) : null}
                    {gptCards > 0 ? (
                      <button
                        className="imgenai-acct-btn is-sm is-brand-outline"
                        disabled={!sub?.can_use_reset_card || busyAction !== null}
                        onClick={() => void handleUseResetCard("gpt")}
                        type="button"
                      >
                        {busyAction === "reset-gpt" ? <Loader2 size={12} className="animate-spin" /> : null}
                        {showGem ? L(`用 GPT 重置卡 (${gptCards})`, `GPT Reset (${gptCards})`) : L(`用重置卡 (${gptCards})`, `Reset Card (${gptCards})`)}
                      </button>
                    ) : null}
                  </div>
                </div>
                <div className="imgenai-acct-bar" aria-hidden="true">
                  <i style={{ width: `${gptPct}%` }} />
                </div>
                <div className="imgenai-acct-quota-meta imgenai-acct-tabular">
                  <span>{Number.isFinite(gptUsed) ? L(`今日已用 ${formatUsd(gptUsed)}`, `Used today ${formatUsd(gptUsed)}`) : ""}</span>
                  <span>
                    {packNoteOf("gpt")
                      || (packPriceText && hasGptPackBtn ? L(`加油包 ${packPriceText}${packWeeklyText ? ` · ${packWeeklyText}` : ""}`, `Pack ${packPriceText}`) : L("当日额度用完后自动消耗加油包", "Boost pack activates after daily quota"))}
                  </span>
                </div>
                {gptCards > 0 && (sub?.reset_card_used_today || sub?.reset_card_next_expire_at) ? (
                  <div className="imgenai-acct-quota-extra">
                    {sub?.reset_card_used_today
                      ? L("今天已用过 GPT 重置卡，明天 0 点后可再用", "GPT reset card already used today")
                      : L(`最近一张 GPT 重置卡 ${formatCnDate(sub?.reset_card_next_expire_at)} 到期`, `Next GPT reset card expires ${formatCnDate(sub?.reset_card_next_expire_at)}`)}
                  </div>
                ) : null}
              </div>
            ) : null}

            {showGem ? (
              <div className="imgenai-acct-block">
                <div className="imgenai-acct-quota-top">
                  <div className="imgenai-acct-quota-stat">
                    <span className="imgenai-acct-pill is-gem">Gemini / Antigravity</span>
                    <span className="imgenai-acct-quota-amount imgenai-acct-tabular">{formatUsd(gemRem)}</span>
                    {gemCap > 0 ? (
                      <span className="imgenai-acct-quota-cap imgenai-acct-tabular">/ {formatUsd(gemCap)}</span>
                    ) : null}
                  </div>
                  <div className="imgenai-acct-row-actions">
                    {hasGemPackBtn ? (
                      <button
                        className="imgenai-acct-btn is-sm"
                        disabled={!canPack || busyAction !== null}
                        onClick={() => openPackPicker("gemini")}
                        title={!canPack && sub?.pack_next_available_at ? L(`下次可买：${formatCnDate(sub.pack_next_available_at)}`, `Next available: ${formatCnDate(sub.pack_next_available_at)}`) : undefined}
                        type="button"
                      >
                        {busyAction === "pack-gemini" ? <Loader2 size={12} className="animate-spin" /> : null}
                        {L("买 Gemini 加油包", "Buy Gemini Pack")}
                      </button>
                    ) : null}
                    {gemCards > 0 ? (
                      <button
                        className="imgenai-acct-btn is-sm is-gem-outline"
                        disabled={!sub?.can_use_gemini_reset_card || busyAction !== null}
                        onClick={() => void handleUseResetCard("gemini")}
                        type="button"
                      >
                        {busyAction === "reset-gemini" ? <Loader2 size={12} className="animate-spin" /> : null}
                        {L(`用 Gemini 重置卡 (${gemCards})`, `Gemini Reset (${gemCards})`)}
                      </button>
                    ) : null}
                  </div>
                </div>
                <div className="imgenai-acct-bar is-gem" aria-hidden="true">
                  <i style={{ width: `${gemPct}%` }} />
                </div>
                <div className="imgenai-acct-quota-meta imgenai-acct-tabular">
                  <span>{Number.isFinite(gemUsed) ? L(`今日已用 ${formatUsd(gemUsed)}`, `Used today ${formatUsd(gemUsed)}`) : ""}</span>
                  <span>
                    {packNoteOf("gemini") || L("独立额度池，不消耗 GPT 额度", "Independent Gemini pool")}
                  </span>
                </div>
                {gemCards > 0 && (sub?.gemini_reset_card_used_today || sub?.gemini_reset_card_next_expire_at) ? (
                  <div className="imgenai-acct-quota-extra">
                    {sub?.gemini_reset_card_used_today
                      ? L("今天已用过 Gemini 重置卡，明天 0 点后可再用", "Gemini reset card already used today")
                      : L(`最近一张 Gemini 重置卡 ${formatCnDate(sub?.gemini_reset_card_next_expire_at)} 到期`, `Next Gemini reset card expires ${formatCnDate(sub?.gemini_reset_card_next_expire_at)}`)}
                  </div>
                ) : null}
              </div>
            ) : null}

            {showClaude ? (
              <div className="imgenai-acct-block">
                <div className="imgenai-acct-quota-top">
                  <div className="imgenai-acct-quota-stat">
                    <span className="imgenai-acct-pill is-claude">Claude</span>
                    <span className="imgenai-acct-quota-amount imgenai-acct-tabular">{formatUsd(sub?.claude_daily_remaining_usd)}</span>
                    <span className="imgenai-acct-quota-cap imgenai-acct-tabular">/ {formatUsd(sub?.claude_daily_cap_usd)}</span>
                  </div>
                  <div className="imgenai-acct-row-actions">
                    {hasClaudePackBtn ? (
                      <button
                        className="imgenai-acct-btn is-sm"
                        disabled={!canClaudePack || busyAction !== null}
                        onClick={() => openPackPicker("claude")}
                        type="button"
                      >
                        {busyAction === "pack-claude" ? <Loader2 size={12} className="animate-spin" /> : null}
                        {sub?.claude_pack_on_sale === false ? L("加油包暂停销售", "Packs paused")
                          : showGpt || showGem ? L("买 Claude 加油包", "Buy Claude Pack") : L("买加油包", "Buy Boost Pack")}
                      </button>
                    ) : null}
                  </div>
                </div>
                <div className="imgenai-acct-bar is-claude" aria-hidden="true">
                  <i style={{ width: `${quotaPercent(sub?.claude_daily_remaining_usd, sub?.claude_daily_cap_usd)}%` }} />
                </div>
                <div className="imgenai-acct-quota-meta imgenai-acct-tabular">
                  <span>{L(`今日已用 ${formatUsd(sub?.claude_daily_used_usd)}`, `Used today ${formatUsd(sub?.claude_daily_used_usd)}`)}</span>
                  <span>{packNoteOf("claude") || L("独立额度池，不消耗 GPT、Gemini 额度", "Independent Claude pool")}</span>
                </div>
              </div>
            ) : null}

            {claudeFrozen > 0 ? (
              <div className="imgenai-acct-block">
                <div className="imgenai-acct-quota-top">
                  <div className="imgenai-acct-quota-stat">
                    <span className="imgenai-acct-pill is-muted">{L("Claude 加油包已冻结", "Claude pack frozen")}</span>
                    <span className="imgenai-acct-quota-amount imgenai-acct-tabular is-dim">{formatUsd(claudeFrozen)}</span>
                  </div>
                </div>
                <div className="imgenai-acct-quota-meta" style={{ marginTop: 9 }}>
                  <span>{L("额度保留着，重新开通 Claude 后自动恢复", "Restored once you have a Claude plan again")}</span>
                </div>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* 国产模型：按人民币余额计费，和每日额度分开 */}
      {cnState !== "hidden" ? (
        <section className="imgenai-acct-section">
          <div className="imgenai-acct-section-head">
            <span>{L("国产模型", "Chinese Models")}</span>
            <span>{L("按实际用量扣余额，不占用套餐额度", "Pay as you go, separate from your plan quota")}</span>
          </div>
          <div className="imgenai-acct-card">
            <div className="imgenai-acct-block">
              <div className="imgenai-acct-quota-top">
                <div className="imgenai-acct-quota-stat">
                  <span className={`imgenai-acct-pill ${cnState === "frozen" ? "is-muted" : "is-cn"}`}>
                    {cnState === "frozen" ? L("余额已冻结", "Balance frozen") : L("余额", "Balance")}
                  </span>
                  <span className={`imgenai-acct-quota-amount imgenai-acct-tabular ${cnState === "frozen" || cnState === "locked" ? "is-dim" : ""}`.trim()}>
                    {formatRmb(cnBalance)}
                  </span>
                </div>
                <div className="imgenai-acct-row-actions">
                  {cnModels.length ? (
                    <button className="imgenai-acct-btn is-sm" onClick={() => setCnDialog({ kind: "prices" })} type="button">
                      {L("价格表", "Prices")}
                    </button>
                  ) : null}
                  <button
                    className="imgenai-acct-btn is-sm is-cn-outline"
                    disabled={cnState === "locked" || cnState === "frozen" || !cnAmounts.length || busyAction !== null}
                    onClick={() => setCnDialog({ kind: "topup", amount: defaultCnAmount(cnAmounts) })}
                    type="button"
                  >
                    {L("充值", "Top up")}
                  </button>
                </div>
              </div>
              <div className="imgenai-acct-quota-meta imgenai-acct-tabular" style={{ marginTop: 9 }}>
                <span>
                  {cnUsed > 0
                    ? L(`今日已用 ${formatRmb(sub?.cn_today_used_rmb ?? 0)} · 累计 ${formatRmb(cnUsed)}`, `Used today ${formatRmb(sub?.cn_today_used_rmb ?? 0)} · total ${formatRmb(cnUsed)}`)
                    : cnModels.length ? L(`${cnModels.map((model) => model.name).slice(0, 3).join("、")} 等 ${cnModels.length} 个模型`, `${cnModels.length} models`) : ""}
                </span>
                <span>{cnNote}</span>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      <ImgenaiImageCard
        image={image}
        onError={(message) => onNotify(L("生图设置没有保存", "Image settings not saved"), message, "failed")}
        onOpenSite={openSite}
      />

      {/* 套餐续费、升级与切换 */}
      <section className="imgenai-acct-section">
        <div className="imgenai-acct-section-head">
          <span>{active ? L("套餐续费、升级或切换", "Renew, Upgrade or Switch Plan") : L("开通订阅", "Choose a Plan")}</span>
          {!canPack && sub?.pack_next_available_at ? (
            <span>{L(`加油包下次可买：${formatCnDate(sub.pack_next_available_at)}`, `Next pack available: ${formatCnDate(sub.pack_next_available_at)}`)}</span>
          ) : null}
        </div>
        <div className="imgenai-acct-card">
          <div className="imgenai-acct-plans">
            {plans.map((plan) => {
              const selected = selectedPlan === plan.key;
              const isCurrent = isCurrentPlan(sub, plan.key);
              const actionForPlan = describePlanAction(sub, plan);
              const dimmed = actionForPlan.kind === "downgrade";
              return (
                <button
                  key={plan.key}
                  className={`imgenai-acct-plan ${plan.gem ? "is-gem" : plan.claude ? "is-claude" : ""} ${selected ? "is-selected" : ""} ${dimmed ? "is-dim" : ""}`.trim()}
                  onClick={() => {
                    planPickedRef.current = true;
                    setSelectedPlan(plan.key);
                  }}
                  type="button"
                >
                  <div className="imgenai-acct-plan-top">
                    <span className="imgenai-acct-plan-name">{plan.name}</span>
                    <span className="imgenai-acct-plan-price imgenai-acct-tabular">
                      ¥{plan.price}
                      <span className="imgenai-acct-plan-unit">/30天</span>
                    </span>
                  </div>
                  <div className="imgenai-acct-plan-desc">
                    <span>{describePlanCardSubtitle(sub, plan)}</span>
                    {isCurrent ? <span className="imgenai-acct-plan-tag">{L("当前", "Current")}</span> : null}
                  </div>
                </button>
              );
            })}
          </div>
          <div className="imgenai-acct-plan-foot">
            <span className="imgenai-acct-plan-note">{planAction.note}</span>
            <button
              className="imgenai-acct-btn is-brand"
              disabled={planAction.disabled || busyAction !== null}
              onClick={() => void handlePlanSubmit()}
              type="button"
            >
              {busyAction === "buy-plan" ? <Loader2 size={13} className="animate-spin" /> : null}
              {planAction.buttonText}
            </button>
          </div>
        </div>
      </section>

      {/* 客户端通道与密钥（行式原生设置卡） */}
      <section className="imgenai-acct-section">
        <div className="imgenai-acct-section-head">
          <span>{L("客户端通道与密钥", "Client Channels & API Keys")}</span>
        </div>
        <div className="imgenai-acct-card">
          <div className="imgenai-acct-row">
            <div className="imgenai-acct-row-main">
              <div className="imgenai-acct-row-title">
                <i className={`imgenai-acct-dot ${codexConnected ? "is-ok" : hasConfiguredKey || showGpt || cnOnlyReady ? "is-warn" : ""}`.trim()} aria-hidden="true" />
                <span>Codex（GPT）</span>
                {codexConnected ? (
                  <span className={`imgenai-acct-pill ${codexRun.running ? "is-ok" : ""}`.trim()}>
                    {codexRun.running ? L("已接入 · 运行中", "Connected · Running") : L("已接入", "Connected")}
                  </span>
                ) : hasConfiguredKey ? (
                  <span className="imgenai-acct-pill">{L("已开通 · 待接入", "Ready to connect")}</span>
                ) : showGpt ? (
                  <span className="imgenai-acct-pill is-muted">{L("待同步密钥", "Key pending")}</span>
                ) : cnOnlyReady ? (
                  <span className="imgenai-acct-pill is-cn">{L("国产模型可用", "Chinese models ready")}</span>
                ) : (
                  <span className="imgenai-acct-pill is-muted">{L("未开通", "Inactive")}</span>
                )}
              </div>
              <div className="imgenai-acct-row-desc">
                {codexConnected ? (
                  <>
                    {codexModel ? (
                      <>
                        {L("默认模型 ", "Model ")}
                        <span className="imgenai-acct-mono">{codexModel}</span>
                        {" · "}
                      </>
                    ) : null}
                    {currentKeyItem?.masked ? (
                      <>
                        {L(`密钥「${currentKeyItem.name || "未命名"}」（`, `Key "${currentKeyItem.name || "Untitled"}" (`)}
                        <span className="imgenai-acct-mono">{currentKeyItem.masked}</span>
                        {"）"}
                      </>
                    ) : hasConfiguredKey ? (
                      <>
                        {L("密钥（", "Key (")}
                        <span className="imgenai-acct-mono">{`${apiKey.slice(0, 6)}…${apiKey.slice(-4)}`}</span>
                        {"）"}
                      </>
                    ) : (
                      L("已通过 imgenai 接入 Codex", "Connected via imgenai")
                    )}
                  </>
                ) : hasConfiguredKey ? (
                  <>
                    {currentKeyItem?.masked ? (
                      <>
                        {L(`密钥「${currentKeyItem.name || "未命名"}」（`, `Key "${currentKeyItem.name || "Untitled"}" (`)}
                        <span className="imgenai-acct-mono">{currentKeyItem.masked}</span>
                        {L("）已同步，点右侧一键将 Codex 接入 imgenai", ") synced — connect Codex in one click")}
                      </>
                    ) : (
                      <>
                        {L("客户端密钥（", "Client key (")}
                        <span className="imgenai-acct-mono">{`${apiKey.slice(0, 6)}…${apiKey.slice(-4)}`}</span>
                        {L("）已同步，点右侧一键将 Codex 接入 imgenai", ") synced — connect Codex in one click")}
                      </>
                    )}
                  </>
                ) : showGpt ? (
                  L("点击「管理密钥」选择或新建一把密钥后，即可一键接入 Codex。", "Expand Manage Keys to select or create a key for Codex.")
                ) : cnOnlyReady ? (
                  L("点右侧一键接入，就能在 Codex 里用国产模型。", "Connect Codex to use the Chinese models.")
                ) : (
                  L("开通标准档、专业档、旗舰档或领取试用后，可一键接入并启动 Codex。", "Subscribe or claim a free trial to connect and launch Codex.")
                )}
              </div>
            </div>
            <div className="imgenai-acct-row-actions">
              {!codexConnected && (hasConfiguredKey || cnOnlyReady) ? (
                <button
                  className="imgenai-acct-btn is-sm is-brand"
                  disabled={busyAction !== null}
                  onClick={() => void handleConnectCodex()}
                  type="button"
                >
                  {busyAction === "connect-codex" ? <Loader2 size={12} className="animate-spin" /> : <Plug size={12} />}
                  {L("一键接入 Codex", "Connect Codex")}
                </button>
              ) : codexConnected ? (
                <button
                  className="imgenai-acct-btn is-sm is-brand"
                  disabled={codexRun.busy || (!codexRun.running && Boolean(codexRun.unavailableReason))}
                  onClick={() => (codexRun.running ? codexRun.onRestart() : codexRun.onStart())}
                  title={codexRun.unavailableReason ?? undefined}
                  type="button"
                >
                  {codexRun.busy ? <Loader2 size={12} className="animate-spin" /> : codexRun.running ? <RotateCcw size={12} /> : <Play size={12} />}
                  {codexUnattached ? L("重启并挂载", "Restart & Attach") : codexRun.running ? L("重启 Codex", "Restart Codex") : L("启动 Codex", "Launch Codex")}
                </button>
              ) : null}
              {(active || keys.length > 0) ? (
                <button
                  className="imgenai-acct-btn is-sm"
                  onClick={() => {
                    setKeysExpanded((prev) => !prev);
                    if (!keysLoaded) void loadKeys();
                  }}
                  type="button"
                >
                  <KeyRound size={12} />
                  {keysExpanded ? L("收起密钥", "Hide Keys") : L(`管理密钥${keysLoaded ? ` (${keys.length})` : ""}`, `Manage Keys${keysLoaded ? ` (${keys.length})` : ""}`)}
                </button>
              ) : null}
              <button
                className="imgenai-acct-btn is-sm"
                onClick={() => onNavigate("codexConnect")}
                type="button"
              >
                {L("接入配置", "Settings")}
                <ChevronRight size={13} />
              </button>
            </div>
          </div>

          {keysExpanded ? (
            <div className="imgenai-acct-keys-drawer">
              {keys.length === 0 ? (
                <div className="imgenai-acct-row-desc">
                  {L("当前账号还没有密钥，可在下方直接新建一把。", "No keys yet — create one below.")}
                </div>
              ) : (
                keys.map((item) => (
                  <div className="imgenai-acct-key-item" key={String(item.id)}>
                    <div style={{ minWidth: 0 }}>
                      <div className="imgenai-acct-key-name">{item.name || L("未命名", "Untitled")}</div>
                      <div className={`imgenai-acct-key-mask ${item.usable ? "imgenai-acct-mono" : ""}`.trim()}>
                        {item.usable ? item.masked : L("网站未返回完整密钥，客户端无法改用", "Full key unavailable for client use")}
                      </div>
                    </div>
                    <div className="imgenai-acct-row-actions">
                      {item.current ? (
                        <span className="imgenai-acct-pill is-ok">{L("正在使用", "In use")}</span>
                      ) : (
                        <>
                          {item.usable ? (
                            <button
                              className="imgenai-acct-btn is-sm"
                              disabled={busyAction !== null}
                              onClick={() => void handleSelectKey(item)}
                              type="button"
                            >
                              {busyAction === `use-key-${item.id}` ? <Loader2 size={12} className="animate-spin" /> : null}
                              {L("改用", "Use")}
                            </button>
                          ) : null}
                          <button
                            className="imgenai-acct-btn is-sm is-danger"
                            disabled={busyAction !== null}
                            onClick={() => void handleDeleteKey(item)}
                            type="button"
                          >
                            {busyAction === `del-key-${item.id}` ? <Loader2 size={12} className="animate-spin" /> : null}
                            {L("删除", "Delete")}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))
              )}

              <form className="imgenai-acct-key-form" onSubmit={(event) => void handleCreateKey(event)}>
                <input
                  className="imgenai-acct-input is-sm"
                  maxLength={30}
                  placeholder={L("新密钥名称，例如：我的 CLI 脚本", "New key name, e.g. My CLI")}
                  value={newKeyName}
                  onChange={(event) => setNewKeyName(event.target.value)}
                />
                <button
                  className="imgenai-acct-btn is-sm is-neutral"
                  disabled={busyAction !== null}
                  type="submit"
                >
                  {busyAction === "create-key" ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
                  {L("新建密钥", "Create")}
                </button>
              </form>
            </div>
          ) : null}

          <div className="imgenai-acct-row">
            <div className="imgenai-acct-row-main">
              <div className="imgenai-acct-row-title">
                <i className={`imgenai-acct-dot ${agyReady ? "is-ok" : sub?.gemini_eligible ? "is-warn" : ""}`.trim()} aria-hidden="true" />
                <span>Antigravity（Gemini 4）</span>
                {agyReady ? (
                  <span className={`imgenai-acct-pill ${antigravityRun.running ? "is-ok" : "is-gem"}`.trim()}>
                    {antigravityRun.running ? L("已就绪 · 运行中", "Ready · Running") : L("已就绪", "Ready")}
                  </span>
                ) : sub?.gemini_eligible ? (
                  <span className="imgenai-acct-pill is-gem">{L("已开通", "Active")}</span>
                ) : (
                  <span className="imgenai-acct-pill is-muted">{L("未开通", "Inactive")}</span>
                )}
              </div>
              <div className="imgenai-acct-row-desc">
                {agyReady
                  ? L("Antigravity 桌面版已就绪，可直接一键启动，或在接入配置里使用 VS Code / agy 命令行。", "Antigravity Desktop ready — launch in one click, or open settings for VS Code / agy CLI.")
                  : sub?.gemini_eligible
                    ? (antigravityRun.hint || L("Gemini 4 通道已开通，支持桌面版、VS Code 与命令行 agy。", "Gemini 4 ready for Desktop, VS Code, or agy CLI."))
                    : L("开通 Gemini 标准档、专享档或旗舰档后，可免登录 Google 一键启动 Antigravity。", "Get a Gemini or Flagship plan to unlock Antigravity.")}
              </div>
            </div>
            <div className="imgenai-acct-row-actions">
              {agyReady ? (
                <button
                  className="imgenai-acct-btn is-sm is-gem"
                  disabled={antigravityRun.busy}
                  onClick={() => antigravityRun.onStart()}
                  title={antigravityRun.hint}
                  type="button"
                >
                  {antigravityRun.busy ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
                  {antigravityRun.running ? L("新窗口启动", "New Window") : L("启动 Antigravity", "Launch Antigravity")}
                </button>
              ) : null}
              <button
                className="imgenai-acct-btn is-sm"
                onClick={() => onNavigate("antigravity")}
                type="button"
              >
                {L("接入配置", "Settings")}
                <ChevronRight size={13} />
              </button>
            </div>
          </div>

          <div className="imgenai-acct-row">
            <div className="imgenai-acct-row-main">
              <div className="imgenai-acct-row-title">
                <i className={`imgenai-acct-dot ${claudeCodeRun.canLaunch ? "is-ok" : showClaude ? "is-warn" : ""}`.trim()} aria-hidden="true" />
                <span>Claude Code（Claude）</span>
                {claudeCodeRun.canLaunch ? (
                  <span className="imgenai-acct-pill is-claude">{L("已就绪", "Ready")}</span>
                ) : showClaude ? (
                  <span className="imgenai-acct-pill is-claude">{L("已开通", "Active")}</span>
                ) : (
                  <span className="imgenai-acct-pill is-muted">{L("未开通", "Inactive")}</span>
                )}
              </div>
              <div className="imgenai-acct-row-desc">
                {claudeCodeRun.canLaunch
                  ? L("Claude Code 已就绪，可直接一键启动，或在接入配置里使用 Claude 桌面版。", "Claude Code ready — launch in one click, or open settings for the desktop app.")
                  : showClaude
                    ? L("Claude 已开通，到接入配置里安装 Claude Code 或接入 Claude 桌面版。", "Claude is active — open settings to install Claude Code or connect the desktop app.")
                    : L("开通含 Claude 的套餐后，可免登录 Anthropic 一键启动 Claude Code 与 Claude 桌面版。", "Get the Claude plan to unlock Claude Code and Claude Desktop.")}
              </div>
            </div>
            <div className="imgenai-acct-row-actions">
              {claudeCodeRun.canLaunch ? (
                <button
                  className="imgenai-acct-btn is-sm is-claude"
                  disabled={claudeCodeRun.busy}
                  onClick={() => claudeCodeRun.onStart()}
                  title={claudeCodeRun.hint}
                  type="button"
                >
                  {claudeCodeRun.busy ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
                  {L("启动 Claude Code", "Launch Claude Code")}
                </button>
              ) : null}
              <button
                className="imgenai-acct-btn is-sm"
                onClick={() => onNavigate("claudeConnect")}
                type="button"
              >
                {L("接入配置", "Settings")}
                <ChevronRight size={13} />
              </button>
            </div>
          </div>

          <div className="imgenai-acct-row">
            <span className="imgenai-acct-row-desc">
              {L("订单记录、申请发票与修改密码可在网页控制台完成", "Billing history, invoices, and password settings on the web")}
            </span>
            <button className="imgenai-acct-link" onClick={() => openSite("")} type="button">
              {L("打开官网", "Open website")}
              <ExternalLink size={12} />
            </button>
          </div>
        </div>
      </section>

      {/* 原生切换账号 Modal */}
      {switcherOpen ? createPortal(
        <div
          className="imgenai-acct-backdrop"
          onClick={(event) => { if (event.target === event.currentTarget) setSwitcherOpen(false); }}
          role="dialog"
          aria-modal="true"
          aria-label={L("切换本机账号", "Switch Account")}
        >
          <div className="imgenai-acct-modal">
            <div className="imgenai-acct-modal-head">
              <h3>{L("切换本机账号", "Switch Saved Account")}</h3>
              <button aria-label={L("关闭", "Close")} className="imgenai-acct-modal-close" onClick={() => setSwitcherOpen(false)} type="button">
                <X size={15} />
              </button>
            </div>
            <div className="imgenai-acct-modal-body">
              <div className="imgenai-acct-switcher-list">
                {accounts.map((acc) => (
                  <button
                    key={acc.id}
                    className={`imgenai-acct-switcher-item ${acc.active ? "is-active" : ""}`.trim()}
                    disabled={Boolean(acc.active) || busyAction !== null}
                    onClick={() => void handleSwitchAccount(acc.id)}
                    type="button"
                  >
                    <span className="imgenai-acct-tabular" style={{ fontSize: 13, fontWeight: 550 }}>
                      {accountDisplayName(acc)}
                    </span>
                    <span style={{ fontSize: 12, color: acc.active ? "hsl(var(--imgenai-brand-fg))" : "hsl(var(--muted-foreground))" }}>
                      {acc.active ? L("当前使用", "Active") : L("切换", "Switch")}
                    </span>
                  </button>
                ))}
              </div>
              <button
                className="imgenai-acct-btn"
                style={{ width: "100%" }}
                onClick={() => {
                  setSwitcherOpen(false);
                  void openLoginView({ adding: true });
                }}
                type="button"
              >
                <Plus size={13} />
                {L("添加其他 imgenai 账号", "Add another account")}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}

      {/* 原生微信扫码支付 Modal */}
      {packPicker && pickedPack ? createPortal(
        <div
          className="imgenai-acct-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) setPackPicker(null);
          }}
          role="dialog"
          aria-modal="true"
          aria-label={L(`购买 ${PACK_NAMES[packPicker.target]} 加油包`, `${PACK_NAMES[packPicker.target]} Boost Pack`)}
        >
          <div className="imgenai-acct-modal">
            <div className="imgenai-acct-modal-head">
              <h3>{L(`购买 ${PACK_NAMES[packPicker.target]} 加油包`, `${PACK_NAMES[packPicker.target]} Boost Pack`)}</h3>
              <button aria-label={L("关闭", "Close")} className="imgenai-acct-modal-close" onClick={() => setPackPicker(null)} type="button">
                <X size={15} />
              </button>
            </div>
            <div className="imgenai-acct-modal-body">
              <div className="imgenai-acct-packs">
                {pickerPacks.map((pack) => (
                  <button
                    key={pack.key}
                    aria-pressed={pack.key === pickedPack.key}
                    className={`imgenai-acct-plan ${packPicker.target === "gemini" ? "is-gem" : packPicker.target === "claude" ? "is-claude" : ""} ${pack.key === pickedPack.key ? "is-selected" : ""}`.trim()}
                    onClick={() => setPackPicker({ target: packPicker.target, key: pack.key })}
                    type="button"
                  >
                    <div className="imgenai-acct-plan-top">
                      <span className="imgenai-acct-pack-usd imgenai-acct-tabular">${pack.usd}</span>
                      {pack.better ? <span className="imgenai-acct-plan-tag">{L("更划算", "Better value")}</span> : null}
                    </div>
                    <span className="imgenai-acct-plan-price imgenai-acct-tabular">¥{pack.price}</span>
                  </button>
                ))}
              </div>
              <div className="imgenai-acct-row-desc">
                {L("当日额度用完后自动使用，0 点不清零，用完为止。", "Used automatically after the daily quota runs out. Never resets at midnight.")}
                {packPicker.target === "claude" ? L(claudePackNote(sub), "") : null}
              </div>
            </div>
            <div className="imgenai-acct-modal-foot">
              <button className="imgenai-acct-btn" onClick={() => setPackPicker(null)} type="button">
                {L("取消", "Cancel")}
              </button>
              <button
                className="imgenai-acct-btn is-brand imgenai-acct-tabular"
                disabled={!canPickPack || busyAction !== null}
                onClick={() => void buyPack(packPicker.target, pickedPack.key)}
                type="button"
              >
                {busyAction === `pack-${packPicker.target}` ? <Loader2 size={13} className="animate-spin" /> : null}
                {L(`微信支付 ¥${pickedPack.price}`, `Pay ¥${pickedPack.price}`)}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}

      {cnDialog ? createPortal(
        <div
          className="imgenai-acct-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) setCnDialog(null);
          }}
          role="dialog"
          aria-modal="true"
          aria-label={cnDialog.kind === "topup" ? L("国产模型充值", "Top up") : L("国产模型价格", "Model prices")}
        >
          <div className={`imgenai-acct-modal ${cnDialog.kind === "prices" ? "is-wide" : ""}`.trim()}>
            <div className="imgenai-acct-modal-head">
              <h3>{cnDialog.kind === "topup" ? L("国产模型充值", "Top up") : L("国产模型价格", "Model prices")}</h3>
              <button aria-label={L("关闭", "Close")} className="imgenai-acct-modal-close" onClick={() => setCnDialog(null)} type="button">
                <X size={15} />
              </button>
            </div>
            {cnDialog.kind === "topup" ? (
              <>
                <div className="imgenai-acct-modal-body">
                  <div className="imgenai-acct-packs is-three">
                    {cnAmounts.map((amount) => (
                      <button
                        key={amount}
                        aria-pressed={amount === cnDialog.amount}
                        className={`imgenai-acct-plan is-cn ${amount === cnDialog.amount ? "is-selected" : ""}`.trim()}
                        onClick={() => setCnDialog({ kind: "topup", amount })}
                        type="button"
                      >
                        <span className="imgenai-acct-pack-usd imgenai-acct-tabular">¥{amount}</span>
                      </button>
                    ))}
                  </div>
                  <div className="imgenai-acct-row-desc">
                    {L("用多少扣多少，余额不清零。订阅到期后余额先冻结，续费后恢复。", "Pay as you go; the balance never resets. It is frozen when your plan expires and restored on renewal.")}
                  </div>
                </div>
                <div className="imgenai-acct-modal-foot">
                  <button className="imgenai-acct-btn" onClick={() => setCnDialog(null)} type="button">
                    {L("取消", "Cancel")}
                  </button>
                  <button
                    className="imgenai-acct-btn is-brand imgenai-acct-tabular"
                    disabled={busyAction !== null}
                    onClick={() => void topupCn(cnDialog.amount)}
                    type="button"
                  >
                    {busyAction === "cn-topup" ? <Loader2 size={13} className="animate-spin" /> : null}
                    {L(`微信支付 ¥${cnDialog.amount}`, `Pay ¥${cnDialog.amount}`)}
                  </button>
                </div>
              </>
            ) : (
              <div className="imgenai-acct-modal-body">
                <table className="imgenai-acct-prices imgenai-acct-tabular">
                  <thead>
                    <tr>
                      <th>{L("模型", "Model")}</th>
                      <th>{L("输入", "Input")}</th>
                      <th>{L("输出", "Output")}</th>
                      <th>{L("缓存命中", "Cached")}</th>
                    </tr>
                  </thead>
                  {cnModels.map((model) => (
                    <tbody key={model.id}>
                      <tr>
                        <td>
                          {model.name}
                          {model.offPeak ? <span className="imgenai-acct-prices-when">{L("忙时", "Peak")}</span> : null}
                        </td>
                        <td>{formatRmbPrice(model.price.input)}</td>
                        <td>{formatRmbPrice(model.price.output)}</td>
                        <td>{formatRmbPrice(model.price.cache)}</td>
                      </tr>
                      {model.offPeak ? (
                        <tr className="is-off-peak">
                          <td><span className="imgenai-acct-prices-when">{L("闲时", "Off-peak")}</span></td>
                          <td>{formatRmbPrice(model.offPeak.input)}</td>
                          <td>{formatRmbPrice(model.offPeak.output)}</td>
                          <td>{formatRmbPrice(model.offPeak.cache)}</td>
                        </tr>
                      ) : null}
                    </tbody>
                  ))}
                </table>
                <div className="imgenai-acct-row-desc">
                  <div>{L("以上为每百万 tokens 的价格", "Prices per million tokens")}</div>
                  {sub?.cn_peak_note && cnModels.some((model) => model.offPeak) ? <div>{sub.cn_peak_note}</div> : null}
                </div>
              </div>
            )}
          </div>
        </div>,
        document.body,
      ) : null}

      {paymentModal ? createPortal(
        <div
          className="imgenai-acct-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setPaymentModal(null);
              void refreshAccount({ quietError: true });
            }
          }}
          role="dialog"
          aria-modal="true"
          aria-label={paymentModal.title}
        >
          <div className="imgenai-acct-modal">
            <div className="imgenai-acct-modal-head">
              <h3 className="imgenai-acct-tabular">
                {paymentModal.amount != null ? `${paymentModal.title} · ¥${paymentModal.amount}` : paymentModal.title}
              </h3>
              <button
                aria-label={L("关闭", "Close")}
                className="imgenai-acct-modal-close"
                onClick={() => {
                  setPaymentModal(null);
                  void refreshAccount({ quietError: true });
                }}
                type="button"
              >
                <X size={15} />
              </button>
            </div>
            <div className="imgenai-acct-modal-body">
              <div className="imgenai-acct-qr-box">
                {paymentModal.qrDataUrl ? (
                  <div className="imgenai-acct-qr-frame">
                    <img alt={L("微信支付二维码", "WeChat Pay QR")} src={paymentModal.qrDataUrl} />
                  </div>
                ) : (
                  <div className="imgenai-acct-row-desc">
                    {L("二维码未能加载，请点下方「在浏览器打开」完成支付。", "QR code failed to load — click Open in Browser below.")}
                  </div>
                )}
                <div className="imgenai-acct-row-desc" style={{ maxWidth: 300 }}>
                  {paymentModal.statusText}
                </div>
              </div>
            </div>
            <div className="imgenai-acct-modal-foot">
              {paymentModal.paymentUrl ? (
                <button
                  className="imgenai-acct-btn"
                  onClick={() => void callImgenaiAccount("openUrl", { url: paymentModal.paymentUrl })}
                  type="button"
                >
                  <ExternalLink size={12} />
                  {L("在浏览器打开", "Open in Browser")}
                </button>
              ) : null}
              <button
                className="imgenai-acct-btn is-brand"
                onClick={() => {
                  setPaymentModal(null);
                  void refreshAccount();
                }}
                type="button"
              >
                {L("完成 / 返回", "Done")}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}
