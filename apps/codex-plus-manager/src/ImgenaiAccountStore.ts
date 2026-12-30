/**
 * imgenai 全局账户状态广播与侧栏实时摘要。
 *
 * 复用内置拓展 `imgenai-account` 的 Rust 后台方法（`extension_manager_backend_call`），
 * 不新增 Tauri 命令；账户页登录、切号、续费、重置卡完成后立即推送最新快照，
 * 侧栏账号胶囊、Antigravity 状态点和站内信无需等待轮询即可同步刷新。
 */
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { IMGENAI_ACCOUNT_KEY } from "./imgenai-guide-model";
import type { ImgenaiSavedAccount, ImgenaiSubscription, ImgenaiUser } from "./imgenai-account-model";

export type ImgenaiRpcError = {
  ok: false;
  code?: string;
  status?: number;
  message?: string;
};

export type ImgenaiAccountSnapshot = {
  loading: boolean;
  loggedIn: boolean;
  user: ImgenaiUser | null;
  accounts: ImgenaiSavedAccount[];
  sub: ImgenaiSubscription | null;
  /** 每次账户态变更递增，供站内信/Antigravity 监听联动。 */
  revision: number;
};

type OverviewRpcResult = {
  ok?: boolean;
  loggedIn?: boolean;
  user?: ImgenaiUser;
  accounts?: ImgenaiSavedAccount[];
  sub?: ImgenaiSubscription;
  code?: string;
  message?: string;
};

type Listener = (snapshot: ImgenaiAccountSnapshot) => void;

let currentSnapshot: ImgenaiAccountSnapshot = {
  loading: true,
  loggedIn: false,
  user: null,
  accounts: [],
  sub: null,
  revision: 0,
};

const listeners = new Set<Listener>();

function emitSnapshot(next: ImgenaiAccountSnapshot) {
  currentSnapshot = next;
  for (const listener of listeners) listener(next);
}

/** 调用内置 imgenai-account 的 Rust 后台方法，统一兜底异常格式。 */
export async function callImgenaiAccount<T extends Record<string, unknown> = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<(T & { ok?: boolean; code?: string; message?: string })> {
  try {
    const result = await invoke<T & { ok?: boolean; code?: string; message?: string }>(
      "extension_manager_backend_call",
      { key: IMGENAI_ACCOUNT_KEY, method, params },
    );
    return result ?? ({ ok: false, code: "BACKEND", message: "后台返回为空" } as T & { ok?: boolean; code?: string; message?: string });
  } catch (error) {
    return {
      ok: false,
      code: "BACKEND",
      message: String((error as Error)?.message || error),
    } as T & { ok?: boolean; code?: string; message?: string };
  }
}

let inFlightEnsureKey: ReturnType<typeof callImgenaiAccount<{ key?: string; name?: string; id?: string | number }>> | null = null;

/** 取这个账号的中转密钥，没有就新建。同时来的几处合成一次，免得各建一把。 */
export function ensureImgenaiKey() {
  inFlightEnsureKey ??= callImgenaiAccount<{ key?: string; name?: string; id?: string | number }>("ensureKey").finally(() => {
    inFlightEnsureKey = null;
  });
  return inFlightEnsureKey;
}

/** 账户页完成登录、切号、退出、续费、重置卡或刷新时推送给全局订阅者。 */
export function publishImgenaiAccount(update: Omit<ImgenaiAccountSnapshot, "loading" | "revision">) {
  emitSnapshot({
    ...update,
    loading: false,
    revision: currentSnapshot.revision + 1,
  });
}

let inFlightRefresh: Promise<ImgenaiAccountSnapshot> | null = null;

/** 拉取一次账户概览并更新全局快照（并发去重，不制造后台轮询）。 */
export function refreshImgenaiAccountSnapshot(): Promise<ImgenaiAccountSnapshot> {
  if (inFlightRefresh) return inFlightRefresh;
  inFlightRefresh = (async () => {
    const res = await callImgenaiAccount<OverviewRpcResult>("overview");
    if (res.ok && res.loggedIn) {
      const next: ImgenaiAccountSnapshot = {
        loading: false,
        loggedIn: true,
        user: res.user ?? null,
        accounts: Array.isArray(res.accounts) ? res.accounts : [],
        sub: res.sub ?? {},
        revision: currentSnapshot.revision + 1,
      };
      emitSnapshot(next);
      return next;
    }
    if (res.ok && !res.loggedIn) {
      const stateRes = await callImgenaiAccount<{ accounts?: ImgenaiSavedAccount[] }>("state");
      const next: ImgenaiAccountSnapshot = {
        loading: false,
        loggedIn: false,
        user: null,
        accounts: stateRes.ok && Array.isArray(stateRes.accounts) ? stateRes.accounts : [],
        sub: null,
        revision: currentSnapshot.revision + 1,
      };
      emitSnapshot(next);
      return next;
    }
    if (res.code === "SESSION_EXPIRED" || res.code === "NOT_LOGGED_IN") {
      const next: ImgenaiAccountSnapshot = {
        loading: false,
        loggedIn: false,
        user: null,
        accounts: currentSnapshot.accounts,
        sub: null,
        revision: currentSnapshot.revision + 1,
      };
      emitSnapshot(next);
      return next;
    }
    // 偶发网络错误保留已有快照，仅结束 loading。
    const next: ImgenaiAccountSnapshot = { ...currentSnapshot, loading: false };
    emitSnapshot(next);
    return next;
  })().finally(() => {
    inFlightRefresh = null;
  });
  return inFlightRefresh;
}

/** 供侧栏账号胶囊与宿主顶层订阅账户快照（启动加载一次，窗口回前台节流刷新一次）。 */
export function useImgenaiAccountSummary(): ImgenaiAccountSnapshot & { refresh: () => Promise<void> } {
  const [snapshot, setSnapshot] = useState<ImgenaiAccountSnapshot>(currentSnapshot);

  useEffect(() => {
    listeners.add(setSnapshot);
    setSnapshot(currentSnapshot);
    if (currentSnapshot.loading) {
      void refreshImgenaiAccountSnapshot();
    }
    let lastFocusRefresh = Date.now();
    const onFocus = () => {
      if (document.visibilityState === "hidden") return;
      if (Date.now() - lastFocusRefresh < 90_000) return;
      lastFocusRefresh = Date.now();
      void refreshImgenaiAccountSnapshot();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      listeners.delete(setSnapshot);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  const refresh = useCallback(async () => {
    await refreshImgenaiAccountSnapshot();
  }, []);

  return { ...snapshot, refresh };
}
