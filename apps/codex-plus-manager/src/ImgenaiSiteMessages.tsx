/**
 * imgenai 站内信：启动 / 登录后自动弹出未读公告（与网页端共用已读状态），
 * 同时支持从侧栏「站内信」入口随时打开查看历史公告。
 *
 * 复用内置拓展 `imgenai-account` 的 Rust 后台方法（`unreadMessages` / `messages` / `readMessage` / `openSite` / `openUrl`），
 * 不新增 Tauri 命令，不改上游翻译表。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { Bell, CheckCircle2, ExternalLink, Loader2, RefreshCw, X } from "lucide-react";
import { getLanguage } from "./i18n";
import { IMGENAI_ACCOUNT_KEY } from "./imgenai-guide-model";
import {
  filterPopupMessages,
  formatMessageDate,
  MESSAGE_FOCUS_THROTTLE_MS,
  MESSAGE_POLL_INTERVAL_MS,
  messageTone,
  normalizeMessages,
  splitMessageContent,
  wxSeenKey,
  type SiteMessage,
} from "./imgenai-messages-model";
import "./ImgenaiSiteMessages.css";

const L = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);

export const siteMessagesLabel = () => L("站内信", "Announcements");

type MessagesApiResult = {
  ok?: boolean;
  loggedIn?: boolean;
  accountId?: string | null;
  site?: string;
  messages?: unknown[];
  message?: string;
};

function callAccount<T>(method: string, params: Record<string, unknown> = {}) {
  return invoke<T>("extension_manager_backend_call", { key: IMGENAI_ACCOUNT_KEY, method, params });
}

type WechatMeResult = {
  ok?: boolean;
  loggedIn?: boolean;
  enabled?: boolean;
  name?: string;
  bound?: boolean;
  enterprise?: boolean;
  phone?: string;
};

type WechatQrResult = {
  ok?: boolean;
  scene?: string;
  qrDataUrl?: string;
  message?: string;
};

type WechatCheckResult = {
  ok?: boolean;
  status?: string;
  confirmTicket?: string;
  message?: string;
};

type WechatConfirmResult = {
  ok?: boolean;
  bound?: boolean;
  code?: string;
  message?: string;
};

function maskPhone(phone: string): string {
  const s = phone.trim();
  if (s.length >= 7) return `${s.slice(0, 3)}****${s.slice(-4)}`;
  return s || L("当前账号", "this account");
}

/**
 * 站内信顶部的微信扫码绑定卡片（二维码在上、公告正文在下，打开弹窗第一眼即可直接扫码）。
 */
function WechatBindCard({ onOpenSite }: { onOpenSite: () => void }) {
  const [me, setMe] = useState<WechatMeResult | null>(null);
  const [phase, setPhase] = useState<"loading" | "scan" | "expired" | "confirm" | "done" | "declined" | "error">("loading");
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [scene, setScene] = useState("");
  const [confirmTicket, setConfirmTicket] = useState("");
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState("");

  const loadQr = useCallback(async () => {
    setPhase("loading");
    setErrMsg("");
    setScene("");
    setQrDataUrl("");
    try {
      const qr = await callAccount<WechatQrResult>("wechatBindQrcode");
      if (!qr || qr.ok === false || !qr.scene || !qr.qrDataUrl) {
        setErrMsg(qr?.message || L("二维码加载失败，可前往官网扫码绑定", "Failed to load QR code"));
        setPhase("error");
        return;
      }
      setScene(qr.scene);
      setQrDataUrl(qr.qrDataUrl);
      setPhase("scan");
    } catch (error) {
      setErrMsg(String((error as Error)?.message || error));
      setPhase("error");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void callAccount<WechatMeResult>("wechatMe")
      .then((res) => {
        if (cancelled) return;
        setMe(res);
        if (res?.ok && res.enabled && !res.enterprise) {
          if (res.bound) setPhase("done");
          else void loadQr();
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [loadQr]);

  // 扫码状态轮询（每 2.5 秒查一次，扫完即停）。
  useEffect(() => {
    if (phase !== "scan" || !scene) return;
    let stopped = false;
    const timer = window.setInterval(async () => {
      if (stopped) return;
      try {
        const res = await callAccount<WechatCheckResult>("wechatCheck", { scene });
        if (stopped || !res || res.ok === false) return;
        if (res.status === "need_confirm" && res.confirmTicket) {
          stopped = true;
          setConfirmTicket(res.confirmTicket);
          setPhase("confirm");
        } else if (res.status === "bound") {
          stopped = true;
          setPhase("done");
        } else if (res.status === "expired") {
          stopped = true;
          setPhase("expired");
        } else if (res.status === "error") {
          stopped = true;
          setErrMsg(res.message || L("扫码绑定失败，请重试", "WeChat bind failed"));
          setPhase("error");
        }
      } catch {
        // 瞬时网络抖动忽略，下个周期继续轮询。
      }
    }, 2500);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [phase, scene]);

  const handleDecide = async (match: boolean) => {
    if (busy || !confirmTicket) return;
    setBusy(true);
    setErrMsg("");
    try {
      const res = await callAccount<WechatConfirmResult>("wechatBindConfirm", { confirmTicket, match });
      if (res?.ok) {
        setPhase(res.bound ? "done" : "declined");
      } else if (res?.code === "BIND_EXPIRED") {
        setErrMsg(res.message || L("确认已超时，请重新扫码", "Expired, please scan again"));
        void loadQr();
      } else {
        setErrMsg(res?.message || L("操作失败，请重试", "Operation failed"));
      }
    } catch (error) {
      setErrMsg(String((error as Error)?.message || error));
    } finally {
      setBusy(false);
    }
  };

  if (!me || !me.ok || !me.enabled || me.enterprise) return null;

  const wxName = me.name ? `「${me.name}」` : L("服务号", "WeChat Service Account");

  if (phase === "done") {
    return (
      <div className="imgenai-msg-wx-card is-bound">
        <CheckCircle2 size={15} />
        <span>{L("你的账号已绑定微信，可及时接收服务号通知与额度预警", "WeChat is bound to your account")}</span>
      </div>
    );
  }

  if (phase === "declined") {
    return (
      <div className="imgenai-msg-wx-card">
        <div className="imgenai-msg-wx-title">{L("未绑定微信", "Not bound")}</div>
        <div className="imgenai-msg-wx-sub">
          {L(`已关注${wxName}，账号不受影响；之后可随时在官网侧栏重新绑定。`, "You can bind later anytime on imgenai.net.")}
        </div>
      </div>
    );
  }

  if (phase === "confirm") {
    return (
      <div className="imgenai-msg-wx-card">
        <div className="imgenai-msg-wx-confirm">
          <div className="imgenai-msg-wx-title">{L(`扫码成功，已关注${wxName}`, "QR scanned successfully")}</div>
          <div className="imgenai-msg-wx-sub">
            {L(
              `这个微信绑定的手机号，和你当前账号（${maskPhone(me.phone || "")}）是同一个吗？确认是同一个才会完成绑定。`,
              `Does this WeChat use the same phone as ${maskPhone(me.phone || "")}? Confirm to complete binding.`,
            )}
          </div>
          {errMsg ? <div className="imgenai-msg-wx-err">{errMsg}</div> : null}
          <div className="imgenai-msg-wx-confirm-actions">
            <button className="imgenai-msg-btn-ghost" disabled={busy} onClick={() => void handleDecide(false)} type="button">
              {L("不是同一个", "Not the same")}
            </button>
            <button className="imgenai-msg-btn-primary" disabled={busy} onClick={() => void handleDecide(true)} type="button">
              {busy ? L("处理中…", "Binding…") : L("是同一个，绑定", "Yes, bind")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="imgenai-msg-wx-card">
      <div className="imgenai-msg-wx-qr-wrap">
        {phase === "loading" ? (
          <Loader2 size={22} className="spin" />
        ) : qrDataUrl ? (
          <>
            <img alt={L("微信绑定二维码", "WeChat bind QR")} className="imgenai-msg-wx-qr" src={qrDataUrl} />
            {phase === "expired" ? (
              <div className="imgenai-msg-wx-overlay">
                <span>{L("二维码已过期", "QR expired")}</span>
                <button className="imgenai-msg-btn-primary" onClick={() => void loadQr()} type="button">
                  <RefreshCw size={12} />
                  <span>{L("刷新二维码", "Refresh")}</span>
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <div className="imgenai-msg-wx-overlay">
            <button className="imgenai-msg-btn-ghost" onClick={() => void loadQr()} type="button">
              <RefreshCw size={12} />
              <span>{L("重试", "Retry")}</span>
            </button>
          </div>
        )}
      </div>
      <div className="imgenai-msg-wx-title">{L(`微信扫码关注${wxName}并绑定`, `Scan with WeChat to bind ${wxName}`)}</div>
      <div className="imgenai-msg-wx-sub">
        {L("扫码后直接在当前窗口确认手机号即可完成绑定", "Scan and confirm right here in this dialog")}
      </div>
      {errMsg ? (
        <div className="imgenai-msg-wx-err">
          {errMsg}{" "}
          <button className="imgenai-msg-link" onClick={onOpenSite} type="button">
            {L("前往官网扫码", "Bind on website")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function RichMessageBody({ content, onOpenUrl }: { content: string; onOpenUrl: (url: string) => void }) {
  const segments = splitMessageContent(content);
  return (
    <>
      {segments.map((seg, index) =>
        seg.kind === "link" ? (
          <button
            className="imgenai-msg-link"
            key={`${seg.url}-${index}`}
            onClick={() => onOpenUrl(seg.url)}
            type="button"
          >
            {seg.url}
          </button>
        ) : (
          <span key={index}>{seg.text}</span>
        ),
      )}
    </>
  );
}

export function ImgenaiSiteMessages({
  blocked = false,
  inboxOpen = false,
  onCloseInbox,
  onOpenAccount,
  onUnreadCountChange,
  refreshKey = "",
}: {
  /** 欢迎卡 / 使用模式弹窗打开时暂缓弹出，关闭后再显示，避免双遮罩叠层。 */
  blocked?: boolean;
  /** 侧栏点击「站内信」打开的历史公告列表弹窗。 */
  inboxOpen?: boolean;
  onCloseInbox?: () => void;
  onOpenAccount?: () => void;
  onUnreadCountChange?: (count: number) => void;
  /** 路由或拓展页变化时传入：从账户页离开后立即检测是否刚登录/切换了账号。 */
  refreshKey?: string;
}) {
  const [popupQueue, setPopupQueue] = useState<SiteMessage[]>([]);
  const [popupIdx, setPopupIdx] = useState(0);
  const [submitting, setSubmitting] = useState(false);

  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxLoggedIn, setInboxLoggedIn] = useState<boolean | null>(null);
  const [inboxList, setInboxList] = useState<SiteMessage[]>([]);
  const [inboxError, setInboxError] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const accountIdRef = useRef<string | null>(null);
  const dismissedIdsRef = useRef<Set<number>>(new Set());
  const wxSeenKeysRef = useRef<Set<string>>(new Set());
  const lastCheckAtRef = useRef<number>(0);
  const checkingRef = useRef<boolean>(false);

  const openUrl = useCallback((url: string) => {
    void callAccount("openUrl", { url }).catch(() => {});
  }, []);

  const openSite = useCallback((hash = "") => {
    void callAccount("openSite", hash ? { hash } : {}).catch(() => {});
  }, []);

  const checkUnread = useCallback(async (force = false) => {
    if (checkingRef.current) return;
    const now = Date.now();
    if (!force && now - lastCheckAtRef.current < 15_000) return;
    checkingRef.current = true;
    lastCheckAtRef.current = now;
    try {
      const res = await callAccount<MessagesApiResult>("unreadMessages");
      if (!res || res.ok === false || !res.loggedIn) {
        accountIdRef.current = null;
        setPopupQueue([]);
        setPopupIdx(0);
        onUnreadCountChange?.(0);
        return;
      }
      const nextAccountId = res.accountId ? String(res.accountId) : null;
      if (accountIdRef.current && nextAccountId && accountIdRef.current !== nextAccountId) {
        // 切换账号后清空上一账号的本会话已关记录。
        dismissedIdsRef.current.clear();
      }
      accountIdRef.current = nextAccountId;
      const incoming = normalizeMessages(res.messages);
      const filtered = filterPopupMessages(incoming, dismissedIdsRef.current, wxSeenKeysRef.current, nextAccountId);
      setPopupQueue((prev) => {
        if (prev.length > 0 && filtered.length > 0 && prev.map((m) => m.id).join(",") === filtered.map((m) => m.id).join(",")) {
          return prev;
        }
        setPopupIdx(0);
        return filtered;
      });
      onUnreadCountChange?.(filtered.length);
    } catch {
      // 站内信拉取失败不应影响客户端主流程。
    } finally {
      checkingRef.current = false;
    }
  }, [onUnreadCountChange]);

  // 启动后延迟 800ms 拉一次，之后每 30 分钟静默轮询；窗口切回前台超过 5 分钟也补查一次。
  useEffect(() => {
    const startTimer = window.setTimeout(() => void checkUnread(true), 800);
    const interval = window.setInterval(() => void checkUnread(true), MESSAGE_POLL_INTERVAL_MS);
    const onFocus = () => {
      if (Date.now() - lastCheckAtRef.current >= MESSAGE_FOCUS_THROTTLE_MS) {
        void checkUnread(true);
      }
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearTimeout(startTimer);
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [checkUnread]);

  // 切换路由（例如刚在「imgenai 账户」登录或切换完账号）或账户态 revision 变化时补查一次。
  const prevRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    if (prevRefreshKeyRef.current === refreshKey) return;
    const prev = prevRefreshKeyRef.current;
    const prevRev = prev.split(":")[2] ?? "";
    const nextRev = refreshKey.split(":")[2] ?? "";
    const cameFromAccount = prev.startsWith("account:") || prev.includes(IMGENAI_ACCOUNT_KEY);
    prevRefreshKeyRef.current = refreshKey;
    if (cameFromAccount || (prevRev && nextRev && prevRev !== nextRev)) {
      void checkUnread(true);
    }
  }, [refreshKey, checkUnread]);

  const loadInbox = useCallback(async () => {
    setInboxLoading(true);
    setInboxError("");
    try {
      const res = await callAccount<MessagesApiResult>("messages");
      if (!res || res.ok === false) {
        setInboxError(res?.message || L("加载站内信失败，请稍后重试", "Failed to load announcements"));
        return;
      }
      if (!res.loggedIn) {
        setInboxLoggedIn(false);
        setInboxList([]);
        onUnreadCountChange?.(0);
        return;
      }
      setInboxLoggedIn(true);
      const list = normalizeMessages(res.messages);
      setInboxList(list);
      if (list.length > 0) {
        setExpandedId((prev) => (prev && list.some((m) => m.id === prev) ? prev : list[0].id));
      }
      onUnreadCountChange?.(list.filter((m) => !m.isRead).length);
    } catch (error) {
      setInboxError(String((error as Error)?.message || error));
    } finally {
      setInboxLoading(false);
    }
  }, [onUnreadCountChange]);

  useEffect(() => {
    if (inboxOpen) {
      void loadInbox();
    }
  }, [inboxOpen, loadInbox]);

  const markRead = useCallback(async (msg: SiteMessage) => {
    dismissedIdsRef.current.add(msg.id);
    if (msg.wxBind) {
      wxSeenKeysRef.current.add(wxSeenKey(accountIdRef.current, msg.id));
    }
    try {
      await callAccount("readMessage", { id: msg.id });
    } catch {
      // 网络失败仍先关掉弹窗，避免卡住用户界面。
    }
  }, []);

  const currentPopup = !blocked && !inboxOpen ? popupQueue[popupIdx] ?? null : null;

  const handleClosePopup = useCallback(async () => {
    if (!currentPopup || submitting) return;
    setSubmitting(true);
    try {
      await markRead(currentPopup);
      const remaining = popupQueue.length - (popupIdx + 1);
      if (popupIdx + 1 < popupQueue.length) {
        setPopupIdx(popupIdx + 1);
        onUnreadCountChange?.(remaining);
      } else {
        setPopupQueue([]);
        setPopupIdx(0);
        onUnreadCountChange?.(0);
      }
    } finally {
      setSubmitting(false);
    }
  }, [currentPopup, submitting, markRead, popupQueue.length, popupIdx, onUnreadCountChange]);

  const handleSelectInboxItem = useCallback(
    async (msg: SiteMessage) => {
      setExpandedId((prev) => (prev === msg.id ? null : msg.id));
      if (!msg.isRead) {
        setInboxList((prev) => {
          const next = prev.map((item) => (item.id === msg.id ? { ...item, isRead: true } : item));
          onUnreadCountChange?.(next.filter((item) => !item.isRead).length);
          return next;
        });
        setPopupQueue((prev) => prev.filter((item) => item.id !== msg.id));
        await markRead(msg);
      }
    },
    [markRead, onUnreadCountChange],
  );

  // ESC 关闭弹窗（自动弹窗按「我知道了」处理；站内信中心直接关闭）。
  useEffect(() => {
    if (!currentPopup && !inboxOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (inboxOpen) onCloseInbox?.();
      else if (currentPopup) void handleClosePopup();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [currentPopup, inboxOpen, onCloseInbox, handleClosePopup]);

  if (typeof document === "undefined") return null;

  if (inboxOpen) {
    return createPortal(
      <div className="imgenai-msg-backdrop" onClick={() => onCloseInbox?.()} role="dialog" aria-modal="true" aria-label={siteMessagesLabel()}>
        <div className="imgenai-msg-dialog is-inbox" onClick={(e) => e.stopPropagation()}>
          <div className="imgenai-msg-head is-inbox-head">
            <h3 className="imgenai-msg-inbox-title">
              <Bell size={16} />
              <span>{siteMessagesLabel()}</span>
            </h3>
            <div className="imgenai-msg-head-actions">
              <button
                className="imgenai-msg-icon-btn"
                disabled={inboxLoading}
                onClick={() => void loadInbox()}
                title={L("刷新", "Refresh")}
                type="button"
              >
                <RefreshCw size={14} className={inboxLoading ? "spin" : undefined} />
              </button>
              <button
                className="imgenai-msg-icon-btn"
                onClick={() => onCloseInbox?.()}
                title={L("关闭", "Close")}
                type="button"
              >
                <X size={15} />
              </button>
            </div>
          </div>

          <div className="imgenai-msg-list">
            {inboxLoading && inboxList.length === 0 ? (
              <div className="imgenai-msg-empty">
                <Loader2 size={18} className="spin" />
              </div>
            ) : inboxLoggedIn === false ? (
              <div className="imgenai-msg-empty">
                <p>{L("登录 imgenai 账户后即可查看站内公告与重要通知", "Sign in to your imgenai account to view announcements")}</p>
                {onOpenAccount ? (
                  <button
                    className="imgenai-msg-btn-primary"
                    onClick={() => {
                      onCloseInbox?.();
                      onOpenAccount();
                    }}
                    type="button"
                  >
                    {L("去登录 imgenai 账户", "Open imgenai account")}
                  </button>
                ) : null}
              </div>
            ) : inboxError ? (
              <div className="imgenai-msg-empty">
                <p>{inboxError}</p>
                <button className="imgenai-msg-btn-ghost" onClick={() => void loadInbox()} type="button">
                  {L("重试", "Retry")}
                </button>
              </div>
            ) : inboxList.length === 0 ? (
              <div className="imgenai-msg-empty">
                <p>{L("暂无站内信公告", "No announcements yet")}</p>
              </div>
            ) : (
              inboxList.map((msg) => {
                const tone = messageTone(msg.level);
                const expanded = expandedId === msg.id;
                return (
                  <div className={`imgenai-msg-item ${msg.isRead ? "" : "is-unread"}`.trim()} key={msg.id}>
                    <button
                      className="imgenai-msg-item-head"
                      onClick={() => void handleSelectInboxItem(msg)}
                      type="button"
                    >
                      {!msg.isRead ? <span className="imgenai-msg-dot" aria-label={L("未读", "Unread")} /> : null}
                      <span className="imgenai-msg-tag" data-level={tone.level}>
                        {L(tone.tagZh, tone.tagEn)}
                      </span>
                      <span className="imgenai-msg-item-title">{msg.title}</span>
                      <span className="imgenai-msg-date">{formatMessageDate(msg.createdAt)}</span>
                    </button>
                    {expanded ? (
                      <div className="imgenai-msg-item-body">
                        {msg.wxBind ? <WechatBindCard key={`inbox-wx-${msg.id}`} onOpenSite={() => openSite()} /> : null}
                        <RichMessageBody content={msg.content} onOpenUrl={openUrl} />
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>

          <div className="imgenai-msg-foot">
            <button className="imgenai-msg-btn-ghost" onClick={() => openSite()} type="button">
              <span>{L("前往官网", "Open imgenai.net")}</span>
              <ExternalLink size={13} />
            </button>
            <button className="imgenai-msg-btn-primary" onClick={() => onCloseInbox?.()} type="button">
              {L("关闭", "Close")}
            </button>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  if (!currentPopup) return null;

  const tone = messageTone(currentPopup.level);
  const hasMore = popupIdx + 1 < popupQueue.length;

  return createPortal(
    <div className="imgenai-msg-backdrop" role="dialog" aria-modal="true" aria-label={currentPopup.title}>
      <div className="imgenai-msg-dialog">
        <div className="imgenai-msg-head" data-level={tone.level}>
          <div className="imgenai-msg-meta">
            <span className="imgenai-msg-tag" data-level={tone.level}>
              {L(tone.tagZh, tone.tagEn)}
            </span>
            <span className="imgenai-msg-date">{formatMessageDate(currentPopup.createdAt)}</span>
            {popupQueue.length > 1 ? (
              <span className="imgenai-msg-counter">
                {popupIdx + 1}/{popupQueue.length}
              </span>
            ) : null}
          </div>
          <h3 className="imgenai-msg-title">{currentPopup.title}</h3>
        </div>

        <div className="imgenai-msg-body">
          {currentPopup.wxBind ? <WechatBindCard key={`popup-wx-${currentPopup.id}`} onOpenSite={() => openSite()} /> : null}
          <RichMessageBody content={currentPopup.content} onOpenUrl={openUrl} />
        </div>

        <div className="imgenai-msg-foot">
          <button className="imgenai-msg-btn-ghost" onClick={() => openSite()} type="button">
            <span>
              {currentPopup.wxBind
                ? L("前往官网绑定微信", "Bind WeChat on web")
                : L("前往官网查看", "Open imgenai.net")}
            </span>
            <ExternalLink size={13} />
          </button>
          <button
            className="imgenai-msg-btn-primary"
            disabled={submitting}
            onClick={() => void handleClosePopup()}
            type="button"
          >
            {hasMore ? L("下一条", "Next") : L("我知道了", "Got it")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
