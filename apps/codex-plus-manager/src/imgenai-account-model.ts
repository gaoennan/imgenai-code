/**
 * imgenai 原生账户页的纯数据模型与计费展示逻辑（不依赖 DOM / Tauri，便于单元测试）。
 *
 * 档位金额与额度仅用于界面展示与交互引导，实际下单与折算均以网站后端返回为准。
 */

/** 套餐代号由网站决定，网站上新套餐时客户端不用更新就能显示和购买。 */
export type ImgenaiPlanKey = string;

export type ImgenaiPlan = {
  key: ImgenaiPlanKey;
  name: string;
  price: number;
  /** 每天的 GPT / Gemini / Claude 额度（美元），0 表示不含。 */
  cap: number;
  gemCap: number;
  claudeCap: number;
  desc: string;
  gem: boolean;
  claude: boolean;
  /** 和其他档位分开算，只有开通和续费，可以同时有（Claude 专享档）。 */
  stackable: boolean;
};

/** 网站 `/api/relay/subscription` 返回的在售套餐。 */
export type ImgenaiServerPlan = {
  key?: string;
  label?: string;
  price?: number;
  days?: number;
  gpt_usd?: number;
  gemini_usd?: number;
  claude_usd?: number;
  stackable?: boolean;
};

function buildPlan(key: string, name: string, price: number, cap: number, gemCap: number, claudeCap: number, stackable = false): ImgenaiPlan {
  const pools = [cap > 0 && `GPT $${cap}`, gemCap > 0 && `Gemini $${gemCap}`, claudeCap > 0 && `Claude $${claudeCap}`].filter(Boolean);
  const alone = pools.length === 1 && cap <= 0;
  const desc = `${alone ? "独立 " : ""}${pools.join(" + ")}/天${stackable ? " · 可叠加" : ""}`;
  return { key, name, price, cap, gemCap, claudeCap, desc, gem: gemCap > 0, claude: claudeCap > 0, stackable };
}

/** 还没拿到网站的套餐列表时先用这一份。 */
export const IMGENAI_PLANS: readonly ImgenaiPlan[] = [
  buildPlan("paid", "标准档", 68, 35, 0, 0),
  buildPlan("gemini_std", "Gemini 标准档", 68, 0, 30, 0),
  buildPlan("pro", "专业档", 128, 80, 0, 0),
  buildPlan("gemini", "Gemini 专享档", 128, 0, 70, 0),
  buildPlan("max", "旗舰档", 228, 100, 70, 0),
  buildPlan("max_claude", "Claude 旗舰档", 228, 100, 0, 70),
  buildPlan("claude", "Claude 专享档", 128, 0, 0, 70, true),
];

const usdOf = (value: unknown) => Math.max(0, Number(value) || 0);

function serverPlans(sub: ImgenaiSubscription | null | undefined): ImgenaiPlan[] {
  const list = Array.isArray(sub?.plans) ? sub.plans : [];
  return list
    .filter((plan) => /^[a-z0-9_]{1,32}$/.test(plan?.key ?? "") && plan.label && usdOf(plan.price) > 0)
    .map((plan) =>
      buildPlan(plan.key!, plan.label!, usdOf(plan.price), usdOf(plan.gpt_usd), usdOf(plan.gemini_usd), usdOf(plan.claude_usd), plan.stackable === true),
    );
}

/** 账户页要显示的套餐，以网站返回的为准。能叠加的 Claude 专享档只在网站允许当前账号购买时列出。 */
export function plansFor(sub: ImgenaiSubscription | null | undefined): ImgenaiPlan[] {
  const fromSite = serverPlans(sub);
  return (fromSite.length ? fromSite : IMGENAI_PLANS).filter((plan) => !plan.stackable || sub?.claude_can_buy === true);
}

/** 每日额度分三份，各算各的，加油包也各买各的。 */
export type ImgenaiPackTarget = "gpt" | "gemini" | "claude";

/** 网站返回的在售加油包规格。同一种规格充进不同的额度，到账金额不一样：`usd` 是 GPT 的。 */
export type ImgenaiServerPack = { key?: string; usd?: number; gemini_usd?: number; claude_usd?: number; price?: number };

export type ImgenaiPack = {
  /** 规格代号，由网站决定。空串表示网站没给规格列表，下单时不带规格。 */
  key: string;
  usd: number;
  price: number;
  /** 每元得到的额度比第一种多。 */
  better: boolean;
};

/**
 * 充进某一份额度时能买的加油包规格，以网站返回的为准；网站没给列表时用原来的单一规格。
 * 网站没写 Claude 到账金额，就是没开卖，返回空列表。
 */
export function packsFor(sub: ImgenaiSubscription | null | undefined, target: ImgenaiPackTarget = "gpt"): ImgenaiPack[] {
  const amountOf = (pack: ImgenaiServerPack) =>
    target === "claude" ? usdOf(pack.claude_usd) : target === "gemini" ? usdOf(pack.gemini_usd ?? pack.usd) : usdOf(pack.usd);
  const valid = (Array.isArray(sub?.packs) ? sub.packs : [])
    .filter((pack) => /^[a-z0-9_]{1,32}$/.test(pack?.key ?? "") && amountOf(pack) > 0 && usdOf(pack.price) > 0)
    .map((pack) => ({ key: pack.key!, usd: amountOf(pack), price: usdOf(pack.price) }));
  const single = { key: "", usd: target === "claude" ? 0 : usdOf(sub?.pack_usd), price: usdOf(sub?.pack_price) };
  const list = valid.length ? valid : single.usd > 0 && single.price > 0 ? [single] : [];
  return list.map((pack) => ({ ...pack, better: pack.usd / pack.price > list[0].usd / list[0].price }));
}

/** Claude 的渠道怎么扣加油包，按网站给的渠道和倍率写；网站没给就不写。 */
export function claudePackNote(sub: ImgenaiSubscription | null | undefined): string {
  const channels = (Array.isArray(sub?.claude_channels) ? sub.claude_channels : []).filter((item) => item?.label && usdOf(item.ratio) > 0);
  if (channels.length < 2) return "";
  const extra = channels.filter((item) => usdOf(item.ratio) !== 1).map((item) => `${item.label}按 ${item.ratio}× 扣额度`);
  return `${channels.map((item) => item.label).join("、")}都能用${extra.length ? `，${extra.join("，")}` : ""}。`;
}

export type ImgenaiCnPrice = { input: number; output: number; cache: number };

/** 网站返回的国产模型和价格（元 / 百万 tokens）；`off_peak` 有值时，外层是忙时价，里面是闲时价。 */
type ImgenaiServerCnPrice = { input_rmb?: number; output_rmb?: number; cache_rmb?: number };
export type ImgenaiServerCnModel = ImgenaiServerCnPrice & { id?: string; name?: string; off_peak?: ImgenaiServerCnPrice | null };

export type ImgenaiCnModel = { id: string; name: string; price: ImgenaiCnPrice; offPeak: ImgenaiCnPrice | null };

function cnPriceOf(raw: ImgenaiServerCnPrice | null | undefined): ImgenaiCnPrice | null {
  const price = { input: usdOf(raw?.input_rmb), output: usdOf(raw?.output_rmb), cache: usdOf(raw?.cache_rmb) };
  return price.input > 0 && price.output > 0 ? price : null;
}

/** 在售的国产模型，以网站返回的为准。 */
export function cnModelsFor(sub: ImgenaiSubscription | null | undefined): ImgenaiCnModel[] {
  return (Array.isArray(sub?.cn_models) ? sub.cn_models : []).flatMap((model) => {
    const price = cnPriceOf(model);
    return /^[A-Za-z0-9._:/-]{1,100}$/.test(model?.id ?? "") && price
      ? [{ id: model.id!, name: model.name?.trim() || model.id!, price, offPeak: cnPriceOf(model.off_peak) }]
      : [];
  });
}

/** 能充的金额（元），以网站返回的为准，从小到大。 */
export function cnTopupAmounts(sub: ImgenaiSubscription | null | undefined): number[] {
  const amounts = (Array.isArray(sub?.cn_topup_amounts) ? sub.cn_topup_amounts : []).map(usdOf).filter((amount) => amount >= 1);
  return [...new Set(amounts)].sort((left, right) => left - right);
}

/** 充过值或用过。没充过的账号不往 Codex 的模型列表里加国产模型。 */
function hasCnHistory(sub: ImgenaiSubscription): boolean {
  return usdOf(sub.cn_balance_rmb) > 0 || usdOf(sub.cn_used_rmb) > 0;
}

/**
 * 国产模型这一块该显示成什么样：
 * hidden 没开放；locked 没有能用的订阅；frozen 订阅到期、余额冻结；unused 能充但还没充过；ready 充过，能用。
 */
export type ImgenaiCnState = "hidden" | "locked" | "frozen" | "unused" | "ready";

export function cnStateOf(sub: ImgenaiSubscription | null | undefined): ImgenaiCnState {
  if (sub?.cn_enabled !== true) return "hidden";
  if (sub.cn_frozen === true || (!sub.cn_eligible && usdOf(sub.cn_balance_rmb) > 0)) return "frozen";
  if (!sub.cn_eligible) return "locked";
  return hasCnHistory(sub) ? "ready" : "unused";
}

/**
 * 本机存的国产模型密钥该怎么处理：fetch 去取当前账号的那把，clear 清掉，none 不动。
 * `owner` 是本次运行里已经核对过、这把密钥所属的账号；换了账号或刚启动时要重新核对。
 * 订阅到期（冻结）时不清掉：续费后接着用，Codex 里选好的模型也不丢。
 */
export function cnKeyAction({ sub, account, owner, key }: {
  sub: ImgenaiSubscription | null | undefined;
  account: string;
  owner: string | null;
  key: string;
}): "none" | "fetch" | "clear" {
  if (!sub || typeof sub.active !== "boolean") return "none";
  if (sub.cn_enabled !== true || !hasCnHistory(sub)) return key ? "clear" : "none";
  if (key) return owner === account ? "none" : "fetch";
  return cnStateOf(sub) === "ready" ? "fetch" : "none";
}

/** 网站拒绝给国产模型密钥的几种原因：这个账号现在用不了，本机存着的也不是它的。 */
export const CN_KEY_DENIED_CODES = new Set(["CN_NEED_SUB", "CN_NOT_ENABLED"]);

let requestedPlan: ImgenaiPlanKey | null = null;

/** 从别的页面点「去开通」时先记下想买的套餐，账户页打开后选中它。 */
export function requestPlan(key: ImgenaiPlanKey): void {
  requestedPlan = key;
}

export function takeRequestedPlan(): ImgenaiPlanKey | null {
  const key = requestedPlan;
  requestedPlan = null;
  return key;
}

let cnTopupRequested = false;

/** 从别的页面点国产模型的「充值」时先记下，账户页打开后直接弹出充值窗口。 */
export function requestCnTopup(): void {
  cnTopupRequested = true;
}

export function takeRequestedCnTopup(): boolean {
  const requested = cnTopupRequested;
  cnTopupRequested = false;
  return requested;
}

export const IMGENAI_TIER_PRICE: Record<string, number> = {
  trial: 0,
  paid: 68,
  gemini_std: 68,
  pro: 128,
  gemini: 128,
  max: 228,
  max_claude: 228,
};

export const NO_SUBSCRIPTION_CODES = new Set([
  "RELAY_NO_SUBSCRIPTION",
  "RELAY_NOT_ENABLED",
  "KEY_UNAVAILABLE",
]);

export type ImgenaiSavedAccount = {
  id: string;
  phone: string;
  nickname?: string;
  active?: boolean;
};

export type ImgenaiUser = {
  id?: string | number;
  phone?: string;
  nickname?: string;
  email?: string;
};

export type ImgenaiUpgradeOffer = {
  price: number;
  is_cross_line?: boolean;
};

export type ImgenaiSwitchOffer = {
  allowed: boolean;
  cooldown_days?: number;
  cooldown_days_left?: number;
};

export type ImgenaiSubscription = {
  active?: boolean;
  tier?: string;
  tier_label?: string;
  expire_at?: string;
  daily_cap_usd?: number;
  daily_remaining_usd?: number;
  daily_used_usd?: number;
  pack_remaining_usd?: number;
  pack_frozen?: boolean;
  reset_cards?: number;
  can_use_reset_card?: boolean;
  reset_card_used_today?: boolean;
  reset_card_next_expire_at?: string;
  gpt_included?: boolean;
  gemini_eligible?: boolean;
  gemini_daily_cap_usd?: number;
  gemini_daily_remaining_usd?: number;
  gemini_daily_used_usd?: number;
  gemini_pack_remaining_usd?: number;
  gemini_pack_frozen?: boolean;
  gemini_reset_cards?: number;
  can_use_gemini_reset_card?: boolean;
  gemini_reset_card_used_today?: boolean;
  gemini_reset_card_next_expire_at?: string;
  free_trial_used?: boolean;
  can_buy_pack?: boolean;
  pack_eligible?: boolean;
  pack_price?: number;
  pack_usd?: number;
  packs?: ImgenaiServerPack[];
  pack_week_limit?: number;
  pack_week_bought?: number;
  pack_next_available_at?: string;
  can_upgrade?: boolean;
  upgrade_to?: string;
  upgrade_price?: number;
  upgrades?: Record<string, ImgenaiUpgradeOffer>;
  switches?: Record<string, ImgenaiSwitchOffer>;
  plans?: ImgenaiServerPlan[];
  claude_can_buy?: boolean;
  claude_active?: boolean;
  /** Claude 额度来自当前档位（Claude 旗舰档），不是单独开通的专享档。 */
  claude_bundled?: boolean;
  /** 单独开通的专享档还剩几天，等当前档位到期后接着用。 */
  claude_reserved_days?: number;
  claude_expire_at?: string | null;
  claude_daily_cap_usd?: number;
  claude_daily_remaining_usd?: number;
  claude_daily_used_usd?: number;
  claude_pack_remaining_usd?: number;
  claude_pack_frozen?: boolean;
  /** 网站可以单独暂停卖 Claude 加油包，买过的照常用。 */
  claude_pack_on_sale?: boolean;
  claude_can_buy_pack?: boolean;
  claude_channels?: { key?: string; label?: string; ratio?: number }[];
  /** 国产模型：按人民币余额计费，和上面几份每日额度无关。没有这些字段表示没开放。 */
  cn_enabled?: boolean;
  /** 有没有能用它的订阅，由网站判断。 */
  cn_eligible?: boolean;
  cn_balance_rmb?: number;
  cn_used_rmb?: number;
  cn_today_used_rmb?: number;
  cn_frozen?: boolean;
  cn_topup_amounts?: number[];
  /** 忙时是哪些时段。 */
  cn_peak_note?: string;
  cn_models?: ImgenaiServerCnModel[];
};

export type ImgenaiApiKeyItem = {
  id: string | number;
  name?: string;
  masked?: string;
  usable?: boolean;
  current?: boolean;
};

export type PlanActionDescriptor = {
  kind: "switch" | "downgrade" | "upgrade" | "renew" | "subscribe";
  disabled: boolean;
  buttonText: string;
  note: string;
  amount: number | null;
  payLabel: string;
};

export function maskImgenaiPhone(phone: string | undefined | null): string {
  const raw = (phone ?? "").trim();
  if (/^\d{11}$/.test(raw)) return `${raw.slice(0, 3)}****${raw.slice(7)}`;
  return raw || "imgenai 用户";
}

export function accountDisplayName(account: { id?: string | number; phone?: string; nickname?: string } | null | undefined): string {
  const rawPhone = (account?.phone ?? "").trim();
  const nickname = (account?.nickname ?? "").trim();
  if (rawPhone) {
    const masked = maskImgenaiPhone(rawPhone);
    return nickname ? `${masked}（${nickname}）` : masked;
  }
  if (nickname) return nickname;
  if (account?.id != null && String(account.id).trim()) return `微信用户 #${account.id}`;
  return "imgenai 用户";
}

export function sidebarAccountTitle(account: { id?: string | number; phone?: string; nickname?: string } | null | undefined): string {
  const rawPhone = (account?.phone ?? "").trim();
  if (rawPhone) return maskImgenaiPhone(rawPhone);
  const nickname = (account?.nickname ?? "").trim();
  if (nickname) return nickname;
  if (account?.id != null && String(account.id).trim()) return `微信用户 #${account.id}`;
  return "imgenai 用户";
}

export function formatUsd(value: unknown): string {
  const num = Number(value);
  return Number.isFinite(num) ? `$${num.toFixed(2)}` : "—";
}

/** 人民币余额，两位小数。 */
export function formatRmb(value: unknown): string {
  const num = Number(value ?? NaN);
  return Number.isFinite(num) ? `¥${Math.max(0, num).toFixed(2)}` : "—";
}

/** 单价：有几位写几位，不补零。 */
export function formatRmbPrice(value: number): string {
  return value > 0 ? `¥${Number(value.toFixed(4))}` : "—";
}

export function formatCompactUsd(value: unknown): string {
  const num = Number(value);
  if (!Number.isFinite(num)) return "—";
  return num >= 100 || Number.isInteger(num) ? `$${Math.round(num)}` : `$${num.toFixed(1)}`;
}

export function formatCnDate(value: string | undefined | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString("zh-CN");
}

export function quotaPercent(remaining: unknown, cap: unknown): number {
  const remNum = Number(remaining);
  const capNum = Number(cap);
  if (!Number.isFinite(remNum) || !Number.isFinite(capNum) || capNum <= 0) return 0;
  return Math.max(0, Math.min(100, (remNum / capNum) * 100));
}

export function hasGptPool(sub: ImgenaiSubscription | null | undefined): boolean {
  if (!sub?.active) return false;
  const gptCap = Number(sub.daily_cap_usd) || 0;
  const packLeft = Number(sub.pack_remaining_usd) || 0;
  const gptCards = Number(sub.reset_cards) || 0;
  return gptCap > 0 || packLeft > 0 || gptCards > 0 || !sub.gemini_eligible;
}

export function hasGemPool(sub: ImgenaiSubscription | null | undefined): boolean {
  if (!sub?.active) return false;
  const gemCap = Number(sub.gemini_daily_cap_usd) || 0;
  const gemPackLeft = Number(sub.gemini_pack_remaining_usd) || 0;
  const gemCards = Number(sub.gemini_reset_cards) || 0;
  return Boolean(sub.gemini_eligible) || gemCap > 0 || gemPackLeft > 0 || gemCards > 0;
}

/** 有没有 Claude 额度：单独开通的专享档，或含 Claude 的档位。前者和 `sub.active`（当前档位）没有关系。 */
export function hasClaudePool(sub: ImgenaiSubscription | null | undefined): boolean {
  return sub?.claude_active === true;
}

export type ImgenaiPool = {
  id: ImgenaiPackTarget;
  remaining: number;
  cap: number;
  used: number;
  pack: number;
  packFrozen: boolean;
  /** 今日额度用完了，正在扣加油包。 */
  usingPack: boolean;
};

/** 当前能用的几份额度，按 GPT、Gemini、Claude 的顺序。 */
export function quotaPools(sub: ImgenaiSubscription | null | undefined): ImgenaiPool[] {
  if (!sub) return [];
  const pool = (id: ImgenaiPackTarget, remaining: unknown, cap: unknown, used: unknown, pack: unknown, frozen: unknown): ImgenaiPool => {
    const left = { remaining: nonNegNumber(remaining), cap: nonNegNumber(cap), pack: nonNegNumber(pack), packFrozen: frozen === true };
    return { id, ...left, used: resolveDailyUsed(used, remaining, cap), usingPack: left.cap > 0 && left.remaining <= 0 && left.pack > 0 && !left.packFrozen };
  };
  return [
    ...(hasGptPool(sub) ? [pool("gpt", sub.daily_remaining_usd, sub.daily_cap_usd, sub.daily_used_usd, sub.pack_remaining_usd, sub.pack_frozen)] : []),
    ...(hasGemPool(sub) ? [pool("gemini", sub.gemini_daily_remaining_usd, sub.gemini_daily_cap_usd, sub.gemini_daily_used_usd, sub.gemini_pack_remaining_usd, sub.gemini_pack_frozen)] : []),
    ...(hasClaudePool(sub) ? [pool("claude", sub.claude_daily_remaining_usd, sub.claude_daily_cap_usd, sub.claude_daily_used_usd, sub.claude_pack_remaining_usd, sub.claude_pack_frozen)] : []),
  ];
}

/** 没有 Claude 额度了、但还有没用完的加油包：先冻结着，要告诉用户还在。 */
export function frozenClaudePack(sub: ImgenaiSubscription | null | undefined): number {
  return !hasClaudePool(sub) && sub?.claude_pack_frozen ? nonNegNumber(sub.claude_pack_remaining_usd) : 0;
}

/** 只开通了 Gemini 或 Claude、没有 GPT 额度：上手指引讲的是 Codex，不用再催这类账号开通订阅。 */
export function onlyOtherPools(sub: ImgenaiSubscription | null | undefined): boolean {
  return !hasGptPool(sub) && (hasGemPool(sub) || hasClaudePool(sub));
}

/** 这个套餐是不是正在用的：Claude 看自己的到期日，其余看当前档位。 */
export function isCurrentPlan(sub: ImgenaiSubscription | null | undefined, key: ImgenaiPlanKey): boolean {
  return key === "claude" ? hasClaudePool(sub) && !sub?.claude_bundled : Boolean(sub?.active && sub.tier === key);
}

export function planUpgradeOf(sub: ImgenaiSubscription | null | undefined, key: ImgenaiPlanKey): ImgenaiUpgradeOffer | null {
  if (!sub?.active) return null;
  if (sub.upgrades && sub.upgrades[key]) return sub.upgrades[key];
  if (sub.can_upgrade && sub.upgrade_to === key && sub.upgrade_price != null) {
    return { price: sub.upgrade_price };
  }
  return null;
}

export function planSwitchOf(sub: ImgenaiSubscription | null | undefined, key: ImgenaiPlanKey): ImgenaiSwitchOffer | null {
  return sub?.active && sub.switches && sub.switches[key] ? sub.switches[key] : null;
}

export function isPlanDowngrade(sub: ImgenaiSubscription | null | undefined, key: ImgenaiPlanKey): boolean {
  if (!sub?.active || !sub.tier || sub.tier === key) return false;
  if (planUpgradeOf(sub, key) || planSwitchOf(sub, key)) return false;
  const plans = plansFor(sub);
  if (plans.find((plan) => plan.key === key)?.stackable) return false;
  const priceOf = (tier: string) => plans.find((plan) => plan.key === tier)?.price ?? IMGENAI_TIER_PRICE[tier];
  const curPrice = priceOf(sub.tier);
  const targetPrice = priceOf(key);
  return curPrice != null && targetPrice != null && targetPrice < curPrice;
}

/** 免费互切后额度怎么变。两档都含 GPT 时（旗舰档与 Claude 旗舰档互切），GPT 那份不受影响。 */
export function describeSwitchEffect(sub: ImgenaiSubscription | null | undefined, target: ImgenaiPlan): string {
  const current = [...plansFor(sub), ...IMGENAI_PLANS].find((plan) => plan.key === sub?.tier);
  return current && current.cap > 0 && target.cap > 0
    ? "到期日不变，GPT 额度和加油包不变，另一份额度按今日剩余比例折算，它没用完的加油包冻结保留、切回后恢复"
    : "到期日不变，当日额度按剩余比例折算，原有加油包自动冻结保留";
}

/** 多久能免费互切一次。 */
export function describeSwitchLimit(sw: ImgenaiSwitchOffer): string {
  const days = sw.cooldown_days || 30;
  return days === 1 ? "每天限 1 次" : `每 ${days} 天限 1 次`;
}

function switchWait(sw: ImgenaiSwitchOffer): string {
  return sw.cooldown_days === 1 ? "明天可切" : `约 ${sw.cooldown_days_left || 1} 天后可切`;
}

export function describePlanCardSubtitle(sub: ImgenaiSubscription | null | undefined, plan: ImgenaiPlan): string {
  const upgrade = planUpgradeOf(sub, plan.key);
  const sw = planSwitchOf(sub, plan.key);
  const down = isPlanDowngrade(sub, plan.key);
  const sameTier = isCurrentPlan(sub, plan.key);
  if (upgrade) {
    return `补差价 ¥${upgrade.price} 升级${upgrade.is_cross_line ? "（跨线）" : ""}，到期日不变`;
  }
  if (sw) {
    return sw.allowed
      ? `免费互切（${describeSwitchLimit(sw)}）`
      : `互切冷却中（${switchWait(sw)}）`;
  }
  if (down) return "有效期内不支持降档";
  if (sameTier && plan.stackable) return `已开通，${formatCnDate(sub?.claude_expire_at)} 到期`;
  if (sameTier) return `当前档位 · ${plan.desc}`;
  return plan.desc;
}

export function describePlanAction(sub: ImgenaiSubscription | null | undefined, chosen: ImgenaiPlan): PlanActionDescriptor {
  const upgrade = planUpgradeOf(sub, chosen.key);
  const sw = planSwitchOf(sub, chosen.key);
  const down = isPlanDowngrade(sub, chosen.key);
  const sameTier = isCurrentPlan(sub, chosen.key);

  if (sw) {
    return {
      kind: "switch",
      disabled: !sw.allowed,
      buttonText: sw.allowed ? `免费切换为${chosen.name}` : "互切冷却中",
      note: sw.allowed
        ? `${describeSwitchEffect(sub, chosen)}（${describeSwitchLimit(sw)}）`
        : sw.cooldown_days === 1
          ? "今天已切换过套餐，明天可再次免费切换"
          : `${sw.cooldown_days || 30} 天内已切换过套餐，约 ${sw.cooldown_days_left || 1} 天后可再次免费切换`,
      amount: 0,
      payLabel: `切换为${chosen.name}`,
    };
  }
  if (down) {
    return {
      kind: "downgrade",
      disabled: true,
      buttonText: "暂不支持降档",
      note: "当前订阅有效期内不支持降档，到期后可重新选择任意档位",
      amount: null,
      payLabel: chosen.name,
    };
  }
  if (upgrade) {
    return {
      kind: "upgrade",
      disabled: false,
      buttonText: `补差价 ¥${upgrade.price} 升级`,
      note: upgrade.is_cross_line
        ? `应付 ¥${upgrade.price}（补差价跨线升级，到期日不变）`
        : `应付 ¥${upgrade.price}（补差价立即升级，到期日不变）`,
      amount: upgrade.price,
      payLabel: `升级为${chosen.name}`,
    };
  }
  if (sameTier) {
    return {
      kind: "renew",
      disabled: false,
      buttonText: `续费 ¥${chosen.price}`,
      note: `续费 ¥${chosen.price}，在当前到期日上顺延 30 天`,
      amount: chosen.price,
      payLabel: `续费${chosen.name}`,
    };
  }
  return {
    kind: "subscribe",
    disabled: false,
    buttonText: `去支付 ¥${chosen.price}`,
    note: `应付 ¥${chosen.price} · ${chosen.desc}`,
    amount: chosen.price,
    payLabel: `开通${chosen.name}`,
  };
}

export function shouldAutoSyncKey(sub: ImgenaiSubscription | null | undefined, currentKey: string): boolean {
  if (currentKey.trim()) return false;
  return hasGptPool(sub);
}

/**
 * 本机存着的中转密钥不是这个账号的：换过账号或别人在这台电脑上登录过，留下的是另一个账号的密钥，
 * 用起来会报那个账号没有额度。`keys` 是网站上这个账号的密钥列表，`current` 标出和本机相同的那把。
 */
export function isForeignKey(sub: ImgenaiSubscription | null | undefined, currentKey: string, keys: readonly ImgenaiApiKeyItem[]): boolean {
  return Boolean(currentKey.trim()) && hasGptPool(sub) && !keys.some((item) => item.current);
}

export function defaultSelectedPlan(sub: ImgenaiSubscription | null | undefined): ImgenaiPlanKey {
  const tier = sub?.active ? sub.tier : null;
  const matched = plansFor(sub).find((plan) => plan.key === tier);
  return matched ? matched.key : hasClaudePool(sub) ? "claude" : "paid";
}

export type ImgenaiTodaySpend = {
  /** 服务端今日已用金额（如 `$31.47`），与左下角账号胶囊同源。 */
  value: string;
  /** 卡片下方副文案（单池展示剩余/总额度，多池展示 GPT · Gem · Claude 分项）。 */
  hint: string;
  /** 悬停提示，补充服务端口径与加油包余额。 */
  title: string;
};

function nonNegNumber(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function resolveDailyUsed(used: unknown, remaining: unknown, cap: unknown): number {
  const raw = Number(used);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return Math.max(0, nonNegNumber(cap) - nonNegNumber(remaining));
}

/**
 * 汇总 imgenai 服务端今日真实消耗，用于「用量」「总览」「首页」展示。
 * 数据直接来自账户快照（与左下角账号胶囊完全一致），未登录或无有效订阅时返回 null。
 */
export function formatImgenaiTodaySpend(
  sub: ImgenaiSubscription | null | undefined,
  english = false,
): ImgenaiTodaySpend | null {
  const names = { gpt: "GPT", gemini: "Gem", claude: "Claude" };
  const labels = { gpt: "", gemini: "Gemini", claude: "Claude" };
  const left = (pool: ImgenaiPool, sep: string) => pool.usingPack
    ? `${english ? "Boost pack" : "加油包余"} ${formatUsd(pool.pack)}`
    : `${english ? "left" : "剩余"} ${formatUsd(pool.remaining)}${sep}${formatCompactUsd(pool.cap)}`;
  const pools = quotaPools(sub);
  const head = english ? "imgenai live billing" : "imgenai 服务端实时统计";
  if (!pools.length) return null;
  if (pools.length > 1) {
    const rest = pools.map((pool) => `${names[pool.id]} ${left(pool, "/")}`).join(" · ");
    return {
      value: formatUsd(pools.reduce((sum, pool) => sum + pool.used, 0)),
      hint: pools.map((pool) => `${names[pool.id]} ${formatUsd(pool.used)}`).join(" · "),
      title: `${head} · ${rest}`,
    };
  }

  const [pool] = pools;
  const prefix = labels[pool.id] ? `${labels[pool.id]} ` : "";
  const rem = left(pool, " / ");
  const hint = prefix ? `${prefix}${rem}` : rem.charAt(0).toUpperCase() + rem.slice(1);
  const packNote = pool.pack > 0 && !pool.usingPack
    ? (english ? ` · Boost pack ${formatUsd(pool.pack)}` : ` · 加油包余 ${formatUsd(pool.pack)}`)
    : "";
  return { value: formatUsd(pool.used), hint, title: `${head} · ${prefix || english || pool.usingPack ? "" : "今日"}${hint}${packNote}` };
}
