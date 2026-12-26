import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  accountDisplayName,
  cnKeyAction,
  cnModelsFor,
  cnStateOf,
  cnTopupAmounts,
  defaultSelectedPlan,
  describePlanAction,
  describePlanCardSubtitle,
  formatCompactUsd,
  formatImgenaiTodaySpend,
  formatRmb,
  formatRmbPrice,
  formatUsd,
  hasGemPool,
  hasGptPool,
  IMGENAI_PLANS,
  maskImgenaiPhone,
  quotaPercent,
  shouldAutoSyncKey,
  sidebarAccountTitle,
  isCurrentPlan,
  onlyOtherPools,
  packsFor,
  plansFor,
  requestPlan,
  takeRequestedPlan,
  type ImgenaiSubscription,
  claudePackNote,
  frozenClaudePack,
  quotaPools,
} from "./imgenai-account-model.ts";

const read = (relative: string) => fs.readFileSync(path.join(import.meta.dirname, relative), "utf8");

test("档位目录与最新线上定价及专业档 $80/天保持一致", () => {
  const pro = IMGENAI_PLANS.find((plan) => plan.key === "pro");
  const max = IMGENAI_PLANS.find((plan) => plan.key === "max");
  assert.ok(pro);
  assert.equal(pro.price, 128);
  assert.equal(pro.cap, 80);
  assert.match(pro.desc, /\$80/);
  assert.ok(max);
  assert.equal(max.cap, 100);
  assert.equal(max.gemCap, 70);
  assert.deepEqual(IMGENAI_PLANS.map((plan) => plan.key), ["paid", "gemini_std", "pro", "gemini", "max", "max_claude", "claude"]);
  assert.match(IMGENAI_PLANS.find((plan) => plan.key === "gemini_std")!.desc, /\$30/);
});

test("手机号脱敏、金额格式化与双池判定边界正确", () => {
  assert.equal(maskImgenaiPhone("15812344553"), "158****4553");
  assert.equal(maskImgenaiPhone(""), "imgenai 用户");
  assert.equal(accountDisplayName({ phone: "15812344553", nickname: "测试" }), "158****4553（测试）");
  assert.equal(accountDisplayName({ id: 42, phone: "", nickname: "Acme 企业" }), "Acme 企业");
  assert.equal(accountDisplayName({ id: 99, phone: "", nickname: "" }), "微信用户 #99");
  assert.equal(sidebarAccountTitle({ id: 99, phone: "", nickname: "" }), "微信用户 #99");
  assert.equal(sidebarAccountTitle({ id: 42, phone: "", nickname: "Acme 企业" }), "Acme 企业");
  assert.equal(formatUsd(64.2), "$64.20");
  assert.equal(formatCompactUsd(90), "$90");
  assert.equal(formatCompactUsd(64.25), "$64.3");
  assert.equal(quotaPercent(45, 90), 50);
  assert.equal(quotaPercent(120, 90), 100);
  assert.equal(quotaPercent(-5, 90), 0);

  const gemOnly: ImgenaiSubscription = {
    active: true,
    tier: "gemini",
    daily_cap_usd: 0,
    gemini_eligible: true,
    gemini_daily_cap_usd: 50,
  };
  assert.equal(hasGptPool(gemOnly), false);
  assert.equal(hasGemPool(gemOnly), true);
  assert.equal(shouldAutoSyncKey(gemOnly, ""), false);

  const flagship: ImgenaiSubscription = {
    active: true,
    tier: "max",
    daily_cap_usd: 90,
    gemini_eligible: true,
    gemini_daily_cap_usd: 50,
  };
  assert.equal(hasGptPool(flagship), true);
  assert.equal(hasGemPool(flagship), true);
  assert.equal(shouldAutoSyncKey(flagship, ""), true);
  assert.equal(shouldAutoSyncKey(flagship, "sk-existing"), false);
  assert.equal(defaultSelectedPlan(flagship), "max");
});

test("套餐续费、补差升级、同价互切与禁止降档状态计算准确", () => {
  const paidPlan = IMGENAI_PLANS.find((p) => p.key === "paid")!;
  const proPlan = IMGENAI_PLANS.find((p) => p.key === "pro")!;
  const gemPlan = IMGENAI_PLANS.find((p) => p.key === "gemini")!;
  const maxPlan = IMGENAI_PLANS.find((p) => p.key === "max")!;

  const proSub: ImgenaiSubscription = {
    active: true,
    tier: "pro",
    upgrades: { max: { price: 88, is_cross_line: true } },
    switches: { gemini: { allowed: true, cooldown_days: 30 } },
  };

  const renew = describePlanAction(proSub, proPlan);
  assert.equal(renew.kind, "renew");
  assert.equal(renew.disabled, false);
  assert.equal(renew.amount, 128);

  const upgrade = describePlanAction(proSub, maxPlan);
  assert.equal(upgrade.kind, "upgrade");
  assert.equal(upgrade.amount, 88);
  assert.match(describePlanCardSubtitle(proSub, maxPlan), /跨线/);

  const sw = describePlanAction(proSub, gemPlan);
  assert.equal(sw.kind, "switch");
  assert.equal(sw.disabled, false);
  assert.equal(sw.amount, 0);

  const down = describePlanAction(proSub, paidPlan);
  assert.equal(down.kind, "downgrade");
  assert.equal(down.disabled, true);
});

const sitePlans = [
  { key: "paid", label: "标准档", price: 68, days: 30, gpt_usd: 35, gemini_usd: 0, claude_usd: 0 },
  { key: "gemini", label: "Gemini 专享档", price: 128, days: 30, gpt_usd: 0, gemini_usd: 80, claude_usd: 0 },
  { key: "max", label: "旗舰档", price: 228, days: 30, gpt_usd: 100, gemini_usd: 80, claude_usd: 0 },
  { key: "max_claude", label: "Claude 旗舰档", price: 228, days: 30, gpt_usd: 100, gemini_usd: 0, claude_usd: 70 },
  { key: "claude", label: "Claude 专享档", price: 138, days: 30, gpt_usd: 0, gemini_usd: 0, claude_usd: 90, stackable: true },
];

test("套餐列表以网站返回的为准，网站上新或下架都不用更新客户端", () => {
  const plans = plansFor({ claude_can_buy: true, plans: [...sitePlans, { key: "team_x", label: "团队档", price: 398, gpt_usd: 200, gemini_usd: 90, claude_usd: 90 }] });
  const find = (key: string) => plans.find((plan) => plan.key === key)!;
  assert.deepEqual(plans.map((plan) => plan.key), ["paid", "gemini", "max", "max_claude", "claude", "team_x"]);
  assert.equal(find("claude").price, 138);
  assert.equal(find("claude").desc, "独立 Claude $90/天 · 可叠加");
  assert.equal(find("gemini").desc, "独立 Gemini $80/天");
  assert.equal(find("max").desc, "GPT $100 + Gemini $80/天");
  assert.equal(find("max_claude").desc, "GPT $100 + Claude $70/天");
  assert.equal(find("team_x").desc, "GPT $200 + Gemini $90 + Claude $90/天");
  assert.equal(find("paid").desc, "GPT $35/天");
  assert.equal(describePlanAction({ active: true, tier: "team_x", plans: [...sitePlans, { key: "team_x", label: "团队档", price: 398, gpt_usd: 200 }] }, find("max")).kind, "downgrade");

  // 网站没给列表（没登录、旧接口）或内容不对时用自带的一份，Claude 专享档要网站允许才列出。
  const builtin = ["paid", "gemini_std", "pro", "gemini", "max", "max_claude"];
  assert.deepEqual(plansFor(null).map((plan) => plan.key), builtin);
  assert.deepEqual(plansFor({ claude_can_buy: false, plans: [] }).map((plan) => plan.key), builtin);
  assert.deepEqual(plansFor({ claude_can_buy: true, plans: [{ key: "../x", label: "x", price: 1 }, { key: "ok", price: 1 }] }).map((plan) => plan.key), [...builtin, "claude"]);
});

test("加油包规格从网站读取，网站没给列表时用原来的单一规格", () => {
  const site = { pack_price: 9.9, pack_usd: 60, packs: [{ key: "std", usd: 60, price: 9.9 }, { key: "plus", usd: 130, price: 19.9 }] };
  assert.deepEqual(packsFor(site), [
    { key: "std", usd: 60, price: 9.9, better: false },
    { key: "plus", usd: 130, price: 19.9, better: true },
  ]);
  const single = [{ key: "", usd: 60, price: 9.9, better: false }];
  assert.deepEqual(packsFor({ pack_price: 9.9, pack_usd: 60 }), single);
  // 内容不对的规格不显示，不能让用户点到下不了单的。
  assert.deepEqual(packsFor({ pack_price: 9.9, pack_usd: 60, packs: [{ key: "../x", usd: 1, price: 1 }, { key: "free", usd: 10, price: 0 }, { key: "x" }] }), single);
  assert.deepEqual(packsFor(null), []);
});

test("同一种规格充进不同的额度，到账金额按网站给的写；网站没写 Claude 金额就是没开卖", () => {
  const packs = [
    { key: "std", usd: 60, gemini_usd: 120, claude_usd: 120, price: 9.9 },
    { key: "plus", usd: 130, gemini_usd: 260, claude_usd: 260, price: 19.9 },
  ];
  const amounts = (sub: ImgenaiSubscription, target: "gpt" | "gemini" | "claude") => packsFor(sub, target).map((pack) => pack.usd);
  assert.deepEqual(amounts({ packs }, "gpt"), [60, 130]);
  assert.deepEqual(amounts({ packs }, "gemini"), [120, 260]);
  assert.deepEqual(amounts({ packs }, "claude"), [120, 260]);
  // 以后网站改价，客户端跟着变，“更划算”也按这份额度自己的单价算。
  const flat = [{ ...packs[0], claude_usd: 130 }, packs[1]];
  assert.deepEqual(packsFor({ packs: flat }, "claude").map((pack) => pack.better), [false, false]);
  const old = { pack_price: 9.9, pack_usd: 60, packs: [{ key: "std", usd: 60, price: 9.9 }] };
  assert.deepEqual(amounts(old, "gemini"), [60]);
  assert.deepEqual(amounts(old, "claude"), []);
});

test("Claude 加油包的扣法按网站给的渠道写", () => {
  const claude_channels = [{ key: "stable", label: "稳定渠道", ratio: 1 }, { key: "pure", label: "纯血渠道", ratio: 7 }];
  assert.equal(claudePackNote({ claude_channels }), "稳定渠道、纯血渠道都能用，纯血渠道按 7× 扣额度。");
  assert.equal(claudePackNote({ claude_channels: claude_channels.slice(0, 1) }), "");
  assert.equal(claudePackNote({}), "");
});

test("今日额度用完后写加油包余额，冻结的不算在用；Claude 停用后剩的包单独提示", () => {
  const claude: ImgenaiSubscription = {
    claude_active: true, claude_daily_cap_usd: 70, claude_daily_used_usd: 70, claude_daily_remaining_usd: 0,
    claude_pack_remaining_usd: 96.4, claude_pack_frozen: false,
  };
  assert.deepEqual(quotaPools(claude).map((pool) => [pool.id, pool.usingPack, pool.pack]), [["claude", true, 96.4]]);
  assert.equal(quotaPools({ ...claude, claude_daily_remaining_usd: 1 })[0].usingPack, false);
  assert.deepEqual(formatImgenaiTodaySpend(claude), {
    value: "$70.00",
    hint: "Claude 加油包余 $96.40",
    title: "imgenai 服务端实时统计 · Claude 加油包余 $96.40",
  });
  const both = formatImgenaiTodaySpend({ ...claude, active: true, daily_cap_usd: 100, daily_used_usd: 5, daily_remaining_usd: 95 });
  assert.match(both?.title ?? "", /GPT 剩余 \$95\.00\/\$100 · Claude 加油包余 \$96\.40/);
  assert.equal(quotaPools({ active: true, daily_cap_usd: 80, daily_remaining_usd: 0, pack_remaining_usd: 20, pack_frozen: true })[0].usingPack, false);

  assert.equal(frozenClaudePack(claude), 0);
  assert.equal(frozenClaudePack({ active: true, claude_active: false, claude_pack_remaining_usd: 64, claude_pack_frozen: true }), 64);
  assert.equal(frozenClaudePack({ claude_active: false, claude_pack_remaining_usd: 0, claude_pack_frozen: false }), 0);
});

test("Claude 旗舰档：和旗舰档免费互切，GPT 不受影响；自带 Claude 时不再单独卖专享档", () => {
  const plan = (key: string) => plansFor({ claude_can_buy: true, plans: sitePlans }).find((item) => item.key === key)!;
  const flag: ImgenaiSubscription = {
    active: true, tier: "max_claude", tier_label: "Claude 旗舰档", daily_cap_usd: 100, plans: sitePlans,
    claude_active: true, claude_bundled: true, claude_can_buy: false, claude_reserved_days: 12, claude_daily_cap_usd: 70,
    switches: { max: { allowed: true, cooldown_days: 30 } },
  };
  assert.equal(plansFor(flag).some((item) => item.key === "claude"), false);
  assert.equal(isCurrentPlan(flag, "max_claude"), true);
  assert.equal(isCurrentPlan(flag, "claude"), false);
  assert.equal(defaultSelectedPlan(flag), "max_claude");
  assert.equal(describePlanAction(flag, plan("max_claude")).kind, "renew");
  assert.equal(describePlanAction(flag, plan("max")).kind, "switch");
  assert.match(describePlanAction(flag, plan("max")).note, /GPT 额度和加油包不变/);
  assert.equal(describePlanAction(flag, plan("paid")).kind, "downgrade");
  assert.equal(hasGptPool(flag), true);
  assert.equal(onlyOtherPools(flag), false);

  const gem: ImgenaiSubscription = { active: true, tier: "gemini", gemini_eligible: true, plans: sitePlans, upgrades: { max_claude: { price: 60, is_cross_line: true } } };
  assert.equal(describePlanAction(gem, plan("max_claude")).amount, 60);
});

test("Claude 专享档和其他档位互不影响：只有开通和续费，不参与补差与降档", () => {
  const claude = IMGENAI_PLANS.find((plan) => plan.key === "claude")!;
  const max: ImgenaiSubscription = { active: true, tier: "max", claude_can_buy: true, claude_active: false };
  assert.equal(describePlanAction(max, claude).kind, "subscribe");
  assert.equal(describePlanAction(max, claude).amount, 128);

  const both: ImgenaiSubscription = { ...max, claude_active: true, claude_expire_at: "2027-01-20T00:00:00.000Z" };
  assert.equal(describePlanAction(both, claude).kind, "renew");
  assert.match(describePlanCardSubtitle(both, claude), /^已开通，2027/);
  assert.equal(isCurrentPlan(both, "max"), true);
  assert.equal(defaultSelectedPlan(both), "max");

  const only: ImgenaiSubscription = { active: false, claude_active: true };
  assert.equal(defaultSelectedPlan(only), "claude");
  assert.equal(isCurrentPlan(only, "paid"), false);
  assert.equal(onlyOtherPools(only), true);
  assert.equal(onlyOtherPools({ active: true, tier: "gemini_std", gemini_eligible: true, gemini_daily_cap_usd: 30 }), true);
  assert.equal(onlyOtherPools({ ...max, daily_cap_usd: 100, claude_active: true }), false);
  assert.equal(onlyOtherPools(null), false);
});

test("Gemini 标准档：和标准档同价免费互切，可补差价升档", () => {
  const plan = (key: string) => IMGENAI_PLANS.find((item) => item.key === key)!;
  const std: ImgenaiSubscription = {
    active: true,
    tier: "gemini_std",
    gemini_eligible: true,
    gemini_daily_cap_usd: 30,
    upgrades: { gemini: { price: 36 }, pro: { price: 36, is_cross_line: true }, max: { price: 96 } },
    switches: { paid: { allowed: true, cooldown_days: 30 } },
  };
  assert.equal(defaultSelectedPlan(std), "gemini_std");
  assert.equal(describePlanAction(std, plan("gemini_std")).kind, "renew");
  assert.equal(describePlanAction(std, plan("paid")).kind, "switch");
  assert.equal(describePlanAction(std, plan("gemini")).amount, 36);
  assert.equal(hasGptPool(std), false);
});

test("从 Claude 页点「去开通」只预选一次", () => {
  requestPlan("claude");
  assert.equal(takeRequestedPlan(), "claude");
  assert.equal(takeRequestedPlan(), null);
});

test("原生账户页替代 iframe 入口，且全站配色令牌收口、清除电光紫硬编码", () => {
  const app = read("App.tsx");
  const sidebar = read("AppSidebar.tsx");
  const main = read("main.tsx");
  const guideCss = read("ImgenaiGuide.css");
  const agyCss = read("ImgenaiAntigravity.css");
  const msgCss = read("ImgenaiSiteMessages.css");

  assert.match(main, /import "\.\/imgenai-theme\.css";/);
  assert.match(sidebar, /\.filter\(\(page\) => page\.key !== IMGENAI_ACCOUNT_KEY\)/);
  assert.match(sidebar, /<ImgenaiSidebarAccount/);
  assert.match(app, /if \(key === IMGENAI_ACCOUNT_KEY\)\s*\{\s*void navigate\("account"\);/);
  assert.match(app, /\{route === "account" \? \(\s*<ImgenaiAccountScreen/);
  assert.match(app, /setExtensionConfig\(IMGENAI_ACCOUNT_KEY, \{ apiKey: nextKey \}, \{ merge: true, silent: true, skipReload: true \}\)/);
  assert.doesNotMatch(guideCss, /250 84% 64%/);
  assert.doesNotMatch(agyCss, /--imgenai-guide/);
  assert.doesNotMatch(msgCss, /border-top:\s*4px solid #2563eb/);

  const screen = read("ImgenaiAccountScreen.tsx");
  for (const method of ["wechatConfig", "wechatLoginQrcode", "wechatLoginCheck", "wechatRegister", "wechatBindLogin", "enterpriseLogin", "sendCode", "register", "resetPassword"]) {
    assert.ok(screen.includes(`"${method}"`), `原生登录页应接入 ${method}`);
  }
  assert.match(screen, /save_gateway_binding/);
  assert.match(screen, /codexUsesImgenai/);
  assert.match(screen, /antigravityRun\.onStart/);
  assert.match(screen, /onNavigate\("codexConnect"\)/);
  assert.doesNotMatch(screen, /onNavigate\("gateway"\)/);
  assert.match(app, /\{route === "codexConnect" \? \(\s*<ImgenaiCodexPage/);
});

test("用量页服务端今日已用：单池/双池/回退与中英文格式正确且与左下角同源", () => {
  assert.equal(formatImgenaiTodaySpend(null), null);
  assert.equal(formatImgenaiTodaySpend({ active: false, daily_used_usd: 12 }), null);

  const pro = formatImgenaiTodaySpend({
    active: true,
    tier: "pro",
    daily_cap_usd: 80,
    daily_used_usd: 31.47,
    daily_remaining_usd: 48.53,
    pack_remaining_usd: 20,
  });
  assert.deepEqual(pro, {
    value: "$31.47",
    hint: "剩余 $48.53 / $80",
    title: "imgenai 服务端实时统计 · 今日剩余 $48.53 / $80 · 加油包余 $20.00",
  });

  const proFallback = formatImgenaiTodaySpend({
    active: true,
    tier: "pro",
    daily_cap_usd: 80,
    daily_remaining_usd: 48.5,
  }, true);
  assert.equal(proFallback?.value, "$31.50");
  assert.equal(proFallback?.hint, "Left $48.50 / $80");

  const gem = formatImgenaiTodaySpend({
    active: true,
    tier: "gemini",
    daily_cap_usd: 0,
    gemini_eligible: true,
    gemini_daily_cap_usd: 50,
    gemini_daily_used_usd: 12.3,
    gemini_daily_remaining_usd: 37.7,
  });
  assert.equal(gem?.value, "$12.30");
  assert.equal(gem?.hint, "Gemini 剩余 $37.70 / $50");

  const max = formatImgenaiTodaySpend({
    active: true,
    tier: "max",
    daily_cap_usd: 100,
    daily_used_usd: 20.5,
    daily_remaining_usd: 79.5,
    gemini_eligible: true,
    gemini_daily_cap_usd: 50,
    gemini_daily_used_usd: 4.25,
    gemini_daily_remaining_usd: 45.75,
  });
  assert.equal(max?.value, "$24.75");
  assert.equal(max?.hint, "GPT $20.50 · Gem $4.25");
  assert.match(max?.title ?? "", /GPT 剩余 \$79\.50\/\$100 · Gem 剩余 \$45\.75\/\$50/);

  const claude: ImgenaiSubscription = { claude_active: true, claude_daily_cap_usd: 70, claude_daily_used_usd: 10, claude_daily_remaining_usd: 60 };
  assert.deepEqual(formatImgenaiTodaySpend(claude), {
    value: "$10.00",
    hint: "Claude 剩余 $60.00 / $70",
    title: "imgenai 服务端实时统计 · Claude 剩余 $60.00 / $70",
  });
  const stacked = formatImgenaiTodaySpend({ ...claude, active: true, tier: "pro", daily_cap_usd: 80, daily_used_usd: 5, daily_remaining_usd: 75, gemini_eligible: false });
  assert.equal(stacked?.value, "$15.00");
  assert.equal(stacked?.hint, "GPT $5.00 · Claude $10.00");
});

test("免费互切的次数和等待天数按网站给的写：旗舰档每天 1 次，其余 30 天 1 次", () => {
  const max = IMGENAI_PLANS.find((plan) => plan.key === "max")!;
  const gemini = IMGENAI_PLANS.find((plan) => plan.key === "gemini")!;
  const flag = (allowed: boolean): ImgenaiSubscription => ({
    active: true, tier: "max_claude", switches: { max: { allowed, cooldown_days: 1, cooldown_days_left: allowed ? 0 : 1 } },
  });
  assert.equal(describePlanCardSubtitle(flag(true), max), "免费互切（每天限 1 次）");
  assert.match(describePlanAction(flag(true), max).note, /（每天限 1 次）$/);
  assert.equal(describePlanCardSubtitle(flag(false), max), "互切冷却中（明天可切）");
  assert.equal(describePlanAction(flag(false), max).note, "今天已切换过套餐，明天可再次免费切换");
  assert.equal(describePlanAction(flag(false), max).disabled, true);

  const pro: ImgenaiSubscription = { active: true, tier: "pro", switches: { gemini: { allowed: false, cooldown_days: 30, cooldown_days_left: 12 } } };
  assert.equal(describePlanCardSubtitle(pro, gemini), "互切冷却中（约 12 天后可切）");
  assert.equal(describePlanAction(pro, gemini).note, "30 天内已切换过套餐，约 12 天后可再次免费切换");
});

test("国产模型：没开放时整块不显示，其余按订阅和余额分四种", () => {
  const paid: ImgenaiSubscription = { active: true, tier: "paid", cn_enabled: true, cn_eligible: true, cn_balance_rmb: 0, cn_used_rmb: 0 };
  assert.equal(cnStateOf(null), "hidden");
  assert.equal(cnStateOf({ active: true, tier: "paid" }), "hidden");
  assert.equal(cnStateOf({ ...paid, cn_enabled: false, cn_balance_rmb: 10 }), "hidden");
  assert.equal(cnStateOf(paid), "unused");
  assert.equal(cnStateOf({ ...paid, cn_balance_rmb: 8.5 }), "ready");
  assert.equal(cnStateOf({ ...paid, cn_used_rmb: 10 }), "ready", "用完了也还在，充值后接着用");
  assert.equal(cnStateOf({ ...paid, active: false, cn_eligible: false }), "locked");
  assert.equal(cnStateOf({ ...paid, active: false, cn_eligible: false, cn_balance_rmb: 8.5, cn_frozen: true }), "frozen");
});

test("国产模型的价格表和充值金额以网站返回的为准，不合规的忽略", () => {
  const sub: ImgenaiSubscription = {
    cn_topup_amounts: [50, 10, 10, 0, -5, 200],
    cn_models: [
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", input_rmb: 9, output_rmb: 27, cache_rmb: 0.9, off_peak: { input_rmb: 4.5, output_rmb: 13.5, cache_rmb: 0.45 } },
      { id: "minimax-m4", input_rmb: 5, output_rmb: 20, cache_rmb: 0.3, off_peak: null },
      { id: "坏 名字", input_rmb: 1, output_rmb: 1 },
      { id: "no-price" },
    ],
  };
  assert.deepEqual(cnTopupAmounts(sub), [10, 50, 200]);
  assert.deepEqual(cnTopupAmounts({}), []);
  assert.deepEqual(cnModelsFor(sub), [
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", price: { input: 9, output: 27, cache: 0.9 }, offPeak: { input: 4.5, output: 13.5, cache: 0.45 } },
    { id: "minimax-m4", name: "minimax-m4", price: { input: 5, output: 20, cache: 0.3 }, offPeak: null },
  ]);
  assert.deepEqual(cnModelsFor(null), []);
  assert.equal(formatRmb(12.5), "¥12.50");
  assert.equal(formatRmb(-0.02), "¥0.00");
  assert.equal(formatRmb(undefined), "—");
  assert.deepEqual([9, 13.5, 0.04].map(formatRmbPrice), ["¥9", "¥13.5", "¥0.04"]);
});

test("国产模型密钥：充过才取，换账号重新核对，没充过或没开放就清掉，冻结时留着", () => {
  const ready: ImgenaiSubscription = { active: true, tier: "paid", cn_enabled: true, cn_eligible: true, cn_balance_rmb: 10, cn_used_rmb: 0 };
  const unused = { ...ready, cn_balance_rmb: 0 };
  const frozen = { ...ready, active: false, cn_eligible: false, cn_frozen: true };
  const act = (sub: ImgenaiSubscription | null, key: string, owner: string | null) => cnKeyAction({ sub, account: "7", owner, key });
  assert.equal(act(ready, "", null), "fetch");
  assert.equal(act(ready, "sk-cn", "7"), "none");
  assert.equal(act(ready, "sk-cn", null), "fetch", "刚启动：核对是不是这个账号的");
  assert.equal(act(ready, "sk-cn", "3"), "fetch", "换了账号");
  assert.equal(act(unused, "", null), "none", "没充过的不往模型列表里加");
  assert.equal(act(unused, "sk-cn", "3"), "clear");
  assert.equal(act({ ...ready, cn_enabled: undefined }, "sk-cn", "7"), "clear");
  assert.equal(act(frozen, "sk-cn", "7"), "none");
  assert.equal(act(frozen, "sk-cn", "3"), "fetch");
  assert.equal(act(frozen, "", null), "none");
  // 账户信息没读全时不动，免得把好好的密钥清掉。
  assert.equal(act(null, "sk-cn", "7"), "none");
  assert.equal(act({}, "sk-cn", "7"), "none");
});

test("国产模型的密钥同步只动自己的两项配置，退出登录时一起清掉", () => {
  const hook = read("useImgenaiCnKey.ts");
  assert.doesNotMatch(hook, /\bapiKey\s*:/);
  assert.match(read("ImgenaiAccountScreen.tsx"), /await persistApiKey\(""\);\s*await onClearCnKey\(\);/);
});
