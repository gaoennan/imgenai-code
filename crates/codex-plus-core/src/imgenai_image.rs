//! imgenai 分发版：生图。用的是客户在网站上的生图密钥（`sk_live_…`），按积分计费，不占每日额度。
//!
//! 供应商由内置账户拓展声明（`codexpp.json` 里的 `imgenai-image`），登录后自动取到密钥，写进供应商池。这里管：
//! - 认出哪家能画图：对话用的 `sk-…` 在生图接口上一定 401，不能当成能画图的；
//! - 把 Agent 发来的请求换成网站认的写法，见 [`request`]。Codex 改图发的是 JSON，网站的 `/images/edits` 只收表单，
//!   所以改图也发到 `/images/generations`，参考图放在 `image` 里；
//! - 积分不够、密钥失效这类报错换成说得清怎么办的中文；
//! - 没有本地服务可用时（没接入，或客户端关着），生图工具直接请求网站，见 [`draw`]。

use serde_json::{Map, Value, json};

use crate::gateway::images::{self, ImageGenerationConfig};
use crate::gateway::store::GatewaySettings;
use crate::settings::RelayProfile;
use crate::tools::ToolId;

/// 内置账户拓展里生图供应商的 id。
pub const PROVIDER_ID: &str = "imgenai-image";
/// 网站生图密钥的开头。
const KEY_PREFIX: &str = "sk_live_";
const DEFAULT_MODEL: &str = "gpt-image-2";
/// 网站一次最多收几张参考图。
pub const MAX_REFERENCES: usize = 8;

fn url_of(relay: &RelayProfile) -> &str {
    let upstream = relay.upstream_base_url.trim();
    if upstream.is_empty() { relay.base_url.trim() } else { upstream }
}

fn key_of(relay: &RelayProfile) -> &str {
    let single = relay.api_key.trim();
    if single.is_empty() { relay.api_keys.first().map_or("", |entry| entry.api_key.trim()) } else { single }
}

/// 用生图密钥访问 imgenai 的供应商。
pub fn is_site(relay: &RelayProfile) -> bool {
    key_of(relay).starts_with(KEY_PREFIX) && crate::http_client::is_imgenai_url(url_of(relay))
}

/// imgenai 的对话密钥：模型列表里会有 gpt-image，但生图接口不认这把密钥。
pub fn cannot_draw(relay: &RelayProfile) -> bool {
    !key_of(relay).starts_with(KEY_PREFIX) && crate::http_client::is_imgenai_url(url_of(relay))
}

/// 换成网站 `/images/generations` 的写法。`model` 是选中的生图模型，没有就用请求里写的。
/// 网站不认的字段（quality、background、n 等）不带过去。
pub fn request(body: &[u8], model: Option<&str>, config: &ImageGenerationConfig) -> Result<Vec<u8>, String> {
    let Ok(Value::Object(asked)) = serde_json::from_slice::<Value>(body) else {
        return Err("生图请求的内容不是 JSON，没有发出去".into());
    };
    let text = |key: &str| asked.get(key).and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty());
    let mut out = Map::new();
    out.insert("model".into(), json!(model.or_else(|| text("model")).unwrap_or(DEFAULT_MODEL)));
    out.insert("prompt".into(), json!(text("prompt").unwrap_or_default()));

    let references = references(&asked)?;
    if !references.is_empty() {
        out.insert("image".into(), json!(references));
    }

    // 尺寸：写明宽高的照用；1K / 2K / 4K 是清晰度，换到 image_size；没写（或 auto）用设置里的默认值。
    let mut tier = text("image_size").and_then(resolution).map(str::to_string);
    let mut size = None;
    match text("size").filter(|size| !size.eq_ignore_ascii_case("auto")) {
        Some(value) => match resolution(value) {
            Some(level) => tier = tier.or_else(|| Some(level.into())),
            None => size = Some(value.replace('*', "x")),
        },
        None => tier = tier.or_else(|| resolution(&config.default_size).map(str::to_string)),
    }
    let ratio = text("aspect_ratio").or_else(|| text("ratio")).map(str::to_string);
    match size {
        // 网站上写了 image_size / aspect_ratio 就不看宽高了，所以写明宽高时只带宽高。
        Some(size) if ratio.is_none() && tier.is_none() => {
            out.insert("size".into(), json!(size));
        }
        size => {
            let ratio = ratio.or_else(|| size.as_deref().and_then(ratio_of)).or_else(|| {
                let default = config.default_aspect_ratio.trim();
                (!default.is_empty()).then(|| default.to_string())
            });
            if let Some(ratio) = ratio {
                out.insert("aspect_ratio".into(), json!(ratio));
            }
            if let Some(tier) = tier {
                out.insert("image_size".into(), json!(tier));
            }
        }
    }
    serde_json::to_vec(&Value::Object(out)).map_err(|error| error.to_string())
}

/// `1K` / `2K` / `4K`，统一成大写。
fn resolution(value: &str) -> Option<&'static str> {
    ["1K", "2K", "4K"].into_iter().find(|level| level.eq_ignore_ascii_case(value.trim()))
}

fn ratio_of(size: &str) -> Option<String> {
    let (width, height) = size.split_once(['x', 'X', '×'])?;
    let (width, height): (u32, u32) = (width.trim().parse().ok()?, height.trim().parse().ok()?);
    let (mut a, mut b) = (width, height);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    (a != 0).then(|| format!("{}:{}", width / a, height / a))
}

/// 参考图：Codex 写在 `images: [{ image_url }]`，别的写在 `image`（一张或一组）。
fn references(asked: &Map<String, Value>) -> Result<Vec<String>, String> {
    let mut found = Vec::new();
    for value in ["images", "image"].iter().filter_map(|key| asked.get(*key)) {
        let items = match value {
            Value::Array(items) => items.as_slice(),
            Value::Null => &[],
            single => std::slice::from_ref(single),
        };
        for item in items {
            let link = item
                .as_str()
                .or_else(|| item.get("image_url").and_then(Value::as_str))
                .or_else(|| item.pointer("/image_url/url").and_then(Value::as_str))
                .map(str::trim)
                .filter(|link| !link.is_empty());
            match link {
                Some(link) => found.push(link.to_string()),
                None => return Err("读不到要改的那张图，请把图片重新发到对话里再试".into()),
            }
        }
    }
    if found.len() > MAX_REFERENCES {
        return Err(format!("参考图最多 {MAX_REFERENCES} 张，这次给了 {} 张", found.len()));
    }
    Ok(found)
}

/// 网站的报错换成中文说明；用不着换的返回 None。
pub fn explain(status: u16, body: &[u8]) -> Option<Vec<u8>> {
    let error = serde_json::from_slice::<Value>(body).ok().and_then(|value| value.get("error").cloned()).unwrap_or(Value::Null);
    let text = |key: &str| error.get(key).and_then(Value::as_str).unwrap_or_default();
    let message = match (status, text("code")) {
        (402, _) | (_, "insufficient_credits") => {
            let numbers: Vec<&str> = text("message").split(|ch: char| !ch.is_ascii_digit()).filter(|part| !part.is_empty()).collect();
            let detail = match numbers[..] {
                [needed, left] => format!("（这张要 {needed}，还剩 {left}）"),
                _ => String::new(),
            };
            format!("生图积分不够了{detail}。请打开 imgenai Code，在「imgenai 账户」页的「生图」里充值积分。")
        }
        (_, "key_not_configured") => "生图密钥没有配好。请到 imgenai.net 把这把 API 密钥删掉重建，再回 imgenai Code 刷新账户。".into(),
        (401, _) => "生图密钥不能用了。请打开 imgenai Code，在「imgenai 账户」页点「刷新」后再试。".into(),
        (429, _) => "画得太快了，每分钟最多 10 张，稍等一会儿再试。".into(),
        (413, _) => "参考图太大了，请换小一点的图再试。".into(),
        (504, _) => "这张图 10 分钟还没画完，积分已经退回，请再试一次。".into(),
        _ => return None,
    };
    let code = if text("code").is_empty() { "imgenai_image" } else { text("code") };
    serde_json::to_vec(&json!({ "error": { "message": message, "type": "imgenai_image", "code": code } })).ok()
}

/// 不经本地服务，直接请求网站画一张。没有生图密钥、或这个 Agent 选的不是 imgenai 的模型时返回 None。
pub async fn draw(gateway: &GatewaySettings, agent: &ToolId, body: &Value) -> anyhow::Result<Option<Value>> {
    let Some(target) = images::targets(gateway, agent, body.get("model").and_then(Value::as_str))
        .unwrap_or_default()
        .into_iter()
        .find(|target| is_site(&target.relay))
    else {
        return Ok(None);
    };
    let mut relay = target.relay;
    relay.api_key = key_of(&relay).to_string();
    let request = request(&serde_json::to_vec(body)?, target.model.as_deref(), &gateway.image_config).map_err(anyhow::Error::msg)?;
    let mut answer = crate::protocol_proxy::open_gateway_image_request(&relay, false, &request, "application/json", None).await?;
    let bytes = answer.read_body().await?;
    if !answer.is_success() {
        let bytes = explain(answer.status_code, &bytes).unwrap_or(bytes);
        let message = serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.pointer("/error/message").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| String::from_utf8_lossy(&bytes).chars().take(300).collect());
        anyhow::bail!("生图失败：{message}");
    }
    Ok(Some(serde_json::from_slice(&bytes)?))
}

/// 网站 `/v1/models` 里能给客户选的：型号、每张多少积分、有哪几档清晰度。内部路由用的不列。
pub fn catalog(models: &Value) -> Vec<Value> {
    let listed = models.get("data").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let mut models: Vec<Value> = listed
        .iter()
        .filter_map(|item| {
            let id = item.get("id")?.as_str()?.trim();
            let internal = id.ends_with("-2k-cl") || id.ends_with("-4k-cl");
            if internal || !images::is_image_model(id) {
                return None;
            }
            let sizes: Vec<&str> = item
                .get("supported_sizes")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|size| resolution(size.as_str()?))
                .collect();
            Some(json!({ "id": id, "credits": item.get("credits_per_call").and_then(Value::as_u64).unwrap_or(0), "sizes": sizes }))
        })
        .collect();
    // GPT Image 排前面：没选过型号时用的就是它，各处「自动」显示的也是排第一的那个。
    models.sort_by_key(|model| !model["id"].as_str().is_some_and(|id| id.starts_with("gpt-image")));
    models
}

#[cfg(test)]
mod tests {
    use super::*;

    fn relay(url: &str, key: &str) -> RelayProfile {
        RelayProfile { base_url: url.into(), api_key: key.into(), ..RelayProfile::default() }
    }

    fn convert(body: Value, model: Option<&str>, config: &ImageGenerationConfig) -> Value {
        serde_json::from_slice(&request(&serde_json::to_vec(&body).unwrap(), model, config).unwrap()).unwrap()
    }

    #[test]
    fn only_the_image_key_can_draw() {
        assert!(is_site(&relay("https://imgenai.net/v1", "sk_live_a")));
        assert!(is_site(&relay("https://api.imgenai.net/v1", " sk_live_a ")));
        assert!(!cannot_draw(&relay("https://imgenai.net/v1", "sk_live_a")));
        assert!(cannot_draw(&relay("https://api.imgenai.net/v1", "sk-chat")));
        // 别家的不归这里管。
        assert!(!is_site(&relay("https://example.com/v1", "sk_live_a")));
        assert!(!cannot_draw(&relay("https://example.com/v1", "sk-chat")));
    }

    #[test]
    fn codex_requests_become_what_the_site_accepts() {
        let config = ImageGenerationConfig::default();
        let draw = json!({ "prompt": " 一只猫 ", "background": "opaque", "model": "gpt-image-2", "quality": "auto", "size": "auto", "n": 1 });
        assert_eq!(convert(draw.clone(), Some("gpt-image-2"), &config), json!({ "model": "gpt-image-2", "prompt": "一只猫" }));

        // 改图：JSON 里的 images 换成 image，换成选中的型号。
        let mut edit = draw;
        edit["images"] = json!([{ "image_url": "data:image/png;base64,AAAA" }, { "image_url": "https://a.example/b.png" }]);
        assert_eq!(
            convert(edit.clone(), Some("nano-banana-pro"), &config),
            json!({ "model": "nano-banana-pro", "prompt": "一只猫", "image": ["data:image/png;base64,AAAA", "https://a.example/b.png"] })
        );

        // 设置里的清晰度和比例只在请求没写明时用。
        let config = ImageGenerationConfig { default_size: "4k".into(), default_aspect_ratio: "16:9".into(), ..Default::default() };
        let body = convert(edit, None, &config);
        assert_eq!((&body["image_size"], &body["aspect_ratio"], body.get("size")), (&json!("4K"), &json!("16:9"), None));
        assert_eq!(
            convert(json!({ "prompt": "x", "size": "1536*1024" }), None, &config),
            json!({ "model": "gpt-image-2", "prompt": "x", "size": "1536x1024" })
        );
    }

    #[test]
    fn tool_sizes_and_ratios_are_kept() {
        let config = ImageGenerationConfig::default();
        assert_eq!(
            convert(json!({ "prompt": "x", "size": "2K", "aspect_ratio": "3:4", "model": "nano-banana-3" }), None, &config),
            json!({ "model": "nano-banana-3", "prompt": "x", "aspect_ratio": "3:4", "image_size": "2K" })
        );
        // 宽高和清晰度都写了：宽高换成比例，两样都不丢。
        assert_eq!(
            convert(json!({ "prompt": "x", "size": "1536x1024", "image_size": "4K" }), None, &config),
            json!({ "model": "gpt-image-2", "prompt": "x", "aspect_ratio": "3:2", "image_size": "4K" })
        );
    }

    #[test]
    fn unreadable_or_too_many_references_are_refused_before_charging() {
        let config = ImageGenerationConfig::default();
        let send = |images: Value| request(&serde_json::to_vec(&json!({ "prompt": "x", "images": images })).unwrap(), None, &config);
        assert!(send(json!([{ "file_id": "file-1" }])).unwrap_err().contains("重新发"));
        assert!(send(json!(vec!["data:image/png;base64,AA"; 9])).unwrap_err().contains("最多 8 张"));
        assert!(request(b"--form", None, &config).is_err());
    }

    #[test]
    fn site_errors_say_what_to_do() {
        let say = |status: u16, body: Value| {
            explain(status, &serde_json::to_vec(&body).unwrap())
                .map(|bytes| serde_json::from_slice::<Value>(&bytes).unwrap()["error"]["message"].as_str().unwrap().to_string())
        };
        let short = json!({ "error": { "message": "Insufficient credits. Required: 600, available: 100", "code": "insufficient_credits" } });
        assert_eq!(
            say(402, short).unwrap(),
            "生图积分不够了（这张要 600，还剩 100）。请打开 imgenai Code，在「imgenai 账户」页的「生图」里充值积分。"
        );
        assert!(say(401, json!({ "error": { "message": "Invalid API key" } })).unwrap().contains("刷新"));
        assert!(say(400, json!({ "error": { "code": "key_not_configured" } })).unwrap().contains("重建"));
        assert!(say(504, json!({})).unwrap().contains("已经退回"));
        assert!(say(400, json!({ "error": { "message": "提示词违规", "code": "generation_failed" } })).is_none());
    }

    #[test]
    fn catalog_lists_what_customers_can_pick() {
        let models = json!({ "data": [
            { "id": "nano-banana-pro", "credits_per_call": 1800, "supported_sizes": ["1K", "2K", "4K"] },
            { "id": "gpt-image-2", "credits_per_call": 600, "supported_sizes": ["auto"] },
            { "id": "nano-banana-2-4k-cl", "credits_per_call": 13000, "supported_sizes": ["4K"] },
            { "id": "gpt-6-sol" },
        ] });
        assert_eq!(
            catalog(&models),
            vec![
                json!({ "id": "gpt-image-2", "credits": 600, "sizes": [] }),
                json!({ "id": "nano-banana-pro", "credits": 1800, "sizes": ["1K", "2K", "4K"] }),
            ]
        );
        assert!(catalog(&json!({})).is_empty());
    }
}
