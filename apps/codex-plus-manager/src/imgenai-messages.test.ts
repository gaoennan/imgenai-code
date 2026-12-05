import test from "node:test";
import assert from "node:assert/strict";
import {
  filterPopupMessages,
  formatMessageDate,
  messageTone,
  normalizeMessages,
  splitMessageContent,
  wxSeenKey,
} from "./imgenai-messages-model.ts";

test("normalizeMessages parses valid entries and drops invalid ones", () => {
  const list = normalizeMessages([
    { id: 14, title: " Gemini 4 上线 ", content: "欢迎试用", level: "important", wxBind: false, isRead: false, createdAt: "2026-12-05T03:00:00Z" },
    { id: "15", title: "微信提醒", content: "扫码绑定", level: "warning", wx_bind: 1, is_read: 1, created_at: "2026-12-04T00:00:00Z" },
    { id: 0, title: "bad", content: "skip" },
    { id: 16, title: "  ", content: "  " },
    null,
  ]);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    id: 14,
    title: "Gemini 4 上线",
    content: "欢迎试用",
    level: "important",
    wxBind: false,
    isRead: false,
    createdAt: "2026-12-05T03:00:00Z",
  });
  assert.equal(list[1].id, 15);
  assert.equal(list[1].level, "warn");
  assert.equal(list[1].wxBind, true);
  assert.equal(list[1].isRead, true);
});

test("filterPopupMessages deduplicates and respects dismissed and wx_bind session memory", () => {
  const msgs = normalizeMessages([
    { id: 14, title: "A", content: "a", level: "important", wxBind: false },
    { id: 14, title: "A dup", content: "a", level: "important", wxBind: false },
    { id: 15, title: "WX", content: "bind", level: "warn", wxBind: true },
    { id: 16, title: "B", content: "b", level: "info", wxBind: false },
  ]);
  const dismissed = new Set<number>([16]);
  const wxSeen = new Set<string>([wxSeenKey("3", 15)]);

  // 同一账号（3）已看过 wxBind=15，且 16 已关掉 -> 只剩 14。
  const forAcc3 = filterPopupMessages(msgs, dismissed, wxSeen, "3");
  assert.deepEqual(forAcc3.map((m) => m.id), [14]);

  // 切到另一账号（53）时，15（wxBind）还没看过，应重新弹出。
  const forAcc53 = filterPopupMessages(msgs, new Set(), wxSeen, "53");
  assert.deepEqual(forAcc53.map((m) => m.id), [14, 15, 16]);
});

test("splitMessageContent linkifies http(s) URLs without swallowing punctuation", () => {
  const segs = splitMessageContent("请访问 https://imgenai.net/relay，或查看 (https://api.imgenai.net/download/mac)。");
  assert.deepEqual(segs, [
    { kind: "text", text: "请访问 " },
    { kind: "link", url: "https://imgenai.net/relay" },
    { kind: "text", text: "，或查看 (" },
    { kind: "link", url: "https://api.imgenai.net/download/mac" },
    { kind: "text", text: ")。" },
  ]);
});

test("messageTone and formatMessageDate handle normal and fallback inputs", () => {
  assert.equal(messageTone("important").tagZh, "重要");
  assert.equal(messageTone("warn").tagZh, "通知");
  assert.equal(messageTone("info").tagZh, "公告");
  assert.match(formatMessageDate("2026-12-05T03:00:00Z"), /^2026\/12\/05$/);
  assert.equal(formatMessageDate(""), "");
});
