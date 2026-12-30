/**
 * 生图密钥跟着账户走：登录后自动取来（没有就建一把）写进拓展配置，供应商池里随之多出「imgenai 生图」，
 * Codex 和 Claude Code 就能直接画图。换账号换成新账号的，关掉或退出登录时清掉。
 * 只管 `imageApiKey` / `imageModels` / `imageOff` 三项，不碰对话用的几把密钥。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { refreshGateway } from "./gateway-store";
import type { ImgenaiImageModel } from "./imgenai-image-model";
import { callImgenaiAccount, type ImgenaiAccountSnapshot } from "./ImgenaiAccountStore";

type ImageConfig = { imageApiKey: string; imageModels: string; imageOff: boolean };
type ImageInfo = { key?: string; credits?: number | null; models?: ImgenaiImageModel[] };

export type ImgenaiImage = {
  on: boolean;
  /** 已经能画：密钥取到了，也写进了供应商池。 */
  ready: boolean;
  /** null：还没读到。 */
  credits: number | null;
  models: ImgenaiImageModel[];
  error: string;
  /** 在网站上充值之后等，重新读一次。 */
  refresh: () => Promise<void>;
  setOn: (on: boolean) => Promise<void>;
  /** 退出登录时清掉。 */
  clear: () => Promise<void>;
};

export function useImgenaiImage({ account, config, save }: {
  account: ImgenaiAccountSnapshot;
  /** 拓展的生效配置；还没读到时为 undefined。 */
  config: Record<string, unknown> | undefined;
  save: (values: Partial<ImageConfig>) => Promise<boolean>;
}): ImgenaiImage {
  const text = (key: "imageApiKey" | "imageModels") => (typeof config?.[key] === "string" ? (config[key] as string).trim() : "");
  const off = config?.imageOff === true;
  const key = text("imageApiKey");
  const latest = useRef({ account, save, ready: false, off, key: "", models: "" });
  latest.current = { account, save, ready: config !== undefined, off, key, models: text("imageModels") };
  /** 本次运行里核对过、当前这把密钥所属的账号。 */
  const owner = useRef<string | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [info, setInfo] = useState<{ credits: number | null; models: ImgenaiImageModel[]; error: string }>({ credits: null, models: [], error: "" });

  const write = useCallback(async (values: Partial<ImageConfig>) => {
    if (!(await latest.current.save(values))) return;
    // 界面重画前就排到下一次同步时，也按刚写进去的来判断。
    if (values.imageApiKey !== undefined) latest.current.key = values.imageApiKey;
    if (values.imageModels !== undefined) latest.current.models = values.imageModels;
    if (values.imageOff !== undefined) latest.current.off = values.imageOff;
    void callImgenaiAccount("syncImageTool");
    void refreshGateway().catch(() => {});
  }, []);

  const sync = useCallback(async () => {
    const { account: { loggedIn, user }, ready, off: disabled, key: held } = latest.current;
    const id = user?.id == null ? "" : String(user.id);
    if (!ready || !loggedIn || !id) return;
    if (disabled && held) await write({ imageApiKey: "", imageModels: "" });
    const result = await callImgenaiAccount<ImageInfo>("imageInfo", { create: !disabled });
    // 取的过程里换了账号或退出了：这次不作数，后面排着的那次会按新账号再来。
    const now = latest.current.account;
    if (!now.loggedIn || String(now.user?.id ?? "") !== id) return;
    const next = result.ok ? (result.key ?? "").trim() : "";
    const listed = Array.isArray(result.models) ? result.models : [];
    setInfo((prev) => ({
      credits: typeof result.credits === "number" ? result.credits : owner.current === id ? prev.credits : null,
      models: listed.length ? listed : prev.models,
      error: result.ok && (next || disabled) ? "" : result.message || "没有取到生图密钥",
    }));
    if (disabled) return;
    if (next) {
      owner.current = id;
      const models = listed.map((model) => model.id).join(",");
      if (next !== latest.current.key || (models && models !== latest.current.models)) {
        await write({ imageApiKey: next, ...(models ? { imageModels: models } : {}) });
      }
      return;
    }
    // 换了账号却没取到：存着的是别的账号的，不能留，免得扣别人的积分。
    if (held && owner.current !== null && owner.current !== id) {
      owner.current = null;
      await write({ imageApiKey: "", imageModels: "" });
    }
  }, [write]);

  const enqueue = useCallback((job: () => Promise<void>) => {
    queue.current = queue.current.then(job).catch(() => {});
    return queue.current;
  }, []);

  const ready = config !== undefined;
  useEffect(() => {
    void enqueue(sync);
  }, [account.revision, ready, enqueue, sync]);

  const refresh = useCallback(() => enqueue(sync), [enqueue, sync]);

  const setOn = useCallback((on: boolean) => enqueue(async () => {
    // 在「MCP」页关过 Codex 的生图：从这里打开时一起打开。
    if (on) await invoke("image_mcp_request", { action: "save", codexEnabled: true }).catch(() => {});
    await write({ imageOff: !on });
    await sync();
  }), [enqueue, sync, write]);

  const clear = useCallback(() => enqueue(async () => {
    owner.current = null;
    setInfo({ credits: null, models: [], error: "" });
    if (latest.current.key) await write({ imageApiKey: "", imageModels: "" });
  }), [enqueue, write]);

  return { on: !off, ready: Boolean(key) && !off, ...info, refresh, setOn, clear };
}
