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
  formatUsd,
  hasGemPool,
  hasGptPool,
  IMGENAI_PLANS,
  maskImgenaiPhone,
  quotaPercent,
  shouldAutoSyncKey,
  sidebarAccountTitle,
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
  assert.equal(max.cap, 90);
  assert.equal(max.gemCap, 50);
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
