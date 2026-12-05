/**
 * imgenai 站内信：纯逻辑层（过滤、等级配色、链接识别、日期格式化），脱离 React/DOM 便于单测。
 */

export type SiteMessageLevel = "important" | "warn" | "info";

export type SiteMessage = {
  id: number;
  title: string;
  content: string;
  level: SiteMessageLevel;
  wxBind: boolean;
  isRead: boolean;
  createdAt: string;
};

export type MessageSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; url: string };

export type MessageTone = {
  level: SiteMessageLevel;
  tagZh: string;
  tagEn: string;
};

/** 后台静默轮询未读弹窗站内信的间隔（30 分钟）。 */
export const MESSAGE_POLL_INTERVAL_MS = 30 * 60 * 1000;
/** 窗口重新获得焦点时，距上次拉取超过该时间才重新检查（5 分钟）。 */
export const MESSAGE_FOCUS_THROTTLE_MS = 5 * 60 * 1000;

export function normalizeMessages(raw: unknown): SiteMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: SiteMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = Number(rec.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    const title = String(rec.title ?? "").trim();
    const content = String(rec.content ?? "");
    if (!title && !content.trim()) continue;
    const rawLevel = String(rec.level ?? "").trim().toLowerCase();
    const level: SiteMessageLevel =
      rawLevel === "important" ? "important" : rawLevel === "warn" || rawLevel === "warning" ? "warn" : "info";
    out.push({
      id,
      title: title || "系统通知",
      content,
      level,
      wxBind: Boolean(rec.wxBind ?? rec.wx_bind),
      isRead: Boolean(rec.isRead ?? rec.is_read),
      createdAt: String(rec.createdAt ?? rec.created_at ?? ""),
    });
  }
  return out;
}

export function wxSeenKey(accountId: string | null | undefined, messageId: number): string {
  return `${accountId || "default"}:${messageId}`;
}

/**
 * 过滤出本次会话应弹出的未读站内信：
 * - 已经在本会话点掉过的普通消息不再重复弹（即使网络标已读失败）；
 * - 带 wx_bind 标记的消息，后端在用户未绑定微信前会一直返回，按 accountId:id 记在会话内，避免每 30 分钟反复打扰。
 */
export function filterPopupMessages(
  messages: SiteMessage[],
  dismissedIds: ReadonlySet<number>,
  wxSeenKeys: ReadonlySet<string>,
  accountId: string | null | undefined,
): SiteMessage[] {
  const seen = new Set<number>();
  return messages.filter((msg) => {
    if (seen.has(msg.id)) return false;
    seen.add(msg.id);
    if (dismissedIds.has(msg.id)) return false;
    if (msg.wxBind && wxSeenKeys.has(wxSeenKey(accountId, msg.id))) return false;
    return true;
  });
}

export function messageTone(level: SiteMessageLevel): MessageTone {
  if (level === "important") return { level, tagZh: "重要", tagEn: "Important" };
  if (level === "warn") return { level, tagZh: "通知", tagEn: "Notice" };
  return { level: "info", tagZh: "公告", tagEn: "Announcement" };
}

const URL_RE = /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?)\]}>]+$/;

/** 把正文里的 http(s) 网址拆成可点击片段，去掉紧跟在网址后面的中英文标点。 */
export function splitMessageContent(content: string): MessageSegment[] {
  if (!content) return [];
  const segments: MessageSegment[] = [];
  let cursor = 0;
  URL_RE.lastIndex = 0;
  for (const match of content.matchAll(URL_RE)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const url = raw.replace(TRAILING_PUNCT_RE, "");
    if (!url || url === "http://" || url === "https://") continue;
    if (start > cursor) {
      segments.push({ kind: "text", text: content.slice(cursor, start) });
    }
    segments.push({ kind: "link", url });
    cursor = start + url.length;
  }
  if (cursor < content.length) {
    segments.push({ kind: "text", text: content.slice(cursor) });
  }
  return segments;
}

export function formatMessageDate(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return trimmed.slice(0, 10);
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}/${mm}/${dd}`;
}
