//! imgenai 分发版：本地服务的端口用不了时换一个。
//!
//! 上游只在「供应商走协议代理」的启动流程里换端口，经网关接入时（我们的客户都是这样）端口绑不上就一直失败，
//! 客户看到「网关绑定已写入，但本地网关没能启动」。常见原因：Windows 把包含这个端口的一段划给了 Hyper-V / WSL，
//! 或者被别的程序、同一台电脑上另一个登录用户的客户端占着。

use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::json;

use crate::diagnostic_log::append_diagnostic_log;
use crate::gateway::{apply, store::GatewayStore};
use crate::protocol_proxy;
use crate::resident_helper::{ensure_resident_helper, resident_helper_port};

/// 换端口时依次试的端口。都在 Windows 动态端口范围（49152 起）以下，不容易在下次开机后又被划走；
/// 都不行才用系统随机给的。
const CANDIDATES: [u16; 4] = [18521, 28521, 38521, 45521];

/// 换之前先等一会儿：旧客户端刚退出时端口可能还没放开。
const WAIT_ATTEMPTS: u32 = 10;
const WAIT_INTERVAL: Duration = Duration::from_millis(200);

/// 串行：启动时有几处会同时拉起本地服务，不能各换各的。
static MOVING: Mutex<()> = Mutex::new(());

/// 本地服务在 `port` 上起不来（`error`）时调用：换一个能用的端口起，再把已接入的 Agent 改到新端口。
/// 返回实际监听的端口；换不了时原样返回 `error`。
pub fn start_helper_on_another_port(port: u16, error: anyhow::Error) -> anyhow::Result<u16> {
    let _guard = MOVING.lock().unwrap_or_else(|error| error.into_inner());
    // 等锁的时候别处可能已经换好、起来了。
    if let Some(running) = resident_helper_port() {
        return Ok(running);
    }
    let Some(next) = settle_port(port)? else {
        return Err(error);
    };
    ensure_resident_helper(next)?;
    if next == port {
        return Ok(next);
    }
    let _ = append_diagnostic_log(
        "imgenai.helper_port_moved",
        json!({ "from": port, "to": next, "message": format!("{error:#}") }),
    );
    // 和启动时一样：上次退出还原过直连的整个接回，其余只改端口变了的。
    let ctx = apply::ApplyContext::default_paths(next);
    let restored = GatewayStore::default().load().is_ok_and(|gateway| gateway.restored_at_exit);
    let result = if restored { apply::reapply_enabled_after_restore(&ctx) } else { apply::reapply_if_port_changed(&ctx) };
    if let Err(error) = result {
        let _ = append_diagnostic_log(
            "imgenai.helper_port_reapply_failed",
            json!({ "to": next, "message": format!("{error:#}") }),
        );
    }
    Ok(next)
}

/// `port` 绑不上之后调用，返回接下来该用的端口：等一会儿空出来了就还是它，否则换一个并记下来。
/// 环境变量指定了端口，或者一个能用的端口都找不到时返回 None。
fn settle_port(port: u16) -> anyhow::Result<Option<u16>> {
    if protocol_proxy::env_protocol_proxy_port().is_some() {
        return Ok(None);
    }
    settle_port_with(
        &protocol_proxy::persisted_protocol_proxy_port_path(),
        port,
        crate::ports::can_bind_loopback_port,
        |port| protocol_proxy::ensure_loopback_port_free(port).is_ok(),
        crate::ports::find_available_loopback_port,
        std::thread::sleep,
    )
}

fn settle_port_with(
    path: &Path,
    port: u16,
    can_bind: impl Fn(u16) -> bool,
    is_free: impl Fn(u16) -> bool,
    any_free: impl Fn() -> u16,
    sleep: impl Fn(Duration),
) -> anyhow::Result<Option<u16>> {
    for _ in 0..WAIT_ATTEMPTS {
        if can_bind(port) {
            return Ok(Some(port));
        }
        sleep(WAIT_INTERVAL);
    }
    let next = CANDIDATES
        .into_iter()
        .find(|candidate| *candidate != port && is_free(*candidate))
        .unwrap_or_else(any_free);
    if next == 0 || next == port {
        return Ok(None);
    }
    protocol_proxy::persist_protocol_proxy_port(path, next)?;
    Ok(Some(next))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn saved(path: &Path) -> Option<String> {
        std::fs::read_to_string(path).ok().map(|text| text.trim().to_string())
    }

    #[test]
    fn keeps_the_port_when_it_is_released_in_time() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("protocol-proxy-port");
        let tries = Cell::new(0);
        let can_bind = |_| {
            tries.set(tries.get() + 1);
            tries.get() > 3
        };
        let next = settle_port_with(&path, 57521, can_bind, |_| panic!("不该换端口"), || 0, |_| {}).unwrap();
        assert_eq!(next, Some(57521));
        assert_eq!(saved(&path), None, "没换端口就不写文件");
    }

    #[test]
    fn moves_to_the_first_free_candidate_and_remembers_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("protocol-proxy-port");
        let next = settle_port_with(&path, 57521, |_| false, |port| port != 18521, || 0, |_| {}).unwrap();
        assert_eq!(next, Some(28521));
        assert_eq!(saved(&path).as_deref(), Some("28521"));
    }

    #[test]
    fn falls_back_to_any_free_port_or_gives_up() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("protocol-proxy-port");
        assert_eq!(settle_port_with(&path, 57521, |_| false, |_| false, || 0, |_| {}).unwrap(), None);
        assert_eq!(saved(&path), None);
        assert_eq!(settle_port_with(&path, 57521, |_| false, |_| false, || 50123, |_| {}).unwrap(), Some(50123));
        assert_eq!(saved(&path).as_deref(), Some("50123"));
    }

    #[test]
    fn a_port_held_by_another_program_is_really_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("protocol-proxy-port");
        let other = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = other.local_addr().unwrap().port();
        let next = settle_port_with(
            &path,
            port,
            crate::ports::can_bind_loopback_port,
            |port| protocol_proxy::ensure_loopback_port_free(port).is_ok(),
            crate::ports::find_available_loopback_port,
            |_| {},
        )
        .unwrap()
        .unwrap();
        assert_ne!(next, port);
        assert!(crate::ports::can_bind_loopback_port(next));
    }
}
