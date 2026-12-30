//! imgenai 分发版：按 Google 官方企业网关模式启动 Antigravity 桌面版与 `agy` CLI。
//!
//! 只使用 Google 官方文档化的 `AGY_LLM_GATEWAY_*` 环境变量将推理请求指向 `https://api.imgenai.net`
//! （Google 原生 `genai` 协议，完整支持 PDF 附件、多模态与思考签名），不修改 Antigravity 自身的任何配置文件或系统提示词；退出后按常规方式重新打开
//! Antigravity 即可恢复原有的 Google 登录状态。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::Serialize;

/// 官方企业网关地址：不带 `/v1` 或 `/v1beta` 后缀，Antigravity 会自动拼接 `/v1beta/models/...`。
pub const GATEWAY_URL: &str = "https://api.imgenai.net";
/// 官方企业网关协议类型：使用 Google 原生 `genai` 协议，支持 PDF 等内联附件与原生思考签名。
pub const GATEWAY_WIRE_PROTOCOL: &str = "genai";
/// 官方 Antigravity 企业网关模式最低桌面版版本要求（2.15.0）。
pub const MIN_DESKTOP_VERSION: (u64, u64, u64) = (2, 15, 0);
/// VS Code 官方 Google Antigravity 插件 ID（扩展目录为 `<id>-<version>`）。
pub const VSCODE_EXTENSION_ID: &str = "google.google-antigravity";
/// 当前 imgenai Gemini 分组支持的规范模型列表（用于界面展示，与 new-api 渠道 2 一致）。
pub const GATEWAY_MODELS: &[&str] = &[
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-helium",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
];
/// 传给 `AGY_LLM_GATEWAY_MODELS` 的完整变体列表。
///
/// Antigravity 企业网关模式下，裸模型 ID（如 `gemini-4-carbon`）只会被解析为单一默认思考档位
/// 且不可调节；显式列出内置的 `-low` / `-medium` / `-high` / `-xhigh` 变体后，桌面版、VS Code 插件
/// 与 `agy` CLI 均可自由切换思考深度，发往中转站的 `genai` 请求仍会自动还原为规范模型名并携带
/// `generationConfig.thinkingConfig.thinkingLevel`。
///
/// Antigravity 的网关型号表还没收录 `gemini-helium`，会把带档位的名字原样发出，中转站已按
/// `gemini-helium-low` / `-medium` / `-high` / `-xhigh` 开通，两种写法都能用。
pub const GATEWAY_MODEL_VARIANTS: &[&str] = &[
    "gemini-4-carbon-high",
    "gemini-4-carbon-medium",
    "gemini-4-carbon-low",
    "gemini-4-neon-xhigh",
    "gemini-4-neon-high",
    "gemini-4-neon-medium",
    "gemini-4-neon-low",
    "gemini-helium-xhigh",
    "gemini-helium-high",
    "gemini-helium-medium",
    "gemini-helium-low",
    "gemini-4-hydrogen-xhigh",
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-low",
    "gemini-3.8-flash-high",
    "gemini-3.8-flash-medium",
    "gemini-3.8-flash-low",
    "gemini-3-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
];

/// 给 Antigravity 用的线路：哪把密钥、哪些型号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Line {
    pub api_key: String,
    /// 国产模型的型号和名称，第一个是默认；Gemini 线路为空，用内置的那份列表。
    pub custom: Vec<(String, String)>,
}

impl Line {
    pub fn gemini(api_key: &str) -> Self {
        Self { api_key: api_key.into(), custom: Vec::new() }
    }

    fn model_ids(&self) -> String {
        if self.custom.is_empty() {
            return GATEWAY_MODEL_VARIANTS.join(",");
        }
        self.custom.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>().join(",")
    }
}

/// 本机 Antigravity 桌面版、`agy` CLI 与 VS Code（Antigravity 插件）的安装与运行探测结果。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentStatus {
    pub desktop_installed: bool,
    pub desktop_path: Option<String>,
    pub desktop_version: Option<String>,
    pub desktop_version_supported: bool,
    pub desktop_running: bool,
    pub cli_installed: bool,
    pub cli_path: Option<String>,
    pub vscode_installed: bool,
    pub vscode_path: Option<String>,
    pub vscode_running: bool,
    pub vscode_extension_installed: bool,
    pub gateway_url: String,
    pub models: Vec<String>,
}

/// 启动失败的结构化错误，供 `imgenai_account` 转成页面可识别的错误码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchError {
    pub code: &'static str,
    pub message: String,
}

impl LaunchError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

/// 组装传给 Antigravity / `agy` 的 4 个官方网关环境变量。
pub fn gateway_env(line: &Line) -> Vec<(&'static str, String)> {
    vec![
        ("AGY_LLM_GATEWAY_URL", GATEWAY_URL.to_string()),
        ("AGY_LLM_GATEWAY_API_KEY", line.api_key.trim().to_string()),
        ("AGY_LLM_GATEWAY_WIRE_PROTOCOL", GATEWAY_WIRE_PROTOCOL.to_string()),
        ("AGY_LLM_GATEWAY_MODELS", line.model_ids()),
    ]
}

/// 启动时实际传的环境变量。`line_saved`：线路已经写进 Antigravity 的用户配置文件，型号列表以文件为准
/// （环境变量会盖住文件，而它只能带型号 ID、带不了显示名称）。
fn launch_env(line: &Line, line_saved: bool) -> Vec<(&'static str, String)> {
    let mut env = gateway_env(line);
    if line_saved {
        env.retain(|(name, _)| *name != "AGY_LLM_GATEWAY_MODELS");
    }
    env
}

/// 解析形如 `2.33.0` / `2.15` / `v2.33.0-beta.1` 的版本号。
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split(['-', '+', ' ']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    Some((major, minor, patch))
}

/// 检查版本号是否满足最低要求（未知版本号返回 true，避免因无法读取版本信息误拦截）。
pub fn version_meets_min(raw: Option<&str>) -> bool {
    match raw.and_then(parse_semver) {
        Some(ver) => ver >= MIN_DESKTOP_VERSION,
        None => true,
    }
}

/// 从 macOS XML Info.plist 文本中提取 `CFBundleShortVersionString`。
pub fn extract_plist_short_version(plist_xml: &str) -> Option<String> {
    let key = "<key>CFBundleShortVersionString</key>";
    let rest = plist_xml.split_once(key)?.1;
    let start = rest.find("<string>")? + "<string>".len();
    let after = &rest[start..];
    let end = after.find("</string>")?;
    let value = after[..end].trim();
    (!value.is_empty()).then(|| value.to_string())
}

/// 探测本机 Antigravity 桌面版、`agy` CLI 与 VS Code（Antigravity 插件）状态。
pub fn detect_environment() -> EnvironmentStatus {
    let desktop = detect_desktop_executable();
    let desktop_version = desktop.as_deref().and_then(read_desktop_version);
    let desktop_version_supported = version_meets_min(desktop_version.as_deref());
    let desktop_running = desktop.as_deref().is_some_and(is_desktop_running);
    let cli = detect_cli_executable();
    let vscode = detect_vscode_executable();
    let vscode_running = vscode.as_deref().is_some_and(is_vscode_running);
    let vscode_extension_installed = detect_vscode_extension();
    EnvironmentStatus {
        desktop_installed: desktop.is_some(),
        desktop_path: desktop.map(|p| p.display().to_string()),
        desktop_version,
        desktop_version_supported,
        desktop_running,
        cli_installed: cli.is_some(),
        cli_path: cli.map(|p| p.display().to_string()),
        vscode_installed: vscode.is_some(),
        vscode_path: vscode.map(|p| p.display().to_string()),
        vscode_running,
        vscode_extension_installed,
        gateway_url: GATEWAY_URL.to_string(),
        models: GATEWAY_MODELS.iter().map(|m| (*m).to_string()).collect(),
    }
}

/// 按官方网关模式启动 Antigravity 桌面版。
///
/// - `isolated == false`：使用用户默认目录启动，保留工作区与扩展；若桌面版已在运行则拒绝，
///   因为 Electron 单实例锁会直接复用旧进程，导致新环境变量无法生效。
/// - `isolated == true`：使用独立的 `--user-data-dir`（macOS / Linux 同时隔离 `HOME`），
///   可与已登录 Google 的主窗口并存，互不干扰。
pub fn launch_desktop(line: &Line, data_dir: &Path, isolated: bool, line_saved: bool) -> Result<String, LaunchError> {
    if line.api_key.trim().is_empty() {
        return Err(LaunchError::new("NO_KEY", "缺少可用的中转密钥"));
    }
    let Some(executable) = detect_desktop_executable() else {
        return Err(LaunchError::new(
            "ANTIGRAVITY_NOT_INSTALLED",
            "未在本机检测到 Antigravity 桌面版，请先到 antigravity.google 下载安装",
        ));
    };
    let version = read_desktop_version(&executable);
    if !version_meets_min(version.as_deref()) {
        let found = version.unwrap_or_else(|| "未知版本".into());
        return Err(LaunchError::new(
            "ANTIGRAVITY_VERSION_TOO_OLD",
            format!("当前 Antigravity 版本为 {found}，企业网关模式需要 2.15.0 及以上，请先更新"),
        ));
    }
    if !isolated && is_desktop_running(&executable) {
        return Err(LaunchError::new(
            "ANTIGRAVITY_RUNNING",
            "Antigravity 正在运行，环境变量只在启动时生效。请先完全退出 Antigravity 再点启动，或勾选「独立窗口启动」",
        ));
    }

    let mut command = Command::new(&executable);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::windows_create_no_window());
    }
    for (name, value) in launch_env(line, line_saved) {
        command.env(name, value);
    }

    if isolated {
        let base = data_dir.join("antigravity-isolated");
        let userdata = base.join("userdata");
        std::fs::create_dir_all(&userdata)
            .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("创建独立窗口目录失败：{error}")))?;
        #[cfg(unix)]
        {
            let home = base.join("home");
            std::fs::create_dir_all(&home)
                .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("创建独立主目录失败：{error}")))?;
            set_private_dir_permissions(&base);
            set_private_dir_permissions(&home);
            set_private_dir_permissions(&userdata);
            command.env("HOME", &home);
        }
        command.arg(format!("--user-data-dir={}", userdata.display()));
    }

    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // 自成进程组：macOS 上客户端由开机启动项拉起时，客户端一退出 launchd 会结束同组的进程。
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let child = command
        .spawn()
        .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("启动 Antigravity 失败：{error}")))?;
    // 后台等待回收，避免在 Unix 上留下僵尸进程。
    std::thread::spawn(move || {
        let mut child = child;
        let _ = child.wait();
    });

    Ok(if isolated {
        "已以独立窗口模式启动 Antigravity（走 imgenai 网关，不影响现有窗口与 Google 登录）".into()
    } else {
        "已通过 imgenai 网关启动 Antigravity 桌面版".into()
    })
}

/// 按官方网关模式启动 VS Code，使其内置的 Google Antigravity 插件（`agy --hub`）直接继承 `AGY_LLM_GATEWAY_*` 环境变量。
///
/// - `isolated == false`：使用默认用户数据目录，保留所有工作区、主题与扩展；若 VS Code 已在运行则提示先完全退出
///   （Electron 单实例锁会直接复用旧进程，导致新环境变量无法生效）。
/// - `isolated == true`：使用独立的 `--user-data-dir` 与现有 VS Code 并存，同时保留默认 `~/.vscode/extensions`
///   （不改写 `HOME`），让已安装的 Google Antigravity 插件在新窗口里直接可用。
pub fn launch_vscode(line: &Line, data_dir: &Path, isolated: bool, line_saved: bool) -> Result<String, LaunchError> {
    if line.api_key.trim().is_empty() {
        return Err(LaunchError::new("NO_KEY", "缺少可用的中转密钥"));
    }
    let Some(executable) = detect_vscode_executable() else {
        return Err(LaunchError::new(
            "VSCODE_NOT_INSTALLED",
            "未在本机检测到 Visual Studio Code，请先安装 VS Code 并在扩展市场安装 Google Antigravity 插件",
        ));
    };
    if !isolated && is_vscode_running(&executable) {
        return Err(LaunchError::new(
            "VSCODE_RUNNING",
            "VS Code 正在运行，环境变量只在启动时生效。请先完全退出 VS Code 再点启动，或勾选「独立窗口启动」",
        ));
    }

    let mut command = Command::new(&executable);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::windows_create_no_window());
    }
    for (name, value) in launch_env(line, line_saved) {
        command.env(name, value);
    }

    if isolated {
        let userdata = data_dir.join("vscode-isolated").join("userdata");
        std::fs::create_dir_all(&userdata)
            .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("创建 VS Code 独立目录失败：{error}")))?;
        #[cfg(unix)]
        set_private_dir_permissions(&userdata);
        command.arg(format!("--user-data-dir={}", userdata.display()));
    }

    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // 自成进程组：macOS 上客户端由开机启动项拉起时，客户端一退出 launchd 会结束同组的进程。
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let child = command
        .spawn()
        .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("启动 VS Code 失败：{error}")))?;
    std::thread::spawn(move || {
        let mut child = child;
        let _ = child.wait();
    });

    let ext_installed = detect_vscode_extension();
    Ok(match (isolated, ext_installed) {
        (true, true) => "已以独立窗口模式启动 VS Code（Antigravity 插件将自动走 imgenai 网关）".into(),
        (true, false) => "已以独立窗口模式启动 VS Code（请在扩展市场安装「Google Antigravity」插件后即可免登录使用）".into(),
        (false, true) => "已通过 imgenai 网关启动 VS Code（打开左侧 Antigravity 图标即可直接使用）".into(),
        (false, false) => "已通过 imgenai 网关启动 VS Code（未检测到 Google Antigravity 插件，请在扩展市场搜索安装后使用）".into(),
    })
}

/// 按官方网关模式在新的终端窗口启动 `agy` CLI。
pub fn launch_cli(line: &Line, data_dir: &Path, line_saved: bool) -> Result<String, LaunchError> {
    if line.api_key.trim().is_empty() {
        return Err(LaunchError::new("NO_KEY", "缺少可用的中转密钥"));
    }
    let Some(executable) = detect_cli_executable() else {
        return Err(LaunchError::new(
            "AGY_CLI_NOT_INSTALLED",
            "未在本机检测到 agy 命令行，请先按官方文档安装 Antigravity CLI",
        ));
    };

    let tmp_dir = data_dir.join("tmp");
    std::fs::create_dir_all(&tmp_dir)
        .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("无法创建临时目录：{error}")))?;

    #[cfg(target_os = "macos")]
    {
        set_private_dir_permissions(&tmp_dir);
        let script = tmp_dir.join(format!("launch-agy-{}.command", unique_stamp()));
        let content = build_macos_cli_script(&script, &executable, line, line_saved);
        std::fs::write(&script, content)
            .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("写入启动脚本失败：{error}")))?;
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("设置脚本权限失败：{error}")))?;
        let status = Command::new("open")
            .arg(&script)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("无法打开终端：{error}")))?;
        if !status.success() {
            let _ = std::fs::remove_file(&script);
            return Err(LaunchError::new("LAUNCH_FAILED", "无法打开终端窗口"));
        }
        Ok("已在新的终端窗口启动 agy（走 imgenai 网关）".into())
    }

    #[cfg(target_os = "windows")]
    {
        // Windows 经由 Command::env 直接把密钥继承给新终端窗口，不把任何明文密钥写入磁盘脚本。
        let script = tmp_dir.join(format!("launch-agy-{}.cmd", unique_stamp()));
        let content = build_windows_cli_script(&executable);
        std::fs::write(&script, content)
            .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("写入启动脚本失败：{error}")))?;
        let mut command = Command::new("cmd");
        command.args(["/c", "start", "", "cmd", "/k"]).arg(&script);
        for (name, value) in launch_env(line, line_saved) {
            command.env(name, value);
        }
        command
            .spawn()
            .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("无法打开终端：{error}")))?;
        Ok("已在新的终端窗口启动 agy（走 imgenai 网关）".into())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let mut command = Command::new("x-terminal-emulator");
        command.arg("-e").arg(&executable);
        for (name, value) in launch_env(line, line_saved) {
            command.env(name, value);
        }
        command
            .spawn()
            .map_err(|error| LaunchError::new("LAUNCH_FAILED", format!("无法打开终端：{error}")))?;
        Ok("已在新的终端窗口启动 agy（走 imgenai 网关）".into())
    }
}

/// 生成 macOS `.command` 启动脚本：第一行立即删除脚本自身（避免密钥残留磁盘），再导出环境变量并 `exec agy`。
pub fn build_macos_cli_script(script_path: &Path, executable: &Path, line: &Line, line_saved: bool) -> String {
    let mut lines = vec![
        "#!/bin/zsh -l".to_string(),
        format!("rm -f -- {}", shell_quote(&script_path.display().to_string())),
    ];
    for (name, value) in launch_env(line, line_saved) {
        lines.push(format!("export {name}={}", shell_quote(&value)));
    }
    lines.push(format!("exec {}", shell_quote(&executable.display().to_string())));
    lines.push(String::new());
    lines.join("\n")
}

/// 生成 Windows `.cmd` 终端启动包装脚本（不含密钥，密钥由父进程环境变量继承）。
pub fn build_windows_cli_script(executable: &Path) -> String {
    let escaped = executable.display().to_string().replace('%', "%%");
    format!("@echo off\r\nchcp 65001 >nul\r\n\"{escaped}\"\r\n")
}

fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn unique_stamp() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default()
}

#[cfg(unix)]
fn set_private_dir_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
}

/// 查找本机 Antigravity 桌面版可执行文件。
pub fn detect_desktop_executable() -> Option<PathBuf> {
    let home = crate::user_dirs::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
    let local_appdata = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let program_files = std::env::var_os("ProgramFiles").map(PathBuf::from);
    let program_files_x86 = std::env::var_os("ProgramFiles(x86)").map(PathBuf::from);
    desktop_candidates(
        home.as_deref(),
        local_appdata.as_deref(),
        program_files.as_deref(),
        program_files_x86.as_deref(),
    )
    .into_iter()
    .find(|path| is_executable(path))
}

fn desktop_candidates(
    home: Option<&Path>,
    local_appdata: Option<&Path>,
    program_files: Option<&Path>,
    program_files_x86: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(target_os = "macos")]
    {
        let _ = (local_appdata, program_files, program_files_x86);
        candidates.push(PathBuf::from("/Applications/Antigravity.app/Contents/MacOS/Antigravity"));
        if let Some(home) = home {
            candidates.push(home.join("Applications/Antigravity.app/Contents/MacOS/Antigravity"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        let _ = home;
        if let Some(local) = local_appdata {
            candidates.push(local.join("Programs/Antigravity/Antigravity.exe"));
            candidates.push(local.join("Programs/Antigravity IDE/Antigravity IDE.exe"));
            candidates.push(local.join("Antigravity/Antigravity.exe"));
        }
        if let Some(pf) = program_files {
            candidates.push(pf.join("Antigravity/Antigravity.exe"));
            candidates.push(pf.join("Antigravity IDE/Antigravity IDE.exe"));
        }
        if let Some(pf86) = program_files_x86 {
            candidates.push(pf86.join("Antigravity/Antigravity.exe"));
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (home, local_appdata, program_files, program_files_x86);
        if let Some(found) = resolve_in_path("antigravity") {
            candidates.push(found);
        }
    }
    candidates
}

/// 查找本机 `agy` CLI 可执行文件（与 `agent_collaboration::executor` 路径约定对齐）。
pub fn detect_cli_executable() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            candidates.push(local.join("agy/bin/agy.exe"));
        }
        if let Some(home) = crate::user_dirs::BaseDirs::new() {
            candidates.push(home.home_dir().join(".local/bin/agy.exe"));
            candidates.push(home.home_dir().join(".cargo/bin/agy.exe"));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(home) = crate::user_dirs::BaseDirs::new() {
            candidates.push(home.home_dir().join(".local/bin/agy"));
            candidates.push(home.home_dir().join(".cargo/bin/agy"));
        }
        candidates.push(PathBuf::from("/opt/homebrew/bin/agy"));
        candidates.push(PathBuf::from("/usr/local/bin/agy"));
    }
    candidates
        .into_iter()
        .find(|path| is_executable(path))
        .or_else(|| resolve_in_path("agy"))
}

/// 查找本机 Visual Studio Code 可执行文件。
pub fn detect_vscode_executable() -> Option<PathBuf> {
    let home = crate::user_dirs::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf());
    let local_appdata = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let program_files = std::env::var_os("ProgramFiles").map(PathBuf::from);
    let program_files_x86 = std::env::var_os("ProgramFiles(x86)").map(PathBuf::from);
    vscode_candidates(
        home.as_deref(),
        local_appdata.as_deref(),
        program_files.as_deref(),
        program_files_x86.as_deref(),
    )
    .into_iter()
    .find(|path| is_executable(path))
}

fn vscode_candidates(
    home: Option<&Path>,
    local_appdata: Option<&Path>,
    program_files: Option<&Path>,
    program_files_x86: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(target_os = "macos")]
    {
        let _ = (local_appdata, program_files, program_files_x86);
        candidates.push(PathBuf::from("/Applications/Visual Studio Code.app/Contents/MacOS/Code"));
        candidates.push(PathBuf::from("/Applications/Visual Studio Code.app/Contents/MacOS/Electron"));
        if let Some(home) = home {
            candidates.push(home.join("Applications/Visual Studio Code.app/Contents/MacOS/Code"));
            candidates.push(home.join("Applications/Visual Studio Code.app/Contents/MacOS/Electron"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        let _ = home;
        if let Some(local) = local_appdata {
            candidates.push(local.join("Programs/Microsoft VS Code/Code.exe"));
        }
        if let Some(pf) = program_files {
            candidates.push(pf.join("Microsoft VS Code/Code.exe"));
        }
        if let Some(pf86) = program_files_x86 {
            candidates.push(pf86.join("Microsoft VS Code/Code.exe"));
        }
        if let Some(found) = resolve_in_path("Code") {
            if found.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe")) {
                candidates.push(found);
            }
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (home, local_appdata, program_files, program_files_x86);
        if let Some(found) = resolve_in_path("code") {
            candidates.push(found);
        }
    }
    candidates
}

/// 检查 `~/.vscode/extensions` 里是否已安装官方 Google Antigravity 插件。
pub fn detect_vscode_extension() -> bool {
    let Some(dirs) = crate::user_dirs::BaseDirs::new() else {
        return false;
    };
    detect_vscode_extension_in(&dirs.home_dir().join(".vscode").join("extensions"))
}

fn detect_vscode_extension_in(extensions_dir: &Path) -> bool {
    let prefix = format!("{VSCODE_EXTENSION_ID}-");
    let Ok(entries) = std::fs::read_dir(extensions_dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        (name == VSCODE_EXTENSION_ID || name.starts_with(&prefix)) && entry.path().is_dir()
    })
}

pub(crate) fn resolve_in_path(command: &str) -> Option<PathBuf> {
    let search_path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&search_path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        #[cfg(target_os = "windows")]
        {
            for ext in ["exe", "cmd", "bat"] {
                let candidate = dir.join(format!("{command}.{ext}"));
                if is_executable(&candidate) {
                    return Some(candidate);
                }
            }
        }
        let candidate = dir.join(command);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

pub(crate) fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn read_desktop_version(executable: &Path) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let info_plist = executable.parent()?.parent()?.join("Info.plist");
        if let Ok(text) = std::fs::read_to_string(&info_plist) {
            if let Some(version) = extract_plist_short_version(&text) {
                return Some(version);
            }
        }
        // 二进制 plist 兜底用 PlistBuddy 读取。
        let output = Command::new("/usr/libexec/PlistBuddy")
            .args(["-c", "Print :CFBundleShortVersionString"])
            .arg(&info_plist)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
        (!version.is_empty()).then_some(version)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = executable;
        None
    }
}

fn is_desktop_running(executable: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        let _ = executable;
        Command::new("pgrep")
            .args(["-x", "Antigravity"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let Some(image_name) = executable.file_name().and_then(|name| name.to_str()) else {
            return false;
        };
        let filter = format!("IMAGENAME eq {image_name}");
        let Ok(output) = Command::new("tasklist")
            .args(["/FI", &filter, "/NH"])
            .creation_flags(crate::windows_integration::CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        else {
            return false;
        };
        if !output.status.success() {
            return false;
        }
        let stdout = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
        stdout.contains(&image_name.to_ascii_lowercase())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = executable;
        false
    }
}

fn is_vscode_running(executable: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        let _ = executable;
        Command::new("pgrep")
            .args(["-f", "Visual Studio Code.app/Contents/MacOS/"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let Some(image_name) = executable.file_name().and_then(|name| name.to_str()) else {
            return false;
        };
        let filter = format!("IMAGENAME eq {image_name}");
        let Ok(output) = Command::new("tasklist")
            .args(["/FI", &filter, "/NH"])
            .creation_flags(crate::windows_create_no_window())
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        else {
            return false;
        };
        if !output.status.success() {
            return false;
        }
        let stdout = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
        stdout.contains(&image_name.to_ascii_lowercase())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = executable;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gateway_env_uses_verified_endpoint_and_protocol() {
        let env = gateway_env(&Line::gemini("  sk-gemini-test  "));
        assert_eq!(
            env,
            vec![
                ("AGY_LLM_GATEWAY_URL", "https://api.imgenai.net".to_string()),
                ("AGY_LLM_GATEWAY_API_KEY", "sk-gemini-test".to_string()),
                ("AGY_LLM_GATEWAY_WIRE_PROTOCOL", "genai".to_string()),
                ("AGY_LLM_GATEWAY_MODELS", GATEWAY_MODEL_VARIANTS.join(",")),
            ]
        );
        assert!(
            !GATEWAY_URL.ends_with("/v1") && !GATEWAY_URL.ends_with("/v1beta"),
            "Antigravity 会自动拼接 /v1beta/models/...，URL 不能带路径后缀"
        );
    }

    #[test]
    fn domestic_line_offers_only_its_own_models() {
        let line = Line { api_key: "sk-cn".into(), custom: vec![("glm-5.4".into(), "GLM-5.4".into()), ("qwen4-max".into(), "Qwen4 Max".into())] };
        let env = gateway_env(&line);
        assert!(env.contains(&("AGY_LLM_GATEWAY_API_KEY", "sk-cn".to_string())));
        assert!(env.contains(&("AGY_LLM_GATEWAY_MODELS", "glm-5.4,qwen4-max".to_string())));
    }

    #[test]
    fn gateway_model_variants_expose_thinking_tiers_without_cluttering_display_list() {
        // 界面展示的规范模型列表保持干净，不带思考档位后缀。
        assert_eq!(GATEWAY_MODELS.len(), 8);
        for model in GATEWAY_MODELS {
            assert!(
                !model.ends_with("-low")
                    && !model.ends_with("-medium")
                    && !model.ends_with("-high")
                    && !model.ends_with("-xhigh"),
                "展示模型列表不应包含档位后缀: {model}"
            );
        }

        // 注入给 Antigravity 的变体列表覆盖所有官方内置思考档位。
        for expected in [
            "gemini-4-carbon-low",
            "gemini-4-carbon-medium",
            "gemini-4-carbon-high",
            "gemini-4-neon-low",
            "gemini-4-neon-medium",
            "gemini-4-neon-high",
            "gemini-4-neon-xhigh",
            "gemini-helium-low",
            "gemini-helium-medium",
            "gemini-helium-high",
            "gemini-helium-xhigh",
            "gemini-4-hydrogen-low",
            "gemini-4-hydrogen-medium",
            "gemini-4-hydrogen-high",
            "gemini-4-hydrogen-xhigh",
            "gemini-3.8-flash-low",
            "gemini-3.8-flash-medium",
            "gemini-3.8-flash-high",
            "gemini-3-flash",
            "gemini-3.5-flash-lite",
            "gemini-3.1-flash-lite",
        ] {
            assert!(
                GATEWAY_MODEL_VARIANTS.contains(&expected),
                "缺少预期网关变体: {expected}"
            );
        }
        assert_eq!(GATEWAY_MODEL_VARIANTS.len(), 21);
    }

    #[test]
    fn semver_parsing_and_minimum_version_check() {
        assert_eq!(parse_semver("2.33.0"), Some((2, 33, 0)));
        assert_eq!(parse_semver("v2.15"), Some((2, 15, 0)));
        assert_eq!(parse_semver("2.14.9-beta.1"), Some((2, 14, 9)));
        assert_eq!(parse_semver(""), None);

        assert!(version_meets_min(Some("2.33.0")));
        assert!(version_meets_min(Some("2.15.0")));
        assert!(version_meets_min(Some("3.0.0")));
        assert!(!version_meets_min(Some("2.14.9")));
        assert!(!version_meets_min(Some("1.99.0")));
        assert!(version_meets_min(None), "读不到版本号时不误拦");
    }

    #[test]
    fn extract_short_version_from_xml_plist() {
        let xml = r#"
        <?xml version="1.0" encoding="UTF-8"?>
        <plist version="1.0"><dict>
            <key>CFBundleName</key><string>Antigravity</string>
            <key>CFBundleShortVersionString</key>
            <string>2.33.0</string>
        </dict></plist>
        "#;
        assert_eq!(extract_plist_short_version(xml).as_deref(), Some("2.33.0"));
        assert_eq!(extract_plist_short_version("<plist></plist>"), None);
    }

    #[test]
    fn macos_cli_script_self_deletes_and_escapes_quotes() {
        let script = build_macos_cli_script(
            Path::new("/tmp/a b/launch-agy.command"),
            Path::new("/Users/test/.local/bin/agy"),
            &Line::gemini("sk-abc'def"),
            true,
        );
        let lines: Vec<&str> = script.lines().collect();
        assert_eq!(lines[0], "#!/bin/zsh -l");
        assert_eq!(lines[1], "rm -f -- '/tmp/a b/launch-agy.command'");
        assert!(script.contains("export AGY_LLM_GATEWAY_URL='https://api.imgenai.net'"));
        assert!(script.contains("export AGY_LLM_GATEWAY_API_KEY='sk-abc'\\''def'"));
        assert!(script.contains("export AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'"));
        assert!(!script.contains("AGY_LLM_GATEWAY_MODELS"), "线路已写进配置文件时型号列表以文件为准");
        assert!(script.ends_with("exec '/Users/test/.local/bin/agy'\n"));
    }

    #[test]
    fn windows_cli_script_does_not_contain_api_key() {
        let script = build_windows_cli_script(Path::new(r"C:\Users\100%\agy\bin\agy.exe"));
        assert!(script.contains("chcp 65001 >nul"));
        assert!(script.contains(r#""C:\Users\100%%\agy\bin\agy.exe""#));
        assert!(!script.contains("AGY_LLM_GATEWAY_API_KEY"));
    }

    #[test]
    fn vscode_extension_detection_is_case_insensitive() {
        let temp = tempfile::tempdir().unwrap();
        assert!(!detect_vscode_extension_in(temp.path()));
        std::fs::create_dir_all(temp.path().join("openai.chatgpt-1.0.0")).unwrap();
        assert!(!detect_vscode_extension_in(temp.path()));
        std::fs::create_dir_all(temp.path().join("Google.google-antigravity-0.9.1-darwin-arm64")).unwrap();
        assert!(detect_vscode_extension_in(temp.path()));
    }

    #[test]
    fn launch_vscode_rejects_empty_api_key() {
        let temp = tempfile::tempdir().unwrap();
        let err = launch_vscode(&Line::gemini("   "), temp.path(), false, false).unwrap_err();
        assert_eq!(err.code, "NO_KEY");
    }
}
