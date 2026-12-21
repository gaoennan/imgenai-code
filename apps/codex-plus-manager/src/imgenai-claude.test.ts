import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const read = (relative: string) => fs.readFileSync(path.join(import.meta.dirname, relative), "utf8");

test("账号开通了 Claude 时侧栏才出现 Claude Code 入口，并挂载专属页面", () => {
  const sidebar = read("AppSidebar.tsx");
  const app = read("App.tsx");
  assert.match(sidebar, /\{claudeEntry \? \(\s*<div className="cx-side-agent" data-agent-row="claudeConnect">/);
  assert.match(app, /claudeEntry=\{claudeEntry\}/);
  assert.match(app, /\{route === "claudeConnect" \? \(\s*<ImgenaiClaudePage/);
  assert.match(read("ImgenaiClaude.tsx"), /if \(!status\?\.available\) return null;/);
});

test("Claude Code 页面只调用内置账户后台的方法，不接触明文密钥", () => {
  const page = read("ImgenaiClaude.tsx");
  for (const method of ["claudeStatus", "launchClaude", "installClaude", "claudeKeepLine"]) {
    assert.match(page, new RegExp(`"${method}"`));
  }
  assert.doesNotMatch(page, /ANTHROPIC_AUTH_TOKEN|apiKey/);
});
