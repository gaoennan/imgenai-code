use anyhow::Context;

pub(crate) fn apply_configured_ca_certificate(
    mut builder: reqwest::ClientBuilder,
) -> anyhow::Result<reqwest::ClientBuilder> {
    let Some(value) = std::env::var_os("CODEX_CA_CERTIFICATE") else {
        return Ok(builder);
    };
    let value = value.to_string_lossy().trim().to_string();
    if value.is_empty() {
        return Ok(builder);
    }
    let pem = if value.contains("BEGIN CERTIFICATE") {
        value.into_bytes()
    } else {
        std::fs::read(&value).with_context(|| {
            format!("读取 CODEX_CA_CERTIFICATE 指定的证书文件失败：{value}")
        })?
    };
    let certificate = reqwest::Certificate::from_pem(&pem)
        .context("CODEX_CA_CERTIFICATE 不是有效的 PEM 证书")?;
    builder = builder.add_root_certificate(certificate);
    Ok(builder)
}

/// 建 client 时实际用哪种代理。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum ProxyChoice {
    /// 供应商设成直连：系统代理、PAC 和代理环境变量一律不用（#2760）。
    Direct,
    /// 显式代理（供应商设置 / 系统代理 / 代理环境变量）。
    Explicit(String),
    /// 目标是 imgenai、系统代理开在本机：先走代理，代理连不通时改走直连（见 [`local_proxy_for`]）。
    LocalWithFallback(String),
    /// 都没有：交给 reqwest 默认的系统代理处理。
    Auto,
}

fn resolve_proxy_choice(proxy_override: Option<&str>, target_url: Option<&str>) -> ProxyChoice {
    resolve_proxy_choice_with(proxy_override, target_url, |target_url| match target_url {
        // 已知目标地址时按 URL 求值，Windows PAC / 自动检测代理才能生效（#1329）
        Some(url) => crate::proxy::detect_system_proxy_for_url(url),
        None => crate::proxy::detect_system_proxy(),
    })
}

/// `system_proxy` 拿到的是调用方给的目标地址：有地址时求的是这个地址该走的系统代理。
fn resolve_proxy_choice_with(
    proxy_override: Option<&str>,
    target_url: Option<&str>,
    system_proxy: impl FnOnce(Option<&str>) -> Option<String>,
) -> ProxyChoice {
    let proxy_override = proxy_override.map(str::trim).filter(|value| !value.is_empty());
    // 只设置 HTTP_PROXY 时，Auto 仍会让 reqwest 把本机请求送进代理（#3220）。
    // 已知是本机目标时跳过系统代理与 PAC，供应商显式代理仍按请求应用 NO_PROXY。
    if proxy_override.is_some_and(crate::relay_proxy::is_direct_proxy)
        || (proxy_override.is_none()
            && target_url.is_some_and(crate::ssh_remote_loopback::is_loopback_base_url))
    {
        return ProxyChoice::Direct;
    }
    proxy_override
        .map(ToOwned::to_owned)
        .or_else(|| system_proxy(target_url))
        .or_else(|| std::env::var("HTTPS_PROXY").ok())
        .or_else(|| std::env::var("https_proxy").ok())
        .or_else(|| std::env::var("ALL_PROXY").ok())
        .or_else(|| std::env::var("all_proxy").ok())
        .map_or(ProxyChoice::Auto, ProxyChoice::Explicit)
}

/// imgenai 自家的地址（api.imgenai.net 等），国内可以直连。
pub(crate) fn is_imgenai_url(url: &str) -> bool {
    reqwest::Url::parse(url.trim())
        .ok()
        .and_then(|url| {
            url.host_str()
                .map(|host| host.trim_end_matches('.').to_ascii_lowercase())
        })
        .is_some_and(|host| host == "imgenai.net" || host.ends_with(".imgenai.net"))
}

/// 代理开在本机（回环地址）时返回要探测的地址；远端代理、解析不了的返回空，不探测。
fn loopback_proxy_addrs(proxy: &str) -> Vec<std::net::SocketAddr> {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
    let proxy = proxy.trim();
    let with_scheme = if proxy.contains("://") {
        proxy.to_string()
    } else {
        format!("http://{proxy}")
    };
    let Ok(url) = reqwest::Url::parse(&with_scheme) else {
        return Vec::new();
    };
    let (Some(host), Some(port)) = (url.host_str(), url.port_or_known_default()) else {
        return Vec::new();
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.eq_ignore_ascii_case("localhost") {
        return vec![
            SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
            SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
        ];
    }
    match host.parse::<IpAddr>() {
        Ok(ip) if ip.is_loopback() => vec![SocketAddr::from((ip, port))],
        _ => Vec::new(),
    }
}

/// 探测本机代理端口时最多等多久。有程序在听时回环连接几乎瞬间完成；Windows 上连没人听的
/// 回环端口要重试约 2 秒才报「积极拒绝」，所以等不到就当没在听（误判也只是改走直连）。
const LOCAL_PROXY_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(250);
/// 探测结果缓存多久：连续请求不必每次都探。
const LOCAL_PROXY_PROBE_TTL: std::time::Duration = std::time::Duration::from_secs(10);

/// 本机代理有没有在听（任一地址连得上就算在听），结果缓存 [`LOCAL_PROXY_PROBE_TTL`]。
fn local_proxy_listening(addrs: &[std::net::SocketAddr]) -> bool {
    type ProbeCache =
        std::collections::HashMap<Vec<std::net::SocketAddr>, (std::time::Instant, bool)>;
    static CACHE: std::sync::OnceLock<std::sync::Mutex<ProbeCache>> = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let lock = || cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((checked, listening)) = lock().get(addrs)
        && checked.elapsed() < LOCAL_PROXY_PROBE_TTL
    {
        return *listening;
    }
    let listening = addrs.iter().any(|addr| {
        std::net::TcpStream::connect_timeout(addr, LOCAL_PROXY_PROBE_TIMEOUT).is_ok()
    });
    lock().insert(addrs.to_vec(), (std::time::Instant::now(), listening));
    if !listening {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "http_client.local_proxy_down_direct",
            serde_json::json!({
                "proxy": addrs.iter().map(ToString::to_string).collect::<Vec<_>>(),
                "action": "imgenai 请求改走直连",
            }),
        );
    }
    listening
}

/// 代理软件关了或崩了、系统代理 / 代理环境变量却还指着它时，经代理的请求全部失败
/// （Windows 报「由于目标计算机积极拒绝，无法连接」）。imgenai 自家地址国内能直连，
/// 这种情况下改走直连。只处理开在本机的代理，远端代理不探测、照旧走。
fn direct_when_local_proxy_down(choice: ProxyChoice, target_url: &str) -> ProxyChoice {
    direct_when_local_proxy_down_with(choice, target_url, local_proxy_listening)
}

fn direct_when_local_proxy_down_with(
    choice: ProxyChoice,
    target_url: &str,
    listening: impl FnOnce(&[std::net::SocketAddr]) -> bool,
) -> ProxyChoice {
    let ProxyChoice::Explicit(proxy) = &choice else {
        return choice;
    };
    if !is_imgenai_url(target_url) {
        return choice;
    }
    let addrs = loopback_proxy_addrs(proxy);
    if addrs.is_empty() {
        return choice;
    }
    if listening(&addrs) {
        return ProxyChoice::LocalWithFallback(proxy.clone());
    }
    ProxyChoice::Direct
}

/// 本机代理软件开着、节点却不通时：端口有人听（上面的探测算正常），但连接建不起来，
/// 客户看到「tls handshake eof」。代理这样失败一次后，多久之内 imgenai 直接走直连。
const LOCAL_PROXY_BYPASS_TTL: std::time::Duration = std::time::Duration::from_secs(600);
/// 经本机代理建连接（含 TLS 握手）最多等多久。节点卡住不回时到点就改直连，不无限等。
const LOCAL_PROXY_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// 这次请求新建连接时走的是哪条路，由 [`local_proxy_for`] 记下、[`execute_upstream`] 读取。
#[derive(Debug, Clone, PartialEq, Eq)]
struct LocalProxyRoute {
    proxy: String,
    direct: bool,
}

type LocalProxyRouteSlot = std::sync::Arc<std::sync::Mutex<Option<LocalProxyRoute>>>;

tokio::task_local! {
    static LOCAL_PROXY_ROUTE: LocalProxyRouteSlot;
}

/// 刚连不通的本机代理 → 在什么时候之前先绕开它。
fn bypassed_local_proxies()
-> std::sync::MutexGuard<'static, std::collections::HashMap<String, std::time::Instant>> {
    static BYPASSED: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>,
    > = std::sync::OnceLock::new();
    BYPASSED
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// NO_PROXY 列表里有没有这个主机：`*`、域名（含子域名）、IP。
fn no_proxy_matches(list: &str, host: &str) -> bool {
    let host = host.trim_matches(['[', ']', '.']).to_ascii_lowercase();
    list.split(',').any(|entry| {
        let entry = entry.trim().trim_matches(['[', ']', '.']).to_ascii_lowercase();
        entry == "*"
            || (!entry.is_empty()
                && (host == entry
                    || host
                        .strip_suffix(&entry)
                        .is_some_and(|rest| rest.ends_with('.'))))
    })
}

/// [`ProxyChoice::LocalWithFallback`] 每次新建连接时问一次：返回代理地址就走代理，None 走直连。
fn local_proxy_for(proxy: &str, no_proxy: &str, url: &reqwest::Url) -> Option<String> {
    if no_proxy_matches(no_proxy, url.host_str()?) {
        return None;
    }
    if !is_imgenai_url(url.as_str()) {
        return Some(proxy.to_string());
    }
    let direct = bypassed_local_proxies()
        .get(proxy)
        .is_some_and(|until| std::time::Instant::now() < *until);
    let _ = LOCAL_PROXY_ROUTE.try_with(|slot| {
        *slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(LocalProxyRoute {
            proxy: proxy.to_string(),
            direct,
        });
    });
    (!direct).then(|| proxy.to_string())
}

/// 连接没建起来后换另一条路：代理不通就改直连一阵子，直连也不通就回到代理。
fn switch_local_proxy_route(route: &LocalProxyRoute) {
    if route.direct {
        bypassed_local_proxies().remove(&route.proxy);
    } else {
        bypassed_local_proxies().insert(
            route.proxy.clone(),
            std::time::Instant::now() + LOCAL_PROXY_BYPASS_TTL,
        );
    }
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "http_client.local_proxy_route_switched",
        serde_json::json!({
            // 只记地址，不记代理里可能带的账号密码。
            "proxy": loopback_proxy_addrs(&route.proxy).iter().map(ToString::to_string).collect::<Vec<_>>(),
            "action": if route.direct { "imgenai 直连不通，改回本机代理" } else { "本机代理连不通，imgenai 改走直连" },
        }),
    );
}

/// 发一次请求。连接没建起来（请求还没送出去）、走的又是 [`ProxyChoice::LocalWithFallback`] 时换路，
/// 第二个返回值为 true：调用方重发一次就会走另一条路。
async fn execute_switching_route(
    client: &reqwest::Client,
    request: reqwest::Request,
) -> (reqwest::Result<reqwest::Response>, bool) {
    let slot = LocalProxyRouteSlot::default();
    let result = LOCAL_PROXY_ROUTE
        .scope(slot.clone(), async { client.execute(request).await })
        .await;
    let mut switched = false;
    if result.as_ref().is_err_and(reqwest::Error::is_connect) {
        let route = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take();
        if let Some(route) = route {
            switch_local_proxy_route(&route);
            switched = true;
        }
    }
    (result, switched)
}

/// 模型请求发送一次；重试由调用方的循环负责，换路后的下一次自然走另一条路。
pub(crate) async fn execute_upstream(
    client: &reqwest::Client,
    request: reqwest::Request,
) -> reqwest::Result<reqwest::Response> {
    execute_switching_route(client, request).await.0
}

/// 同 `RequestBuilder::send`；本机代理连不通时改走直连重发一次（账户、套餐这类没有重试循环的请求用）。
pub(crate) async fn send_with_direct_fallback(
    request: reqwest::RequestBuilder,
) -> reqwest::Result<reqwest::Response> {
    let retry = request.try_clone();
    let (client, request) = request.build_split();
    let (result, switched) = execute_switching_route(&client, request?).await;
    match retry {
        Some(retry) if switched => execute_upstream(&client, retry.build()?).await,
        _ => result,
    }
}

/// 供应商上游请求的代理。供应商单独设了代理（或直连）时完全按设置走；
/// 没设、沿用系统代理时按上游地址求系统代理（#3220，Windows PAC），imgenai 的地址在本机代理没开时改走直连。
fn relay_proxy_choice(proxy: Option<&str>, base_url: &str) -> ProxyChoice {
    let choice = resolve_proxy_choice_with(
        proxy,
        relay_proxy_target_url_str(base_url),
        |target_url| match target_url {
            Some(url) => crate::proxy::detect_system_proxy_for_relay_url(url),
            None => crate::proxy::detect_system_proxy(),
        },
    );
    if proxy.is_some() {
        return choice;
    }
    direct_when_local_proxy_down(choice, base_url)
}

/// 除 UA 与代理外的 client 构建参数。
#[derive(Default)]
struct ClientOptions {
    connect_timeout: Option<std::time::Duration>,
    total_timeout: Option<std::time::Duration>,
    redirect: Option<reqwest::redirect::Policy>,
    pool_idle_timeout: Option<std::time::Duration>,
}

/// 显式代理会关闭 reqwest 默认的代理排除规则。沿用它的环境变量优先级，
/// 即使已有排除项，也要补齐回环地址，避免本机网关请求被转发给外部代理（#3220）。
fn no_proxy_with_loopback() -> Option<reqwest::NoProxy> {
    reqwest::NoProxy::from_string(&no_proxy_list_with_loopback())
}

fn no_proxy_list_with_loopback() -> String {
    let inherited = std::env::var("NO_PROXY")
        .or_else(|_| std::env::var("no_proxy"))
        .unwrap_or_default();
    crate::proxy::codex_launch_no_proxy_from(&inherited, None)
}

fn build_client_with_proxy_choice(
    user_agent: &str,
    proxy: &ProxyChoice,
    options: ClientOptions,
) -> anyhow::Result<reqwest::Client> {
    let builder = client_builder_with_proxy_choice(user_agent, proxy, options)?;
    Ok(apply_configured_ca_certificate(builder)?.build()?)
}

fn client_builder_with_proxy_choice(
    user_agent: &str,
    proxy: &ProxyChoice,
    options: ClientOptions,
) -> anyhow::Result<reqwest::ClientBuilder> {
    let ua = if user_agent.trim().is_empty() {
        format!("CodexPlusPlus/{}", env!("CARGO_PKG_VERSION"))
    } else {
        user_agent.trim().to_string()
    };
    let mut builder = reqwest::Client::builder().user_agent(ua);
    let connect_timeout = match proxy {
        ProxyChoice::LocalWithFallback(_) => {
            options.connect_timeout.or(Some(LOCAL_PROXY_CONNECT_TIMEOUT))
        }
        _ => options.connect_timeout,
    };
    if let Some(timeout) = connect_timeout {
        builder = builder.connect_timeout(timeout);
    }
    if let Some(timeout) = options.total_timeout {
        builder = builder.timeout(timeout);
    }
    if let Some(policy) = options.redirect {
        builder = builder.redirect(policy);
    }
    if let Some(timeout) = options.pool_idle_timeout {
        builder = builder.pool_idle_timeout(timeout);
    }
    match proxy {
        ProxyChoice::Direct => builder = builder.no_proxy(),
        ProxyChoice::Explicit(proxy) => {
            builder = builder.proxy(
                reqwest::Proxy::all(proxy.as_str())?.no_proxy(no_proxy_with_loopback()),
            );
        }
        ProxyChoice::LocalWithFallback(proxy) => {
            // `Proxy::custom` 不理会地址错误和 no_proxy：地址先校验，排除规则在 local_proxy_for 里判断。
            reqwest::Proxy::all(proxy.as_str())?;
            let (proxy, no_proxy) = (proxy.clone(), no_proxy_list_with_loopback());
            builder = builder.proxy(reqwest::Proxy::custom(move |url| {
                local_proxy_for(&proxy, &no_proxy, url)
            }));
        }
        ProxyChoice::Auto => {}
    }
    Ok(builder)
}

fn build_proxied_client_with_timeouts(
    user_agent: &str,
    proxy_override: Option<&str>,
    target_url: Option<&str>,
    connect_timeout: Option<std::time::Duration>,
    total_timeout: Option<std::time::Duration>,
    redirect: Option<reqwest::redirect::Policy>,
) -> anyhow::Result<reqwest::Client> {
    let mut proxy = resolve_proxy_choice(proxy_override, target_url);
    if proxy_override.is_none()
        && let Some(url) = target_url
    {
        proxy = direct_when_local_proxy_down(proxy, url);
    }
    build_client_with_proxy_choice(
        user_agent,
        &proxy,
        ClientOptions {
            connect_timeout,
            total_timeout,
            redirect,
            pool_idle_timeout: None,
        },
    )
}

/// 转发上游用的 client 最多缓存几个（按 UA × 代理 × 环境区分，一般只有个位数）。
const RELAY_CLIENT_CACHE_LIMIT: usize = 32;
/// 缓存 client 里空闲连接最多留多久。比 reqwest 默认的 90 秒短：一轮对话里相邻请求
/// 通常只隔几秒，30 秒足够复用；空闲更久的连接可能已被中转 / NAT 悄悄断开，不再拿来用。
const RELAY_CLIENT_POOL_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// 决定 client 行为的全部输入。任何一项变了就是另一个 client，旧的自然不再被取到。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RelayClientKey {
    user_agent: String,
    /// 按目标上游求得的代理（Windows PAC 下不同上游可能不同，#3220）。按结果而不是按上游区分：
    /// 求得同一个代理的上游共用一个 client（连接池本来就按目标主机分），求得不同的各用各的。
    proxy: ProxyChoice,
    connect_timeout: Option<std::time::Duration>,
    /// 影响 reqwest 代理行为的环境变量：显式代理时的 NO_PROXY，`Auto` 时 reqwest 自己读的 HTTP_PROXY。
    proxy_env: [Option<String>; 4],
    /// CODEX_CA_CERTIFICATE 的值；是文件路径时再带上文件大小和修改时间，证书换了能感知。
    ca_certificate: Option<(String, Option<(u64, std::time::SystemTime)>)>,
    /// 当前所在的 tokio 运行时。连接池里的连接由建立它的运行时驱动，那个运行时结束后
    /// （常驻 helper 换端口重启、临时运行时用完）再复用就会报 `dispatch task is gone`；
    /// 按运行时分开缓存，每个运行时只复用自己建的连接。不在运行时里调用时为 None。
    runtime: Option<tokio::runtime::Id>,
}

impl RelayClientKey {
    fn current(
        user_agent: &str,
        proxy: ProxyChoice,
        connect_timeout: Option<std::time::Duration>,
    ) -> Self {
        let proxy_env = ["NO_PROXY", "no_proxy", "HTTP_PROXY", "http_proxy"]
            .map(|name| std::env::var(name).ok());
        let ca_certificate = std::env::var_os("CODEX_CA_CERTIFICATE")
            .map(|value| value.to_string_lossy().trim().to_string())
            .filter(|value| !value.is_empty())
            .map(|value| {
                let file = (!value.contains("BEGIN CERTIFICATE"))
                    .then(|| std::fs::metadata(&value).ok())
                    .flatten()
                    .and_then(|meta| Some((meta.len(), meta.modified().ok()?)));
                (value, file)
            });
        Self {
            user_agent: user_agent.to_string(),
            proxy,
            connect_timeout,
            proxy_env,
            ca_certificate,
            runtime: tokio::runtime::Handle::try_current()
                .ok()
                .map(|handle| handle.id()),
        }
    }
}

#[derive(Default)]
struct RelayClientCache {
    entries: std::collections::HashMap<RelayClientKey, (reqwest::Client, u64)>,
    tick: u64,
}

fn relay_client_cache() -> &'static std::sync::Mutex<RelayClientCache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<RelayClientCache>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// 取（或建）可复用的 client。reqwest::Client 自带连接池：每个请求都新建 client，
/// 连接池随之丢弃，每次都要重新 DNS + TCP + TLS 握手（经代理还要多一次 CONNECT），
/// 还要重新加载系统根证书；复用后连续请求同一上游只握手一次（#2761）。
fn cached_relay_client(
    user_agent: &str,
    proxy: ProxyChoice,
    connect_timeout: Option<std::time::Duration>,
) -> anyhow::Result<reqwest::Client> {
    let key = RelayClientKey::current(user_agent, proxy, connect_timeout);
    let lock = || {
        relay_client_cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    };
    {
        let mut cache = lock();
        cache.tick += 1;
        let tick = cache.tick;
        if let Some((client, used)) = cache.entries.get_mut(&key) {
            *used = tick;
            return Ok(client.clone());
        }
    }
    // 建 client 要加载系统根证书，比较慢：不持锁，别让并发请求排队等。
    // 构建失败（代理地址无效、证书读不了）不缓存，下次照旧报错。
    let client = build_client_with_proxy_choice(
        user_agent,
        &key.proxy,
        ClientOptions {
            connect_timeout: key.connect_timeout,
            pool_idle_timeout: Some(RELAY_CLIENT_POOL_IDLE_TIMEOUT),
            ..ClientOptions::default()
        },
    )?;
    let mut cache = lock();
    cache.tick += 1;
    let tick = cache.tick;
    // 并发时别的请求可能先建好了：用先放进去的那个，连接池只留一份。
    if let Some((existing, used)) = cache.entries.get_mut(&key) {
        *used = tick;
        return Ok(existing.clone());
    }
    if cache.entries.len() >= RELAY_CLIENT_CACHE_LIMIT
        && let Some(oldest) = cache
            .entries
            .iter()
            .min_by_key(|(_, (_, used))| *used)
            .map(|(key, _)| key.clone())
    {
        cache.entries.remove(&oldest);
    }
    cache.entries.insert(key, (client.clone(), tick));
    Ok(client)
}

fn build_proxied_client(
    user_agent: &str,
    proxy_override: Option<&str>,
) -> anyhow::Result<reqwest::Client> {
    build_proxied_client_with_timeouts(user_agent, proxy_override, None, None, None, None)
}

/// 走系统代理 / 环境变量代理的 client，并显式指定连接与总超时。
/// 更新下载、插件市场索引这类外部请求都应走这里（#1329）。
pub fn proxied_client_with_timeouts(
    user_agent: &str,
    connect_timeout: std::time::Duration,
    total_timeout: std::time::Duration,
) -> anyhow::Result<reqwest::Client> {
    build_proxied_client_with_timeouts(
        user_agent,
        None,
        None,
        Some(connect_timeout),
        Some(total_timeout),
        None,
    )
}

/// 同 `proxied_client_with_timeouts`，但按目标地址解析系统代理，
/// Windows 上配置了 PAC 脚本或「自动检测设置」时也能拿到实际代理。
/// 脚本市场、主题市场这类固定访问 GitHub raw 的请求走这里（#1329 / #1339）。
pub fn proxied_client_for_url_with_timeouts(
    user_agent: &str,
    target_url: &str,
    connect_timeout: std::time::Duration,
    total_timeout: std::time::Duration,
) -> anyhow::Result<reqwest::Client> {
    build_proxied_client_with_timeouts(
        user_agent,
        None,
        Some(target_url),
        Some(connect_timeout),
        Some(total_timeout),
        None,
    )
}

/// 同 `proxied_client_for_url_with_timeouts`，并指定重定向策略。
/// 用于需要自己限定跳转次数与协议的下载（例如 Agent 桌宠取图只允许 https）。
pub fn proxied_client_for_url_with_redirect(
    user_agent: &str,
    target_url: &str,
    connect_timeout: std::time::Duration,
    total_timeout: std::time::Duration,
    redirect: reqwest::redirect::Policy,
) -> anyhow::Result<reqwest::Client> {
    build_proxied_client_with_timeouts(
        user_agent,
        None,
        Some(target_url),
        Some(connect_timeout),
        Some(total_timeout),
        Some(redirect),
    )
}

pub fn proxied_client(user_agent: &str) -> anyhow::Result<reqwest::Client> {
    build_proxied_client(user_agent, None)
}

/// Provider-specific proxy override for opt-in routing. Set
/// `CODEX_PLUS_PROXY_<PROFILE_ID>` (non-alphanumeric characters become `_`),
/// or use `CODEX_PLUS_PROXY` as a process-wide fallback.
pub fn proxied_client_for_profile(
    user_agent: &str,
    profile_id: &str,
) -> anyhow::Result<reqwest::Client> {
    let proxy = crate::relay_proxy::configured_proxy_for_profile(profile_id);
    build_proxied_client(user_agent, proxy.as_deref())
}

/// 按供应商取代理：网关供应商用它自己的设置（`gateway_proxy`），直连模式的按 id 查代理表。
///
/// 网关和协议代理每个上游请求都走这里，返回的是按构建参数缓存的 client，
/// 连续请求同一上游复用已建立的连接（#2761）；代理、UA、证书等输入变了自动换新的。
pub fn proxied_client_for_relay(
    user_agent: &str,
    relay: &crate::settings::RelayProfile,
) -> anyhow::Result<reqwest::Client> {
    cached_relay_client(user_agent, resolve_relay_proxy_choice(relay), None)
}

/// 上游模型请求专用 client：应用流量超时配置，但不改变模型目录、余额等供应商辅助请求。
pub(crate) fn protocol_proxy_client_for_relay(
    user_agent: &str,
    relay: &crate::settings::RelayProfile,
) -> anyhow::Result<reqwest::Client> {
    cached_relay_client(
        user_agent,
        resolve_relay_proxy_choice(relay),
        crate::settings::configured_upstream_connect_timeout(),
    )
}

/// 转发上游的代理：供应商自己的设置优先，没填时按上游地址求系统代理（#3220）。
/// 走 [`crate::proxy::detect_system_proxy_for_relay_url`]：只认明确的 PAC 地址，
/// 只开「自动检测设置」时不做 WPAD 探测，免得每个上游都挨一次探测超时。
fn resolve_relay_proxy_choice(relay: &crate::settings::RelayProfile) -> ProxyChoice {
    let proxy = crate::relay_proxy::proxy_for_relay(relay);
    relay_proxy_choice(proxy.as_deref(), relay_proxy_base_url(relay))
}

/// 求系统代理时用的目标地址：供应商的上游 Base URL。Windows 梯子开 PAC 模式时，
/// 只有按实际目标地址求值才拿得到代理，不传就退回 reqwest 默认、直连上游失败（#3220）。
/// 没填或不是 http(s) 地址时为 None，按不带地址的老办法求。
fn relay_proxy_target_url_str(base_url: &str) -> Option<&str> {
    let base_url = base_url.trim();
    let scheme = base_url.split_once("://")?.0;
    (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        .then_some(base_url)
}

/// 供应商求代理用的上游地址：旧快照可能只在 upstream_base_url 保存了模型列表等请求使用的真实地址。
/// 对本机转发地址求 PAC 会误判为直连，普通供应商仍以当前 base_url 为准。
fn relay_proxy_base_url(relay: &crate::settings::RelayProfile) -> &str {
    let base_url = relay.base_url.trim();
    let upstream = relay.upstream_base_url.trim();
    if !upstream.is_empty()
        && (base_url.is_empty() || crate::relay_config::is_managed_relay_transport(relay, base_url))
        && !crate::relay_config::is_managed_relay_transport(relay, upstream)
    {
        return upstream;
    }
    base_url
}

#[cfg(test)]
fn relay_proxy_target_url(relay: &crate::settings::RelayProfile) -> Option<&str> {
    relay_proxy_target_url_str(relay_proxy_base_url(relay))
}

/// 代理取法与 [`proxied_client_for_relay`] 完全一致，但不进缓存，并使用调用方给的重定向策略。
/// 中转站倍率 / 余额识别会同时带 Bearer 和 `x-api-key`，reqwest 跨主机重定向只去掉
/// Authorization / Cookie，不去 `x-api-key`，所以识别要用不跟随跨主机重定向的 client。
pub fn relay_client_with_redirect(
    user_agent: &str,
    relay: &crate::settings::RelayProfile,
    redirect: reqwest::redirect::Policy,
) -> anyhow::Result<reqwest::Client> {
    build_client_with_proxy_choice(
        user_agent,
        &resolve_relay_proxy_choice(relay),
        ClientOptions {
            redirect: Some(redirect),
            ..ClientOptions::default()
        },
    )
}

/// 用调用方配好的 builder（超时、UA 等不变）建 client，并按给定的供应商代理设置走代理：
/// 填了代理就走它，`direct` 时不走任何代理，没填（None）时保持 reqwest 默认的系统代理 / 环境变量。
/// 账号类供应商的 token 刷新、额度 / 账号查询、模型列表这些属于某个网关供应商的请求都要走这里，
/// 否则供应商单独填的代理管不到它们，没开系统代理时直连 OpenAI 失败（#2775）。
pub fn build_with_relay_proxy(
    builder: reqwest::ClientBuilder,
    proxy: Option<&str>,
) -> anyhow::Result<reqwest::Client> {
    let proxy = proxy.map(str::trim).filter(|value| !value.is_empty());
    let builder = match proxy {
        Some(proxy) if crate::relay_proxy::is_direct_proxy(proxy) => builder.no_proxy(),
        Some(proxy) => builder.proxy(
            reqwest::Proxy::all(proxy)
                .context("供应商代理地址无效")?
                .no_proxy(no_proxy_with_loopback()),
        ),
        None => builder,
    };
    Ok(apply_configured_ca_certificate(builder)?.build()?)
}

/// 同 [`build_with_relay_proxy`]，代理取这个供应商自己的设置（[`crate::relay_proxy::proxy_for_relay`]）。
pub fn build_for_relay(
    builder: reqwest::ClientBuilder,
    relay: &crate::settings::RelayProfile,
) -> anyhow::Result<reqwest::Client> {
    build_with_relay_proxy(builder, crate::relay_proxy::proxy_for_relay(relay).as_deref())
}

/// VLM 专用 HTTP client（带超时）。
/// 不复用通用 proxied_client，避免 VLM 服务无响应时永久阻塞整个代理。
pub fn vlm_http_client() -> anyhow::Result<reqwest::Client> {
    vlm_http_client_with_timeout(
        std::time::Duration::from_secs(5),
        std::time::Duration::from_secs(30),
    )
}

pub(crate) fn vlm_http_client_with_timeout(
    connect: std::time::Duration,
    total: std::time::Duration,
) -> anyhow::Result<reqwest::Client> {
    Ok(apply_configured_ca_certificate(reqwest::Client::builder()
        .user_agent(format!("CodexPlusPlus-VLM/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(connect)
        .timeout(total))?
        .build()?)
}

#[cfg(test)]
mod imgenai_direct_fallback_tests {
    use super::*;

    /// 拿一个刚释放、没有程序在听的本机端口。
    fn closed_local_port() -> u16 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        listener.local_addr().expect("addr").port()
    }

    #[test]
    fn recognizes_imgenai_hosts_only() {
        assert!(is_imgenai_url("https://api.imgenai.net/v1"));
        assert!(is_imgenai_url("https://imgenai.net/api/relay/subscription"));
        assert!(is_imgenai_url("https://API.IMGENAI.NET./v1"));
        assert!(!is_imgenai_url("https://evilimgenai.net/v1"));
        assert!(!is_imgenai_url("https://api.imgenai.net.example.com/v1"));
        assert!(!is_imgenai_url("https://api.openai.com/v1"));
        assert!(!is_imgenai_url("not a url"));
    }

    #[test]
    fn only_loopback_proxies_are_probed() {
        assert_eq!(
            loopback_proxy_addrs("http://127.0.0.1:7890"),
            vec!["127.0.0.1:7890".parse().unwrap()]
        );
        assert_eq!(
            loopback_proxy_addrs("127.0.0.1:7890"),
            vec!["127.0.0.1:7890".parse().unwrap()]
        );
        assert_eq!(
            loopback_proxy_addrs("socks5://[::1]:10808"),
            vec!["[::1]:10808".parse().unwrap()]
        );
        assert_eq!(
            loopback_proxy_addrs("http://user:pass@localhost:7890"),
            vec![
                "127.0.0.1:7890".parse().unwrap(),
                "[::1]:7890".parse().unwrap()
            ]
        );
        assert!(loopback_proxy_addrs("http://192.168.1.2:7890").is_empty());
        assert!(loopback_proxy_addrs("http://proxy.example.com:8080").is_empty());
    }

    #[test]
    fn dead_local_proxy_falls_back_to_direct_for_imgenai() {
        let proxy = format!("http://127.0.0.1:{}", closed_local_port());
        let choice = direct_when_local_proxy_down(
            ProxyChoice::Explicit(proxy),
            "https://api.imgenai.net/v1",
        );
        assert_eq!(choice, ProxyChoice::Direct);
    }

    #[test]
    fn running_local_proxy_is_kept() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let proxy = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let choice = direct_when_local_proxy_down(
            ProxyChoice::Explicit(proxy.clone()),
            "https://api.imgenai.net/v1",
        );
        assert_eq!(choice, ProxyChoice::LocalWithFallback(proxy));
    }

    #[test]
    fn other_hosts_and_remote_proxies_are_untouched() {
        let dead = format!("http://127.0.0.1:{}", closed_local_port());
        assert_eq!(
            direct_when_local_proxy_down_with(
                ProxyChoice::Explicit(dead.clone()),
                "https://api.openai.com/v1",
                |_| panic!("非 imgenai 地址不该探测"),
            ),
            ProxyChoice::Explicit(dead)
        );
        assert_eq!(
            direct_when_local_proxy_down_with(
                ProxyChoice::Explicit("http://10.0.0.8:7890".into()),
                "https://api.imgenai.net/v1",
                |_| panic!("远端代理不该探测"),
            ),
            ProxyChoice::Explicit("http://10.0.0.8:7890".into())
        );
        for choice in [ProxyChoice::Direct, ProxyChoice::Auto] {
            assert_eq!(
                direct_when_local_proxy_down_with(
                    choice.clone(),
                    "https://api.imgenai.net/v1",
                    |_| panic!("没有显式代理时不该探测"),
                ),
                choice
            );
        }
    }

    /// 真实网络：本机代理没开时，经它请求 api.imgenai.net 连不上（客户遇到的 502 就是这样来的）；
    /// 改直连后能到 imgenai（没带 Key，服务器回 4xx）。需要联网，手动跑：
    /// `bash scripts/imgenai/test.sh -p codex-plus-core --lib real_request_reaches_imgenai -- --ignored`
    #[tokio::test]
    #[ignore]
    async fn real_request_reaches_imgenai_when_local_proxy_is_down() {
        let url = "https://api.imgenai.net/v1/models";
        let dead = ProxyChoice::Explicit(format!("http://127.0.0.1:{}", closed_local_port()));
        let through_dead =
            build_client_with_proxy_choice("imgenai-test", &dead, ClientOptions::default()).unwrap();
        let error = through_dead.get(url).send().await.expect_err("代理没开，经它请求应当失败");
        assert!(error.is_connect(), "{error:?}");

        let choice = direct_when_local_proxy_down(dead, "https://api.imgenai.net/v1");
        assert_eq!(choice, ProxyChoice::Direct);
        let direct =
            build_client_with_proxy_choice("imgenai-test", &choice, ClientOptions::default()).unwrap();
        let response = direct.get(url).send().await.expect("直连应当能到 imgenai");
        assert!(response.status().is_client_error(), "{}", response.status());
        eprintln!("经没开的代理：{error}\n改直连后：HTTP {}", response.status());
    }

    #[test]
    fn provider_specific_proxy_is_never_overridden() {
        let dead = format!("http://127.0.0.1:{}", closed_local_port());
        assert_eq!(
            relay_proxy_choice(Some(&dead), "https://api.imgenai.net/v1"),
            ProxyChoice::Explicit(dead)
        );
        assert_eq!(
            relay_proxy_choice(Some("direct"), "https://api.imgenai.net/v1"),
            ProxyChoice::Direct
        );
    }
}

/// 本机代理软件开着、节点却不通（客户看到「tls handshake eof」）时改走直连。
#[cfg(test)]
mod imgenai_broken_proxy_tests {
    use super::*;
    use std::net::SocketAddr;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    #[derive(Clone, Copy)]
    enum Node {
        /// 先答应建隧道，再把连接断开：Clash 一类软件节点不通时的样子。
        Dropped,
        /// 直接回 502。
        Refused,
        /// 答应建隧道后一直不出声。
        Silent,
        /// 正常转发到这个地址。
        Working(SocketAddr),
    }

    async fn read_head(stream: &mut (impl AsyncReadExt + Unpin)) -> String {
        let mut head = Vec::new();
        let mut byte = [0_u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            match stream.read(&mut byte).await {
                Ok(1) => head.push(byte[0]),
                _ => break,
            }
        }
        String::from_utf8_lossy(&head).into_owned()
    }

    async fn fake_proxy(node: Node) -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let tunnels = Arc::new(AtomicUsize::new(0));
        let counter = tunnels.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let counter = counter.clone();
                tokio::spawn(async move {
                    if !read_head(&mut stream).await.starts_with("CONNECT ") {
                        return; // 端口探测只连一下，不算
                    }
                    counter.fetch_add(1, Ordering::SeqCst);
                    if matches!(node, Node::Refused) {
                        let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n").await;
                        return;
                    }
                    let _ = stream.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await;
                    match node {
                        Node::Dropped => {
                            // 先收下握手的第一段再断开，对方看到的是 EOF 而不是 RST。
                            let mut hello = [0_u8; 4096];
                            let _ = stream.read(&mut hello).await;
                        }
                        Node::Silent => tokio::time::sleep(std::time::Duration::from_secs(30)).await,
                        Node::Working(target) => {
                            let mut upstream = TcpStream::connect(target).await.unwrap();
                            let _ = tokio::io::copy_bidirectional(&mut stream, &mut upstream).await;
                        }
                        Node::Refused => unreachable!(),
                    }
                });
            }
        });
        (address, tunnels)
    }

    /// 冒充 api.imgenai.net 的 HTTPS 服务，数收到了几个完整请求；请求体原样返回。
    async fn fake_imgenai() -> (SocketAddr, Arc<AtomicUsize>) {
        let certified = rcgen::generate_simple_self_signed(vec!["api.imgenai.net".to_string()]).unwrap();
        let key = rustls::pki_types::PrivateKeyDer::try_from(certified.signing_key.serialize_der()).unwrap();
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certified.cert.der().clone()], key)
        .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let counter = requests.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (acceptor, counter) = (acceptor.clone(), counter.clone());
                tokio::spawn(async move {
                    let Ok(mut stream) = acceptor.accept(stream).await else {
                        return;
                    };
                    let head = read_head(&mut stream).await.to_ascii_lowercase();
                    let length = head
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length: "))
                        .map_or(0, |value| value.trim().parse::<usize>().unwrap());
                    let mut body = vec![0_u8; length];
                    stream.read_exact(&mut body).await.unwrap();
                    counter.fetch_add(1, Ordering::SeqCst);
                    let reply = format!("HTTP/1.1 200 OK\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n");
                    let _ = stream.write_all(reply.as_bytes()).await;
                    let _ = stream.write_all(&body).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        (address, requests)
    }

    /// 按正式代码的规则选代理、建 client；只有两处是测试专用：域名指到本机、认自签证书。
    fn client(proxy: &str, connect_timeout: Option<std::time::Duration>) -> reqwest::Client {
        let choice = direct_when_local_proxy_down(
            ProxyChoice::Explicit(proxy.to_string()),
            "https://api.imgenai.net/v1",
        );
        assert_eq!(choice, ProxyChoice::LocalWithFallback(proxy.to_string()), "代理端口有人听");
        client_builder_with_proxy_choice(
            "imgenai-test",
            &choice,
            ClientOptions { connect_timeout, ..ClientOptions::default() },
        )
        .unwrap()
        .resolve("api.imgenai.net", "127.0.0.1:0".parse().unwrap())
        .danger_accept_invalid_certs(true)
        .build()
        .unwrap()
    }

    fn url(server: SocketAddr) -> String {
        format!("https://api.imgenai.net:{}/v1/responses", server.port())
    }

    fn bypassed(proxy: &str) -> bool {
        bypassed_local_proxies().contains_key(proxy)
    }

    #[tokio::test]
    async fn model_request_survives_broken_node() {
        for node in [Node::Dropped, Node::Refused] {
            let (server, requests) = fake_imgenai().await;
            let (proxy, tunnels) = fake_proxy(node).await;
            let client = client(&proxy, None);
            let response = crate::protocol_proxy::send_upstream_request_with_header_timeout(
                client.post(url(server)).body("你好"),
                None,
            )
            .await
            .expect("代理不通时应当改走直连");
            assert_eq!(response.text().await.unwrap(), "你好");
            assert_eq!(requests.load(Ordering::SeqCst), 1, "请求只能到服务器一次");
            assert_eq!(tunnels.load(Ordering::SeqCst), 1);

            // 后面的请求不再先撞一次坏节点。
            client.get(url(server)).send().await.unwrap();
            assert_eq!(requests.load(Ordering::SeqCst), 2);
            assert_eq!(tunnels.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn silent_node_is_given_up_after_connect_timeout() {
        let (server, requests) = fake_imgenai().await;
        let (proxy, _) = fake_proxy(Node::Silent).await;
        let client = client(&proxy, Some(std::time::Duration::from_millis(300)));
        let started = std::time::Instant::now();
        crate::protocol_proxy::send_upstream_request_with_header_timeout(client.get(url(server)), None)
            .await
            .expect("节点不出声时应当改走直连");
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "{:?}", started.elapsed());
        assert_eq!(requests.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn account_request_survives_broken_node() {
        let (server, requests) = fake_imgenai().await;
        let (proxy, _) = fake_proxy(Node::Dropped).await;
        let request = client(&proxy, None).post(url(server)).body("order");
        let response = send_with_direct_fallback(request).await.expect("应当改走直连");
        assert_eq!(response.status(), 200);
        assert_eq!(requests.load(Ordering::SeqCst), 1, "下单这类请求不能发两次");
    }

    #[tokio::test]
    async fn working_proxy_is_still_used() {
        let (server, requests) = fake_imgenai().await;
        let (proxy, tunnels) = fake_proxy(Node::Working(server)).await;
        let client = client(&proxy, None);
        for _ in 0..2 {
            crate::protocol_proxy::send_upstream_request_with_header_timeout(client.get(url(server)), None)
                .await
                .unwrap();
        }
        assert_eq!(requests.load(Ordering::SeqCst), 2);
        assert_eq!(tunnels.load(Ordering::SeqCst), 2, "代理正常时照旧走代理");
        assert!(!bypassed(&proxy));
    }

    #[tokio::test]
    async fn returns_to_proxy_when_direct_fails_too() {
        // 直连的端口没人听；代理能转发到真正的服务。
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let (server, requests) = fake_imgenai().await;
        let (proxy, tunnels) = fake_proxy(Node::Working(server)).await;
        let client = client(&proxy, None);
        switch_local_proxy_route(&LocalProxyRoute { proxy: proxy.clone(), direct: false });
        crate::protocol_proxy::send_upstream_request_with_header_timeout(client.get(url(closed)), None)
            .await
            .expect("直连不通时应当回到代理");
        assert_eq!((tunnels.load(Ordering::SeqCst), requests.load(Ordering::SeqCst)), (1, 1));
        assert!(!bypassed(&proxy));
    }

    #[tokio::test]
    async fn both_routes_down_reports_the_error() {
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let (proxy, _) = fake_proxy(Node::Dropped).await;
        let error = crate::protocol_proxy::send_upstream_request_with_header_timeout(
            client(&proxy, None).get(url(closed)),
            None,
        )
        .await
        .expect_err("两条路都不通应当报错");
        assert!(error.to_string().contains("上游请求失败"), "{error:#}");
    }

    #[test]
    fn bypass_expires_and_only_covers_imgenai() {
        let proxy = "http://127.0.0.1:1";
        let route = |url: &str| local_proxy_for(proxy, "localhost,127.0.0.1,::1", &url.parse().unwrap());
        assert_eq!(route("https://api.imgenai.net/v1").as_deref(), Some(proxy));
        switch_local_proxy_route(&LocalProxyRoute { proxy: proxy.into(), direct: false });
        assert_eq!(route("https://api.imgenai.net/v1"), None);
        assert_eq!(route("https://api.openai.com/v1").as_deref(), Some(proxy), "别家的地址照旧走代理");
        assert_eq!(route("http://127.0.0.1:57521/gw"), None);
        bypassed_local_proxies().insert(proxy.into(), std::time::Instant::now());
        assert_eq!(route("https://api.imgenai.net/v1").as_deref(), Some(proxy), "到时间后重新试代理");
    }

    #[test]
    fn no_proxy_list_is_respected() {
        assert!(no_proxy_matches("localhost, imgenai.net", "api.imgenai.net"));
        assert!(no_proxy_matches(".imgenai.net", "api.imgenai.net"));
        assert!(no_proxy_matches("*", "api.imgenai.net"));
        assert!(no_proxy_matches("::1", "[::1]"));
        assert!(!no_proxy_matches("genai.net", "api.imgenai.net"));
        assert!(!no_proxy_matches("", "api.imgenai.net"));
        assert!(!no_proxy_matches("localhost,,127.0.0.1", "api.imgenai.net"));
    }

    /// 真实网络：经不通的本机代理请求真正的 api.imgenai.net。没带 Key，服务器回 4xx。手动跑：
    /// `bash scripts/imgenai/test.sh -p codex-plus-core --lib real_request_survives_broken_node -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn real_request_survives_broken_node() {
        let (proxy, tunnels) = fake_proxy(Node::Dropped).await;
        let choice = direct_when_local_proxy_down(ProxyChoice::Explicit(proxy), "https://api.imgenai.net/v1");
        let client = build_client_with_proxy_choice("imgenai-test", &choice, ClientOptions::default()).unwrap();
        let url = "https://api.imgenai.net/v1/models";
        let error = client.get(url).send().await.expect_err("不换路时就是客户看到的报错");
        eprintln!("不换路：{}", crate::protocol_proxy::error_chain(&anyhow::Error::new(error)));
        let response = crate::protocol_proxy::send_upstream_request_with_header_timeout(client.get(url), None)
            .await
            .expect("应当改走直连");
        eprintln!("换路后：HTTP {}", response.status());
        assert!(response.status().is_client_error());
        assert_eq!(tunnels.load(Ordering::SeqCst), 2);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn relay_with_base_url(base_url: &str) -> crate::settings::RelayProfile {
        crate::settings::RelayProfile {
            base_url: base_url.to_string(),
            ..crate::settings::RelayProfile::default()
        }
    }

    #[tokio::test]
    async fn relay_proxy_keeps_loopback_direct_with_existing_no_proxy() {
        // 只给子进程设 NO_PROXY，避免影响并行测试使用的 HTTP 客户端。
        const CHILD: &str = "CODEX_PLUS_TEST_RELAY_NO_PROXY";
        if std::env::var_os(CHILD).is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "http_client::tests::relay_proxy_keeps_loopback_direct_with_existing_no_proxy",
                ])
                .env(CHILD, "1")
                .env("NO_PROXY", "internal.test")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }

        use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};
        let local = MockServer::start().await;
        let proxy = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&local)
            .await;
        let mut relay = relay_with_base_url(&local.uri());
        relay.gateway_proxy = Some(proxy.uri());
        let builder = reqwest::Client::builder()
            .resolve("internal.test", *local.address())
            .resolve("external.test", *local.address());
        let custom = build_for_relay(builder, &relay).unwrap();
        for client in [proxied_client_for_relay("test", &relay).unwrap(), custom.clone()] {
            let response = client.get(local.uri()).send().await.unwrap();
            assert_eq!(response.status(), 200);
        }
        // 用户排除的域名仍然直连，其他域名继续走代理。两个域名均只解析到测试服务器。
        let internal = custom.get("http://internal.test").send().await.unwrap();
        assert_eq!(internal.status(), 200);
        assert!(proxy.received_requests().await.unwrap().is_empty());
        let external = custom.get("http://external.test").send().await.unwrap();
        assert_eq!(external.status(), 404);
        assert_eq!(proxy.received_requests().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn relay_loopback_bypasses_http_only_environment_proxy() {
        use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};
        const CHILD: &str = "CODEX_PLUS_TEST_HTTP_ONLY_PROXY";
        if std::env::var_os(CHILD).is_none() {
            let proxy = MockServer::start().await;
            let status = tokio::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "http_client::tests::relay_loopback_bypasses_http_only_environment_proxy",
                ])
                .env(CHILD, "1")
                .env_remove("HTTPS_PROXY")
                .env_remove("https_proxy")
                .env_remove("ALL_PROXY")
                .env_remove("all_proxy")
                .env_remove("REQUEST_METHOD")
                .env("HTTP_PROXY", proxy.uri())
                .env("NO_PROXY", "internal.test")
                .status()
                .await
                .unwrap();
            assert!(status.success());
            assert!(proxy.received_requests().await.unwrap().is_empty());
            return;
        }
        let local = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&local)
            .await;
        let url = format!("{}/gw/codex/v1/models", local.uri());
        let choice = resolve_proxy_choice_with(None, Some(&url), |_| None);
        let client = build_client_with_proxy_choice("test", &choice, ClientOptions::default()).unwrap();
        assert_eq!(client.get(url).send().await.unwrap().status(), 200);
    }

    #[test]
    fn relay_proxy_target_url_is_upstream_base_url() {
        assert_eq!(
            relay_proxy_target_url(&relay_with_base_url(" https://api.example.com/v1 ")),
            Some("https://api.example.com/v1")
        );
        assert_eq!(
            relay_proxy_target_url(&relay_with_base_url("HTTP://10.0.0.8:8000/v1")),
            Some("HTTP://10.0.0.8:8000/v1")
        );
        assert_eq!(relay_proxy_target_url(&relay_with_base_url("")), None);
        assert_eq!(relay_proxy_target_url(&relay_with_base_url("api.example.com")), None);
    }

    /// #3220：供应商的上游地址要交给按 URL 求系统代理的那条路（Windows PAC），
    /// 求得的代理就是 client 实际用的代理。
    #[test]
    fn relay_upstream_url_reaches_system_proxy_lookup() {
        let relay = relay_with_base_url("https://api.example.com/v1");
        let mut seen = None;
        let choice = resolve_proxy_choice_with(None, relay_proxy_target_url(&relay), |url| {
            seen = url.map(str::to_string);
            Some("http://127.0.0.1:7890".to_string())
        });
        assert_eq!(seen.as_deref(), Some("https://api.example.com/v1"));
        assert_eq!(choice, ProxyChoice::Explicit("http://127.0.0.1:7890".to_string()));
    }

    #[test]
    fn relay_system_proxy_uses_real_upstream_behind_local_transport() {
        for transport in ["http://127.0.0.1:57321/v1", "http://127.0.0.1:57321/gw/codex/v1", ""] {
            let mut relay = relay_with_base_url(transport);
            relay.upstream_base_url = " https://upstream.example.test/v1 ".into();
            let choice = resolve_proxy_choice_with(None, relay_proxy_target_url(&relay), |url| {
                assert_eq!(url, Some("https://upstream.example.test/v1"));
                Some("http://127.0.0.1:7890".into())
            });
            assert_eq!(choice, ProxyChoice::Explicit("http://127.0.0.1:7890".into()));
        }
    }

    /// 供应商自己填了代理或设成直连时，不再去求系统代理。
    #[test]
    fn relay_proxy_override_skips_system_proxy_lookup() {
        let lookup = |_: Option<&str>| -> Option<String> { panic!("不应求系统代理") };
        assert_eq!(
            resolve_proxy_choice_with(
                Some("http://proxy.example:8080"),
                Some("https://a.example"),
                lookup
            ),
            ProxyChoice::Explicit("http://proxy.example:8080".to_string())
        );
        assert_eq!(
            resolve_proxy_choice_with(Some("direct"), Some("https://a.example"), lookup),
            ProxyChoice::Direct
        );
    }

    #[test]
    fn protocol_proxy_connect_timeout_is_part_of_relay_client_cache_key() {
        let proxy = ProxyChoice::Direct;
        let default = RelayClientKey::current("test-agent", proxy.clone(), None);
        let configured = RelayClientKey::current(
            "test-agent",
            proxy,
            Some(std::time::Duration::from_secs(5)),
        );
        assert_ne!(default, configured);
    }
}
