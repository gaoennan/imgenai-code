import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const read = (relative: string) => fs.readFileSync(path.join(import.meta.dirname, relative), "utf8");

test("侧栏的 Claude Code 入口和 Antigravity 一样一直显示、带快捷启动键，并挂载专属页面", () => {
  const sidebar = read("AppSidebar.tsx");
  const app = read("App.tsx");
  // 紧跟在 Antigravity 行后面，两行之间没有任何显示条件。
  assert.match(sidebar, /data-agent-row="antigravity"[\s\S]*?<\/button>\s*<\/div>\s*<div className="cx-side-agent has-run" data-agent-row="claudeConnect">/);
  assert.match(sidebar, /if \(claudeCodeRun\?\.canLaunch\) claudeCodeRun\.onStart\(\);\s*else onNavigate\("claudeConnect"\);/);
  assert.equal(app.match(/claudeCodeRun=\{claudeCodeRun\}/g)?.length, 2);
  assert.match(app, /\{route === "claudeConnect" \? \(\s*<ImgenaiClaudePage/);
});

test("账户页的 Claude Code 行不看有没有开通，没开通时 Claude 页引导到账户页并选中套餐", () => {
  const screen = read("ImgenaiAccountScreen.tsx");
  assert.match(screen, /<\/div>\s*<\/div>\s*<div className="imgenai-acct-row">\s*<div className="imgenai-acct-row-main">\s*<div className="imgenai-acct-row-title">\s*<i[^\n]*claudeCodeRun\.canLaunch/);
  assert.match(screen, /onNavigate\("claudeConnect"\)/);
  assert.match(read("ImgenaiClaude.tsx"), /requestPlan\(\(plan\.bundled && plan\.planKey\) \|\| "claude"\);\s*onOpenAccount\(\);/);
});

test("Claude Code 页面只调用内置账户后台的方法，不接触明文密钥", () => {
  const page = read("ImgenaiClaude.tsx");
  for (const method of ["claudeStatus", "launchClaude", "installClaude", "claudeKeepLine", "claudeChannel", "openClaudeDesktop", "claudeDesktopSource", "restoreClaudeDesktop"]) {
    assert.match(page, new RegExp(`"${method}"`));
  }
  assert.doesNotMatch(page, /ANTHROPIC_AUTH_TOKEN|apiKey/);
});

test("价格、额度和渠道倍数都用网站返回的值，扣得更快的渠道先确认再切", () => {
  const page = read("ImgenaiClaude.tsx");
  assert.doesNotMatch(page, /¥\d|\$\d{2}\b|\d+\s*倍/);
  assert.match(page, /if \(item\.ratio > 1\) setAskChannel\(item\);\s*else void switchChannel\(item\);/);
});

test("没开通 Claude 也能看到桌面版下载，按系统给对应的安装包", () => {
  const page = read("ImgenaiClaude.tsx");
  assert.match(page, /"https:\/\/api\.imgenai\.net\/download\/imgenai-code\/claude\/Claude-"/);
  for (const file of ["win-x64-offline.msix", "win-arm64-offline.msix", "mac-arm64-offline.dmg", "mac-intel-offline.dmg"]) {
    assert.ok(page.includes(`file: "${file}"`), file);
  }
  assert.match(
    page,
    /\) : null\}\s*<div className="imgenai-agy-row">\s*<div className="imgenai-agy-row-main">\s*<div className="imgenai-agy-title-row">\s*<div className="imgenai-agy-row-label">\{L\("Claude 桌面版"/,
  );
});

test("桌面版正开着时先问一句，用户点了才重启它", () => {
  const page = read("ImgenaiClaude.tsx");
  assert.match(page, /setAskRestart\(code === "DESKTOP_RUNNING" \? \{ source \} : null\);/);
  assert.match(page, /if \(askToRestart\(result\?\.code\)\) return;/);
  assert.equal(page.match(/restart: true/g)?.length, 1);
  assert.match(page, /\{askRestart \? \(\s*<div className="imgenai-agy-actions">\s*<button[\s\S]{0,360}restart: true/);
});
