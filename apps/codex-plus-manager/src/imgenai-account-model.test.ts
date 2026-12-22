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
  assert.deepEqual(IMGENAI_PLANS.map((plan) => plan.key), ["paid", "gemini_std", "pro", "gemini", "max", "claude"]);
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

test("套餐额度以网站返回的为准，Claude 只在网站开放购买时列出", () => {
  assert.equal(plansFor(null).some((plan) => plan.key === "claude"), false);
  const plans = plansFor({ claude_can_buy: true, claude_plan: { price: 138, cap_usd: 90 }, gemini_plan_cap_usd: 80, gemini_std_cap_usd: 40 });
  const find = (key: string) => plans.find((plan) => plan.key === key)!;
  assert.equal(find("claude").price, 138);
  assert.match(find("claude").desc, /\$90/);
  assert.equal(find("gemini_std").desc, "独立 Gemini $40/天");
  assert.equal(find("gemini").gemCap, 80);
  assert.equal(find("max").desc, "GPT $100 + Gemini $80/天");
  assert.equal(find("paid").desc, "GPT $35/天");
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
