/** imgenai 账户页「生图」卡：型号怎么显示、选了之后存什么。 */

export const IMGENAI_IMAGE_PROVIDER = "imgenai-image";
/** 没选过时用的型号，和 Codex 自己请求的一致。 */
export const DEFAULT_IMAGE_MODEL = "gpt-image-2";
/** 选中的型号同时用于这几个 Agent。 */
export const IMAGE_AGENTS = ["codex", "claude", "grok"] as const;

export type ImgenaiImageModel = {
  id: string;
  /** 每张扣多少积分。 */
  credits: number;
  /** 能选的清晰度；空的是只有一档。 */
  sizes: string[];
};

/** `gpt-image-2.5-flare` → `GPT Image 2.5 Flare`。 */
export function imageModelName(id: string): string {
  return id
    .split("-")
    .map((part) => (/^(gpt|vip|cl|\d+k)$/i.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ");
}

export function formatCredits(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value).toLocaleString("en-US") : "—";
}

/**
 * 现在用哪个型号：存的是 `<供应商>/<型号>`。没选过时由本地服务挑，`auto` 是它挑中的那一家（登录了 ChatGPT 的先用 ChatGPT）。
 * 用的是别家的返回 null。
 */
export function chosenImageModel(stored: string | undefined, auto?: { providerId: string }): string | null {
  const value = (stored ?? "").trim();
  if (!value || value.toLowerCase() === "off") {
    return auto && auto.providerId !== IMGENAI_IMAGE_PROVIDER ? null : DEFAULT_IMAGE_MODEL;
  }
  return value.startsWith(`${IMGENAI_IMAGE_PROVIDER}/`) ? value.slice(IMGENAI_IMAGE_PROVIDER.length + 1) : null;
}

/** 这个型号实际会用的清晰度：选过、而且它支持就用，否则用它的第一档；只有一档时返回空。 */
export function imageSizeFor(model: ImgenaiImageModel | undefined, chosen: string | undefined): string {
  const sizes = model?.sizes ?? [];
  const wanted = (chosen ?? "").trim().toUpperCase();
  return sizes.includes(wanted) ? wanted : sizes[0] ?? "";
}

/** 剩下的积分还能画几张。 */
export function imagesLeft(credits: number | null, model: ImgenaiImageModel | undefined): number | null {
  return credits === null || !model || model.credits <= 0 ? null : Math.max(0, Math.floor(credits / model.credits));
}
