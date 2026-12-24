import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { requestCnTopup, takeRequestedCnTopup } from "./imgenai-account-model.ts";

const read = (relative: string) => fs.readFileSync(path.join(import.meta.dirname, relative), "utf8");

test("Claude Code 和 Antigravity 页用同一个「使用的模型」，各自走自己的后台方法", () => {
  const claude = read("ImgenaiClaude.tsx");
  const antigravity = read("ImgenaiAntigravity.tsx");
  for (const page of [claude, antigravity]) {
    // 登录了就显示，不看套餐有没有开通：只买了 GPT 的人也要能在这里换成国产模型。
    assert.match(page, /\{loggedIn \? \(\s*<ImgenaiModelSource/);
  }
  assert.match(claude, /callAccount<ClaudeStatus>\("claudeSource", \{ source, model \}\)/);
  assert.match(antigravity, /callAccount<AntigravityStatusResult>\("antigravitySource", \{ source, model \}\)/);
});

test("网站没开放国产模型时整块不显示；不能用的那一边只说明，不切过去", () => {
  const source = read("ImgenaiModelSource.tsx");
  assert.match(source, /if \(cn\?\.enabled !== true\) return null;/);
  assert.match(source, /if \(next === "plan" \? planReady : cn\.ready\) void onChoose\(next\);\s*else setAsk\(next\);/);
});

test("国产模型的价格和型号都用网站返回的值", () => {
  const source = read("ImgenaiModelSource.tsx");
  assert.doesNotMatch(source, /¥\d|deepseek|glm|kimi|qwen|minimax/i);
});

test("选了国产模型时不显示 Claude 的额度和渠道", () => {
  const page = read("ImgenaiClaude.tsx");
  assert.match(page, /\{available && !usingCn \? \(\s*<>[\s\S]*?今日 Claude 额度[\s\S]*?channels\.length > 1/);
  assert.match(page, /\{available \? \(\s*<>\s*<div className="imgenai-agy-row">\s*<div className="imgenai-agy-row-main">\s*<div className="imgenai-agy-row-label">\{L\("一直使用 imgenai 线路"/);
});

test("从别的页面点充值，账户页打开后直接弹出充值窗口，只弹一次", () => {
  assert.equal(takeRequestedCnTopup(), false);
  requestCnTopup();
  assert.equal(takeRequestedCnTopup(), true);
  assert.equal(takeRequestedCnTopup(), false);
  assert.match(read("ImgenaiAccountScreen.tsx"), /if \(takeRequestedCnTopup\(\) && \["unused", "ready"\]/);
});
