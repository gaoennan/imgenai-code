//! imgenai 分发版专有的启动 / 退出步骤，集中在这里，合并上游时不和上游的启动流程搅在一起。
//!
//! - 首次启动：默认开机启动、登录时隐藏到托盘（只设一次，用户之后关掉就不再打开）。
//! - 打开「原生 Fast 强制解锁」（每台电脑一次，含旧版升级上来的）：imgenai 的模型都支持 Fast，
//!   纯 API Key 登录的 Codex 默认不显示 Fast 按钮。
//! - 启动时：上次退出切成直连 imgenai 的 Codex 配置改回网关（必须在网关接入、自动接管、启动 Codex 之前）。
//! - 退出时：Codex 还连着本机网关的话改成直连 imgenai，客户端没开时 Codex 照样能用。崩溃或被强行结束时
//!   由守护进程来改（[`guard_line`]）。
//! - 启动时（Windows）：当前用户的 NO_PROXY 补上回环地址，开着代理时 Codex 发往本机网关的请求不被交给代理
//!   （见 core::imgenai_loopback_proxy）。

use std::io::{BufRead, Write};
use std::process::{Child, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use codex_plus_core::bundled_extensions::IMGENAI_ACCOUNT_KEY;
use codex_plus_core::imgenai_antigravity_line::{AntigravityLine, default_config_path};
use codex_plus_core::imgenai_claude_desktop::{self, ClaudeDesktop};
use codex_plus_core::imgenai_claude_line::{self, ClaudeLine};
use codex_plus_core::imgenai_codex_direct;
use serde_json::json;

/// 首次启动默认值已经设过的标记。
const DEFAULTS_MARKER: &str = "imgenai-defaults-v1";

fn log(event: &str, detail: serde_json::Value) {
    let _ = codex_plus_core::diagnostic_log::append_diagnostic_log(event, detail);
}

/// 首次启动（含从旧版升级上来的第一次）：打开开机启动，并在登录启动时隐藏到托盘。
/// 网关在客户端进程里，客户端常驻 Codex 才连得上；设成功才写标记，失败的下次启动再试。
pub fn apply_first_run_defaults() {
    let marker = codex_plus_core::paths::default_app_state_dir().join(DEFAULTS_MARKER);
    if marker.exists() {
        return;
    }
    let result = crate::commands::set_watcher_enabled(true);
    if result.status != "ok" {
        log("imgenai.first_run_autostart_failed", json!({ "message": result.message }));
        return;
    }
    if let Err(error) = codex_plus_core::watcher::set_watcher_start_minimized(true) {
        log("imgenai.first_run_minimized_failed", json!({ "message": error.to_string() }));
    }
    if let Some(parent) = marker.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&marker, b"autostart+minimized\n");
    log("imgenai.first_run_defaults", json!({ "autostart": true, "startMinimized": true }));
}

/// 「原生 Fast 强制解锁」已经替用户打开过的标记。
const FAST_DEFAULT_MARKER: &str = "imgenai-fast-default-v1";

/// imgenai 的模型都支持 Fast（服务端按 2.5 倍计费）：纯 API Key 登录的 Codex 默认不显示 Fast 按钮，
/// 这里给每台电脑打开一次「原生 Fast 强制解锁」，下次启动 Codex 时生效。用户之后关掉就不再打开；
/// 设成功才写标记，失败的下次启动再试。
pub fn enable_native_fast_once() {
    let marker = codex_plus_core::paths::default_app_state_dir().join(FAST_DEFAULT_MARKER);
    if marker.exists() {
        return;
    }
    let store = codex_plus_core::settings::SettingsStore::default();
    if let Err(error) = store.update(json!({ "codexAppNativeFastUnlock": true })) {
        log("imgenai.native_fast_default_failed", json!({ "message": error.to_string() }));
        return;
    }
    if let Some(parent) = marker.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&marker, b"codexAppNativeFastUnlock\n");
    log("imgenai.native_fast_default", json!({ "codexAppNativeFastUnlock": true }));
}

/// 默认隐藏 Claude Code / Claude Desktop 侧栏入口的标记（imgenai 暂不提供 Claude 线路，主打 Codex + Antigravity）。
const HIDE_CLAUDE_MARKER: &str = "imgenai-hide-claude-v1";

/// 首次启动（含从旧版升级）：在主窗口打开前默认把 Claude Code / Claude Desktop 从侧栏隐藏，
/// 避免用户误以为平台支持 Claude。仅执行一次，用户若自行去「设置 → 通用 → 显示的 Agent」重新打开不会再覆写。
pub fn hide_claude_agents_once() {
    let marker = codex_plus_core::paths::default_app_state_dir().join(HIDE_CLAUDE_MARKER);
    if marker.exists() {
        return;
    }
    let store = codex_plus_core::settings::SettingsStore::default();
    let mut hidden = store
        .load()
        .map(|s| s.hidden_sidebar_agents)
        .unwrap_or_default();
    for agent in ["claude", "claude-desktop"] {
        if !hidden.iter().any(|existing| existing == agent) {
            hidden.push(agent.to_string());
        }
    }
    if let Err(error) = store.update(json!({ "hiddenSidebarAgents": hidden })) {
        log("imgenai.hide_claude_failed", json!({ "message": error.to_string() }));
        return;
    }
    if let Some(parent) = marker.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&marker, b"claude,claude-desktop\n");
    log("imgenai.hide_claude_default", json!({ "hiddenSidebarAgents": ["claude", "claude-desktop"] }));
}

/// 启动时最先调用：退出时切成直连 imgenai 的 Codex 配置改回网关。
pub fn switch_codex_back_on_startup() {
    let codex_home = codex_plus_core::gateway::apply::ApplyContext::default_paths(0).codex_home;
    match imgenai_codex_direct::switch_back(&codex_home, &codex_plus_core::paths::default_app_state_dir()) {
        Ok(true) => log("imgenai.codex_switched_back", json!({})),
        Ok(false) => {}
        Err(error) => log("imgenai.codex_switch_back_failed", json!({ "message": format!("{error:#}") })),
    }
}

/// 退出时调用（网关自己的「退出时恢复直连」之后，以及事件循环最终退出时）：Codex 还连着本机网关就改成
/// 直连 imgenai。可以重复调用：切过一次或 Codex 已不连网关时什么也不做。
pub fn switch_codex_direct_on_exit() {
    // 与网关接入时写进 Codex 配置的端口取法一致（常驻 helper 的端口，没有时用默认端口）。
    let gateway_port = codex_plus_core::resident_helper::resident_helper_port()
        .unwrap_or_else(codex_plus_core::protocol_proxy::protocol_proxy_port);
    if switch_codex_direct(gateway_port, "exit") {
        dismiss_guard();
    }
}

/// 返回是否处理完了（包括不需要改）；出错时返回 false，留给守护进程再试一次。
fn switch_codex_direct(gateway_port: u16, reason: &str) -> bool {
    let api_key = crate::commands::default_user_script_manager()
        .enabled_extension_backend(IMGENAI_ACCOUNT_KEY)
        .ok()
        .and_then(|(_, _, config)| config.get("apiKey").and_then(|value| value.as_str()).map(str::to_string))
        .unwrap_or_default();
    let codex_home = codex_plus_core::gateway::apply::ApplyContext::default_paths(gateway_port).codex_home;
    match imgenai_codex_direct::switch_to_direct(
        &codex_home,
        &codex_plus_core::paths::default_app_state_dir(),
        gateway_port,
        &api_key,
    ) {
        Ok(true) => log("imgenai.codex_switched_direct", json!({ "port": gateway_port, "reason": reason })),
        Ok(false) => log(
            "imgenai.codex_direct_skipped",
            json!({ "port": gateway_port, "loggedIn": !api_key.is_empty(), "reason": reason }),
        ),
        Err(error) => {
            log("imgenai.codex_switch_direct_failed", json!({ "message": format!("{error:#}"), "reason": reason }));
            return false;
        }
    }
    true
}

/// 守护进程的启动参数。
pub const LINE_GUARD_FLAG: &str = "--imgenai-line-guard";
/// 客户端正常退出、已经自己改好时发给守护进程的话。
const GUARD_BYE: &str = "bye";

/// 正在运行的守护进程，以及已经告诉它的网关端口。
static LINE_GUARD: Mutex<Option<(Child, u16)>> = Mutex::new(None);

/// 本机网关起来之后调用：启动守护进程并告诉它端口。重复调用时端口没变就什么也不做。
///
/// 崩溃、被系统或用户强行结束时，客户端来不及把 Codex 改成直连。守护进程只读自己的标准输入：客户端不管怎么
/// 没的，系统都会关掉管道的另一头，它读到结尾就去改，改完自己退出。客户端正常退出时先发一声「bye」，它直接结束。
pub fn guard_line(port: u16) {
    if cfg!(test) {
        return;
    }
    let mut slot = LINE_GUARD.lock().unwrap_or_else(|error| error.into_inner());
    if let Some((child, known)) = slot.as_mut() {
        let alive = matches!(child.try_wait(), Ok(None));
        if alive && *known == port {
            return;
        }
        if alive && tell_guard(child, &port.to_string()) {
            *known = port;
            return;
        }
    }
    *slot = None;
    match spawn_guard() {
        Ok(mut child) => {
            if tell_guard(&mut child, &port.to_string()) {
                *slot = Some((child, port));
            }
        }
        Err(error) => log("imgenai.line_guard_failed", json!({ "message": error.to_string() })),
    }
}

fn spawn_guard() -> std::io::Result<Child> {
    let mut command = std::process::Command::new(std::env::current_exe()?);
    command.arg(LINE_GUARD_FLAG).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
    // 自成进程组：客户端由开机启动项拉起时，它一退出 launchd 会结束同组的进程。
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(codex_plus_core::windows_create_no_window());
    }
    command.spawn()
}

fn tell_guard(child: &mut Child, message: &str) -> bool {
    child.stdin.as_mut().is_some_and(|stdin| writeln!(stdin, "{message}").and_then(|()| stdin.flush()).is_ok())
}

fn dismiss_guard() {
    let mut slot = LINE_GUARD.lock().unwrap_or_else(|error| error.into_inner());
    if let Some((mut child, _)) = slot.take() {
        tell_guard(&mut child, GUARD_BYE);
    }
}

/// 守护进程的主体：等客户端没了，网关也确实没人监听了，就把 Codex 改成直连 imgenai。
pub fn run_line_guard() {
    let Some(port) = port_after_unexpected_exit(std::io::stdin().lock()) else {
        return;
    };
    // 客户端可能马上又被打开，等一下再看端口：有人监听就说明网关又在了，不用改。
    std::thread::sleep(Duration::from_millis(1500));
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    if std::net::TcpStream::connect_timeout(&address, Duration::from_millis(500)).is_ok() {
        return;
    }
    switch_codex_direct(port, "guard");
}

/// 读到管道结尾时返回最后一次收到的端口；收到「bye」（正常退出）或从没收到端口时返回 None。
fn port_after_unexpected_exit(input: impl BufRead) -> Option<u16> {
    let mut port = None;
    for line in input.lines() {
        match line.ok()?.trim() {
            GUARD_BYE => return None,
            text => port = text.parse().ok().or(port),
        }
    }
    port
}

/// 卸载时：把 Antigravity、Claude Code 和 Claude 桌面版的配置放回原来的样子，卸载后没有地方能关这些开关了。
pub fn restore_lines_for_uninstall() {
    let data_dir = codex_plus_core::extension_backend::imgenai_account_data_dir(&crate::commands::default_user_script_manager());
    let line = AntigravityLine::new(default_config_path(), &data_dir);
    if let Err(error) = line.restore() {
        log("imgenai.antigravity_line_failed", json!({ "step": "uninstall", "message": format!("{error:#}") }));
    }
    for result in [
        ClaudeLine::new(imgenai_claude_line::default_paths(), &data_dir).restore(),
        ClaudeDesktop::new(imgenai_claude_desktop::default_libraries(), &data_dir).restore(),
    ] {
        if let Err(error) = result {
            log("imgenai.claude_line_failed", json!({ "step": "uninstall", "message": format!("{error:#}") }));
        }
    }
}

/// Windows：当前用户的 NO_PROXY 缺回环地址时补上（每次启动核对一次，已经有了就不动）。
/// 写了之后已经在运行的 Codex 要重启一次才生效。其它系统不需要：macOS 系统代理的例外列表本来就是 127.0.0.1 这种写法。
pub fn ensure_loopback_bypasses_proxy() {
    #[cfg(windows)]
    match codex_plus_core::imgenai_loopback_proxy::ensure_windows_user_no_proxy() {
        Ok(true) => log("imgenai.no_proxy_loopback_added", json!({})),
        Ok(false) => {}
        Err(error) => log("imgenai.no_proxy_loopback_failed", json!({ "message": format!("{error:#}") })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guard_acts_only_when_the_client_disappears_without_saying_bye() {
        let read = |text: &str| port_after_unexpected_exit(std::io::Cursor::new(text.to_string()));
        assert_eq!(read("57521\n"), Some(57521), "管道断了：崩溃或被强行结束");
        assert_eq!(read("57521\n57600\n"), Some(57600), "以最后一次的端口为准");
        assert_eq!(read("57521\nbye\n"), None, "正常退出时客户端自己已经改好");
        assert_eq!(read(""), None, "网关没起来过，没有东西要改");
    }
}
