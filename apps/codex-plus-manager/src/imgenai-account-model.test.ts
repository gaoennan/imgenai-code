import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  accountDisplayName,
  defaultSelectedPlan,
  describePlanAction,
  describePlanCardSubtitle,
  formatCompactUsd,
  formatImgenaiTodaySpend,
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
