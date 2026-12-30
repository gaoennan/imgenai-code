//! imgenai 分发版：用客户端启动过 Antigravity 之后，一直保留 imgenai 线路。
//!
//! 只靠启动时的环境变量的话，用户下次直接双击图标打开 Antigravity 就回到 Google 登录。Antigravity 官方支持把
//! 网关写进用户配置文件 `~/.gemini/config/config.json`（桌面版、`agy` 命令行、VS Code 插件都读它，见
//! docs.cloud.google.com「Connect Antigravity to an Enterprise Gateway」），这里就写这个文件：
//!
//! - 只动顶层的 `gateway` 和 `models` 两个键，其它设置原样保留；原来的值存在 `antigravity-line.json`，
//!   关掉开关、退出登录或卸载时放回去，Antigravity 就回到原来的 Google 登录。
//! - 文件里已经配着别家的网关（例如公司统一配置）时不覆盖。
//! - 文件解析不了时不动它，启动仍可以只靠环境变量。

use std::path::{Path, PathBuf};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::imgenai_antigravity::{GATEWAY_MODEL_VARIANTS, GATEWAY_URL, GATEWAY_WIRE_PROTOCOL, Line};

const STATE_FILE: &str = "antigravity-line.json";

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct State {
    /// 用户要不要一直保留 imgenai 线路（页面上的开关，默认要）。
    #[serde(default = "yes")]
    keep: bool,
    /// 从客户端启动过 Antigravity：启动过才写配置文件，没用过的人不动。
    used: bool,
    /// 配置文件里现在是不是这里写的线路；是的话下面两项是写之前的原值（原来没有为 None）。
    saved: bool,
    gateway: Option<Value>,
    models: Option<Value>,
    /// 生图工具是这里装的。
    image_tool: bool,
}

impl Default for State {
    fn default() -> Self {
        Self { keep: true, used: false, saved: false, gateway: None, models: None, image_tool: false }
    }
}

/// Antigravity 的用户配置文件。
pub fn default_config_path() -> PathBuf {
    crate::computer_use::home_dir().join(".gemini").join("config").join("config.json")
}

/// 管理一份 Antigravity 配置文件里的 imgenai 线路。`data_dir` 是账户拓展的数据目录。
pub struct AntigravityLine {
    config: PathBuf,
    state: PathBuf,
}

impl AntigravityLine {
    pub fn new(config: PathBuf, data_dir: &Path) -> Self {
        Self { config, state: data_dir.join(STATE_FILE) }
    }

    /// 页面上开关的状态。
    pub fn keep(&self) -> bool {
        self.load_state().keep
    }

    /// 配置文件里现在是不是 imgenai 线路。
    pub fn active(&self) -> bool {
        self.read_config().is_ok_and(|config| is_ours(config.get("gateway")))
    }

    /// 从客户端启动过、而且开关开着：换了模型要跟着重写。
    pub fn in_use(&self) -> bool {
        let state = self.load_state();
        state.keep && state.used
    }

    /// 从客户端启动 Antigravity 时调用：开关开着就把线路写进配置文件。返回配置文件里是否是 imgenai 线路。
    pub fn remember(&self, line: &Line) -> anyhow::Result<bool> {
        let mut state = self.load_state();
        if !state.keep {
            return Ok(false);
        }
        state.used = true;
        self.write_line(state, line)?;
        Ok(true)
    }

    /// 打开 / 关闭开关。打开时立刻写（`line` 是当前线路），关闭时放回原来的设置。
    pub fn set_keep(&self, keep: bool, line: Option<&Line>) -> anyhow::Result<()> {
        let mut state = self.load_state();
        state.keep = keep;
        if keep {
            state.used = true;
            return match line {
                Some(line) => self.write_line(state, line),
                None => self.save_state(&state),
            };
        }
        self.put_back(state)
    }

    /// 刷新账号状态时调用：密钥或型号列表变了就更新；这个账号用不了了就放回原来的设置，
    /// 让用户能用回自己的 Google 账号。没用客户端启动过或开关关着时什么也不做。
    pub fn refresh(&self, line: Option<&Line>) -> anyhow::Result<()> {
        let state = self.load_state();
        if !state.keep || !state.used {
            return Ok(());
        }
        match line {
            Some(line) => self.write_line(state, line),
            None => self.put_back(state),
        }
    }

    /// 退出登录、卸载时调用：放回原来的设置。开关和「用过」的记录留着，重新登录后自动恢复线路。
    pub fn restore(&self) -> anyhow::Result<()> {
        let state = self.load_state();
        self.put_back(state)
    }

    /// 生图工具（[`crate::image_mcp`]）跟着线路走，和 Claude Code 一样；工具单独放在同目录的 `mcp_config.json`。
    pub fn sync_image_tool(&self, body: Option<&str>, asked: bool) -> anyhow::Result<()> {
        let mut state = self.load_state();
        let tools = self.config.with_file_name("mcp_config.json");
        let installed = crate::agent_mcp::keep_own_entry(&tools, crate::image_mcp::SERVER_ID, body, state.image_tool, asked)?;
        if installed != state.image_tool {
            state.image_tool = installed;
            self.save_state(&state)?;
        }
        Ok(())
    }

    fn write_line(&self, mut state: State, line: &Line) -> anyhow::Result<()> {
        let api_key = line.api_key.trim();
        anyhow::ensure!(!api_key.is_empty(), "缺少可用的中转密钥");
        let mut config = self.read_config()?;
        let current = config.get("gateway");
        let ours = is_ours(current);
        if !ours {
            anyhow::ensure!(!is_other_gateway(current), "Antigravity 已经配置了别的网关，没有改动");
            // 现在的值就是用户自己的设置：先存好再改，改到一半失败也能放回。
            state.gateway = current.cloned();
            state.models = config.get("models").cloned();
        }
        state.saved = true;
        self.save_state(&state)?;

        let wanted_gateway = json!({
            "enabled": true,
            "url": GATEWAY_URL,
            "apiKey": api_key,
            "wireProtocol": GATEWAY_WIRE_PROTOCOL,
        });
        let wanted_models = models_setting(line);
        if config.get("gateway") == Some(&wanted_gateway) && config.get("models") == Some(&wanted_models) {
            return Ok(());
        }
        config.insert("gateway".into(), wanted_gateway);
        config.insert("models".into(), wanted_models);
        self.write_config(&config)
    }

    fn put_back(&self, mut state: State) -> anyhow::Result<()> {
        if state.saved {
            let mut config = self.read_config()?;
            // 用户或别的工具在这期间换过网关的话不去覆盖。
            if is_ours(config.get("gateway")) {
                for (name, original) in [("gateway", state.gateway.take()), ("models", state.models.take())] {
                    match original {
                        Some(value) => {
                            config.insert(name.into(), value);
                        }
                        None => {
                            config.remove(name);
                        }
                    }
                }
                self.write_config(&config)?;
            }
        }
        state.saved = false;
        state.gateway = None;
        state.models = None;
        self.save_state(&state)
    }

    fn read_config(&self) -> anyhow::Result<Map<String, Value>> {
        let text = match std::fs::read_to_string(&self.config) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
            Err(error) => return Err(error).with_context(|| format!("读取 {} 失败", self.config.display())),
        };
        let text = text.trim_start_matches('\u{feff}').trim();
        if text.is_empty() {
            return Ok(Map::new());
        }
        serde_json::from_str(text).with_context(|| format!("{} 不是有效的 JSON，没有改动", self.config.display()))
    }

    fn write_config(&self, config: &Map<String, Value>) -> anyhow::Result<()> {
        let existed = self.config.exists();
        crate::settings::atomic_write(&self.config, serde_json::to_string_pretty(config)?.as_bytes())?;
        if !existed {
            private_file(&self.config);
        }
        Ok(())
    }

    fn load_state(&self) -> State {
        std::fs::read(&self.state)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn save_state(&self, state: &State) -> anyhow::Result<()> {
        let bytes = serde_json::to_vec_pretty(state)?;
        if std::fs::read(&self.state).is_ok_and(|current| current == bytes) {
            return Ok(());
        }
        crate::settings::atomic_write(&self.state, &bytes)?;
        private_file(&self.state);
        Ok(())
    }
}

fn gateway_url(gateway: Option<&Value>) -> &str {
    gateway
        .and_then(|gateway| gateway.get("url"))
        .and_then(Value::as_str)
        .map(|url| url.trim().trim_end_matches('/'))
        .unwrap_or_default()
}

fn is_ours(gateway: Option<&Value>) -> bool {
    gateway_url(gateway) == GATEWAY_URL
}

fn is_other_gateway(gateway: Option<&Value>) -> bool {
    let disabled = gateway.and_then(|gateway| gateway.get("enabled")).and_then(Value::as_bool) == Some(false);
    !gateway_url(gateway).is_empty() && !is_ours(gateway) && !disabled
}

/// 写进 `models` 的内容。国产模型第一个是选中的，设成默认（官方文档的 `defaultModelId`）。
fn models_setting(line: &Line) -> Value {
    match line.custom.first() {
        None => json!({ "list": model_list() }),
        Some((main, _)) => json!({
            "defaultModelId": main,
            "list": line.custom.iter().map(|(id, name)| json!({ "modelId": id, "displayName": name })).collect::<Vec<_>>(),
        }),
    }
}

/// 写进 `models.list` 的型号。Antigravity 认识的型号用它自带的名字；还没收录的补一个好读的名字。
fn model_list() -> Vec<Value> {
    GATEWAY_MODEL_VARIANTS
        .iter()
        .map(|id| match display_name(id) {
            Some(name) => json!({ "modelId": id, "displayName": name, "provider": "google" }),
            None => json!({ "modelId": id }),
        })
        .collect()
}

fn display_name(id: &str) -> Option<&'static str> {
    Some(match id {
        "gemini-helium-xhigh" => "Gemini Helium (XHigh)",
        "gemini-helium-high" => "Gemini Helium (High)",
        "gemini-helium-medium" => "Gemini Helium (Medium)",
        "gemini-helium-low" => "Gemini Helium (Low)",
        "gemini-3-flash" => "Gemini 3 Flash",
        "gemini-3.5-flash-lite" => "Gemini 3.5 Flash-Lite",
        "gemini-3.1-flash-lite" => "Gemini 3.1 Flash-Lite",
        _ => return None,
    })
}

/// 文件里有密钥：只让当前用户读写（Windows 用户目录本来就只有本人能读）。
fn private_file(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(config: Option<&str>) -> (tempfile::TempDir, AntigravityLine) {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(".gemini").join("config").join("config.json");
        if let Some(text) = config {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
        }
        let line = AntigravityLine::new(path, &temp.path().join("data"));
        (temp, line)
    }

    fn read(line: &AntigravityLine) -> Value {
        serde_json::from_slice(&std::fs::read(&line.config).unwrap()).unwrap()
    }

    #[test]
    fn launching_saves_the_line_and_turning_it_off_restores_everything() {
        let original = json!({
            "userSettings": { "themeMode": "dark" },
            "models": { "defaultModelId": "gemini-3.8-flash" },
        });
        let (_temp, line) = line(Some(&original.to_string()));
        assert!(line.keep() && !line.active(), "没启动过之前不写");

        assert!(line.remember(&Line::gemini(" sk-one ")).unwrap());
        let config = read(&line);
        assert_eq!(config["gateway"]["url"], GATEWAY_URL);
        assert_eq!(config["gateway"]["apiKey"], "sk-one");
        assert_eq!(config["gateway"]["enabled"], true);
        assert_eq!(config["models"]["list"].as_array().unwrap().len(), GATEWAY_MODEL_VARIANTS.len());
        assert_eq!(config["userSettings"]["themeMode"], "dark", "其它设置原样保留");
        assert!(line.active());

        // 再启动一次、换密钥：原值不能被我们自己写的线路覆盖。
        line.remember(&Line::gemini("sk-two")).unwrap();
        line.refresh(Some(&Line::gemini("sk-three"))).unwrap();
        assert_eq!(read(&line)["gateway"]["apiKey"], "sk-three");

        line.set_keep(false, None).unwrap();
        assert_eq!(read(&line), original, "关掉后和原来一样");
        assert!(!line.keep() && !line.active());
        assert!(!line.remember(&Line::gemini("sk-four")).unwrap(), "关着时启动不再写");
        line.refresh(Some(&Line::gemini("sk-four"))).unwrap();
        assert_eq!(read(&line), original);

        line.set_keep(true, Some(&Line::gemini("sk-five"))).unwrap();
        assert_eq!(read(&line)["gateway"]["apiKey"], "sk-five");
    }

    #[test]
    fn switching_to_domestic_models_and_back_keeps_the_users_own_settings() {
        let original = json!({ "models": { "defaultModelId": "gemini-3.8-flash" } });
        let (_temp, line) = line(Some(&original.to_string()));
        assert!(!line.in_use());
        line.remember(&Line::gemini("sk-gem")).unwrap();
        assert!(line.in_use());
        let cn = Line { api_key: "sk-cn".into(), custom: vec![("glm-5.4".into(), "GLM-5.4".into()), ("qwen4-max".into(), "Qwen4 Max".into())] };
        line.refresh(Some(&cn)).unwrap();
        let config = read(&line);
        assert_eq!(config["gateway"]["apiKey"], "sk-cn");
        assert_eq!(
            config["models"],
            json!({ "defaultModelId": "glm-5.4", "list": [
                { "modelId": "glm-5.4", "displayName": "GLM-5.4" },
                { "modelId": "qwen4-max", "displayName": "Qwen4 Max" },
            ] })
        );
        line.refresh(Some(&Line::gemini("sk-gem"))).unwrap();
        assert!(read(&line)["models"].get("defaultModelId").is_none());
        line.set_keep(false, None).unwrap();
        assert_eq!(read(&line), original);
        assert!(!line.in_use());
    }

    #[test]
    fn missing_file_is_created_and_signing_out_then_in_brings_the_line_back() {
        let (_temp, line) = line(None);
        line.refresh(Some(&Line::gemini("sk-one"))).unwrap();
        assert!(!line.config.exists(), "没用客户端启动过的人不写");
        line.remember(&Line::gemini("sk-one")).unwrap();
        assert!(line.active());
        #[cfg(unix)]
        for path in [&line.config, &line.state] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        line.restore().unwrap();
        assert_eq!(read(&line), json!({}));
        line.refresh(Some(&Line::gemini("sk-one"))).unwrap();
        assert!(line.active(), "重新登录后自动恢复");
        line.refresh(None).unwrap();
        assert!(!line.active(), "账号没有 Gemini 密钥了就让用户用回 Google 账号");
    }

    #[test]
    fn other_gateways_and_broken_files_are_left_alone() {
        let company = r#"{"gateway":{"enabled":true,"url":"https://gateway.example.com","apiKey":"x"}}"#;
        let (_temp, line) = line(Some(company));
        assert!(line.remember(&Line::gemini("sk-one")).is_err());
        assert_eq!(std::fs::read_to_string(&line.config).unwrap(), company);

        let (_temp, line) = self::line(Some("{ not json"));
        assert!(line.remember(&Line::gemini("sk-one")).is_err());
        assert!(!line.active());
        assert_eq!(std::fs::read_to_string(&line.config).unwrap(), "{ not json");

        // 写过之后用户自己换成了别的网关：关开关时不动它。
        let (_temp, line) = self::line(None);
        line.remember(&Line::gemini("sk-one")).unwrap();
        std::fs::write(&line.config, company).unwrap();
        line.set_keep(false, None).unwrap();
        assert_eq!(std::fs::read_to_string(&line.config).unwrap(), company);
    }

    #[test]
    fn image_tool_goes_into_the_shared_tool_file() {
        let (_temp, line) = line(Some("{}"));
        let tools = line.config.with_file_name("mcp_config.json");
        // Antigravity 自己会建一个空文件。
        std::fs::write(&tools, "").unwrap();
        line.remember(&Line::gemini("sk-one")).unwrap();
        let body = crate::image_mcp::mcp_toml_body(Path::new("/app"), Path::new("/state"), &crate::tools::ToolId::Claude).unwrap();
        line.sync_image_tool(Some(&body), false).unwrap();
        let read_tools = || -> Value { serde_json::from_slice(&std::fs::read(&tools).unwrap()).unwrap() };
        assert_eq!(read_tools()["mcpServers"][crate::image_mcp::SERVER_ID]["command"], "/app");
        line.set_keep(false, None).unwrap();
        line.sync_image_tool(None, false).unwrap();
        assert_eq!(read_tools()["mcpServers"], json!({}));
        assert!(!line.load_state().image_tool);
    }
}
