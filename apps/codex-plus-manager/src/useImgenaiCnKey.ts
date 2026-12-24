/**
 * 国产模型的专用密钥跟着账户走：充过值的账号自动取来写进拓展配置，供应商池里随之多出「国产模型」；
 * 换账号换成新账号的那把，新账号没充过就清掉；在售模型有增减时一起更新。
 * 只管 `cnApiKey` / `cnModels` 两项，不碰 GPT、Gemini、Claude 各自的密钥。
 */
import { useCallback, useEffect, useRef } from "react";
import { refreshGateway } from "./gateway-store";
import { CN_KEY_DENIED_CODES, cnKeyAction, cnModelsFor } from "./imgenai-account-model";
import { callImgenaiAccount, type ImgenaiAccountSnapshot } from "./ImgenaiAccountStore";

type CnConfig = { cnApiKey: string; cnModels: string };

export function useImgenaiCnKey({ account, config, save }: {
  account: ImgenaiAccountSnapshot;
  /** 拓展的生效配置；还没读到时为 undefined。 */
  config: Record<string, unknown> | undefined;
  save: (values: Partial<CnConfig>) => Promise<boolean>;
}): { clear: () => Promise<void> } {
  const text = (key: keyof CnConfig) => (typeof config?.[key] === "string" ? (config[key] as string).trim() : "");
  const latest = useRef({ account, save, ready: false, key: "", models: "" });
  latest.current = { account, save, ready: config !== undefined, key: text("cnApiKey"), models: text("cnModels") };
  /** 本次运行里核对过、当前这把密钥所属的账号。 */
  const owner = useRef<string | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());

  const write = useCallback(async (values: Partial<CnConfig>) => {
    if (!(await latest.current.save(values))) return;
    // 界面重画前就排到下一次同步时，也按刚写进去的来判断。
    if (values.cnApiKey !== undefined) latest.current.key = values.cnApiKey;
    if (values.cnModels !== undefined) latest.current.models = values.cnModels;
    void refreshGateway().catch(() => {});
  }, []);

  const sync = useCallback(async () => {
    const { account: { loggedIn, user, sub }, ready, key, models } = latest.current;
    const id = user?.id == null ? "" : String(user.id);
    if (!ready || !loggedIn || !id) return;
    const listed = cnModelsFor(sub).map((model) => model.id).join(",");
    const action = cnKeyAction({ sub, account: id, owner: owner.current, key });
    if (action === "clear") {
      owner.current = null;
      await write({ cnApiKey: "", cnModels: "" });
      return;
    }
    if (action === "none") {
      if (key && listed && listed !== models) await write({ cnModels: listed });
      return;
    }
    const result = await callImgenaiAccount<{ key?: string }>("ensureCnKey");
    // 取的过程里换了账号或退出了：这把不作数，后面排着的那次会按新账号再来。
    const now = latest.current.account;
    if (!now.loggedIn || String(now.user?.id ?? "") !== id) return;
    const next = result.ok ? (result.key ?? "").trim() : "";
    if (next) {
      const switched = owner.current !== id;
      owner.current = id;
      if (next !== key || (listed && listed !== models)) await write({ cnApiKey: next, ...(listed ? { cnModels: listed } : {}) });
      else if (switched) void refreshGateway().catch(() => {});
      return;
    }
    // 网站不给，或换了账号却没取到：存着的是别的账号的，不能留。只是网络不通时留着，下次刷新账户再核对。
    if (key && (CN_KEY_DENIED_CODES.has(result.code ?? "") || (owner.current !== null && owner.current !== id))) {
      owner.current = null;
      await write({ cnApiKey: "", cnModels: "" });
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

  /** 退出登录时清掉。 */
  const clear = useCallback(() => enqueue(async () => {
    owner.current = null;
    if (latest.current.key) await write({ cnApiKey: "", cnModels: "" });
  }), [enqueue, write]);

  return { clear };
}
