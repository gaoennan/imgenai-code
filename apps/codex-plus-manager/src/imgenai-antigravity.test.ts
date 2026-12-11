import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const read = (relative: string) => fs.readFileSync(path.join(import.meta.dirname, relative), "utf8");

test("侧栏紧挨本地服务放置 Antigravity 接入入口并挂载专属页面", () => {
  const sidebar = read("AppSidebar.tsx");
  const app = read("App.tsx");
  assert.match(
    sidebar,
    /key: "localService"[\s\S]*?\n\s*\{ key: "antigravity", route: "antigravity", label: .*?"Antigravity 接入", icon: Plug, match: \["antigravity"\] \},/,
  );
  assert.match(app, /\{route === "antigravity" \? \(\s*<ImgenaiAntigravityPage/);
});

test("Antigravity 接入页调用内置账户后台的探测与启动方法且不泄露明文密钥", () => {
  const page = read("ImgenaiAntigravity.tsx");
  assert.match(page, /extension_manager_backend_call/);
  assert.match(page, /"antigravityStatus"/);
  assert.match(page, /"launchAntigravity"/);
  assert.match(page, /handleLaunch\("vscode"\)/);
  assert.match(page, /vscodeExtensionInstalled/);
  assert.doesNotMatch(page, /AGY_LLM_GATEWAY_API_KEY/);
});
