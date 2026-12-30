/**
 * imgenai 账户页的「生图」卡：剩多少积分、用哪个型号、每张扣多少，以及开关。
 * 密钥的取用由 {@link useImgenaiImage} 按账户状态自动做；型号和清晰度存在本地服务的生图设置里，下一次画图就生效。
 */
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Loader2 } from "lucide-react";
import { getLanguage } from "./i18n";
import { AppSelect } from "./AppSelect";
import { Switch } from "./gateway-ui";
import type { ImageMcpStatus } from "./image-mcp-model";
import type { ImgenaiImage } from "./useImgenaiImage";
import {
  IMAGE_AGENTS,
  IMGENAI_IMAGE_PROVIDER,
  chosenImageModel,
  formatCredits,
  imageModelName,
  imageSizeFor,
  imagesLeft,
} from "./imgenai-image-model";

const L = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);
const OTHER = "other";

export function ImgenaiImageCard({ image, onOpenSite, onError }: {
  image: ImgenaiImage;
  onOpenSite: (hash: string) => void;
  onError: (message: string) => void;
}) {
  const [settings, setSettings] = useState<ImageMcpStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const { on, ready, credits, models, error } = image;

  useEffect(() => {
    let active = true;
    void invoke<ImageMcpStatus>("image_mcp_request", { action: "status" })
      .then((next) => { if (active) setSettings(next); })
      .catch(() => {});
    return () => { active = false; };
  }, [ready]);

  const stored = settings?.agentModels?.codex;
  const auto = settings?.imageOptions?.find((item) => `${item.providerName} / ${item.model}` === settings.autoChoice);
  const chosen = chosenImageModel(stored, auto);
  const model = models.find((item) => item.id === chosen);
  const size = imageSizeFor(model, settings?.config?.defaultSize);
  const left = imagesLeft(credits, model);

  const run = useCallback(async (job: () => Promise<void>) => {
    setBusy(true);
    try {
      await job();
    } catch (cause) {
      onError(String((cause as Error)?.message || cause));
    } finally {
      setBusy(false);
    }
  }, [onError]);

  const apply = (nextModel: string, nextSize: string) => run(async () => {
    const config = settings?.config ?? { defaultSize: "", defaultAspectRatio: "", extraParams: [], outputDir: "" };
    setSettings(await invoke<ImageMcpStatus>("image_mcp_request", {
      action: "save",
      agentModels: Object.fromEntries(IMAGE_AGENTS.map((agent) => [agent, `${IMGENAI_IMAGE_PROVIDER}/${nextModel}`])),
      // 只有一档清晰度的型号不改这一项。
      ...(nextSize ? { config: { ...config, defaultSize: nextSize } } : {}),
    }));
  });

  const note = !on
    ? L("已关闭，几个 Agent 里都不再出现生图工具", "Off — no image tool in any agent")
    : error
      ? error
      : !ready
        ? L("正在准备…", "Preparing…")
        : L("在 Codex、Claude Code、Antigravity 里直接说要画什么；Codex 画图时保持 imgenai Code 打开", "Just ask in Codex, Claude Code or Antigravity. Keep imgenai Code open for Codex");

  return (
    <section className="imgenai-acct-section">
      <div className="imgenai-acct-section-head">
        <span>{L("生图", "Images")}</span>
        <span>{L("按张扣积分，不占用套餐额度", "Paid with credits, separate from your plan quota")}</span>
      </div>
      <div className="imgenai-acct-card">
        <div className="imgenai-acct-block">
          <div className="imgenai-acct-quota-top">
            <div className="imgenai-acct-quota-stat">
              <span className={`imgenai-acct-pill ${on ? "is-image" : "is-muted"}`}>{L("积分", "Credits")}</span>
              <span className={`imgenai-acct-quota-amount imgenai-acct-tabular ${on ? "" : "is-dim"}`.trim()}>{formatCredits(credits)}</span>
            </div>
            <div className="imgenai-acct-row-actions">
              <button className="imgenai-acct-btn is-sm is-image-outline" onClick={() => onOpenSite("recharge")} type="button">
                {L("充值积分", "Buy credits")}
              </button>
              <Switch label={L("生图", "Images")} on={on} onToggle={() => void run(() => image.setOn(!on))} pending={busy} />
            </div>
          </div>
          <div className="imgenai-acct-quota-meta imgenai-acct-tabular" style={{ marginTop: 9 }}>
            <span>{on && left !== null ? L(`大约还能画 ${formatCredits(left)} 张`, `About ${formatCredits(left)} images left`) : ""}</span>
            <span>
              {note}
              {on && error ? (
                <button className="imgenai-acct-link" onClick={() => void run(image.refresh)} style={{ marginLeft: 6 }} type="button">{L("重试", "Retry")}</button>
              ) : null}
            </span>
          </div>
        </div>
        {on && ready && models.length ? (
          <div className="imgenai-acct-row imgenai-acct-divider-top">
            <div className="imgenai-acct-row-main">
              <div className="imgenai-acct-row-title">{L("型号", "Model")}</div>
              <div className="imgenai-acct-row-desc">
                {model
                  ? model.sizes.length > 1
                    ? L(`每张 ${formatCredits(model.credits)} 积分，各档清晰度同价`, `${formatCredits(model.credits)} credits per image at any size`)
                    : L(`每张 ${formatCredits(model.credits)} 积分`, `${formatCredits(model.credits)} credits per image`)
                  : L("现在用的是别家的生图模型，选一个就换成 imgenai 的", "Another provider is used now. Pick one to switch to imgenai")}
              </div>
            </div>
            <div className="imgenai-acct-row-actions">
              {busy ? <Loader2 className="animate-spin" size={13} /> : null}
              {model && model.sizes.length > 1 ? (
                <AppSelect
                  ariaLabel={L("清晰度", "Resolution")}
                  className="imgenai-acct-select-size"
                  disabled={busy}
                  menuWidth={96}
                  onChange={(next) => { if (next !== size) void apply(model.id, next); }}
                  options={model.sizes.map((item) => ({ value: item, label: item }))}
                  size="sm"
                  value={size}
                />
              ) : null}
              <AppSelect
                ariaLabel={L("生图型号", "Image model")}
                className="imgenai-acct-select-model"
                disabled={busy}
                menuWidth={240}
                onChange={(next) => {
                  if (next !== OTHER && next !== chosen) void apply(next, imageSizeFor(models.find((item) => item.id === next), settings?.config?.defaultSize));
                }}
                options={[
                  ...(model ? [] : [{ value: OTHER, label: stored || settings?.autoChoice || L("请选择", "Choose"), disabled: true }]),
                  ...models.map((item) => ({ value: item.id, label: imageModelName(item.id), hint: L(`${formatCredits(item.credits)} 积分/张`, `${formatCredits(item.credits)} credits`) })),
                ]}
                size="sm"
                value={model ? model.id : OTHER}
              />
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
