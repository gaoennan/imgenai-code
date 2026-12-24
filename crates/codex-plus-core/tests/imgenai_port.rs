//! 本地服务的端口被别的程序占着：换一个端口起来，Codex 的配置跟着改，下次启动还用新端口。
//!
//! 常驻 helper 是进程级单例、状态目录靠进程级环境变量覆盖，所以只写一个测试。

use std::net::TcpListener;

use codex_plus_core::gateway::apply::{ApplyContext, enable_binding_deferred};
use codex_plus_core::gateway::store::{AgentBinding, GatewayProvider, GatewaySettings, GatewayStore};
use codex_plus_core::imgenai_port::start_helper_on_another_port;
use codex_plus_core::protocol_proxy::{DEFAULT_PROTOCOL_PROXY_PORT, protocol_proxy_port};
use codex_plus_core::resident_helper::{ensure_resident_helper, resident_helper_port, stop_resident_helper};
use codex_plus_core::settings::RelayProtocol;
use codex_plus_core::tools::ToolId;

#[test]
fn codex_follows_the_local_service_to_another_port() {
    let dir = tempfile::tempdir().unwrap();
    let codex_home = dir.path().join("codex-home");
    std::fs::create_dir_all(&codex_home).unwrap();
    unsafe {
        std::env::set_var(codex_plus_core::paths::STATE_DIR_ENV, dir.path());
        std::env::set_var("CODEX_HOME", &codex_home);
        std::env::set_var("CODEX_SQLITE_HOME", dir.path());
        std::env::set_var("APPDATA", dir.path());
        std::env::set_var("XDG_CONFIG_HOME", dir.path());
        std::env::remove_var("CODEX_PLUS_PROTOCOL_PROXY_PORT");
    }
    // 别的程序占着默认端口（本机已经有人占着时一样算）。
    let _other = TcpListener::bind(("127.0.0.1", DEFAULT_PROTOCOL_PROXY_PORT));

    let mut relay = codex_plus_core::provider_import::pool_relay_profile(
        "imgenai",
        "https://api.example.com/v1",
        "sk-test",
        RelayProtocol::Responses,
        "gpt-test",
        "gpt-test",
        &[],
    )
    .unwrap();
    relay.id = "imgenai".into();
    let provider: GatewayProvider = serde_json::from_value(serde_json::json!({ "relay": relay })).unwrap();
    GatewayStore::default()
        .save(&GatewaySettings {
            providers: vec![provider],
            ..GatewaySettings::default()
        })
        .unwrap();

    let config = || std::fs::read_to_string(codex_home.join("config.toml")).unwrap();
    let url = |port: u16| format!("http://127.0.0.1:{port}/gw/codex/v1");
    let ctx = ApplyContext::default_paths(protocol_proxy_port());
    let binding = AgentBinding { enabled: true, model: "imgenai/gpt-test".into(), ..AgentBinding::default() };
    enable_binding_deferred(&ctx, &ToolId::Codex, binding).unwrap();
    assert!(config().contains(&url(DEFAULT_PROTOCOL_PROXY_PORT)), "{}", config());

    let error = ensure_resident_helper(DEFAULT_PROTOCOL_PROXY_PORT).unwrap_err();
    let port = start_helper_on_another_port(DEFAULT_PROTOCOL_PROXY_PORT, error).unwrap();
    assert_ne!(port, DEFAULT_PROTOCOL_PROXY_PORT);
    assert_eq!(resident_helper_port(), Some(port));
    assert!(codex_plus_core::ports::can_connect_loopback_port(port));
    assert_eq!(protocol_proxy_port(), port, "下次启动还用新端口");
    assert!(config().contains(&url(port)), "{}", config());
    assert!(!config().contains(&url(DEFAULT_PROTOCOL_PROXY_PORT)), "{}", config());

    // 另一处同时发现端口用不了、排在后面：直接用已经换好的，不再换第二次。
    assert_eq!(start_helper_on_another_port(DEFAULT_PROTOCOL_PROXY_PORT, anyhow::anyhow!("占用")).unwrap(), port);
    stop_resident_helper();
}

/// 测试不许碰用户的真实目录：main 之前进家目录沙箱（见 `codex_plus_core::test_sandbox`）。
#[ctor::ctor]
fn enter_test_sandbox() {
    codex_plus_core::test_sandbox::enter();
}
