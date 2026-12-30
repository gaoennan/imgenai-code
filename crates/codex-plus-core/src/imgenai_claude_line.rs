//! imgenai 分发版：让 Claude Code 一直走 imgenai 线路。
//!
//! Claude Code 会把用户配置文件 `~/.claude/settings.json` 里的 `env` 当成自己的环境变量（官方文档
//! code.claude.com「Settings」「LLM gateway」），所以线路写在这里：不管从哪个终端打开 `claude`、
//! imgenai Code 开没开着都有效。
//!
//! - 只动 `env` 里和连接、型号有关的几个键（[`MANAGED_ENV`]）以及顶层的 `apiKeyHelper`，其它设置原样保留；
//!   原来的值存在 `claude-line.json`，关掉开关、退出登录或卸载时放回去。
//! - 用户在页面上点了启动或打开开关，就算原来配着别家线路也换成 imgenai（原值已存好，关掉就回来）；
//!   之后用户自己又换成别家的，自动刷新时不会再改回来。
//! - 生图工具（[`crate::image_mcp`]）跟着线路走：写线路时装进 Claude Code，放回原设置时拿掉，见 [`ClaudeLine::sync_image_tool`]。
//! - 文件解析不了时不动它，直接报错。

use std::path::{Path, PathBuf};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

/// Claude Code 用的地址：不带 `/v1`，它会自己拼 `/v1/messages`。
pub const BASE_URL: &str = "https://api.imgenai.net";
/// Claude Code 后台小任务（起标题、摘要）默认用 Haiku，线路上没有，换成 Sonnet。
const SMALL_MODEL: &str = "claude-sonnet-5-5";

/// 要写进 Claude Code 的线路：哪把密钥、用什么型号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Line {
    pub api_key: String,
    /// 默认型号。Claude 线路不写，由 Claude Code 自己选；国产模型一定要写，否则它会去要 Claude 的型号。
    pub model: Option<String>,
    /// 后台小任务用的型号。
    pub small: String,
}

impl Line {
    pub fn claude(api_key: &str) -> Self {
        Self { api_key: api_key.into(), model: None, small: SMALL_MODEL.into() }
    }

    pub fn with_models(api_key: &str, model: &str, small: &str) -> Self {
        Self { api_key: api_key.into(), model: Some(model.into()), small: small.into() }
    }
}

const STATE_FILE: &str = "claude-line.json";
const BASE_URL_ENV: &str = "ANTHROPIC_BASE_URL";
const HELPER: &str = "apiKeyHelper";

/// 走 imgenai 时由这里决定的环境变量。没写进 [`wanted_env`] 的会先拿掉：别家线路常在这里指定自己的型号名，
/// 留着会让请求带着不存在的型号发出去。
const MANAGED_ENV: &[&str] = &[
    BASE_URL_ENV,
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

fn wanted_env(line: &Line) -> Vec<(&'static str, &str)> {
    let mut env = vec![
        (BASE_URL_ENV, BASE_URL),
        ("ANTHROPIC_AUTH_TOKEN", line.api_key.trim()),
        // 系统环境变量里可能留着别家的 ANTHROPIC_API_KEY，它会和上面的密钥一起发出去；写成空的盖掉。
        ("ANTHROPIC_API_KEY", ""),
        ("ANTHROPIC_DEFAULT_HAIKU_MODEL", line.small.as_str()),
    ];
    if let Some(model) = &line.model {
        // Claude Code 里选 Opus、Sonnet、Fable 的地方（菜单、子任务、技能）也都落到选中的型号上。
        env.extend(
            ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL"]
                .map(|name| (name, model.as_str())),
        );
    }
    env
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct State {
    /// 用户要不要一直保留 imgenai 线路（页面上的开关，默认要）。
    #[serde(default = "yes")]
    keep: bool,
    /// 在页面上启动过或打开过开关：没用过的人不动他的配置。
    used: bool,
    /// 配置文件里现在是不是这里写的线路；是的话下面两项是写之前的原值（原来没有的键不在里面）。
    saved: bool,
    env: Map<String, Value>,
    helper: Option<Value>,
    /// Claude Code 里的生图工具是这里装的；用户自己在「MCP」页加的不算。
    image_tool: bool,
}

impl Default for State {
    fn default() -> Self {
        Self { keep: true, used: false, saved: false, env: Map::new(), helper: None, image_tool: false }
    }
}

/// Claude Code 的配置文件与记录首次引导的文件；`CLAUDE_CONFIG_DIR` 设了就在那个目录里。
pub fn default_paths() -> (PathBuf, PathBuf) {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|dir| !dir.is_empty()) {
        let dir = PathBuf::from(dir);
        return (dir.join("settings.json"), dir.join(".claude.json"));
    }
    let home = crate::computer_use::home_dir();
    (home.join(".claude").join("settings.json"), home.join(".claude.json"))
}

/// 管理一份 Claude Code 配置里的 imgenai 线路。`data_dir` 是账户拓展的数据目录。
pub struct ClaudeLine {
    settings: PathBuf,
    onboarding: PathBuf,
    state: PathBuf,
}

impl ClaudeLine {
    pub fn new((settings, onboarding): (PathBuf, PathBuf), data_dir: &Path) -> Self {
        Self { settings, onboarding, state: data_dir.join(STATE_FILE) }
    }

    pub fn settings_path(&self) -> &Path {
        &self.settings
    }

    /// 页面上开关的状态。
    pub fn keep(&self) -> bool {
        self.load_state().keep
    }

    /// 配置文件里现在是不是 imgenai 线路。
    pub fn active(&self) -> bool {
        read_json(&self.settings).is_ok_and(|config| is_ours(&config))
    }

    /// 从页面上写过线路、而且开关开着：换了模型要跟着重写。
    pub fn in_use(&self) -> bool {
        let state = self.load_state();
        state.keep && state.used
    }

    /// 打开 / 关闭开关。打开时立刻写（`line` 是当前线路），关闭时放回原来的设置。
    pub fn set_keep(&self, keep: bool, line: Option<&Line>) -> anyhow::Result<()> {
        let mut state = self.load_state();
        state.keep = keep;
        if !keep {
            return self.put_back(state);
        }
        state.used = true;
        match line {
            Some(line) => self.write_line(state, line),
            None => self.save_state(&state),
        }
    }

    /// 刷新账号状态时调用：密钥或型号变了就更新；这个账号确实不能用了（`None`）就放回原来的设置。
    /// 没用过、开关关着，或者用户后来自己换成了别家线路时什么也不做。
    pub fn refresh(&self, line: Option<&Line>) -> anyhow::Result<()> {
        let state = self.load_state();
        if !state.keep || !state.used {
            return Ok(());
        }
        let Some(line) = line else {
            return self.put_back(state);
        };
        if is_other_line(&read_json(&self.settings)?) {
            return Ok(());
        }
        self.write_line(state, line)
    }

    /// 退出登录、卸载时调用：放回原来的设置。开关和「用过」的记录留着，重新登录后自动恢复线路。
    pub fn restore(&self) -> anyhow::Result<()> {
        self.put_back(self.load_state())
    }

    /// 新装的 Claude Code 第一次打开要先选主题、看说明，有的版本还会先连 Anthropic 官网，连不上就停在那里。
    /// 只在从没打开过（没有这个标记）时补上，已经用过的不动。
    pub fn skip_onboarding(&self) -> anyhow::Result<()> {
        let mut config = read_json(&self.onboarding)?;
        if config.get("hasCompletedOnboarding").and_then(Value::as_bool) == Some(true) {
            return Ok(());
        }
        config.insert("hasCompletedOnboarding".into(), json!(true));
        write_json(&self.onboarding, &config)
    }

    /// 让 Claude Code 里的生图工具和现在的情况一致。`body` 是要写的 MCP 条目，None 表示不该有：是这里装的就拿掉。
    /// `asked`：用户刚点了启动或打开开关。后台刷新时只装一次，用户在「MCP」页拿掉的不再加回来。
    pub fn sync_image_tool(&self, body: Option<&str>, asked: bool) -> anyhow::Result<()> {
        use crate::agent_mcp::{McpAgent, load_at, save_at};
        let mut state = self.load_state();
        let id = crate::image_mcp::SERVER_ID;
        let Some(body) = body else {
            if state.image_tool {
                save_at(McpAgent::Claude, &self.onboarding, id, None)?;
                state.image_tool = false;
                self.save_state(&state)?;
            }
            return Ok(());
        };
        let current = load_at(McpAgent::Claude, &self.onboarding)?.entries.into_iter().find(|entry| entry.id == id);
        if current.is_none() && state.image_tool && !asked {
            return Ok(());
        }
        // 应用挪了位置时条目里的路径也跟着改。
        if current.as_ref().is_none_or(|entry| entry.toml_body.trim() != body.trim()) {
            save_at(McpAgent::Claude, &self.onboarding, id, Some(body))?;
        }
        if current.is_none() {
            state.image_tool = true;
            self.save_state(&state)?;
        }
        Ok(())
    }

    fn write_line(&self, mut state: State, line: &Line) -> anyhow::Result<()> {
        anyhow::ensure!(!line.api_key.trim().is_empty(), "缺少可用的中转密钥");
        let mut config = read_json(&self.settings)?;
        let before = config.clone();
        let mut env = env_of(&config)?;
        if !is_ours(&config) {
            // 现在的值就是用户自己的设置：先存好再改，改到一半失败也能放回。
            state.env = MANAGED_ENV
                .iter()
                .filter_map(|name| Some(((*name).to_string(), env.get(*name)?.clone())))
                .collect();
            state.helper = config.get(HELPER).cloned();
        }
        state.saved = true;
        self.save_state(&state)?;

        let wanted = wanted_env(line);
        for name in MANAGED_ENV {
            match wanted.iter().find(|(wanted, _)| wanted == name) {
                Some((_, value)) => {
                    env.insert((*name).into(), json!(value));
                }
                None => {
                    env.remove(*name);
                }
            }
        }
        config.insert("env".into(), Value::Object(env));
        config.remove(HELPER);
        if config == before {
            return Ok(());
        }
        write_json(&self.settings, &config)
    }

    fn put_back(&self, mut state: State) -> anyhow::Result<()> {
        if state.saved {
            let mut config = read_json(&self.settings)?;
            // 用户或别的工具在这期间换过线路的话不去覆盖。
            if is_ours(&config) {
                let mut env = env_of(&config)?;
                for name in MANAGED_ENV {
                    env.remove(*name);
                }
                env.append(&mut state.env);
                if env.is_empty() {
                    config.remove("env");
                } else {
                    config.insert("env".into(), Value::Object(env));
                }
                if let Some(helper) = state.helper.take() {
                    config.insert(HELPER.into(), helper);
                }
                write_json(&self.settings, &config)?;
            }
        }
        state.saved = false;
        state.env = Map::new();
        state.helper = None;
        self.save_state(&state)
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

pub(crate) fn read_json(path: &Path) -> anyhow::Result<Map<String, Value>> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(error).with_context(|| format!("读取 {} 失败", path.display())),
    };
    let text = text.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return Ok(Map::new());
    }
    serde_json::from_str(text).with_context(|| format!("{} 不是有效的 JSON，没有改动", path.display()))
}

pub(crate) fn write_json(path: &Path, config: &Map<String, Value>) -> anyhow::Result<()> {
    let existed = path.exists();
    crate::settings::atomic_write(path, serde_json::to_string_pretty(config)?.as_bytes())?;
    if !existed {
        private_file(path);
    }
    Ok(())
}

fn env_of(config: &Map<String, Value>) -> anyhow::Result<Map<String, Value>> {
    match config.get("env") {
        None | Some(Value::Null) => Ok(Map::new()),
        Some(Value::Object(env)) => Ok(env.clone()),
        Some(_) => anyhow::bail!("Claude Code 配置里的 env 不是一组键值，没有改动"),
    }
}

fn base_url(config: &Map<String, Value>) -> &str {
    config
        .get("env")
        .and_then(|env| env.get(BASE_URL_ENV))
        .and_then(Value::as_str)
        .map(|url| url.trim().trim_end_matches('/'))
        .unwrap_or_default()
}

fn is_ours(config: &Map<String, Value>) -> bool {
    base_url(config) == BASE_URL
}

fn is_other_line(config: &Map<String, Value>) -> bool {
    !base_url(config).is_empty() && !is_ours(config)
}

/// 文件里有密钥：只让当前用户读写（Windows 用户目录本来就只有本人能读）。
pub(crate) fn private_file(path: &Path) {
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

    fn line(settings: Option<&str>) -> (tempfile::TempDir, ClaudeLine) {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(".claude").join("settings.json");
        if let Some(text) = settings {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
        }
        let line = ClaudeLine::new((path, temp.path().join(".claude.json")), &temp.path().join("data"));
        (temp, line)
    }

    fn read(path: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn turning_it_on_replaces_another_line_and_turning_it_off_brings_it_back() {
        let original = json!({
            "permissions": { "allow": ["Bash(ls:*)"] },
            "apiKeyHelper": "/usr/local/bin/helper",
            "env": {
                "ANTHROPIC_BASE_URL": "https://other.example.com",
                "ANTHROPIC_AUTH_TOKEN": "other",
                "ANTHROPIC_MODEL": "glm-5",
                "MY_VAR": "1",
            },
        });
        let (_temp, line) = line(Some(&original.to_string()));
        line.refresh(Some(&Line::claude("sk-one"))).unwrap();
        assert_eq!(read(&line.settings), original, "没在页面上用过的人不动");

        line.set_keep(true, Some(&Line::claude(" sk-one "))).unwrap();
        let config = read(&line.settings);
        assert_eq!(
            config["env"],
            json!({
                "ANTHROPIC_BASE_URL": BASE_URL,
                "ANTHROPIC_AUTH_TOKEN": "sk-one",
                "ANTHROPIC_API_KEY": "",
                "ANTHROPIC_DEFAULT_HAIKU_MODEL": SMALL_MODEL,
                "MY_VAR": "1",
            })
        );
        assert!(config.get("apiKeyHelper").is_none());
        assert_eq!(config["permissions"], original["permissions"], "其它设置原样保留");
        assert!(line.active());

        // 换密钥、重复打开：原值不能被我们自己写的线路覆盖。
        line.refresh(Some(&Line::claude("sk-two"))).unwrap();
        line.set_keep(true, Some(&Line::claude("sk-three"))).unwrap();
        assert_eq!(read(&line.settings)["env"]["ANTHROPIC_AUTH_TOKEN"], "sk-three");

        line.set_keep(false, None).unwrap();
        assert_eq!(read(&line.settings), original, "关掉后和原来一样");
        assert!(!line.keep() && !line.active());
        line.refresh(Some(&Line::claude("sk-four"))).unwrap();
        assert_eq!(read(&line.settings), original);
    }

    #[test]
    fn domestic_models_take_over_every_model_slot_and_leave_no_trace() {
        let original = json!({ "model": "opus", "env": { "MY_VAR": "1" } });
        let (_temp, line) = line(Some(&original.to_string()));
        assert!(!line.in_use());
        line.set_keep(true, Some(&Line::with_models("sk-cn", "glm-5.4", "deepseek-v4.1-flash"))).unwrap();
        assert!(line.in_use());
        assert_eq!(
            read(&line.settings)["env"],
            json!({
                "ANTHROPIC_BASE_URL": BASE_URL,
                "ANTHROPIC_AUTH_TOKEN": "sk-cn",
                "ANTHROPIC_API_KEY": "",
                "ANTHROPIC_MODEL": "glm-5.4",
                "ANTHROPIC_DEFAULT_OPUS_MODEL": "glm-5.4",
                "ANTHROPIC_DEFAULT_SONNET_MODEL": "glm-5.4",
                "ANTHROPIC_DEFAULT_FABLE_MODEL": "glm-5.4",
                "ANTHROPIC_DEFAULT_HAIKU_MODEL": "deepseek-v4.1-flash",
                "MY_VAR": "1",
            })
        );
        // 切回 Claude：国产模型的型号一个都不能留下。
        line.refresh(Some(&Line::claude("sk-claude"))).unwrap();
        let env = read(&line.settings)["env"].clone();
        assert_eq!(env["ANTHROPIC_AUTH_TOKEN"], "sk-claude");
        assert!(!env.to_string().contains("glm") && !env.to_string().contains("deepseek"));
        line.set_keep(false, None).unwrap();
        assert_eq!(read(&line.settings), original);
    }

    #[test]
    fn missing_file_is_created_and_signing_out_then_in_brings_the_line_back() {
        let (_temp, line) = line(None);
        line.set_keep(true, Some(&Line::claude("sk-one"))).unwrap();
        assert!(line.active());
        #[cfg(unix)]
        for path in [&line.settings, &line.state] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        line.restore().unwrap();
        assert_eq!(read(&line.settings), json!({}));
        line.refresh(Some(&Line::claude("sk-one"))).unwrap();
        assert!(line.active(), "重新登录后自动恢复");
        line.refresh(None).unwrap();
        assert!(!line.active(), "账号不能用 Claude 了就放回原来的设置");
    }

    #[test]
    fn a_line_the_user_picked_later_and_broken_files_are_left_alone() {
        let other = r#"{"env":{"ANTHROPIC_BASE_URL":"https://other.example.com"}}"#;
        let (_temp, line) = line(None);
        line.set_keep(true, Some(&Line::claude("sk-one"))).unwrap();
        std::fs::write(&line.settings, other).unwrap();
        line.refresh(Some(&Line::claude("sk-two"))).unwrap();
        assert_eq!(std::fs::read_to_string(&line.settings).unwrap(), other, "自动刷新不抢回来");
        line.set_keep(false, None).unwrap();
        assert_eq!(std::fs::read_to_string(&line.settings).unwrap(), other);

        for broken in ["{ not json", r#"{"env":"oops"}"#] {
            let (_temp, line) = self::line(Some(broken));
            assert!(line.set_keep(true, Some(&Line::claude("sk-one"))).is_err());
            assert_eq!(std::fs::read_to_string(&line.settings).unwrap(), broken);
        }
    }

    #[test]
    fn onboarding_is_skipped_only_when_claude_code_was_never_opened() {
        let (_temp, line) = line(None);
        line.skip_onboarding().unwrap();
        assert_eq!(read(&line.onboarding), json!({ "hasCompletedOnboarding": true }));
        let used = r#"{"numStartups":7,"hasCompletedOnboarding":true}"#;
        std::fs::write(&line.onboarding, used).unwrap();
        line.skip_onboarding().unwrap();
        assert_eq!(std::fs::read_to_string(&line.onboarding).unwrap(), used);
    }

    #[test]
    fn image_tool_follows_the_line_and_respects_the_user() {
        let (_temp, line) = line(None);
        std::fs::write(&line.onboarding, json!({ "numStartups": 3, "mcpServers": { "mine": { "command": "x" } } }).to_string()).unwrap();
        let body = |program: &str| {
            crate::image_mcp::mcp_toml_body(Path::new(program), Path::new("/state"), &crate::tools::ToolId::Claude).unwrap()
        };
        let tool = || read(&line.onboarding)["mcpServers"][crate::image_mcp::SERVER_ID].clone();

        line.sync_image_tool(None, true).unwrap();
        assert_eq!(tool(), Value::Null);
        line.sync_image_tool(Some(&body("/old/app")), false).unwrap();
        assert_eq!(tool()["command"], "/old/app");
        assert_eq!(tool()["args"][0], crate::image_mcp::MCP_FLAG);
        // 应用挪了位置：路径跟着改；别的内容不动。
        line.sync_image_tool(Some(&body("/new/app")), false).unwrap();
        assert_eq!(tool()["command"], "/new/app");
        assert_eq!((&read(&line.onboarding)["numStartups"], &read(&line.onboarding)["mcpServers"]["mine"]["command"]), (&json!(3), &json!("x")));

        // 用户自己拿掉的，后台刷新不加回来；再点一次接入才加。
        crate::agent_mcp::save_at(crate::agent_mcp::McpAgent::Claude, &line.onboarding, crate::image_mcp::SERVER_ID, None).unwrap();
        line.sync_image_tool(Some(&body("/new/app")), false).unwrap();
        assert_eq!(tool(), Value::Null);
        line.sync_image_tool(Some(&body("/new/app")), true).unwrap();
        assert_eq!(tool()["command"], "/new/app");
        // 写线路、放回原设置都不影响这条记录。
        line.set_keep(true, Some(&Line::claude("sk-one"))).unwrap();
        line.set_keep(false, None).unwrap();
        line.sync_image_tool(None, false).unwrap();
        assert_eq!(tool(), Value::Null);

        // 用户自己在「MCP」页加的：不归这里管，关掉生图时留着。
        crate::agent_mcp::save_at(crate::agent_mcp::McpAgent::Claude, &line.onboarding, crate::image_mcp::SERVER_ID, Some(&body("/new/app"))).unwrap();
        line.sync_image_tool(Some(&body("/new/app")), false).unwrap();
        line.sync_image_tool(None, false).unwrap();
        assert_eq!(tool()["command"], "/new/app");
    }
}
