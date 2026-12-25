//! imgenai 分发版：让 Claude 桌面版走 imgenai 线路，并从客户端里打开它。
//!
//! 桌面版官方支持「第三方推理」（claude.com/docs/third-party/claude-desktop）：数据目录 `Claude-3p` 里的
//! `configLibrary` 放着若干份配置，`_meta.json` 的 `appliedId` 指着正在用的那一份。
//!
//! - 只加一份自己的配置并设为正在用的；用户原有的配置文件不动，只记下原来用的是哪份，恢复时指回去。
//! - 密钥写的是明文，桌面版下次启动时会自己用系统安全存储加密（官方 data-storage 文档），
//!   所以要不要重写看的是「上次写入内容」的哈希，不能和文件里的密钥比。
//! - 桌面版只在启动时读配置：正开着的话要先退出再打开。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::claude_auto_takeover::{ClaudeProcess, ClaudeScan, ExitStage, InstanceKind, reap_children, request_exit, scan_now};
use crate::imgenai_claude_line::{BASE_URL, private_file, read_json, write_json};

/// 我们那份配置的编号：桌面版要求是 UUID 的样子，最后一段是 "imgena" 的十六进制。
const PROFILE_ID: &str = "00000000-0000-4000-8000-696d67656e61";
const PROFILE_NAME: &str = "imgenai";
const META_FILE: &str = "_meta.json";
const STATE_FILE: &str = "claude-desktop.json";

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct State {
    /// 在页面上接入过、之后也没有点恢复：没用过的人不动他的配置。
    used: bool,
    /// 接入之前各个目录里正在用的是哪份配置（没有就是 null）。键是 `configLibrary` 的路径。
    saved: BTreeMap<String, Option<String>>,
    /// 上次写入内容的哈希。
    written: String,
}

/// 管理桌面版配置里的 imgenai 线路。`data_dir` 是账户拓展的数据目录。
pub struct ClaudeDesktop {
    libraries: Vec<PathBuf>,
    state: PathBuf,
}

/// 桌面版放第三方配置的目录。Windows 10 上早先装的商店包，数据可能留在包自己的目录里，有的话一起写；
/// 没有的不去建，建了桌面版反而会改用那里。
pub fn default_libraries() -> Vec<PathBuf> {
    let Some(dirs) = crate::user_dirs::BaseDirs::new() else {
        return Vec::new();
    };
    let base = if cfg!(windows) { dirs.data_local_dir() } else { dirs.config_dir() };
    let mut roots = vec![base.join("Claude-3p")];
    if cfg!(windows) {
        roots.extend(package_roots(&base.join("Packages")));
    }
    roots.into_iter().map(|root| root.join("configLibrary")).collect()
}

fn package_roots(packages: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(packages) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            name.starts_with("Claude_") || name.starts_with("AnthropicPBC.Claude_")
        })
        .map(|entry| entry.path().join("LocalCache").join("Local").join("Claude-3p"))
        .filter(|root| root.is_dir())
        .collect()
}

/// 用国产模型时关掉的内置工具。这几组只用来管理桌面版自己（归档对话、整理侧栏、开窗口），
/// 说明很长，每个新对话都要按量付费带上一遍。
const DOMESTIC_DISABLED_TOOLS: [&str; 5] = [
    "mcp__ccd_session_mgmt",
    "mcp__ccd_sidebar",
    "mcp__ccd_host",
    "mcp__ccd_window",
    "mcp__ccd_settings",
];

/// 桌面版走哪条线路：密钥、型号列表，以及要不要关掉只有 Claude 才配合得了的功能。
#[derive(Debug, Clone, PartialEq)]
pub struct DesktopLine {
    api_key: String,
    /// 只列能用的，第一个是默认型号。
    models: Vec<Value>,
    claude: bool,
}

/// 国产模型在桌面版里的一项：`name` 是发给中转的代号，`label` 是菜单里显示的真名。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DesktopModel {
    pub name: String,
    pub label: String,
    /// 桌面版派子任务、起标题时只说要哪一档，标了那一档的型号来做。
    pub tier: Option<String>,
}

impl DesktopLine {
    /// Claude 套餐。
    pub fn claude(api_key: &str, models: &[String]) -> Self {
        Self { api_key: api_key.trim().into(), models: models.iter().map(|model| json!(model)).collect(), claude: true }
    }

    /// 国产模型。
    pub fn domestic(api_key: &str, models: &[DesktopModel]) -> Self {
        let models = models
            .iter()
            .map(|model| {
                let mut entry = json!({ "name": model.name, "labelOverride": model.label });
                if let Some(tier) = &model.tier {
                    entry["anthropicFamilyTier"] = json!(tier);
                }
                entry
            })
            .collect();
        Self { api_key: api_key.trim().into(), models, claude: false }
    }
}

fn profile(line: &DesktopLine) -> Map<String, Value> {
    let mut profile = Map::new();
    profile.insert("inferenceProvider".into(), json!("gateway"));
    profile.insert("inferenceCredentialKind".into(), json!("static"));
    profile.insert("inferenceGatewayBaseUrl".into(), json!(BASE_URL));
    profile.insert("inferenceGatewayApiKey".into(), json!(line.api_key));
    profile.insert("inferenceGatewayAuthScheme".into(), json!("bearer"));
    // 直接进第三方模式，不停在 Anthropic 登录页，以前选过官方登录也一样。
    profile.insert("disableDeploymentModeChooser".into(), json!(true));
    // 不写的话，对话里读网页会被桌面版自己全部拦下。
    profile.insert("coworkEgressAllowedHosts".into(), json!(["*"]));
    if !line.models.is_empty() {
        profile.insert("inferenceModels".into(), json!(line.models));
    }
    if !line.claude {
        // 自动模式要靠 Claude 审查每一步操作，按需加载工具也要上游配合；换成别的模型时按官方文档关掉。
        profile.insert("autoModeEnabled".into(), json!(false));
        profile.insert("toolSearchEnabled".into(), json!(false));
        let tools: Vec<Value> = DOMESTIC_DISABLED_TOOLS.iter().map(|tool| json!({ "tool": tool })).collect();
        profile.insert("disabledBuiltinTools".into(), json!(tools));
    }
    profile
}

impl ClaudeDesktop {
    pub fn new(libraries: Vec<PathBuf>, data_dir: &Path) -> Self {
        Self { libraries, state: data_dir.join(STATE_FILE) }
    }

    /// 桌面版下次启动用的是不是 imgenai 线路。
    pub fn connected(&self) -> bool {
        self.libraries.iter().any(|library| is_applied(library))
    }

    /// 接入：写好配置并设为正在用的。返回内容有没有变（变了的话，开着的桌面版要重启才生效）。
    pub fn connect(&self, line: &DesktopLine) -> anyhow::Result<bool> {
        let mut state = self.load_state();
        state.used = true;
        self.write(state, line)
    }

    /// 现在接入的话要不要改文件。
    pub fn up_to_date(&self, line: &DesktopLine) -> bool {
        self.connected() && self.load_state().written == fingerprint(&profile(line))
    }

    /// 刷新账号状态时调用：密钥或可用型号变了就更新；这条线路不能用了（`None`）就恢复原来的配置。
    /// 没接入过，或者用户后来在桌面版里自己换成了别的配置时什么也不做。
    pub fn refresh(&self, line: Option<&DesktopLine>) -> anyhow::Result<()> {
        let state = self.load_state();
        if !state.used {
            return Ok(());
        }
        let Some(line) = line else {
            return self.put_back(state);
        };
        if !state.saved.is_empty() && !self.connected() {
            return Ok(());
        }
        self.write(state, line).map(drop)
    }

    /// 页面上点「恢复原设置」：以后也不再自动写。
    pub fn disconnect(&self) -> anyhow::Result<()> {
        let mut state = self.load_state();
        state.used = false;
        self.put_back(state)
    }

    /// 退出登录、卸载时调用：恢复原来的配置，「接入过」的记录留着，重新登录后自动接回来。
    pub fn restore(&self) -> anyhow::Result<()> {
        self.put_back(self.load_state())
    }

    fn write(&self, mut state: State, line: &DesktopLine) -> anyhow::Result<bool> {
        anyhow::ensure!(!line.api_key.is_empty(), "缺少可用的中转密钥");
        let profile = profile(line);
        let hash = fingerprint(&profile);
        if state.written == hash && !self.libraries.is_empty() && self.libraries.iter().all(|library| is_applied(library)) {
            self.save_state(&state)?;
            return Ok(false);
        }
        // 先全部读出来：有一份解析不了就一份都不改。
        let mut metas = Vec::new();
        for library in &self.libraries {
            let meta = read_json(&library.join(META_FILE))?;
            anyhow::ensure!(
                meta.get("entries").is_none_or(Value::is_array),
                "{} 里的 entries 不是列表，没有改动",
                library.join(META_FILE).display()
            );
            let applied = applied_id(&meta).map(str::to_string);
            if applied.as_deref() != Some(PROFILE_ID) {
                state.saved.insert(library.display().to_string(), applied);
            }
            metas.push((library, meta));
        }
        state.written = hash;
        self.save_state(&state)?;
        for (library, mut meta) in metas {
            std::fs::create_dir_all(library).with_context(|| format!("新建 {} 失败", library.display()))?;
            write_json(&profile_path(library), &profile)?;
            private_file(&profile_path(library));
            if let Some(entries) = meta.entry("entries").or_insert_with(|| json!([])).as_array_mut()
                && !entries.iter().any(is_our_entry)
            {
                entries.push(json!({ "id": PROFILE_ID, "name": PROFILE_NAME }));
            }
            meta.insert("appliedId".into(), json!(PROFILE_ID));
            write_json(&library.join(META_FILE), &meta)?;
        }
        Ok(true)
    }

    fn put_back(&self, mut state: State) -> anyhow::Result<()> {
        for library in &self.libraries {
            let path = library.join(META_FILE);
            let mut meta = read_json(&path)?;
            let before = meta.clone();
            // 用户后来自己换成了别的配置就不去动他的选择，只收走我们那份。
            if applied_id(&meta) == Some(PROFILE_ID) {
                match state.saved.get(&library.display().to_string()).cloned().flatten() {
                    Some(id) => meta.insert("appliedId".into(), json!(id)),
                    None => meta.remove("appliedId"),
                };
            }
            if let Some(entries) = meta.get_mut("entries").and_then(Value::as_array_mut) {
                entries.retain(|entry| !is_our_entry(entry));
                if entries.is_empty() {
                    meta.remove("entries");
                }
            }
            if meta.is_empty() {
                remove_if_exists(&path)?;
            } else if meta != before {
                write_json(&path, &meta)?;
            }
            // 里面有密钥，不留在用户机器上。
            remove_if_exists(&profile_path(library))?;
        }
        state.saved.clear();
        state.written.clear();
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
        crate::settings::atomic_write(&self.state, &bytes)
    }
}

fn profile_path(library: &Path) -> PathBuf {
    library.join(format!("{PROFILE_ID}.json"))
}

fn applied_id(meta: &Map<String, Value>) -> Option<&str> {
    meta.get("appliedId").and_then(Value::as_str)
}

fn is_applied(library: &Path) -> bool {
    profile_path(library).is_file()
        && read_json(&library.join(META_FILE)).is_ok_and(|meta| applied_id(&meta) == Some(PROFILE_ID))
}

fn is_our_entry(entry: &Value) -> bool {
    entry.get("id").and_then(Value::as_str) == Some(PROFILE_ID)
}

fn fingerprint(profile: &Map<String, Value>) -> String {
    format!("{:x}", Sha256::digest(Value::Object(profile.clone()).to_string()))
}

fn remove_if_exists(path: &Path) -> anyhow::Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(error).with_context(|| format!("删除 {} 失败", path.display()))
        }
        _ => Ok(()),
    }
}

// ---------------------------------------------------------------- 打开桌面版

/// 本机的桌面版；没装返回 None。Windows 上要问系统应用包服务，可能要几秒。
pub fn find_app() -> anyhow::Result<Option<PathBuf>> {
    let path = claude_local::desktop::source_app(Instant::now() + Duration::from_secs(12))?;
    // 商店版只能拿到启动别名时，它是个重解析点，`is_file` 会说不是文件。
    Ok(std::fs::symlink_metadata(&path).is_ok().then_some(path))
}

/// 桌面版是不是开着。清单读不到时当作开着，免得改了配置却不提醒重启。
pub fn running(app: &Path) -> bool {
    is_running(&only_app(scan_now(), app))
}

/// 退出正开着的桌面版：先请它自己退，几秒后还在（Windows 关窗口只是缩到托盘）再强制结束。
pub fn quit(app: &Path) -> anyhow::Result<()> {
    for (stage, budget) in [(ExitStage::Graceful, 5), (ExitStage::Kill, 6)] {
        let scan = only_app(scan_now(), app);
        for (process, kind) in &scan.mains {
            if *kind != InstanceKind::EnhancedCopy {
                request_exit(process.pid, &process.command_line, stage);
            }
        }
        if stage == ExitStage::Kill {
            reap_children(&scan);
        }
        let deadline = Instant::now() + Duration::from_secs(budget);
        while Instant::now() < deadline {
            if !running(app) {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
    anyhow::bail!("桌面版没有退出，请在托盘图标上右键退出后再试")
}

fn is_running(scan: &ClaudeScan) -> bool {
    !scan.ok || scan.unreadable || scan.any_non_copy_running()
}

/// macOS 的清单是按名字找的，Claude Science 这类名字相近的应用也在里面，只留桌面版自己的进程。
fn only_app(mut scan: ClaudeScan, app: &Path) -> ClaudeScan {
    if cfg!(target_os = "macos") {
        let inside = format!("{}/Contents/", app.display());
        let ours = |process: &ClaudeProcess| process.command_line.starts_with(&inside);
        scan.mains.retain(|(process, _)| ours(process));
        scan.children.retain(ours);
    }
    scan
}

pub fn open(app: &Path) -> anyhow::Result<()> {
    claude_local::launch_claude(app, |_| {})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn desktop(meta: Option<Value>) -> (tempfile::TempDir, ClaudeDesktop) {
        let temp = tempfile::tempdir().unwrap();
        let library = temp.path().join("Claude-3p").join("configLibrary");
        if let Some(meta) = meta {
            std::fs::create_dir_all(&library).unwrap();
            std::fs::write(library.join(META_FILE), meta.to_string()).unwrap();
        }
        let desktop = ClaudeDesktop::new(vec![library], &temp.path().join("data"));
        (temp, desktop)
    }

    fn read(path: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    fn claude(key: &str, names: &[&str]) -> DesktopLine {
        DesktopLine::claude(key, &names.iter().map(|name| name.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn a_fresh_install_gets_our_profile_and_restoring_leaves_nothing_behind() {
        let (_temp, desktop) = desktop(None);
        let library = desktop.libraries[0].clone();
        let one = claude(" sk-one ", &["claude-opus-5-5", "claude-sonnet-5-5"]);
        desktop.refresh(Some(&one)).unwrap();
        assert!(!library.exists(), "没在页面上接入过的人不动");

        assert!(desktop.connect(&one).unwrap());
        assert_eq!(
            read(&profile_path(&library)),
            json!({
                "inferenceProvider": "gateway",
                "inferenceCredentialKind": "static",
                "inferenceGatewayBaseUrl": BASE_URL,
                "inferenceGatewayApiKey": "sk-one",
                "inferenceGatewayAuthScheme": "bearer",
                "disableDeploymentModeChooser": true,
                "coworkEgressAllowedHosts": ["*"],
                "inferenceModels": ["claude-opus-5-5", "claude-sonnet-5-5"],
            })
        );
        assert_eq!(
            read(&library.join(META_FILE)),
            json!({ "appliedId": PROFILE_ID, "entries": [{ "id": PROFILE_ID, "name": "imgenai" }] })
        );
        assert!(desktop.connected());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(profile_path(&library)).unwrap().permissions().mode() & 0o777, 0o600);
        }

        desktop.disconnect().unwrap();
        assert_eq!(std::fs::read_dir(&library).unwrap().count(), 0, "恢复后不留密钥和空配置");
        desktop.refresh(Some(&one)).unwrap();
        assert!(!desktop.connected(), "点了恢复就不再自动写");
    }

    #[test]
    fn the_users_own_profile_is_kept_and_applied_again_afterwards() {
        let own = "ac4005bb-ed92-4c29-a256-244569d2fea8";
        let original = json!({ "appliedId": own, "entries": [{ "id": own, "name": "Default" }] });
        let (_temp, desktop) = desktop(Some(original.clone()));
        let library = desktop.libraries[0].clone();
        let own_file = library.join(format!("{own}.json"));
        std::fs::write(&own_file, "{\"inferenceProvider\":\"gateway\"}").unwrap();

        let (one, two) = (claude("sk-one", &["claude-opus-5-5"]), claude("sk-two", &["claude-opus-5-5"]));
        desktop.connect(&one).unwrap();
        // 换密钥、重复接入：原来用的那份不能被我们自己的编号盖掉。
        desktop.connect(&two).unwrap();
        let meta = read(&library.join(META_FILE));
        assert_eq!(meta["appliedId"], PROFILE_ID);
        assert_eq!(meta["entries"].as_array().unwrap().len(), 2);

        desktop.restore().unwrap();
        assert_eq!(read(&library.join(META_FILE)), original);
        assert_eq!(std::fs::read_to_string(&own_file).unwrap(), "{\"inferenceProvider\":\"gateway\"}");
        assert!(!profile_path(&library).exists());

        desktop.refresh(Some(&two)).unwrap();
        assert!(desktop.connected(), "重新登录后自动接回来");
        desktop.refresh(None).unwrap();
        assert_eq!(read(&library.join(META_FILE)), original, "账号不能用 Claude 了就恢复原来的");
    }

    #[test]
    fn a_key_the_app_encrypted_is_not_rewritten_until_something_changes() {
        let (_temp, desktop) = desktop(None);
        let path = profile_path(&desktop.libraries[0]);
        let opus = claude("sk-one", &["claude-opus-5-5"]);
        desktop.connect(&opus).unwrap();
        let mut encrypted = read(&path);
        encrypted["inferenceGatewayApiKey"] = json!("__sealed");
        std::fs::write(&path, encrypted.to_string()).unwrap();

        desktop.refresh(Some(&opus)).unwrap();
        assert!(desktop.up_to_date(&opus) && !desktop.connect(&opus).unwrap());
        assert_eq!(read(&path), encrypted, "内容没变就不碰桌面版加密过的密钥");

        let more = claude("sk-one", &["claude-opus-5-5", "claude-fable-5"]);
        assert!(!desktop.up_to_date(&more));
        desktop.refresh(Some(&more)).unwrap();
        assert_eq!(read(&path)["inferenceGatewayApiKey"], "sk-one");
        assert_eq!(read(&path)["inferenceModels"], json!(["claude-opus-5-5", "claude-fable-5"]));
    }

    #[test]
    fn a_profile_the_user_picked_later_and_broken_files_are_left_alone() {
        let (_temp, desktop) = desktop(None);
        let library = desktop.libraries[0].clone();
        let (one, two) = (claude("sk-one", &["claude-opus-5-5"]), claude("sk-two", &["claude-opus-5-5"]));
        desktop.connect(&one).unwrap();
        let other = "11111111-1111-4111-8111-111111111111";
        let picked = json!({
            "appliedId": other,
            "entries": [{ "id": PROFILE_ID, "name": "imgenai" }, { "id": other, "name": "mine" }],
        });
        std::fs::write(library.join(META_FILE), picked.to_string()).unwrap();
        desktop.refresh(Some(&two)).unwrap();
        assert_eq!(read(&library.join(META_FILE)), picked, "自动刷新不抢回来");
        desktop.disconnect().unwrap();
        assert_eq!(
            read(&library.join(META_FILE)),
            json!({ "appliedId": other, "entries": [{ "id": other, "name": "mine" }] })
        );

        for broken in ["{ not json", r#"{"entries":"oops"}"#] {
            let (_temp, desktop) = self::desktop(None);
            let meta = desktop.libraries[0].join(META_FILE);
            std::fs::create_dir_all(&desktop.libraries[0]).unwrap();
            std::fs::write(&meta, broken).unwrap();
            assert!(desktop.connect(&one).is_err());
            assert_eq!(std::fs::read_to_string(&meta).unwrap(), broken);
            assert!(!profile_path(&desktop.libraries[0]).exists());
        }
    }

    #[test]
    fn domestic_models_show_their_real_names_and_switching_back_leaves_no_trace() {
        let (_temp, desktop) = desktop(None);
        let path = profile_path(&desktop.libraries[0]);
        let plan = claude("sk-claude", &["claude-opus-5-5"]);
        desktop.connect(&plan).unwrap();
        let before = read(&path);
        assert!(["autoModeEnabled", "toolSearchEnabled", "disabledBuiltinTools"].iter().all(|key| before.get(key).is_none()), "Claude 套餐照旧");

        let model = |name: &str, label: &str, tier: Option<&str>| DesktopModel {
            name: name.into(),
            label: label.into(),
            tier: tier.map(str::to_string),
        };
        let domestic = DesktopLine::domestic("sk-cn", &[model("code-1", "Model One", Some("opus")), model("code-2", "Model Two", None)]);
        assert!(!desktop.up_to_date(&domestic));
        desktop.connect(&domestic).unwrap();
        let written = read(&path);
        assert_eq!(written["inferenceGatewayApiKey"], "sk-cn");
        assert_eq!(
            written["inferenceModels"],
            json!([
                { "name": "code-1", "labelOverride": "Model One", "anthropicFamilyTier": "opus" },
                { "name": "code-2", "labelOverride": "Model Two" },
            ])
        );
        assert_eq!((&written["autoModeEnabled"], &written["toolSearchEnabled"]), (&json!(false), &json!(false)));
        let disabled = written["disabledBuiltinTools"].as_array().unwrap();
        assert!(disabled.contains(&json!({ "tool": "mcp__ccd_session_mgmt" })));
        // 联网搜索国产模型也能用，不能关
        assert!(!disabled.contains(&json!({ "tool": "WebSearch" })));

        desktop.connect(&plan).unwrap();
        assert_eq!(read(&path), before);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn other_apps_with_a_similar_name_are_never_asked_to_quit() {
        let science = "11 /Applications/Claude Science.app/Contents/MacOS/Claude Science\n\
            12 /Applications/Claude Science.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=gpu\n";
        let desktop = "13 /Applications/Claude.app/Contents/MacOS/Claude\n";
        let scan = |listing: &str| {
            only_app(ClaudeScan::from_listing(Some(listing), Path::new("/nowhere")), Path::new("/Applications/Claude.app"))
        };
        assert!(!is_running(&scan(science)));
        let both = scan(&format!("{science}{desktop}"));
        assert!(is_running(&both) && both.children.is_empty());
        assert_eq!(both.mains.iter().map(|(process, _)| process.pid).collect::<Vec<_>>(), vec![13]);
        assert!(is_running(&ClaudeScan::default()), "清单读不到时当作开着");
    }

    #[test]
    fn store_packages_are_used_only_when_they_already_hold_the_data() {
        let temp = tempfile::tempdir().unwrap();
        let with_data = temp.path().join("Claude_pzs8sxrjxfjjc/LocalCache/Local/Claude-3p");
        std::fs::create_dir_all(&with_data).unwrap();
        std::fs::create_dir_all(temp.path().join("AnthropicPBC.Claude_x/LocalCache/Local")).unwrap();
        std::fs::create_dir_all(temp.path().join("ClaudeFork_x/LocalCache/Local/Claude-3p")).unwrap();
        assert_eq!(package_roots(temp.path()), vec![with_data]);
    }
}
