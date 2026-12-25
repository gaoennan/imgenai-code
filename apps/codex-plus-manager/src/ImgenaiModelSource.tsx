/**
 * imgenai：Claude Code 和 Antigravity 页面共用的「使用的模型」：自己的套餐，或按量付费的国产模型。
 *
 * 只有用户点了才换，套餐到期、余额变化都不自动切。还不能用的那一边点了不会切过去，先说明缺什么、去哪里办。
 */
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { getLanguage } from "./i18n";
import { AppSelect } from "./AppSelect";
import { requestCnTopup } from "./imgenai-account-model";

const L = (zh: string, en: string) => (getLanguage() === "en" ? en : zh);

export type ModelSource = "plan" | "cn";

export type CnWalletStatus = {
  /** 网站对这个账号开放了国产模型；没开放时整块不显示。 */
  enabled?: boolean;
  ready?: boolean;
  frozen?: boolean;
  eligible?: boolean;
  balanceRmb?: number;
  /** 选中的型号。 */
  model?: string;
  models?: { id: string; name: string }[];
  /** Claude 桌面版也能用。 */
  desktop?: boolean;
};

export const yuanText = (value: number | undefined) => `¥${(Number(value) || 0).toFixed(2)}`;

export function ImgenaiModelSource({ label, compact = false, planName, planReady, planOffer, source, cn, busy, modelHint, onChoose, onOpenAccount, onOpenPlan }: {
  /** 不写就是「使用的模型」。 */
  label?: string;
  /** 只要切换这一行：余额写在说明里，不列默认模型。 */
  compact?: boolean;
  /** 套餐那一边的名字：Claude 或 Gemini。 */
  planName: string;
  planReady: boolean;
  /** 套餐没开通时点它，显示的说明。 */
  planOffer: string;
  source: ModelSource;
  cn: CnWalletStatus | undefined;
  busy: boolean;
  /** 「默认模型」下面的说明；只有一行时接在余额后面。 */
  modelHint: string;
  /** 换来源或换型号；返回是否成功。 */
  onChoose: (source: ModelSource, model?: string) => Promise<boolean>;
  onOpenAccount: () => void;
  /** 打开账户页并选中能开通这一边的套餐。 */
  onOpenPlan: () => void;
}) {
  const [ask, setAsk] = useState<ModelSource | null>(null);
  // 切换要等网站回话：先把点的那边亮起来，没换成再退回去。
  const [pending, setPending] = useState<ModelSource | null>(null);
  if (cn?.enabled !== true) return null;

  const title = label ?? L("使用的模型", "Models");
  const cnName = L("国产模型", "Domestic models");
  const needPlan = cn.frozen || !cn.eligible;
  const pick = (next: ModelSource) => {
    if (next === source) return;
    if (next === "plan" ? planReady : cn.ready) {
      setPending(next);
      void onChoose(next).finally(() => setPending(null));
    } else setAsk(next);
  };
  const topUp = () => {
    requestCnTopup();
    onOpenAccount();
  };

  const detail = ask === "plan"
    ? planOffer
    : ask === "cn"
      ? cn.frozen
        ? L("套餐到期了，余额先冻结，续费后就能接着用。", "Your plan has expired. The balance is frozen until you renew.")
        : !cn.eligible
          ? L("国产模型按量付费，需要先开通任意一档套餐。", "Pay-as-you-go models need an active plan.")
          : L("国产模型按量付费，用多少扣多少，先充值才能用。", "Domestic models are pay-as-you-go. Top up first.")
      : source === "cn"
        ? compact
          ? cn.frozen
            ? L("套餐到期，余额先冻结，续费后恢复。", "Frozen until you renew your plan.")
            : L(`按量付费，余额 ${yuanText(cn.balanceRmb)}。${modelHint}`, `Pay as you go, balance ${yuanText(cn.balanceRmb)}. ${modelHint}`)
          : L("按量付费，用多少扣多少，不占套餐的每日额度。", "Pay as you go. It does not use your daily plan quota.")
        : L(`用套餐里的 ${planName} 额度，也可以换成按量付费的国产模型。`, `Uses your ${planName} quota. You can switch to pay-as-you-go models.`);

  return (
    <>
      <div className="imgenai-agy-row">
        <div className="imgenai-agy-row-main">
          <div className="imgenai-agy-row-label">{title}</div>
          <div className="imgenai-agy-row-detail">{detail}</div>
        </div>
        {ask ? (
          <div className="imgenai-agy-actions">
            <button
              className="imgenai-agy-btn is-primary"
              onClick={() => (ask === "plan" ? onOpenPlan() : needPlan ? onOpenAccount() : topUp())}
              type="button"
            >
              {ask === "cn" && !needPlan ? L("去充值", "Top up") : cn.frozen && ask === "cn" ? L("去续费", "Renew") : L("去开通", "Subscribe")}
            </button>
            <button className="imgenai-agy-btn" onClick={() => setAsk(null)} type="button">
              {L("取消", "Cancel")}
            </button>
          </div>
        ) : (
          <div aria-label={title} className="imgenai-claude-channels" role="group">
            {(["plan", "cn"] as const).map((key) => (
              <button aria-busy={key === pending} aria-pressed={key === (pending ?? source)} disabled={busy} key={key} onClick={() => pick(key)} type="button">
                {key === pending ? <Loader2 className="spin" size={13} /> : null}
                {key === "plan" ? planName : cnName}
              </button>
            ))}
          </div>
        )}
      </div>

      {source === "cn" && !compact ? (
        <>
          <div className="imgenai-agy-row">
            <div className="imgenai-agy-row-main">
              <div className="imgenai-agy-row-label">{L("国产模型余额", "Balance")}</div>
              <div className="imgenai-agy-row-detail">
                {cn.frozen
                  ? L("套餐到期，余额先冻结，续费后恢复。", "Frozen until you renew your plan.")
                  : (Number(cn.balanceRmb) || 0) > 0
                    ? L("余额不过期，价格表在「imgenai 账户」页。", "Never expires. Prices are on the account page.")
                    : L("余额用完了，充值后接着用。", "Used up. Top up to continue.")}
              </div>
            </div>
            <div className="imgenai-agy-actions">
              <div className="imgenai-claude-quota">{yuanText(cn.balanceRmb)}</div>
              <button className="imgenai-agy-btn" onClick={needPlan ? onOpenAccount : topUp} type="button">
                {needPlan ? L("去续费", "Renew") : L("充值", "Top up")}
              </button>
            </div>
          </div>
          {cn.ready ? (
            <div className="imgenai-agy-row">
              <div className="imgenai-agy-row-main">
                <div className="imgenai-agy-row-label">{L("默认模型", "Default model")}</div>
                <div className="imgenai-agy-row-detail">{modelHint}</div>
              </div>
              {busy ? <Loader2 className="spin" size={14} /> : null}
              <AppSelect
                ariaLabel={L("默认模型", "Default model")}
                className="imgenai-agy-select"
                disabled={busy}
                menuWidth={220}
                onChange={(model) => {
                  if (model && model !== cn.model) void onChoose("cn", model);
                }}
                options={(cn.models ?? []).map((model) => ({ value: model.id, label: model.name }))}
                size="sm"
                value={cn.model ?? ""}
              />
            </div>
          ) : null}
        </>
      ) : null}
    </>
  );
}
