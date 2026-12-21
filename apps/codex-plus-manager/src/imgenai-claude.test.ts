import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const read = (relative: string) => fs.readFileSync(path.join(import.meta.dirname, relative), "utf8");

test("网站对账号开放了 Claude 时侧栏才出现 Claude Code 入口，并挂载专属页面", () => {
  const sidebar = read("AppSidebar.tsx");
  const app = read("App.tsx");
  assert.match(sidebar, /\{claudeEntry \? \(\s*<div className="cx-side-agent" data-agent-row="claudeConnect">/);
  assert.match(app, /claudeEntry=\{claudeEntry\}/);
  assert.match(app, /\{route === "claudeConnect" \? \(\s*<ImgenaiClaudePage/);
  assert.match(read("ImgenaiClaude.tsx"), /if \(!status\?\.visible\) return null;/);
});

test("Claude Code 页面只调用内置账户后台的方法，不接触明文密钥", () => {
  const page = read("ImgenaiClaude.tsx");
  for (const method of ["claudeStatus", "launchClaude", "installClaude", "claudeKeepLine", "claudeChannel", "openClaudeDesktop", "restoreClaudeDesktop"]) {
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
  assert.match(page, /setAskRestart\(result\?\.code === "DESKTOP_RUNNING"\);/);
  assert.equal(page.match(/restart: true/g)?.length, 1);
  assert.match(page, /\{askRestart \? \(\s*<div className="imgenai-agy-actions">\s*<button[\s\S]{0,260}restart: true/);
});
