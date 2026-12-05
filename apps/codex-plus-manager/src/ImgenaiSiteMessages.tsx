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
import { Bell, ExternalLink, Loader2, RefreshCw, X } from "lucide-react";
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

  // 切换路由（例如刚在「imgenai 账户」登录或切换完账号切出来）时补查一次。
  const prevRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    if (prevRefreshKeyRef.current === refreshKey) return;
    const cameFromAccount = prevRefreshKeyRef.current.includes(IMGENAI_ACCOUNT_KEY);
    prevRefreshKeyRef.current = refreshKey;
    if (cameFromAccount) {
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
                        <RichMessageBody content={msg.content} onOpenUrl={openUrl} />
                        {msg.wxBind ? (
                          <div className="imgenai-msg-wx-hint">
                            <span>{L("该通知包含微信服务号绑定提醒，请在官网扫码完成绑定。", "This notice includes a WeChat binding prompt — open the website to bind.")}</span>
                          </div>
                        ) : null}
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
          <RichMessageBody content={currentPopup.content} onOpenUrl={openUrl} />
          {currentPopup.wxBind ? (
            <div className="imgenai-msg-wx-hint">
              <span>
                {L(
                  "绑定微信服务号可在官网扫码完成，绑定后可及时收到额度预警与重要公告。",
                  "Scan the QR code on imgenai.net to bind WeChat for quota alerts and announcements.",
                )}
              </span>
            </div>
          ) : null}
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
