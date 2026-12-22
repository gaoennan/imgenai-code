/**
 * imgenai 原生账户页的纯数据模型与计费展示逻辑（不依赖 DOM / Tauri，便于单元测试）。
 *
 * 档位金额与额度仅用于界面展示与交互引导，实际下单与折算均以网站后端返回为准。
 */

export type ImgenaiPlanKey = "paid" | "gemini_std" | "pro" | "gemini" | "max" | "claude";

export type ImgenaiPlan = {
  key: ImgenaiPlanKey;
  name: string;
  price: number;
  cap: number;
  gemCap: number;
  desc: string;
  gem?: boolean;
  /** Claude 专享档：和其他档位分开算，只有开通和续费，可以同时有。 */
  claude?: boolean;
};

export const IMGENAI_PLANS: readonly ImgenaiPlan[] = [
  { key: "paid", name: "标准档", price: 68, cap: 35, gemCap: 0, desc: "GPT $35/天" },
  { key: "gemini_std", name: "Gemini 标准档", price: 68, cap: 0, gemCap: 30, desc: "独立 Gemini $30/天", gem: true },
  { key: "pro", name: "专业档", price: 128, cap: 80, gemCap: 0, desc: "GPT $80/天" },
  { key: "gemini", name: "Gemini 专享档", price: 128, cap: 0, gemCap: 70, desc: "独立 Gemini $70/天", gem: true },
  { key: "max", name: "旗舰档", price: 228, cap: 100, gemCap: 70, desc: "GPT $100 + Gemini $70/天", gem: true },
  { key: "claude", name: "Claude 专享档", price: 128, cap: 70, gemCap: 0, desc: "独立 Claude $70/天 · 可叠加", claude: true },
];

/** 账户页要显示的套餐：Claude 只在网站开放购买时列出，Gemini 与 Claude 的价格、额度以网站返回的为准。 */
export function plansFor(sub: ImgenaiSubscription | null | undefined): ImgenaiPlan[] {
  const gemFull = Number(sub?.gemini_plan_cap_usd) || 0;
  const gemStd = Number(sub?.gemini_std_cap_usd) || 0;
  return IMGENAI_PLANS.filter((plan) => !plan.claude || sub?.claude_can_buy === true).map((plan) => {
    if (plan.claude) {
      const cap = Number(sub?.claude_plan?.cap_usd) || plan.cap;
      return { ...plan, cap, price: Number(sub?.claude_plan?.price) || plan.price, desc: `独立 Claude $${cap}/天 · 可叠加` };
    }
    const gemCap = plan.gem ? (plan.key === "gemini_std" ? gemStd : gemFull) || plan.gemCap : 0;
    if (gemCap === plan.gemCap) return plan;
    return { ...plan, gemCap, desc: plan.cap > 0 ? `GPT $${plan.cap} + Gemini $${gemCap}/天` : `独立 Gemini $${gemCap}/天` };
  });
}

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

export const IMGENAI_TIER_PRICE: Record<string, number> = {
  trial: 0,
  paid: 68,
  gemini_std: 68,
  pro: 128,
  gemini: 128,
  max: 228,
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
  pack_week_limit?: number;
  pack_week_bought?: number;
  pack_next_available_at?: string;
  can_upgrade?: boolean;
  upgrade_to?: string;
  upgrade_price?: number;
  upgrades?: Record<string, ImgenaiUpgradeOffer>;
  switches?: Record<string, ImgenaiSwitchOffer>;
  gemini_plan_cap_usd?: number;
  gemini_std_cap_usd?: number;
  claude_can_buy?: boolean;
  claude_active?: boolean;
  claude_expire_at?: string | null;
  claude_plan?: { price?: number; days?: number; cap_usd?: number; label?: string };
  claude_daily_cap_usd?: number;
  claude_daily_remaining_usd?: number;
  claude_daily_used_usd?: number;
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

/** Claude 是单独的订阅，和 `sub.active`（GPT / Gemini 档位）没有关系。 */
export function hasClaudePool(sub: ImgenaiSubscription | null | undefined): boolean {
  return sub?.claude_active === true;
}

/** 只开通了 Gemini 或 Claude、没有 GPT 额度：上手指引讲的是 Codex，不用再催这类账号开通订阅。 */
export function onlyOtherPools(sub: ImgenaiSubscription | null | undefined): boolean {
  return !hasGptPool(sub) && (hasGemPool(sub) || hasClaudePool(sub));
}

/** 这个套餐是不是正在用的：Claude 看自己的到期日，其余看当前档位。 */
export function isCurrentPlan(sub: ImgenaiSubscription | null | undefined, key: ImgenaiPlanKey): boolean {
  return key === "claude" ? hasClaudePool(sub) : Boolean(sub?.active && sub.tier === key);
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
  const curPrice = IMGENAI_TIER_PRICE[sub.tier];
  const targetPrice = IMGENAI_TIER_PRICE[key];
  return curPrice != null && targetPrice != null && targetPrice < curPrice;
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
      ? `免费互切（每 ${sw.cooldown_days || 30} 天限 1 次）`
      : `互切冷却中（约 ${sw.cooldown_days_left || 1} 天后可切）`;
  }
  if (down) return "有效期内不支持降档";
  if (sameTier && plan.claude) return `已开通，${formatCnDate(sub?.claude_expire_at)} 到期`;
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
        ? `到期日不变，当日额度按剩余比例折算，原有加油包自动冻结保留（每 ${sw.cooldown_days || 30} 天限 1 次）`
        : `30 天内已切换过套餐，约 ${sw.cooldown_days_left || 1} 天后可再次免费切换`,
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

export function defaultSelectedPlan(sub: ImgenaiSubscription | null | undefined): ImgenaiPlanKey {
  const tier = sub?.active ? sub.tier : null;
  const matched = IMGENAI_PLANS.find((plan) => plan.key === tier);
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
  if (!sub) return null;
  const left = (remaining: unknown, cap: unknown, sep: string) => `${formatUsd(remaining)}${sep}${formatCompactUsd(cap)}`;
  const pools = [
    hasGptPool(sub) && {
      name: "GPT",
      label: "",
      used: resolveDailyUsed(sub.daily_used_usd, sub.daily_remaining_usd, sub.daily_cap_usd),
      remaining: sub.daily_remaining_usd,
      cap: sub.daily_cap_usd,
      pack: nonNegNumber(sub.pack_remaining_usd),
    },
    hasGemPool(sub) && {
      name: "Gem",
      label: "Gemini",
      used: resolveDailyUsed(sub.gemini_daily_used_usd, sub.gemini_daily_remaining_usd, sub.gemini_daily_cap_usd),
      remaining: sub.gemini_daily_remaining_usd,
      cap: sub.gemini_daily_cap_usd,
      pack: nonNegNumber(sub.gemini_pack_remaining_usd),
    },
    hasClaudePool(sub) && {
      name: "Claude",
      label: "Claude",
      used: resolveDailyUsed(sub.claude_daily_used_usd, sub.claude_daily_remaining_usd, sub.claude_daily_cap_usd),
      remaining: sub.claude_daily_remaining_usd,
      cap: sub.claude_daily_cap_usd,
      pack: 0,
    },
  ].filter((pool) => pool !== false);
  const head = english ? "imgenai live billing" : "imgenai 服务端实时统计";
  if (!pools.length) return null;
  if (pools.length > 1) {
    const rest = pools.map((pool) => `${pool.name} ${english ? "left" : "剩余"} ${left(pool.remaining, pool.cap, "/")}`).join(" · ");
    return {
      value: formatUsd(pools.reduce((sum, pool) => sum + pool.used, 0)),
      hint: pools.map((pool) => `${pool.name} ${formatUsd(pool.used)}`).join(" · "),
      title: `${head} · ${rest}`,
    };
  }

  const [pool] = pools;
  const rem = left(pool.remaining, pool.cap, " / ");
  const prefix = pool.label ? `${pool.label} ` : "";
  const hint = english ? `${prefix}${prefix ? "left" : "Left"} ${rem}` : `${prefix}剩余 ${rem}`;
  const packNote = pool.pack > 0
    ? (english ? ` · Boost pack ${formatUsd(pool.pack)}` : ` · 加油包余 ${formatUsd(pool.pack)}`)
    : "";
  return { value: formatUsd(pool.used), hint, title: `${head} · ${prefix || english ? "" : "今日"}${hint}${packNote}` };
}
