//! imgenai 分发版：客户端退出后 Codex 照样能用。
//!
//! Codex 接入网关后，`config.toml` 指向客户端进程里的本机网关（127.0.0.1）。客户端一退出就没人监听，
//! Codex 一直重连。这里在客户端退出时把 Codex 改成直连 imgenai（api.imgenai.net），下次客户端启动时、
//! 在网关和其它启动逻辑之前原样改回来，网关自己的接入状态不用知道这件事。
//!
//! 每个对话都记着自己用的供应商 id，重新打开时按 id 找 `[model_providers.<id>]`。所以只把根键换成新的供应商
//! 不够：新对话能用，旧对话仍连着没人监听的本机网关（1.3.3 及以前就是这样）。这里把所有指向本机网关的
//! 供应商段（当前用的和历史会话别名）原地改成直连，id 不变，新旧对话都能用。
//!
//! Codex 用 ChatGPT 账号登录时走的是内置的 `openai` 供应商，Codex 不许改写它，而且它会带上用户的 ChatGPT
//! 登录信息，不能指到 imgenai；这种情况换成 `[model_providers.imgenai]`，只有新对话走直连。
//!
//! 原值存在状态目录的 `imgenai-codex-direct.json`，改回时只还原仍是这里写的样子的部分；用户或别的工具在此
//! 期间改过的话，不去覆盖，交给网关现有的「被别的工具接管」处理。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use toml_edit::{DocumentMut, Item, Table};

/// 直连时 Codex 用的供应商 id，也是 `[model_providers.<id>]` 的段名。
pub const DIRECT_PROVIDER_ID: &str = "imgenai";
/// 与 imgenai 账户拓展清单里声明的供应商地址一致。
pub const DIRECT_BASE_URL: &str = "https://api.imgenai.net/v1";
const STASH_FILE: &str = "imgenai-codex-direct.json";

/// 切到直连前的原样：改回时用。
#[derive(Debug, Serialize, Deserialize)]
struct Stash {
    /// 根键 `model_provider` 原来的值；原来没有这个键时为 None。
    model_provider: Option<String>,
    /// 原来就有同名 `[model_providers.imgenai]` 时，那一段的原文（改回时整段放回）。
    provider_table: Option<String>,
    /// 原地改成直连的供应商段：id → 那一段的原文。1.3.3 及以前写的存档没有这一项。
    #[serde(default)]
    rewritten: BTreeMap<String, String>,
}

fn stash_path(state_dir: &Path) -> PathBuf {
    state_dir.join(STASH_FILE)
}

fn config_path(codex_home: &Path) -> PathBuf {
    codex_home.join("config.toml")
}

/// 客户端退出时调用：Codex 现在连的是本机网关（`gateway_port`）时，改成直连 imgenai。
/// 返回是否改了。没登录 imgenai（`api_key` 为空）、Codex 没连网关、上次的改动还没改回时都不动。
pub fn switch_to_direct(codex_home: &Path, state_dir: &Path, gateway_port: u16, api_key: &str) -> anyhow::Result<bool> {
    let api_key = api_key.trim();
    if api_key.is_empty() || stash_path(state_dir).exists() {
        return Ok(false);
    }
    let path = config_path(codex_home);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Ok(false);
    };
    let mut doc: DocumentMut = text.parse().context("Codex 的 config.toml 解析失败")?;
    if !points_at_local_port(&doc, gateway_port) {
        return Ok(false);
    }
    let rewritten: BTreeMap<String, String> = doc
        .get("model_providers")
        .and_then(Item::as_table)
        .into_iter()
        .flat_map(|providers| providers.iter())
        .filter_map(|(id, item)| Some((id.to_string(), item.as_table()?)))
        .filter(|(_, table)| is_local_url(table.get("base_url").and_then(Item::as_str), gateway_port))
        .map(|(id, table)| (id, table_text(table)))
        .collect();
    // 当前用的供应商就在改写之列时不用换 id；否则（内置的 openai）换成 imgenai 这一段。
    let current = doc.get("model_provider").and_then(Item::as_str).unwrap_or("openai");
    let switch_provider = !rewritten.contains_key(current);
    let stash = Stash {
        model_provider: doc.get("model_provider").and_then(Item::as_str).map(str::to_string),
        provider_table: if switch_provider { provider_table(&doc, DIRECT_PROVIDER_ID).map(table_text) } else { None },
        rewritten,
    };
    // 先存原样再改：写配置失败时原样还在，下次启动照常改回（改回时发现没改过就只删存档）。
    std::fs::create_dir_all(state_dir).with_context(|| format!("无法创建 {}", state_dir.display()))?;
    crate::settings::atomic_write(&stash_path(state_dir), serde_json::to_string_pretty(&stash)?.as_bytes())?;

    for id in stash.rewritten.keys() {
        if let Some(table) = provider_table_mut(&mut doc, id) {
            point_to_imgenai(table, api_key);
        }
    }
    if switch_provider {
        doc["model_provider"] = toml_edit::value(DIRECT_PROVIDER_ID);
        let mut table = Table::new();
        table["name"] = toml_edit::value("imgenai");
        point_to_imgenai(&mut table, api_key);
        if !doc.contains_key("model_providers") {
            let mut providers = Table::new();
            providers.set_implicit(true);
            doc["model_providers"] = Item::Table(providers);
        }
        let providers = doc["model_providers"].as_table_mut().context("config.toml 里的 model_providers 不是表")?;
        providers.insert(DIRECT_PROVIDER_ID, Item::Table(table));
    }
    crate::settings::atomic_write(&path, doc.to_string().as_bytes())?;
    Ok(true)
}

/// 把一段供应商改成直连 imgenai：换地址和密钥，去掉只给本机网关看的请求头。
fn point_to_imgenai(table: &mut Table, api_key: &str) {
    table["base_url"] = toml_edit::value(DIRECT_BASE_URL);
    table["wire_api"] = toml_edit::value("responses");
    table["experimental_bearer_token"] = toml_edit::value(api_key);
    table.remove("http_headers");
}

/// 客户端启动时、网关重新接入之前调用：退出时切过直连的，原样改回。返回是否改回了。
pub fn switch_back(codex_home: &Path, state_dir: &Path) -> anyhow::Result<bool> {
    let stash_file = stash_path(state_dir);
    let Ok(raw) = std::fs::read(&stash_file) else {
        return Ok(false);
    };
    let Ok(stash) = serde_json::from_slice::<Stash>(&raw) else {
        let _ = std::fs::remove_file(&stash_file);
        return Ok(false);
    };
    let path = config_path(codex_home);
    let mut doc: DocumentMut = match std::fs::read_to_string(&path) {
        Ok(text) => text.parse().context("Codex 的 config.toml 解析失败")?,
        Err(_) => {
            let _ = std::fs::remove_file(&stash_file);
            return Ok(false);
        }
    };
    let mut changed = false;
    // 原地改成直连的各段：仍是直连的就整段放回（位置不变），用户自己改过地址的不动。
    for (id, original) in &stash.rewritten {
        let Some(table) = provider_table_mut(&mut doc, id) else { continue };
        if !is_direct(table) {
            continue;
        }
        if let Some(mut previous) = parse_table(original) {
            if let Some(position) = table.position() {
                previous.set_position(position);
            }
            *table = previous;
            changed = true;
        }
    }
    let switched = !stash.rewritten.contains_key(DIRECT_PROVIDER_ID);
    let still_direct = switched && doc.get("model_provider").and_then(Item::as_str) == Some(DIRECT_PROVIDER_ID);
    let ours = switched && provider_table(&doc, DIRECT_PROVIDER_ID).is_some_and(is_direct);
    if still_direct && ours {
        match &stash.model_provider {
            Some(previous) => doc["model_provider"] = toml_edit::value(previous.as_str()),
            None => {
                doc.remove("model_provider");
            }
        }
        changed = true;
    }
    // 直连那段还是这里写的、且已经没人用它：放回原来的那段（原来没有就删掉，里面有密钥）。
    let still_used = doc.get("model_provider").and_then(Item::as_str) == Some(DIRECT_PROVIDER_ID);
    if ours && !still_used {
        let providers = doc["model_providers"].as_table_mut().context("config.toml 里的 model_providers 不是表")?;
        match stash.provider_table.as_deref().and_then(parse_table) {
            Some(previous) => {
                providers.insert(DIRECT_PROVIDER_ID, Item::Table(previous));
            }
            None => {
                providers.remove(DIRECT_PROVIDER_ID);
            }
        }
        if providers.is_empty() {
            doc.remove("model_providers");
        }
        changed = true;
    }
    if changed {
        crate::settings::atomic_write(&path, doc.to_string().as_bytes())?;
    }
    std::fs::remove_file(&stash_file).with_context(|| format!("无法删除 {}", stash_file.display()))?;
    Ok(changed && !still_used)
}

fn provider_table<'a>(doc: &'a DocumentMut, id: &str) -> Option<&'a Table> {
    doc.get("model_providers")?.as_table()?.get(id)?.as_table()
}

fn provider_table_mut<'a>(doc: &'a mut DocumentMut, id: &str) -> Option<&'a mut Table> {
    doc.get_mut("model_providers")?.as_table_mut()?.get_mut(id)?.as_table_mut()
}

fn is_direct(table: &Table) -> bool {
    table.get("base_url").and_then(Item::as_str) == Some(DIRECT_BASE_URL)
}

/// 单独一段表的原文：放进一个只含它的文档里序列化，改回时再解析出来。
fn table_text(table: &Table) -> String {
    let mut doc = DocumentMut::new();
    doc.insert("t", Item::Table(table.clone()));
    doc.to_string()
}

fn parse_table(text: &str) -> Option<Table> {
    text.parse::<DocumentMut>().ok()?.get("t")?.as_table().cloned()
}

/// Codex 当前用的供应商地址是不是本机 `port`：官方供应商看根键 `openai_base_url`，其余看那一段的 `base_url`。
fn points_at_local_port(doc: &DocumentMut, port: u16) -> bool {
    let provider = doc.get("model_provider").and_then(Item::as_str).unwrap_or("openai");
    let endpoint = if provider == "openai" {
        doc.get("openai_base_url").and_then(Item::as_str)
    } else {
        doc.get("model_providers")
            .and_then(|providers| providers.get(provider))
            .and_then(|table| table.get("base_url"))
            .and_then(Item::as_str)
    };
    is_local_url(endpoint, port)
}

fn is_local_url(url: Option<&str>, port: u16) -> bool {
    url.and_then(|url| reqwest::Url::parse(url).ok()).is_some_and(|url| {
        matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]" | "::1")) && url.port_or_known_default() == Some(port)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const GATEWAY_OFFICIAL: &str = r#"model = "gpt-6.1-sol"
model_provider = "openai"
openai_base_url = "http://127.0.0.1:57521/v1"

[projects."/tmp/x"]
trust_level = "trusted"
"#;

    const GATEWAY_CUSTOM: &str = r#"model = "gpt-6.1-sol"
model_provider = "custom"

[model_providers.custom]
name = "imgenai Code 网关"
wire_api = "responses"
base_url = "http://127.0.0.1:57521/gw/codex/v1"
experimental_bearer_token = "gw-token"
"#;

    fn setup(config: &str) -> (tempfile::TempDir, PathBuf, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("codex");
        let state = temp.path().join("state");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("config.toml"), config).unwrap();
        (temp, home, state)
    }

    fn read(home: &Path) -> String {
        std::fs::read_to_string(home.join("config.toml")).unwrap()
    }

    #[test]
    fn round_trip_restores_the_gateway_config_exactly() {
        for original in [GATEWAY_OFFICIAL] {
            let (_temp, home, state) = setup(original);
            assert!(switch_to_direct(&home, &state, 57521, "sk-test").unwrap());
            let direct: DocumentMut = read(&home).parse().unwrap();
            assert_eq!(direct["model_provider"].as_str(), Some("imgenai"));
            assert_eq!(direct["model_providers"]["imgenai"]["base_url"].as_str(), Some(DIRECT_BASE_URL));
            assert_eq!(direct["model_providers"]["imgenai"]["experimental_bearer_token"].as_str(), Some("sk-test"));
            assert_eq!(direct["model"].as_str(), Some("gpt-6.1-sol"), "其它键不动");
            // 已经切过、还没改回时不再切第二次（否则存档会被直连状态覆盖）。
            assert!(!switch_to_direct(&home, &state, 57521, "sk-test").unwrap());

            assert!(switch_back(&home, &state).unwrap());
            assert_eq!(read(&home), original, "改回后与退出前一字不差");
            assert!(!stash_path(&state).exists());
            assert!(!switch_back(&home, &state).unwrap());
        }
    }

    /// 真实的网关配置：当前供应商 custom，加一个历史会话别名，还有一个用户自己配的供应商。
    const GATEWAY_WITH_ALIAS: &str = r#"model = "gpt-6.2-sol"
model_provider = "custom"

[model_providers.custom]
name = "imgenai Code 本地服务"
wire_api = "responses"
base_url = "http://127.0.0.1:57521/gw/codex/v1"
experimental_bearer_token = "gw-token"
requires_openai_auth = false
http_headers = { x-openai-actor-authorization = "codex-plus-gateway-image-generation" }

[model_providers.mine]
name = "mine"
base_url = "http://127.0.0.1:9000/v1"

[model_providers.imgenai_owner]
name = "imgenai_owner（历史会话别名）"
wire_api = "responses"
base_url = "http://127.0.0.1:57521/gw/codex/v1"
experimental_bearer_token = "gw-token"
requires_openai_auth = false

[projects."/tmp/x"]
trust_level = "trusted"
"#;

    #[test]
    fn existing_conversations_keep_working_because_provider_ids_do_not_change() {
        for original in [GATEWAY_CUSTOM, GATEWAY_WITH_ALIAS] {
            let (_temp, home, state) = setup(original);
            assert!(switch_to_direct(&home, &state, 57521, "sk-test").unwrap());
            let direct: DocumentMut = read(&home).parse().unwrap();
            assert_eq!(direct["model_provider"].as_str(), Some("custom"), "旧对话按这个 id 找线路");
            assert!(direct["model_providers"].get("imgenai").is_none());
            assert_eq!(direct["model_providers"]["custom"]["base_url"].as_str(), Some(DIRECT_BASE_URL));
            assert_eq!(direct["model_providers"]["custom"]["experimental_bearer_token"].as_str(), Some("sk-test"));
            assert!(direct["model_providers"]["custom"].get("http_headers").is_none());
            assert!(!switch_to_direct(&home, &state, 57521, "sk-test").unwrap());
            assert!(switch_back(&home, &state).unwrap());
            assert_eq!(read(&home), original, "改回后与退出前一字不差");
            assert!(!stash_path(&state).exists());
        }
        let (_temp, home, state) = setup(GATEWAY_WITH_ALIAS);
        switch_to_direct(&home, &state, 57521, "sk-test").unwrap();
        let direct: DocumentMut = read(&home).parse().unwrap();
        assert_eq!(direct["model_providers"]["imgenai_owner"]["base_url"].as_str(), Some(DIRECT_BASE_URL), "历史别名也要改");
        assert_eq!(direct["model_providers"]["mine"]["base_url"].as_str(), Some("http://127.0.0.1:9000/v1"), "用户自己的不动");
        // 关着的时候用户把 custom 改成自己的地址：只放回仍是直连的那段。
        let mut doc = direct;
        doc["model_providers"]["custom"]["base_url"] = toml_edit::value("https://example.com/v1");
        std::fs::write(home.join("config.toml"), doc.to_string()).unwrap();
        switch_back(&home, &state).unwrap();
        let after: DocumentMut = read(&home).parse().unwrap();
        assert_eq!(after["model_providers"]["custom"]["base_url"].as_str(), Some("https://example.com/v1"));
        assert_eq!(after["model_providers"]["imgenai_owner"]["experimental_bearer_token"].as_str(), Some("gw-token"));
    }

    #[test]
    fn stash_written_by_older_versions_is_still_restored() {
        // 1.3.3 退出时写的：根键换成 imgenai，custom 段没动；升级后第一次启动要能改回。
        let direct = format!(
            "{}\n[model_providers.imgenai]\nname = \"imgenai\"\nbase_url = \"{DIRECT_BASE_URL}\"\nexperimental_bearer_token = \"sk\"\n",
            GATEWAY_CUSTOM.replace("model_provider = \"custom\"", "model_provider = \"imgenai\"")
        );
        let (_temp, home, state) = setup(&direct);
        std::fs::create_dir_all(&state).unwrap();
        std::fs::write(stash_path(&state), r#"{"model_provider":"custom","provider_table":null}"#).unwrap();
        assert!(switch_back(&home, &state).unwrap());
        assert_eq!(read(&home), GATEWAY_CUSTOM);
    }

    #[test]
    fn leaves_codex_alone_when_not_on_this_gateway_or_logged_out() {
        let (_temp, home, state) = setup(GATEWAY_OFFICIAL);
        assert!(!switch_to_direct(&home, &state, 57521, "  ").unwrap(), "没登录 imgenai 不切");
        assert!(!switch_to_direct(&home, &state, 9999, "sk-test").unwrap(), "连的不是这个网关不切");
        let (_temp, home, state) = setup("model = \"gpt-5\"\n");
        assert!(!switch_to_direct(&home, &state, 57521, "sk-test").unwrap(), "官方直连不切");
        assert_eq!(read(&home), "model = \"gpt-5\"\n");
    }

    #[test]
    fn user_changes_while_closed_are_kept() {
        // 关着的时候用户把 Codex 改连别的供应商：不改回 model_provider，只删掉带密钥的直连段。
        let (_temp, home, state) = setup(GATEWAY_OFFICIAL);
        switch_to_direct(&home, &state, 57521, "sk-test").unwrap();
        let mut doc: DocumentMut = read(&home).parse().unwrap();
        doc["model_provider"] = toml_edit::value("other");
        std::fs::write(home.join("config.toml"), doc.to_string()).unwrap();
        switch_back(&home, &state).unwrap();
        let after: DocumentMut = read(&home).parse().unwrap();
        assert_eq!(after["model_provider"].as_str(), Some("other"));
        assert!(after.get("model_providers").and_then(|p| p.get("imgenai")).is_none(), "{after}");
        assert!(!stash_path(&state).exists());
    }

    #[test]
    fn existing_imgenai_section_is_put_back() {
        let original = format!("{GATEWAY_OFFICIAL}\n[model_providers.imgenai]\nname = \"mine\"\nbase_url = \"https://example.com/v1\"\n");
        let (_temp, home, state) = setup(&original);
        assert!(switch_to_direct(&home, &state, 57521, "sk-test").unwrap());
        assert!(switch_back(&home, &state).unwrap());
        let after: DocumentMut = read(&home).parse().unwrap();
        assert_eq!(after["model_providers"]["imgenai"]["base_url"].as_str(), Some("https://example.com/v1"));
        assert_eq!(after["model_provider"].as_str(), Some("openai"));
    }
}
