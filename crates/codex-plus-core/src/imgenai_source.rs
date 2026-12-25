//! imgenai 分发版：Claude Code、Claude 桌面版、Antigravity 页面上「使用的模型」的选择——自己那档套餐，或按量付费的国产模型。
//!
//! 只有用户在页面上选过才会改成国产模型：套餐到期、余额变化都不自动切，免得不知不觉花余额里的钱。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::imgenai_claude_desktop::DesktopModel;

const STATE_FILE: &str = "model-source.json";
/// 没选过型号时用的默认型号，以及 Claude Code 后台小任务用的型号；网站不卖了就换成列表里的第一个 / 正在用的那个。
const DEFAULT_MODEL: &str = "deepseek-v4-pro";
const SMALL_MODEL: &str = "deepseek-v4.1-flash";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// 自己开通的套餐：Claude 页是 Claude，Antigravity 页是 Gemini。
    Plan,
    /// 国产模型。
    Cn,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Choice {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
    /// 选过的国产模型型号。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

impl Choice {
    /// 页面上显示哪一边：选过的以选的为准；没选过时有套餐用套餐，没有套餐、但国产模型能用就先停在国产模型。
    pub fn shown(&self, plan_available: bool, cn: &CnWallet) -> Source {
        match self.source {
            Some(Source::Cn) if !cn.enabled => Source::Plan,
            Some(source) => source,
            None if !plan_available && cn.ready => Source::Cn,
            None => Source::Plan,
        }
    }

    /// 刷新账号状态时，已经写好的线路该用哪一边：没选过的一直是套餐。
    pub fn line(&self) -> Source {
        self.source.unwrap_or(Source::Plan)
    }
}

/// 每个页面各记各的选择。`data_dir` 是账户拓展的数据目录。
pub struct SourceStore {
    path: PathBuf,
}

impl SourceStore {
    pub fn new(data_dir: &Path) -> Self {
        Self { path: data_dir.join(STATE_FILE) }
    }

    pub fn get(&self, agent: &str) -> Choice {
        self.load().get(agent).and_then(|value| serde_json::from_value(value.clone()).ok()).unwrap_or_default()
    }

    pub fn set(&self, agent: &str, choice: &Choice) -> anyhow::Result<()> {
        let mut all = self.load();
        let value = serde_json::to_value(choice)?;
        if all.get(agent) == Some(&value) {
            return Ok(());
        }
        all.insert(agent.to_string(), value);
        crate::settings::atomic_write(&self.path, &serde_json::to_vec_pretty(&all)?)
    }

    fn load(&self) -> Map<String, Value> {
        std::fs::read(&self.path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }
}

/// 网站返回的国产模型余额与在售型号。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CnWallet {
    /// 网站对这个账号开放了国产模型。
    pub enabled: bool,
    /// 现在就能用：有在期套餐、没冻结，并且充过值。
    pub ready: bool,
    pub frozen: bool,
    pub eligible: bool,
    pub balance: f64,
    /// 型号 ID 和显示名称。
    pub models: Vec<(String, String)>,
    /// Claude 桌面版的型号列表，代号由网站给；网站没给就是桌面版还不能用国产模型。
    pub desktop: Vec<DesktopModel>,
}

impl CnWallet {
    pub fn from_subscription(sub: &Value) -> Self {
        let flag = |name: &str| sub.get(name).and_then(Value::as_bool) == Some(true);
        let number = |name: &str| sub.get(name).and_then(Value::as_f64).unwrap_or_default();
        let balance = number("cn_balance_rmb");
        let (enabled, eligible) = (flag("cn_enabled"), flag("cn_eligible"));
        let frozen = flag("cn_frozen") || (!eligible && balance > 0.0);
        let text = |model: &Value, field: &str| {
            model.get(field).and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(str::to_string)
        };
        let (mut models, mut desktop) = (Vec::new(), Vec::new());
        for model in sub.get("cn_models").and_then(Value::as_array).into_iter().flatten() {
            let Some(id) = text(model, "id") else { continue };
            let label = text(model, "name").unwrap_or_else(|| id.clone());
            if let Some(name) = text(model, "desktop_id") {
                desktop.push(DesktopModel { name, label: label.clone(), tier: text(model, "desktop_tier") });
            }
            models.push((id, label));
        }
        Self {
            enabled,
            ready: enabled && eligible && !frozen && !models.is_empty() && (balance > 0.0 || number("cn_used_rmb") > 0.0),
            frozen: enabled && frozen,
            eligible,
            balance,
            models,
            desktop,
        }
    }

    pub fn sells(&self, model: &str) -> bool {
        self.models.iter().any(|(id, _)| id == model)
    }

    /// 选过的型号还在卖就用它，否则用默认的。
    pub fn main_model(&self, chosen: Option<&str>) -> String {
        [chosen.unwrap_or_default(), DEFAULT_MODEL]
            .into_iter()
            .find(|model| self.sells(model))
            .map(str::to_string)
            .or_else(|| self.models.first().map(|(id, _)| id.clone()))
            .unwrap_or_default()
    }

    /// 起标题、写摘要这类小任务用的型号。
    pub fn small_model(&self, main: &str) -> String {
        if self.sells(SMALL_MODEL) { SMALL_MODEL } else { main }.to_string()
    }

    /// 选中的排第一个（客户端拿第一个当默认），其余按网站的顺序。
    pub fn ordered(&self, main: &str) -> Vec<(String, String)> {
        let (first, rest): (Vec<_>, Vec<_>) = self.models.iter().cloned().partition(|(id, _)| id == main);
        first.into_iter().chain(rest).collect()
    }

    /// 交给页面显示的内容。
    pub fn page(&self, chosen: Option<&str>) -> Value {
        json!({
            "enabled": self.enabled,
            "ready": self.ready,
            "frozen": self.frozen,
            "eligible": self.eligible,
            "balanceRmb": self.balance,
            "desktop": !self.desktop.is_empty(),
            "model": self.main_model(chosen),
            "models": self.models.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect::<Vec<_>>(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sub(extra: Value) -> Value {
        let mut sub = json!({
            "cn_enabled": true, "cn_eligible": true, "cn_balance_rmb": 19.5, "cn_used_rmb": 0.5, "cn_frozen": false,
            "cn_models": [
                { "id": "glm-5.4", "name": "GLM-5.4" },
                { "id": "deepseek-v4-pro", "name": "DeepSeek V4 Pro" },
                { "id": "deepseek-v4.1-flash" },
            ],
        });
        for (key, value) in extra.as_object().unwrap() {
            sub[key] = value.clone();
        }
        sub
    }

    #[test]
    fn wallet_is_ready_only_with_a_live_plan_and_a_top_up() {
        let ready = |extra: Value| CnWallet::from_subscription(&sub(extra)).ready;
        assert!(ready(json!({})));
        // 用完了也还算能用：请求会得到「余额不够」的说明，充值后不用重新接入。
        assert!(ready(json!({ "cn_balance_rmb": 0 })));
        assert!(!ready(json!({ "cn_balance_rmb": 0, "cn_used_rmb": 0 })), "没充过值");
        assert!(!ready(json!({ "cn_eligible": false })), "套餐到期");
        assert!(!ready(json!({ "cn_frozen": true })));
        assert!(!ready(json!({ "cn_enabled": false })), "网站没开放");
        assert!(!ready(json!({ "cn_models": [] })));
        assert_eq!(CnWallet::from_subscription(&json!({})), CnWallet::default());
        assert!(CnWallet::from_subscription(&sub(json!({ "cn_eligible": false }))).frozen);
    }

    #[test]
    fn models_fall_back_when_the_site_stops_selling_one() {
        let wallet = CnWallet::from_subscription(&sub(json!({})));
        assert_eq!(wallet.main_model(Some("glm-5.4")), "glm-5.4");
        assert_eq!(wallet.main_model(Some("gone")), "deepseek-v4-pro");
        assert_eq!(wallet.main_model(None), "deepseek-v4-pro");
        assert_eq!(wallet.small_model("glm-5.4"), "deepseek-v4.1-flash");
        let ids: Vec<_> = wallet.ordered("deepseek-v4-pro").into_iter().map(|(id, _)| id).collect();
        assert_eq!(ids, ["deepseek-v4-pro", "glm-5.4", "deepseek-v4.1-flash"]);
        let only = CnWallet::from_subscription(&sub(json!({ "cn_models": [{ "id": "glm-5.4" }] })));
        assert_eq!((only.main_model(None), only.small_model("glm-5.4")), ("glm-5.4".into(), "glm-5.4".into()));
        assert_eq!(only.models[0].1, "glm-5.4", "没有名称就显示型号");
    }

    #[test]
    fn desktop_models_need_a_code_from_the_site() {
        let wallet = CnWallet::from_subscription(&sub(json!({ "cn_models": [
            { "id": "one", "name": "One", "desktop_id": "code-1", "desktop_tier": "opus" },
            { "id": "two", "name": "Two" },
            { "id": "three", "desktop_id": "code-3" },
        ] })));
        assert_eq!(wallet.models.len(), 3);
        assert_eq!(
            wallet.desktop,
            [
                DesktopModel { name: "code-1".into(), label: "One".into(), tier: Some("opus".into()) },
                DesktopModel { name: "code-3".into(), label: "three".into(), tier: None },
            ]
        );
        assert_eq!(wallet.page(None)["desktop"], true);
        assert_eq!(CnWallet::from_subscription(&sub(json!({}))).page(None)["desktop"], false);
    }

    #[test]
    fn nobody_is_moved_to_paid_models_without_choosing() {
        let wallet = CnWallet::from_subscription(&sub(json!({})));
        let fresh = Choice::default();
        assert_eq!(fresh.shown(true, &wallet), Source::Plan);
        // 只有国产模型的账号，页面直接停在国产模型；但已经写好的线路不跟着变。
        assert_eq!(fresh.shown(false, &wallet), Source::Cn);
        assert_eq!(fresh.line(), Source::Plan);
        let plan = Choice { source: Some(Source::Plan), model: None };
        assert_eq!(plan.shown(false, &wallet), Source::Plan, "选了套餐，到期后也停在套餐");
        let cn = Choice { source: Some(Source::Cn), model: Some("glm-5.4".into()) };
        assert_eq!(cn.shown(true, &wallet), Source::Cn);
        assert_eq!(cn.shown(true, &CnWallet::default()), Source::Plan, "网站没开放时看不到国产模型");
    }

    #[test]
    fn each_page_keeps_its_own_choice() {
        let temp = tempfile::tempdir().unwrap();
        let store = SourceStore::new(temp.path());
        assert_eq!(store.get("claude"), Choice::default());
        let cn = Choice { source: Some(Source::Cn), model: Some("glm-5.4".into()) };
        store.set("claude", &cn).unwrap();
        assert_eq!(SourceStore::new(temp.path()).get("claude"), cn);
        assert_eq!(store.get("antigravity"), Choice::default());
        std::fs::write(temp.path().join(STATE_FILE), "坏文件").unwrap();
        assert_eq!(store.get("claude"), Choice::default());
    }
}
