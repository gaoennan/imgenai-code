//! imgenai 分发版：「国产模型」按人民币余额计费，和 GPT、Gemini、Claude 的每日额度分开。
//!
//! 供应商由内置账户拓展声明（`assets/extensions/imgenai-account/codexpp.json` 里的 `imgenai-cn`），充过值的账号
//! 拿到专用密钥后写进供应商池。这里管两件事：
//! - 余额不够、密钥停用时，把服务器的报错换成说得清怎么办的中文，并且不把密钥停用或冷却——充值或续费之后，
//!   下一次请求就要能用；
//! - 按型号和请求挑协议，见 [`pick_protocol`]。

use serde_json::{json, Value};

use crate::gateway::extension_pool::pool_source;
use crate::gateway::key_pool::FailureClass;
use crate::gateway::store::GatewayStore;
use crate::protocol_proxy;
use crate::settings::{RelayProfile, RelayProtocol};

/// 换成中文说明的错误带的代号。
const NOTICE_CODE: &str = "imgenai_cn_unavailable";
/// 内置账户拓展里国产模型供应商的 id。
pub const PROVIDER_ID: &str = "imgenai-cn";

const NO_BALANCE: &str = "国产模型余额不够了，请打开 imgenai Code，在「imgenai 账户」页充值后再试。";
const KEY_OFF: &str = "国产模型暂时不能用。订阅到期后余额会冻结，续费就恢复，请打开 imgenai Code，在「imgenai 账户」页查看。";

/// 这家是不是账户拓展写进供应商池的国产模型。只在请求失败后调用，不影响正常请求的速度。
fn is_cn(relay: &RelayProfile) -> bool {
    let source = pool_source(crate::bundled_extensions::IMGENAI_ACCOUNT_DIR, PROVIDER_ID);
    GatewayStore::default()
        .load()
        .is_ok_and(|gateway| gateway.provider(&relay.id).is_some_and(|provider| provider.source == source))
}

/// 国产模型走 Responses 接口，Codex 自带的联网搜索才用得上。这几种改走 Chat，由本机代理转换：
/// - MiniMax：上游没有给它开 Responses 接口；
/// - 长对话压缩：上游不认 `compaction_trigger`，会当普通提问答一遍，等于整段对话多付一次钱；
/// - 历史里有别家签发的压缩项：上游读不懂也不报错，走 Chat 才会换成占位说明。
pub(crate) fn pick_protocol(relay: &mut RelayProfile, model: &str, request: Option<(&str, &Value)>) {
    if relay.id != PROVIDER_ID || relay.protocol != RelayProtocol::Responses {
        return;
    }
    let needs_chat = |(path, body): (&str, &Value)| {
        protocol_proxy::is_responses_compact_proxy_path(path)
            || protocol_proxy::request_has_compaction_trigger(body)
            || protocol_proxy::input_has_upstream_compaction(body)
    };
    if model.trim().to_ascii_lowercase().starts_with("minimax") || request.is_some_and(needs_chat) {
        relay.protocol = RelayProtocol::ChatCompletions;
    }
}

/// 国产模型的失败：余额不够、密钥停用时换成中文说明，其余原样交回。
pub(crate) fn explain(relay: &RelayProfile, status: u16, class: FailureClass, body: Vec<u8>) -> (FailureClass, Vec<u8>) {
    match notice(status, &body) {
        Some(message) if is_cn(relay) => {
            let body = json!({ "error": { "message": message, "type": "imgenai_cn", "code": NOTICE_CODE } });
            (FailureClass::Failover, serde_json::to_vec(&body).unwrap_or_default())
        }
        _ => (class, body),
    }
}

/// 上面换过的说明，写成流式回复里的失败事件：Codex 对 `invalid_prompt` 原样显示这句话、不重试。
/// 直接回 4xx 的话它会先重连五次，再在前面加上英文状态码。别的错误返回 None。
pub(crate) fn failed_stream(error: &Value) -> Option<String> {
    let error = error.get("error")?;
    if error.get("code").and_then(Value::as_str) != Some(NOTICE_CODE) {
        return None;
    }
    let mut response = json!({ "id": "resp_imgenai_cn", "object": "response", "status": "in_progress", "output": [], "error": null });
    let created = json!({ "type": "response.created", "sequence_number": 0, "response": response });
    response["status"] = json!("failed");
    response["error"] = json!({ "code": "invalid_prompt", "message": error.get("message") });
    let failed = json!({ "type": "response.failed", "sequence_number": 1, "response": response });
    Some(format!("event: response.created\ndata: {created}\n\nevent: response.failed\ndata: {failed}\n\n"))
}

fn notice(status: u16, body: &[u8]) -> Option<&'static str> {
    if !matches!(status, 401 | 402 | 403 | 429) {
        return None;
    }
    let text = String::from_utf8_lossy(&body[..body.len().min(16 * 1024)]).to_ascii_lowercase();
    let no_balance = ["insufficient_user_quota", "pre_consume_token_quota_failed", "额度不足", "预扣费"]
        .iter()
        .any(|hint| text.contains(hint));
    match status {
        _ if no_balance => Some(NO_BALANCE),
        402 => Some(NO_BALANCE),
        401 => Some(KEY_OFF),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn balance_and_key_errors_read_as_plain_chinese() {
        let low = r#"{"error":{"message":"预扣费额度失败, 用户剩余额度: $0.01, 需要预扣费额度: $0.30","type":"new_api_error","code":"insufficient_user_quota"}}"#;
        assert_eq!(notice(403, low.as_bytes()), Some(NO_BALANCE));
        assert_eq!(notice(429, r#"{"error":{"message":"用户额度不足"}}"#.as_bytes()), Some(NO_BALANCE));
        assert_eq!(notice(401, r#"{"error":{"message":"该令牌状态不可用"}}"#.as_bytes()), Some(KEY_OFF));
        // 普通限流、请求本身的问题、服务器故障照旧显示原来的报错。
        assert_eq!(notice(429, br#"{"error":{"message":"too many requests"}}"#), None);
        assert_eq!(notice(403, br#"{"error":{"message":"model not allowed"}}"#), None);
        assert_eq!(notice(400, low.as_bytes()), None);
        assert_eq!(notice(500, b"{}"), None);
        for message in [NO_BALANCE, KEY_OFF] {
            assert!(!message.contains('$') && message.contains("账户"));
        }
    }

    #[test]
    fn only_our_own_notice_becomes_a_failed_stream() {
        let ours = json!({ "error": { "message": NO_BALANCE, "type": "imgenai_cn", "code": NOTICE_CODE } });
        let events = failed_stream(&ours).unwrap();
        assert!(events.contains("event: response.failed") && events.contains("invalid_prompt") && events.contains(NO_BALANCE));
        assert!(failed_stream(&json!({ "error": { "message": "x", "code": "insufficient_user_quota" } })).is_none());
        assert!(failed_stream(&json!({ "message": "x" })).is_none());
    }

    #[test]
    fn only_minimax_and_compaction_fall_back_to_chat() {
        let pick = |id: &str, model: &str, path: &str, item: Value| {
            let mut relay = RelayProfile { id: id.into(), protocol: RelayProtocol::Responses, ..RelayProfile::default() };
            pick_protocol(&mut relay, model, Some((path, &json!({ "input": [item] }))));
            relay.protocol
        };
        let user = || json!({ "type": "message", "role": "user", "content": "hi" });
        let trigger = || json!({ "type": "compaction_trigger" });
        let foreign = || json!({ "type": "compaction", "encrypted_content": "gAAAA" });
        assert_eq!(pick(PROVIDER_ID, "glm-5.4", "/responses", user()), RelayProtocol::Responses);
        assert_eq!(pick(PROVIDER_ID, "MiniMax-M4", "/responses", user()), RelayProtocol::ChatCompletions);
        assert_eq!(pick(PROVIDER_ID, "glm-5.4", "/responses", trigger()), RelayProtocol::ChatCompletions);
        assert_eq!(pick(PROVIDER_ID, "glm-5.4", "/responses/compact", user()), RelayProtocol::ChatCompletions);
        assert_eq!(pick(PROVIDER_ID, "glm-5.4", "/responses", foreign()), RelayProtocol::ChatCompletions);
        // GPT 那条线路照旧原样发出。
        assert_eq!(pick("imgenai", "gpt-6.2-sol", "/responses", trigger()), RelayProtocol::Responses);
        assert_eq!(pick("someone-else", "minimax-m4", "/responses", user()), RelayProtocol::Responses);
    }

    #[test]
    fn other_providers_keep_their_own_errors() {
        let relay = RelayProfile { id: "someone-else".into(), ..RelayProfile::default() };
        let body = "用户额度不足".as_bytes().to_vec();
        assert_eq!(explain(&relay, 403, FailureClass::Failover, body.clone()), (FailureClass::Failover, body));
    }
}
