//! imgenai 分发版：查找、安装、启动本机的 Claude Code 命令行。
//!
//! 线路由 [`crate::imgenai_claude_line`] 写进 Claude Code 自己的配置文件，这里启动时不传密钥。

use std::path::{Path, PathBuf};

use crate::gateway::sessions::open_in_terminal;
use crate::imgenai_antigravity::{is_executable, resolve_in_path};

/// 官方 npm 包，走国内镜像。npm 12 默认不跑安装脚本，不放行的话程序本体装不上；旧版 npm 会忽略这个参数。
const INSTALL_ARGS: &str = "install -g @anthropic-ai/claude-code@latest \
     --allow-scripts=@anthropic-ai/claude-code --registry=https://registry.npmmirror.com";

/// 给用户自己复制的安装命令。
pub fn install_command() -> String {
    format!("npm {INSTALL_ARGS}")
}

/// 查找 `claude`：PATH 之外还看几个常见安装位置。刚装好时客户端手里的 PATH 还是旧的，只看 PATH 会找不到。
pub fn detect_cli() -> Option<PathBuf> {
    find("claude", cli_dirs())
}

fn detect_npm() -> Option<PathBuf> {
    find("npm", node_dirs())
}

fn find(command: &str, dirs: Vec<PathBuf>) -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["exe", "cmd"] } else { &[""] };
    dirs.iter()
        .flat_map(|dir| names.iter().map(move |ext| dir.join(command).with_extension(ext)))
        .find(|path| is_executable(path))
        .or_else(|| resolve_in_path(command))
}

fn cli_dirs() -> Vec<PathBuf> {
    let home = crate::computer_use::home_dir();
    let mut dirs = vec![home.join(".local").join("bin")];
    if cfg!(windows) {
        dirs.extend(std::env::var_os("APPDATA").map(|dir| PathBuf::from(dir).join("npm")));
    } else {
        dirs.push(home.join(".claude").join("local"));
        dirs.push("/opt/homebrew/bin".into());
        dirs.push("/usr/local/bin".into());
    }
    dirs
}

fn node_dirs() -> Vec<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("ProgramFiles").map(|dir| PathBuf::from(dir).join("nodejs")).into_iter().collect()
    } else {
        vec!["/opt/homebrew/bin".into(), "/usr/local/bin".into()]
    }
}

/// 在新的终端窗口里、进入 `cwd` 打开 Claude Code；`cwd` 为空时在用户目录打开。
pub fn launch(executable: &Path, cwd: &str, scratch_dir: &Path) -> anyhow::Result<()> {
    let home = crate::computer_use::home_dir();
    let cwd = if cwd.trim().is_empty() { home.to_string_lossy() } else { cwd.into() };
    open_in_terminal(&cwd, &with_path(&cli_dirs(), &quote(executable)), scratch_dir)
}

/// 在新的终端窗口里安装或更新 Claude Code。没有 npm 时返回 `Ok(false)`。
pub fn install(scratch_dir: &Path) -> anyhow::Result<bool> {
    let Some(npm) = detect_npm() else {
        return Ok(false);
    };
    let mut dirs = node_dirs();
    dirs.extend(npm.parent().map(Path::to_path_buf));
    open_in_terminal("", &with_path(&dirs, &install_command()), scratch_dir)?;
    Ok(true)
}

/// 命令前先把目录补进 PATH。Windows 的新终端继承客户端启动时的 PATH，之后装的程序不在里面；
/// macOS 用登录 shell，本来就是用户平时的 PATH。
fn with_path(dirs: &[PathBuf], command: &str) -> String {
    if !cfg!(windows) {
        return command.to_string();
    }
    let dirs: Vec<String> = dirs.iter().map(|dir| dir.display().to_string()).collect();
    // `open_in_terminal` 会把 % 写成 %%；多一层 call 让 %PATH% 仍然被展开。
    // 安装和启动都是 .cmd：不用 call 的话批处理会在那里结束，用了出错后窗口也留着能看到原因。
    format!("call set \"PATH={};%PATH%\"\r\ncall {command}", dirs.join(";"))
}

fn quote(path: &Path) -> String {
    let path = path.display().to_string();
    if cfg!(windows) { format!("\"{path}\"") } else { format!("'{}'", path.replace('\'', "'\\''")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_command_in_common_directories_first() {
        let temp = tempfile::tempdir().unwrap();
        let name = if cfg!(windows) { "claude.cmd" } else { "claude" };
        assert!(find("claude-not-installed", vec![temp.path().into()]).is_none());
        let path = temp.path().join(name);
        std::fs::write(&path, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(find("claude", vec![temp.path().into()]), Some(path));
    }

    /// 真的打开一个终端窗口：带空格和中文的目录、批处理形式的 claude、补进去的 PATH 都要能用。
    #[cfg(windows)]
    #[test]
    fn windows_terminal_runs_in_the_chosen_folder_with_the_added_path() {
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join("my bin");
        let project = temp.path().join("我的 项目");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(bin.join("helper-tool.cmd"), "@echo helper-ok> helper.txt\r\n").unwrap();
        let claude = bin.join("claude.cmd");
        std::fs::write(&claude, "@echo off\r\ncall helper-tool\r\nwhere cmd > where.txt\r\nexit\r\n").unwrap();
        let command = with_path(&[bin.clone()], &quote(&claude));
        open_in_terminal(&project.display().to_string(), &command, &temp.path().join("tmp dir")).unwrap();
        let wait = |name: &str| {
            for _ in 0..100 {
                if let Ok(text) = std::fs::read_to_string(project.join(name)) {
                    if !text.trim().is_empty() {
                        return text;
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            panic!("{name} 没有写出来");
        };
        assert!(wait("helper.txt").contains("helper-ok"));
        assert!(wait("where.txt").to_lowercase().contains("system32"), "原来的 PATH 还在");
    }
}
