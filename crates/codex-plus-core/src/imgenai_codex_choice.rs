//! imgenai 分发版：重写 Codex 配置时，保留用户在 Codex 里自己选的型号和思考档位。
//!
//! Codex 把选中的型号和档位记在 `config.toml` 的 `model`、`model_reasoning_effort`。客户端每次启动、
//! 供应商有变化时都会按网关重新生成这份配置：`model` 写成默认型号（「一键接入」固定的那个，没固定就是
//! 池里第一个），档位整个丢掉。用户感觉到的就是「重开客户端，新对话的型号自己变了」。
//!
//! 规则：谁后选的听谁的。
//! - 自动重写（启动、供应商变化、换端口、更新后接回）：Codex 里现在选的型号还能用就留着，用不了才换成默认型号；
//! - 用户在客户端里保存接入设置：固定了默认型号的按固定的写，没固定的同上；
//! - 型号没变时档位一起留着；型号换了就不带，由新型号自己的默认档决定；
//! - 只认 Codex 正连着网关时的选择：刚接入时配置里是别家的型号，不拿来用。
//!
//! 安装更新前（以及打开了「退出时恢复直连」时）会先把 Codex 还原成接入前的配置，选择随之离开
//! `config.toml`：还原前记在 `gateway.json` 的恢复现场里，下次接回时写回去。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use toml_edit::{DocumentMut, Item};

use crate::gateway::route;
use crate::gateway::store::{AgentBinding, GatewaySettings};
use crate::settings::RelayProfile;

const MODEL_KEY: &str = "model";
const EFFORT_KEY: &str = "model_reasoning_effort";

/// 用户在 Codex 里选的型号与思考档位。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexChoice {
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// 从 Codex 的 `config.toml` 读出当前选择；没写型号时为 None。
pub fn from_config(text: &str) -> Option<CodexChoice> {
    let doc = text.parse::<DocumentMut>().ok()?;
    let root = |key: &str| {
        doc.get(key)
            .and_then(Item::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    Some(CodexChoice { model: root(MODEL_KEY)?, effort: root(EFFORT_KEY) })
}

/// 把 `choice` 写进网关生成的托管供应商。`by_user` 见 [`crate::gateway::apply`] 的写入入口；
/// `keep_effort` 为假时不写档位（通用配置里另有设置）。
pub fn apply(
    profile: &mut RelayProfile,
    choice: &CodexChoice,
    gateway: &GatewaySettings,
    binding: &AgentBinding,
    by_user: bool,
    keep_effort: bool,
) -> anyhow::Result<()> {
    let default_model = route::binding_default_model(gateway, binding);
    // 用列表里的写法，与模型目录一致；一字不差的优先，再认另一种写法。
    let listed: Vec<String> = if by_user && !binding.model.trim().is_empty() {
        vec![default_model]
    } else {
        std::iter::once(default_model)
            .chain(route::codex_binding_models(gateway, binding))
            .filter(|model| route::codex_model_available(gateway, binding, model))
            .collect()
    };
    let Some(model) = listed
        .iter()
        .find(|model| model.eq_ignore_ascii_case(&choice.model))
        .or_else(|| listed.iter().find(|model| same_model(gateway, &choice.model, model)))
    else {
        return Ok(());
    };
    crate::relay_config::set_relay_profile_model(profile, model)?;
    if keep_effort
        && let Some(effort) = &choice.effort
        && effort_supported(&profile.model_metadata, model, effort)
    {
        let mut doc = profile.config_contents.parse::<DocumentMut>()?;
        doc[EFFORT_KEY] = toml_edit::value(effort.as_str());
        profile.config_contents = doc.to_string();
    }
    Ok(())
}

/// 同一个型号的两种写法算同一个：固定默认型号后，列表里它从裸名变成 `<供应商 id>/<型号>`，取消固定又变回来。
fn same_model(gateway: &GatewaySettings, left: &str, right: &str) -> bool {
    left.eq_ignore_ascii_case(right)
        || match (split_provider(gateway, left), split_provider(gateway, right)) {
            (Some(bare), None) => bare.eq_ignore_ascii_case(right),
            (None, Some(bare)) => bare.eq_ignore_ascii_case(left),
            _ => false,
        }
}

/// `<供应商 id>/<型号>` 里的型号；前缀不是已有供应商时为 None。
fn split_provider<'a>(gateway: &GatewaySettings, model: &'a str) -> Option<&'a str> {
    let (id, rest) = model.split_once('/')?;
    gateway.provider(id).map(|_| rest)
}

/// 模型资料里写明了档位、又没有这一档时不留；没写明的（用 Codex 自带资料）当作支持。
fn effort_supported(metadata: &str, model: &str, effort: &str) -> bool {
    let Ok(metadata) = serde_json::from_str::<Value>(metadata) else {
        return true;
    };
    let levels = metadata
        .as_object()
        .and_then(|models| models.iter().find(|(name, _)| name.eq_ignore_ascii_case(model)))
        .and_then(|(_, fields)| fields.get("supported_reasoning_levels"))
        .and_then(Value::as_array);
    levels.is_none_or(|levels| {
        levels.iter().any(|level| level.as_str().or_else(|| level.get("effort").and_then(Value::as_str)) == Some(effort))
    })
}
