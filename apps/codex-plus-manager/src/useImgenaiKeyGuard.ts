/**
 * 本机存着的中转密钥要和登录的账号对得上：不是这个账号的（换过账号、别人在这台电脑上登录过），
 * 自动换成这个账号自己的。不然请求会记到别的账号上，报「额度 $0」而这个账号明明还有额度。
 */
import { useEffect, useRef } from "react";
import { refreshGateway } from "./gateway-store";
import { hasGptPool, isForeignKey, type ImgenaiApiKeyItem } from "./imgenai-account-model";
import { callImgenaiAccount, ensureImgenaiKey, type ImgenaiAccountSnapshot } from "./ImgenaiAccountStore";

export function useImgenaiKeyGuard({ account, apiKey, save }: {
  account: ImgenaiAccountSnapshot;
  /** 本机正在用的中转密钥；还没读到时为 undefined。 */
  apiKey: string | undefined;
  save: (apiKey: string) => Promise<boolean>;
}): void {
  const latest = useRef({ account, apiKey, save });
  latest.current = { account, apiKey, save };
  /** 核对过的「账号:密钥」，没变就不再问网站。 */
  const checked = useRef("");
  const busy = useRef(false);
  const key = apiKey?.trim() ?? "";

  useEffect(() => {
    const id = account.user?.id == null ? "" : String(account.user.id);
    if (busy.current || !account.loggedIn || !id || !key || !hasGptPool(account.sub) || checked.current === `${id}:${key}`) return;
    // 问网站的过程里换了账号、或密钥已经换过：这次不作数。
    const moved = () => {
      const now = latest.current;
      return !now.account.loggedIn || String(now.account.user?.id ?? "") !== id || (now.apiKey?.trim() ?? "") !== key;
    };
    busy.current = true;
    void (async () => {
      const list = await callImgenaiAccount<{ keys?: ImgenaiApiKeyItem[] }>("keys");
      if (!list.ok || !Array.isArray(list.keys) || moved()) return;
      if (!isForeignKey(latest.current.account.sub, key, list.keys)) {
        checked.current = `${id}:${key}`;
        return;
      }
      const next = await ensureImgenaiKey();
      const own = next.ok ? (next.key ?? "").trim() : "";
      if (!own || moved()) return;
      if (own !== key && !(await latest.current.save(own))) return;
      checked.current = `${id}:${own}`;
      void refreshGateway().catch(() => {});
    })().finally(() => {
      busy.current = false;
    });
  }, [account.revision, account.loggedIn, account.sub, account.user?.id, key]);
}
