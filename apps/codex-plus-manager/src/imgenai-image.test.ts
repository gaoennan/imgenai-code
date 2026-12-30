import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isForeignKey } from "./imgenai-account-model.ts";
import { chosenImageModel, formatCredits, imageModelName, imageSizeFor, imagesLeft } from "./imgenai-image-model.ts";

const read = (file: string) => fs.readFileSync(path.join(import.meta.dirname, file), "utf8");
const nano = { id: "nano-banana-pro", credits: 1800, sizes: ["1K", "2K", "4K"] };
const gpt = { id: "gpt-image-2", credits: 600, sizes: [] };

test("生图卡：没选过就是 Codex 自己请求的型号，用着别家的不冒充", () => {
  assert.equal(chosenImageModel(undefined), "gpt-image-2");
  assert.equal(chosenImageModel("", { providerId: "imgenai-image" }), "gpt-image-2");
  assert.equal(chosenImageModel("", { providerId: "chatgpt" }), null);
  assert.equal(chosenImageModel("imgenai-image/nano-banana-pro", { providerId: "chatgpt" }), "nano-banana-pro");
  assert.equal(chosenImageModel("qwen/qwen-image"), null);
});

test("生图卡：型号名、清晰度和还能画几张", () => {
  assert.equal(imageModelName("gpt-image-2.5-flare"), "GPT Image 2.5 Flare");
  assert.equal(imageModelName("nano-banana-pro-4k-vip"), "Nano Banana Pro 4K VIP");
  assert.equal(imageSizeFor(nano, "2k"), "2K");
  assert.equal(imageSizeFor(nano, "1024x1024"), "1K", "设的是别的写法时用第一档");
  assert.equal(imageSizeFor(gpt, "4K"), "");
  assert.equal(imageSizeFor(undefined, "4K"), "");
  assert.equal(imagesLeft(3700, nano), 2);
  assert.equal(imagesLeft(null, nano), null);
  assert.equal(imagesLeft(3700, undefined), null);
  assert.equal(formatCredits(123456), "123,456");
  assert.equal(formatCredits(null), "—");
});

test("生图密钥只动自己的三项配置，退出登录时一起清掉", () => {
  assert.doesNotMatch(read("useImgenaiImage.ts"), /\b(apiKey|cnApiKey)\s*:/);
  assert.match(read("ImgenaiAccountScreen.tsx"), /await onClearCnKey\(\);\s*await image\.clear\(\);/);
});

test("本机的中转密钥不是这个账号的才换", () => {
  const sub = { active: true, tier: "pro" as const };
  const mine = [{ id: 1, current: false }, { id: 2, current: true }];
  const others = [{ id: 1, current: false }];
  assert.equal(isForeignKey(sub, "sk-a", mine), false, "用户自己挑的另一把也是这个账号的");
  assert.equal(isForeignKey(sub, "sk-a", others), true);
  assert.equal(isForeignKey(sub, "sk-a", []), true);
  assert.equal(isForeignKey(sub, "", others), false, "没有密钥走首次同步");
  assert.equal(isForeignKey({ active: false }, "sk-a", others), false, "没有套餐时不动");
});
