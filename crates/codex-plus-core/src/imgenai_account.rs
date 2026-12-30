//! imgenai 分发版：「imgenai 账户」拓展的后台，内置在客户端里，不依赖 Node。
//!
//! 账户页经 `ctx.backend.call(方法, 参数)` 调到这里（[`crate::extension_backend::call`] 遇到内置的
//! imgenai-account 拓展时直接转过来，不起 Node 进程）。Windows 上多数人既没装 Node 也没装 Codex App，
//! 原来的 Node 后台在那里起不来，账户页连登录都做不了。
//!
//! - 只保存网站返回的登录令牌，不保存密码；令牌写在拓展数据目录的 `session.json`（权限 0600），
//!   位置与原来的 Node 后台相同，升级后不用重新登录。
//! - 可以同时保存多个账号，同一时间只有一个「当前账号」：页面用它的密钥填拓展配置 `apiKey`，
//!   供应商池里的 imgenai 就跟着用这个账号。切换账号不用重新输密码。
//! - 每个账号记住自己选的中转密钥（网站上的任意一把）；没选过时用名为「桌面客户端」的那把，没有就新建。
//!   密钥也能在客户端里新建、删除（和官网「API 中转」页同一套接口），正在用的那把不让删。
//! - 每个方法都返回 `{ ok: true, ... }` 或 `{ ok: false, code, status, message }`，页面按 code 决定下一步。
//! - 网络请求和客户端其它外部请求一样走系统代理 / 代理环境变量。

use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use serde_json::{Map, Value, json};

use crate::imgenai_antigravity::Line as AntigravityRoute;
use crate::imgenai_antigravity_line::{AntigravityLine, default_config_path};
use crate::imgenai_claude_desktop::{self, ClaudeDesktop, DesktopLine};
use crate::imgenai_claude_line::{self, ClaudeLine, Line as ClaudeCodeRoute};
use crate::imgenai_source::{Choice, CnWallet, Source, SourceStore};
use crate::tools::ToolId;

const DEFAULT_SITE: &str = "https://imgenai.net";
/// 客户端专用的中转密钥名：登录后找这个名字的密钥，没有就新建一把。
const KEY_NAME: &str = "桌面客户端";
/// 国产模型专用密钥的名字，和网站后端的默认名字一致。
const CN_KEY_NAME: &str = "国产模型";
/// 带上国产模型专用密钥的列表。
const CN_TOKENS: &str = "/api/relay/tokens?include_cn=1";
/// 连 Claude 和国产模型的专用密钥一起列出来。
const ALL_TOKENS: &str = "/api/relay/tokens?include_claude=1&include_cn=1";
/// 「使用的模型」按页面分开记，这是两个页面的名字。
const CLAUDE_AGENT: &str = "claude";
const DESKTOP_AGENT: &str = "claudeDesktop";
const ANTIGRAVITY_AGENT: &str = "antigravity";
const USER_AGENT: &str = "imgenai-desktop";
const TIMEOUT: Duration = Duration::from_secs(15);
const MAX_JSON_BYTES: usize = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;
/// 支付二维码地址最多跟几次跳转。
const MAX_IMAGE_REDIRECTS: usize = 3;
/// 新建密钥时名称的长度上限（字符数）。
const MAX_KEY_NAME_CHARS: usize = 30;

/// 页面能看懂的错误：`code` 决定下一步（例如 SESSION_EXPIRED 回到登录），`message` 直接显示。
#[derive(Debug)]
struct ApiError {
    message: String,
    status: u16,
    code: Value,
}

impl ApiError {
    fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), status: 0, code: json!("") }
    }

    fn code(message: impl Into<String>, code: &str) -> Self {
        Self { code: json!(code), ..Self::new(message) }
    }
}

type ApiResult<T> = Result<T, ApiError>;

/// 后台调用入口。`config` 是拓展的生效配置（读 `siteBase` 和正在用的 `apiKey`、`cnApiKey`），`data_dir` 是拓展数据目录。
/// 方法名不认识时返回 Err，和其它拓展后台「没有这个方法」的报错一致；其余情况都返回带 ok 的对象。
pub async fn call(config: &Value, data_dir: &Path, method: &str, params: &Value) -> anyhow::Result<Value> {
    let account = Account {
        site: normalize_site(config.get("siteBase")),
        data_dir: data_dir.to_path_buf(),
        session_file: data_dir.join("session.json"),
        current_key: config.get("apiKey").and_then(Value::as_str).unwrap_or_default().trim().to_string(),
        current_cn_key: config.get("cnApiKey").and_then(Value::as_str).unwrap_or_default().trim().to_string(),
        can_draw: config.get("imageOff").and_then(Value::as_bool) != Some(true)
            && !config.get("imageApiKey").and_then(Value::as_str).unwrap_or_default().trim().is_empty(),
    };
    let empty = Value::Object(Map::new());
    let params = if params.is_object() { params } else { &empty };
    let outcome = match method {
        "state" => Ok(account.state()),
        "login" => account.login(params).await,
        "enterpriseLogin" => account.enterprise_login(params).await,
        "sendCode" => account.send_code(params).await,
        "register" => account.register(params).await,
        "resetPassword" => account.reset_password(params).await,
        "logout" => account.logout(),
        "switchAccount" => account.switch_account(params),
        "overview" => account.overview().await,
        "ensureKey" => account.ensure_key().await,
        "keys" => account.keys().await,
        "selectKey" => account.select_key(params).await,
        "createKey" => account.create_key(params).await,
        "deleteKey" => account.delete_key(params).await,
        "ensureCnKey" => account.ensure_cn_key().await,
        "imageInfo" => account.image_info(params).await,
        "syncImageTool" => {
            account.sync_image_tool(false);
            account.sync_antigravity_image_tool(false);
            Ok(json!({}))
        }
        "freeTrial" => account.post_message("/api/relay/free-trial", "已开通免费试用").await,
        "useResetCard" => account.use_reset_card(params).await,
        "switchPlan" => account.switch_plan(params).await,
        "createOrder" => account.create_order(params).await,
        "orderStatus" => account.order_status(params).await,
        "antigravityStatus" => account.antigravity_status().await,
        "launchAntigravity" => account.launch_antigravity(params).await,
        "antigravityKeepLine" => account.antigravity_keep_line(params).await,
        "claudeStatus" => account.claude_status().await,
        "launchClaude" => account.launch_claude(params).await,
        "installClaude" => account.install_claude(),
        "claudeCli" => Ok(json!({ "cliPath": claude_cli_path() })),
        "claudeKeepLine" => account.claude_keep_line(params).await,
        "claudeChannel" => account.claude_channel(params).await,
        "claudeSource" => account.claude_source(params).await,
        "antigravitySource" => account.antigravity_source(params).await,
        "openClaudeDesktop" => account.open_claude_desktop(params).await,
        "claudeDesktopSource" => account.claude_desktop_source(params).await,
        "restoreClaudeDesktop" => account.restore_claude_desktop(),
        "unreadMessages" => account.unread_messages().await,
        "messages" => account.messages().await,
        "readMessage" => account.read_message(params).await,
        "wechatConfig" => account.wechat_config().await,
        "wechatLoginQrcode" => account.wechat_login_qrcode().await,
        "wechatLoginCheck" => account.wechat_login_check(params).await,
        "wechatRegister" => account.wechat_register(params).await,
        "wechatBindLogin" => account.wechat_bind_login(params).await,
        "wechatMe" => account.wechat_me().await,
        "wechatBindQrcode" => account.wechat_bind_qrcode().await,
        "wechatCheck" => account.wechat_check(params).await,
        "wechatBindConfirm" => account.wechat_bind_confirm(params).await,
        "openUrl" => open_url_param(params),
        "openSite" => account.open_site(params),
        _ => anyhow::bail!("后台没有方法 {method}"),
    };
    Ok(match outcome {
        Ok(mut result) => {
            let mut merged = Map::new();
            merged.insert("ok".into(), json!(true));
            if let Some(fields) = result.as_object_mut() {
                merged.append(fields);
            }
            Value::Object(merged)
        }
        Err(error) => json!({ "ok": false, "code": error.code, "status": error.status, "message": error.message }),
    })
}

struct Account {
    site: String,
    data_dir: PathBuf,
    session_file: PathBuf,
    /// 拓展配置里正在用的中转密钥，用来在密钥列表里标出「当前使用」的那把。
    current_key: String,
    /// 拓展配置里正在用的国产模型密钥。
    current_cn_key: String,
    /// 有生图密钥、也没有关掉生图。
    can_draw: bool,
}

/// 本地保存的登录账号。文件里写成 `{ "active": 账号 id, "accounts": [{ id, token, user, savedAt, keyId? }] }`；
/// 1.0.4 及更早只存一个账号（`{ token, user, savedAt }`），读的时候当成只有这一个账号，下次写入时换成新格式。
#[derive(Default)]
struct Sessions {
    active: Option<String>,
    accounts: Vec<Value>,
}

impl Sessions {
    fn parse(raw: &Value) -> Self {
        if let Some(list) = raw.get("accounts").and_then(Value::as_array) {
            let accounts: Vec<Value> = list.iter().filter(|entry| has_token(entry) && entry_id(entry).is_some()).cloned().collect();
            let active = text_of(raw.get("active")).filter(|id| accounts.iter().any(|entry| entry_id(entry).as_deref() == Some(id)));
            return Self { active, accounts };
        }
        if !has_token(raw) {
            return Self::default();
        }
        let mut entry = raw.clone();
        let id = account_id(raw.get("user"));
        entry["id"] = json!(id);
        Self { active: Some(id), accounts: vec![entry] }
    }

    fn find(&self, id: &str) -> Option<&Value> {
        self.accounts.iter().find(|entry| entry_id(entry).as_deref() == Some(id))
    }

    fn active_entry(&self) -> Option<&Value> {
        self.active.as_deref().and_then(|id| self.find(id))
    }

    fn active_entry_mut(&mut self) -> Option<&mut Value> {
        let id = self.active.clone()?;
        self.accounts.iter_mut().find(|entry| entry_id(entry).as_deref() == Some(id.as_str()))
    }

    fn remove(&mut self, id: &str) {
        self.accounts.retain(|entry| entry_id(entry).as_deref() != Some(id));
        if self.active.as_deref() == Some(id) {
            self.active = None;
        }
    }

    /// 给页面看的账号列表：不含令牌。
    fn summary(&self) -> Value {
        Value::Array(
            self.accounts
                .iter()
                .map(|entry| {
                    let user = entry.get("user");
                    json!({
                        "id": entry_id(entry),
                        "phone": text_of(user.and_then(|user| user.get("phone"))).unwrap_or_default(),
                        "nickname": text_of(user.and_then(|user| user.get("nickname"))).unwrap_or_default(),
                        "active": entry_id(entry) == self.active,
                    })
                })
                .collect(),
        )
    }

    fn user(&self) -> Value {
        self.active_entry().and_then(|entry| entry.get("user")).cloned().unwrap_or(Value::Null)
    }
}

impl Account {
    fn read_sessions(&self) -> Sessions {
        std::fs::read(&self.session_file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .map(|raw| Sessions::parse(&raw))
            .unwrap_or_default()
    }

    /// 写回账号列表；一个账号都不剩时删掉文件。
    fn write_sessions(&self, sessions: &Sessions) -> ApiResult<()> {
        if sessions.accounts.is_empty() {
            let _ = std::fs::remove_file(&self.session_file);
            return Ok(());
        }
        let fail = |error: std::io::Error| ApiError::new(format!("保存登录状态失败：{error}"));
        if let Some(parent) = self.session_file.parent() {
            std::fs::create_dir_all(parent).map_err(fail)?;
        }
        let body = json!({ "active": sessions.active, "accounts": sessions.accounts });
        std::fs::write(&self.session_file, body.to_string()).map_err(fail)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.session_file, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    /// 调网站接口：带上当前账号的登录令牌，401 当作这个账号登录过期、把它从本地移除；`success: false` 转成 ApiError。
    async fn api(&self, method: reqwest::Method, path: &str, body: Option<Value>, auth: bool) -> ApiResult<Value> {
        let url = format!("{}{path}", self.site);
        let client = client_for(&url)?;
        let mut request = client.request(method, &url).header("Accept", "application/json");
        let mut account_id = None;
        if auth {
            let sessions = self.read_sessions();
            let entry = sessions
                .active_entry()
                .ok_or(ApiError { status: 401, ..ApiError::code("请先登录 imgenai 账号", "NOT_LOGGED_IN") })?;
            let token = entry.get("token").and_then(Value::as_str).unwrap_or_default();
            request = request.header("Authorization", format!("Bearer {token}"));
            account_id = entry_id(entry);
        }
        if let Some(body) = body {
            request = request.header("Content-Type", "application/json").body(body.to_string());
        }
        let (status, _, bytes) = send(request, MAX_JSON_BYTES).await?;
        let json: Option<Value> = serde_json::from_slice(&bytes).ok();
        if auth && status == 401 {
            if let Some(id) = account_id {
                let mut sessions = self.read_sessions();
                sessions.remove(&id);
                let _ = self.write_sessions(&sessions);
            }
            return Err(ApiError { status: 401, ..ApiError::code("登录已过期，请重新登录", "SESSION_EXPIRED") });
        }
        let refused = json.as_ref().and_then(|json| json.get("success")) == Some(&Value::Bool(false));
        if !(200..300).contains(&status) || refused {
            let message = json
                .as_ref()
                .and_then(|json| text_of(json.get("message")))
                .unwrap_or_else(|| format!("imgenai 返回 HTTP {status}"));
            let code = json.as_ref().and_then(|json| json.get("code")).filter(|code| truthy(code)).cloned().unwrap_or(json!(""));
            return Err(ApiError { message, status, code });
        }
        match json {
            Some(json @ (Value::Object(_) | Value::Array(_))) => Ok(json),
            _ => Err(ApiError::new("imgenai 返回了无法识别的内容")),
        }
    }

    fn state(&self) -> Value {
        let sessions = self.read_sessions();
        json!({
            "loggedIn": sessions.active_entry().is_some(),
            "user": sessions.user(),
            "accounts": sessions.summary(),
            "site": self.site,
        })
    }

    /// 把登录 / 注册响应里的令牌写入本机 `session.json`（保留该账号原先选过的密钥），绝不把原始令牌透传给前端。
    fn save_login_session(&self, json: &Value, fallback_phone: &str) -> ApiResult<Value> {
        let token = json.get("token").and_then(Value::as_str).filter(|token| !token.is_empty());
        let Some(token) = token else {
            let message = text_of(json.get("message")).unwrap_or_else(|| "登录失败".into());
            return Err(ApiError::code(message, "LOGIN_FAILED"));
        };
        let user = pick_user(json.get("user"), fallback_phone);
        let id = account_id(Some(&user));
        let mut sessions = self.read_sessions();
        let mut entry = json!({ "id": id, "token": token, "user": user, "savedAt": now_millis() });
        if let Some(key_id) = sessions.find(&id).and_then(|old| old.get("keyId")).cloned() {
            entry["keyId"] = key_id;
        }
        match sessions.accounts.iter_mut().find(|old| entry_id(old).as_deref() == Some(id.as_str())) {
            Some(old) => *old = entry,
            None => sessions.accounts.push(entry),
        }
        sessions.active = Some(id);
        self.write_sessions(&sessions)?;
        let message = text_of(json.get("message")).unwrap_or_default();
        Ok(json!({ "user": user, "accounts": sessions.summary(), "message": message }))
    }

    /// 手机号 + 密码登录并设为当前账号；已经保存过的账号更新令牌，保留选过的密钥。
    async fn login(&self, params: &Value) -> ApiResult<Value> {
        let phone = params.get("phone").and_then(text_value).unwrap_or_default().trim().to_string();
        let password = params.get("password").and_then(text_value).unwrap_or_default();
        if phone.is_empty() || password.is_empty() {
            return Err(ApiError::code("请填写手机号和密码", "INVALID_INPUT"));
        }
        let json = self
            .api(reqwest::Method::POST, "/api/auth/login", Some(json!({ "phone": phone, "password": password })), false)
            .await?;
        self.save_login_session(&json, &phone)
    }

    /// 企业账号（用户名 + 密码）登录（`POST /api/auth/enterprise-login`）。
    async fn enterprise_login(&self, params: &Value) -> ApiResult<Value> {
        let username = params.get("username").and_then(text_value).unwrap_or_default().trim().to_string();
        let password = params.get("password").and_then(text_value).unwrap_or_default();
        if username.is_empty() || password.is_empty() {
            return Err(ApiError::code("请填写企业用户名和密码", "INVALID_INPUT"));
        }
        let json = self
            .api(
                reqwest::Method::POST,
                "/api/auth/enterprise-login",
                Some(json!({ "username": username, "password": password })),
                false,
            )
            .await?;
        self.save_login_session(&json, "")
    }

    /// 发送短信验证码（用于注册、找回密码、首次微信扫码关联老账号）。
    async fn send_code(&self, params: &Value) -> ApiResult<Value> {
        let phone = params.get("phone").and_then(text_value).unwrap_or_default().trim().to_string();
        if phone.is_empty() {
            return Err(ApiError::code("请输入手机号", "INVALID_INPUT"));
        }
        let json = self
            .api(reqwest::Method::POST, "/api/auth/send-code", Some(json!({ "phone": phone })), false)
            .await?;
        Ok(json!({ "message": text_of(json.get("message")).unwrap_or_else(|| "验证码已发送".into()) }))
    }

    /// 手机号 + 短信验证码 + 密码注册，成功后直接登录。
    async fn register(&self, params: &Value) -> ApiResult<Value> {
        let phone = params.get("phone").and_then(text_value).unwrap_or_default().trim().to_string();
        let password = params.get("password").and_then(text_value).unwrap_or_default();
        let sms_code = params.get("smsCode").and_then(text_value).unwrap_or_default().trim().to_string();
        let invite_code = params.get("inviteCode").and_then(text_value).unwrap_or_default().trim().to_string();
        if phone.is_empty() || password.is_empty() || sms_code.is_empty() {
            return Err(ApiError::code("请填写手机号、验证码和密码", "INVALID_INPUT"));
        }
        let mut payload = json!({ "phone": phone, "password": password, "smsCode": sms_code });
        if !invite_code.is_empty() {
            payload["inviteCode"] = json!(invite_code);
        }
        let json = self
            .api(reqwest::Method::POST, "/api/auth/register", Some(payload), false)
            .await?;
        self.save_login_session(&json, &phone)
    }

    /// 短信验证码重置密码（`POST /api/auth/reset-password`）。
    async fn reset_password(&self, params: &Value) -> ApiResult<Value> {
        let phone = params.get("phone").and_then(text_value).unwrap_or_default().trim().to_string();
        let code = params.get("code").and_then(text_value).unwrap_or_default().trim().to_string();
        let new_password = params.get("newPassword").and_then(text_value).unwrap_or_default();
        if phone.is_empty() || code.is_empty() || new_password.is_empty() {
            return Err(ApiError::code("请填写手机号、验证码和新密码", "INVALID_INPUT"));
        }
        let json = self
            .api(
                reqwest::Method::POST,
                "/api/auth/reset-password",
                Some(json!({ "phone": phone, "code": code, "newPassword": new_password })),
                false,
            )
            .await?;
        Ok(json!({ "message": text_of(json.get("message")).unwrap_or_else(|| "密码重置成功，请使用新密码登录".into()) }))
    }

    /// 退出当前账号；还保存着别的账号时换成第一个，页面接着给它配密钥。
    fn logout(&self) -> ApiResult<Value> {
        let mut sessions = self.read_sessions();
        if let Some(id) = sessions.active.clone() {
            sessions.remove(&id);
        }
        sessions.active = sessions.accounts.first().and_then(entry_id);
        self.write_sessions(&sessions)?;
        // 退出登录后 Antigravity 和 Claude 也不再用这个账号的密钥；还有别的账号时，下次刷新状态会换成它的。
        log_line_error("logout", self.antigravity_line().restore());
        self.sync_antigravity_image_tool(false);
        log_claude_line_error("logout", self.claude_line().restore());
        log_claude_line_error("logout", self.claude_desktop().restore());
        self.sync_image_tool(false);
        Ok(json!({ "loggedIn": sessions.active.is_some(), "user": sessions.user(), "accounts": sessions.summary() }))
    }

    fn switch_account(&self, params: &Value) -> ApiResult<Value> {
        let id = params.get("id").and_then(text_value).unwrap_or_default();
        let mut sessions = self.read_sessions();
        if sessions.find(&id).is_none() {
            return Err(ApiError::code("这个账号已经不在本机了，请重新登录", "ACCOUNT_NOT_FOUND"));
        }
        sessions.active = Some(id);
        self.write_sessions(&sessions)?;
        Ok(json!({ "user": sessions.user(), "accounts": sessions.summary() }))
    }

    /// 记下当前账号选的密钥（None 表示用默认的「桌面客户端」密钥）。
    fn set_preferred_key(&self, key_id: Option<&str>) -> ApiResult<()> {
        let mut sessions = self.read_sessions();
        let Some(entry) = sessions.active_entry_mut() else {
            return Err(ApiError { status: 401, ..ApiError::code("请先登录 imgenai 账号", "NOT_LOGGED_IN") });
        };
        match (entry.as_object_mut(), key_id) {
            (Some(fields), Some(key_id)) => {
                fields.insert("keyId".into(), json!(key_id));
            }
            (Some(fields), None) => {
                fields.remove("keyId");
            }
            _ => {}
        }
        self.write_sessions(&sessions)
    }

    fn preferred_key(&self) -> Option<String> {
        text_of(self.read_sessions().active_entry().and_then(|entry| entry.get("keyId")))
    }

    async fn overview(&self) -> ApiResult<Value> {
        let sessions = self.read_sessions();
        if sessions.active_entry().is_none() {
            return Ok(json!({ "loggedIn": false }));
        }
        let sub = unwrap(self.api(reqwest::Method::GET, "/api/relay/subscription", None, true).await?);
        let sub = if sub.is_object() || sub.is_array() { sub } else { Value::Null };
        Ok(json!({ "loggedIn": true, "user": sessions.user(), "accounts": sessions.summary(), "sub": sub }))
    }

    async fn list_tokens(&self) -> ApiResult<Vec<Value>> {
        self.tokens_at("/api/relay/tokens").await
    }

    async fn tokens_at(&self, path: &str) -> ApiResult<Vec<Value>> {
        let data = unwrap(self.api(reqwest::Method::GET, path, None, true).await?);
        Ok(match data {
            Value::Array(list) => list,
            Value::Object(mut map) => match map.remove("items") {
                Some(Value::Array(list)) => list,
                _ => Vec::new(),
            },
            _ => Vec::new(),
        })
    }

    /// 当前账号要用的密钥：选过的那把还在就用它，否则用「桌面客户端」，没有就新建；
    /// 没订阅时网站会拒绝新建（RELAY_NO_SUBSCRIPTION / RELAY_NOT_ENABLED）。
    /// 自动跳过 Gemini、Claude、国产模型的专用密钥，它们各算各的额度，不能配给 GPT。
    async fn ensure_key(&self) -> ApiResult<Value> {
        let tokens = self.list_tokens().await?;
        if let Some(preferred) = self.preferred_key() {
            if let Some(token) = tokens
                .iter()
                .find(|token| {
                    !is_dedicated_token(token)
                        && token_id(token).as_deref() == Some(preferred.as_str())
                        && usable_key(token).is_some()
                })
            {
                return Ok(key_result(token));
            }
            // 选过的密钥在网站上删掉了（或拿不到完整内容）：回到默认密钥。
            self.set_preferred_key(None)?;
        }
        let mut token = pick_token(&tokens).cloned();
        if token.is_none() {
            self.api(reqwest::Method::POST, "/api/relay/tokens", Some(json!({ "name": KEY_NAME })), true).await?;
            token = pick_token(&self.list_tokens().await?).cloned();
        }
        match token {
            Some(token) => Ok(key_result(&token)),
            None => Err(ApiError::code("没有拿到中转密钥，请到官网「API 中转」页面查看", "KEY_UNAVAILABLE")),
        }
    }

    /// 当前账号在网站上的 Codex / GPT 密钥（排除各条线的专用密钥），只给打码后的样子；
    /// `current` 标出拓展配置里正在用的那把。
    async fn keys(&self) -> ApiResult<Value> {
        let tokens = self.list_tokens().await?;
        let preferred = self.preferred_key();
        let keys: Vec<Value> = tokens
            .iter()
            .filter(|token| !is_dedicated_token(token))
            .filter_map(|token| {
                let id = token_id(token)?;
                let key = usable_key(token);
                Some(json!({
                    "id": id,
                    "name": token.get("name").and_then(text_value).unwrap_or_default(),
                    "masked": key.as_deref().map(mask_key).unwrap_or_default(),
                    "usable": key.is_some(),
                    "current": key.as_deref().is_some_and(|key| !self.current_key.is_empty() && key == self.current_key),
                    "preferred": preferred.as_deref() == Some(id.as_str()),
                }))
            })
            .collect();
        Ok(json!({ "keys": keys, "hasDefaultKey": pick_token(&tokens).is_some(), "defaultName": KEY_NAME }))
    }

    /// 改用网站上的某一把密钥并记住；id 为空表示改回默认的「桌面客户端」密钥（没有就新建）。
    async fn select_key(&self, params: &Value) -> ApiResult<Value> {
        let id = params.get("id").and_then(text_value).unwrap_or_default().trim().to_string();
        if id.is_empty() {
            self.set_preferred_key(None)?;
            return self.ensure_key().await;
        }
        let tokens = self.list_tokens().await?;
        let Some(token) = tokens.iter().find(|token| token_id(token).as_deref() == Some(id.as_str())) else {
            return Err(ApiError::code("这把密钥在网站上已经删除了，请刷新后重选", "KEY_NOT_FOUND"));
        };
        if is_gemini_token(token) {
            return Err(ApiError::code("这是 Gemini 专用密钥，请在下方 Antigravity 卡片中使用", "GEMINI_KEY_ONLY"));
        }
        if is_dedicated_token(token) {
            return Err(ApiError::code("这把密钥是 Claude 或国产模型专用的，不能给 GPT 用，请换一把", "DEDICATED_KEY"));
        }
        if usable_key(token).is_none() {
            return Err(ApiError::code("网站没有给出这把密钥的完整内容，客户端用不了，请换一把", "KEY_UNAVAILABLE"));
        }
        self.set_preferred_key(Some(&id))?;
        Ok(key_result(token))
    }

    /// 在网站上新建一把密钥，返回它的 id 和名称（不改用它，页面再让用户选）。
    async fn create_key(&self, params: &Value) -> ApiResult<Value> {
        let name = params.get("name").and_then(text_value).unwrap_or_default().trim().to_string();
        if name.is_empty() {
            return Err(ApiError::code("请填写密钥名称", "INVALID_INPUT"));
        }
        if name.chars().count() > MAX_KEY_NAME_CHARS {
            return Err(ApiError::code(format!("密钥名称最多 {MAX_KEY_NAME_CHARS} 个字"), "INVALID_INPUT"));
        }
        let before: Vec<String> = self.list_tokens().await?.iter().filter_map(token_id).collect();
        self.api(reqwest::Method::POST, "/api/relay/tokens", Some(json!({ "name": name })), true).await?;
        // 网站新建后只回 success，新密钥的 id 从前后两次列表的差里找。
        let after = self.list_tokens().await?;
        let id = after
            .iter()
            .filter(|token| token.get("name").and_then(Value::as_str) == Some(name.as_str()))
            .filter_map(token_id)
            .rfind(|id| !before.contains(id));
        Ok(json!({ "id": id, "name": name }))
    }

    /// 在网站上删除一把密钥。正在用的那把不让删（删了客户端立刻用不了）；删的是这个账号选过的那把时改回默认。
    async fn delete_key(&self, params: &Value) -> ApiResult<Value> {
        let id = params.get("id").and_then(text_value).unwrap_or_default().trim().to_string();
        let valid = (1..=40).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
        if !valid {
            return Err(ApiError::code("密钥编号不合法", "INVALID_INPUT"));
        }
        let tokens = self.list_tokens().await?;
        let Some(token) = tokens.iter().find(|token| token_id(token).as_deref() == Some(id.as_str())) else {
            return Err(ApiError::code("这把密钥在网站上已经删除了", "KEY_NOT_FOUND"));
        };
        if usable_key(token).is_some_and(|key| !self.current_key.is_empty() && key == self.current_key) {
            return Err(ApiError::code("这把密钥正在使用，先改用别的密钥再删除", "KEY_IN_USE"));
        }
        self.api(reqwest::Method::DELETE, &format!("/api/relay/tokens/{id}"), None, true).await?;
        if self.preferred_key().as_deref() == Some(id.as_str()) {
            self.set_preferred_key(None)?;
        }
        Ok(json!({ "id": id }))
    }

    /// 国产模型的专用密钥，没有就在网站上建一把；页面拿它填拓展配置 `cnApiKey`，供应商池里随之多出「国产模型」。
    /// 正在用的那把还在就继续用它。没有在期订阅时网站拒绝新建（CN_NEED_SUB）。
    async fn ensure_cn_key(&self) -> ApiResult<Value> {
        let mut token = pick_cn_token(&self.tokens_at(CN_TOKENS).await?, &self.current_cn_key).cloned();
        if token.is_none() {
            let body = json!({ "name": CN_KEY_NAME, "group": "cn" });
            self.api(reqwest::Method::POST, "/api/relay/tokens", Some(body), true).await?;
            token = pick_cn_token(&self.tokens_at(CN_TOKENS).await?, "").cloned();
        }
        match token {
            Some(token) => Ok(key_result(&token)),
            None => Err(ApiError::code("没有拿到国产模型密钥，请稍后刷新再试", "KEY_UNAVAILABLE")),
        }
    }

    /// 生图：客户在网站上的生图密钥（`create` 时没有就建一把，和网站上点「创建」一样）、还剩多少积分、
    /// 能选的型号各要多少积分。页面拿密钥填拓展配置 `imageApiKey`，供应商池里随之多出「imgenai 生图」。
    async fn image_info(&self, params: &Value) -> ApiResult<Value> {
        let data = unwrap(self.api(reqwest::Method::GET, "/api/keys", None, true).await?);
        let mut key = pick_image_key(&data);
        if key.is_none() && params.get("create").and_then(Value::as_bool) == Some(true) {
            let made = self.api(reqwest::Method::POST, "/api/keys/generate", Some(json!({ "name": KEY_NAME })), true).await?;
            key = text_of(unwrap(made).get("api_key"));
        }
        // 价目读不到不影响使用，页面沿用上次的。
        let models = match &key {
            Some(key) => self.image_models(key).await.unwrap_or_default(),
            None => Vec::new(),
        };
        Ok(json!({ "key": key.unwrap_or_default(), "credits": data.get("sharedCredits").cloned().unwrap_or(Value::Null), "models": models }))
    }

    async fn image_models(&self, key: &str) -> ApiResult<Vec<Value>> {
        let url = format!("{}/v1/models", self.site);
        let request = client_for(&url)?.get(&url).header("Accept", "application/json").header("Authorization", format!("Bearer {key}"));
        let (status, _, bytes) = send(request, MAX_JSON_BYTES).await?;
        if !(200..300).contains(&status) {
            return Err(ApiError::new(format!("imgenai 返回 HTTP {status}")));
        }
        Ok(crate::imgenai_image::catalog(&serde_json::from_slice(&bytes).unwrap_or_default()))
    }

    async fn post_message(&self, path: &str, fallback: &str) -> ApiResult<Value> {
        let json = self.api(reqwest::Method::POST, path, Some(json!({})), true).await?;
        Ok(json!({ "message": text_of(json.get("message")).unwrap_or_else(|| fallback.into()) }))
    }

    async fn use_reset_card(&self, params: &Value) -> ApiResult<Value> {
        let channel = if params.get("channel").and_then(Value::as_str) == Some("gemini") {
            "gemini"
        } else {
            "gpt"
        };
        let json = self
            .api(
                reqwest::Method::POST,
                "/api/relay/reset-card/use",
                Some(json!({ "channel": channel })),
                true,
            )
            .await?;
        Ok(json!({ "message": text_of(json.get("message")).unwrap_or_else(|| "已使用重置卡".into()) }))
    }

    /// 同价档位免费互切（30 天冷却期）。能不能切由网站判断。
    async fn switch_plan(&self, params: &Value) -> ApiResult<Value> {
        let Some(target) = plan_key(params, "targetPlan") else {
            return Err(ApiError::code("不支持切换到该档位", "INVALID_INPUT"));
        };
        let json = self
            .api(
                reqwest::Method::POST,
                "/api/relay/switch-plan",
                Some(json!({ "target_plan": target })),
                true,
            )
            .await?;
        Ok(json!({
            "message": text_of(json.get("message")).unwrap_or_else(|| "套餐切换成功".into()),
            "data": json.get("data").cloned().unwrap_or(Value::Null),
        }))
    }

    /// kind = subscription（plan 为网站套餐列表里的代号）、pack（加油包，packTarget 为 gpt / gemini / claude，packKey 为网站加油包列表里的规格代号，不带就是默认规格）
    /// 或 cn_topup（国产模型余额，amount 为充值金额）。套餐和加油包的金额由网站后端计算；充值金额也由网站核对是不是在售的几档。
    async fn create_order(&self, params: &Value) -> ApiResult<Value> {
        let body = order_request_body(params)?;
        let order = unwrap(self.api(reqwest::Method::POST, "/api/payment/create", Some(body), true).await?);
        let Some(trade_order_id) = text_of(order.get("tradeOrderId")) else {
            return Err(ApiError::code("创建订单失败，请稍后重试", "ORDER_FAILED"));
        };
        let qr_url = text_of(order.get("qrcodeUrl")).unwrap_or_default();
        let payment_url = text_of(order.get("paymentUrl")).unwrap_or_else(|| qr_url.clone());
        let qr_data_url = image_data_url(&qr_url).await;
        Ok(json!({ "tradeOrderId": trade_order_id, "paymentUrl": payment_url, "qrDataUrl": qr_data_url }))
    }

    async fn order_status(&self, params: &Value) -> ApiResult<Value> {
        let id = params.get("tradeOrderId").and_then(text_value).unwrap_or_default();
        let valid = (1..=80).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
        if !valid {
            return Err(ApiError::code("订单号不合法", "INVALID_INPUT"));
        }
        let json = self.api(reqwest::Method::GET, &format!("/api/payment/status/{id}"), None, true).await?;
        let status = text_of(json.get("data").and_then(|data| data.get("status")))
            .or_else(|| text_of(json.get("status")))
            .unwrap_or_else(|| "pending".into());
        Ok(json!({ "status": status }))
    }

    /// 查询当前账号的 Gemini 密钥状态与本机 Antigravity 桌面版 / `agy` CLI 安装情况（只返回打码密钥）。
    async fn antigravity_status(&self) -> ApiResult<Value> {
        if self.read_sessions().active_entry().is_none() {
            return Ok(json!({ "loggedIn": false }));
        }
        let data = self.line_info().await?;
        let choice = self.sources().get(ANTIGRAVITY_AGENT);
        let route = self.antigravity_route(choice.line(), &data, &choice, false).await?;
        log_line_error("refresh", self.antigravity_line().refresh(route.as_ref()));
        self.sync_antigravity_image_tool(false);
        Ok(self.antigravity_page(&data, &choice, route.as_ref()))
    }

    fn antigravity_page(&self, data: &LineInfo, choice: &Choice, route: Option<&AntigravityRoute>) -> Value {
        let gemini = pick_gemini_token(&data.tokens);
        let has_gemini = gemini.and_then(usable_key).is_some();
        let wallet = &data.wallet;
        let shown = choice.shown(has_gemini, wallet);
        let line = self.antigravity_line();
        let mut env = crate::imgenai_antigravity::detect_environment();
        let (key_name, key_masked) = match shown {
            Source::Plan => (
                gemini.and_then(|token| token.get("name").and_then(text_value)).unwrap_or_default(),
                gemini.and_then(usable_key).as_deref().map(mask_key).unwrap_or_default(),
            ),
            Source::Cn => {
                let main = wallet.main_model(choice.model.as_deref());
                env.models = wallet.ordered(&main).into_iter().map(|(id, _)| id).collect();
                (CN_KEY_NAME.to_string(), route.map(|route| mask_key(&route.api_key)).unwrap_or_default())
            }
        };
        json!({
            "loggedIn": true,
            "available": match shown { Source::Plan => has_gemini, Source::Cn => wallet.ready },
            "source": shown,
            "cn": wallet.page(choice.model.as_deref()),
            "hasGeminiKey": gemini.is_some(),
            "keyName": key_name,
            "keyMasked": key_masked,
            "keepLine": line.keep(),
            "lineActive": line.active(),
            "env": env,
        })
    }

    /// Antigravity 用的线路；现在用不了返回 None。`create`：国产模型还没有密钥时在网站上建一把。
    async fn antigravity_route(
        &self,
        source: Source,
        data: &LineInfo,
        choice: &Choice,
        create: bool,
    ) -> ApiResult<Option<AntigravityRoute>> {
        if source == Source::Plan {
            return Ok(pick_gemini_token(&data.tokens).and_then(usable_key).map(|key| AntigravityRoute::gemini(&key)));
        }
        let main = data.wallet.main_model(choice.model.as_deref());
        let key = self.cn_key(data, create).await?;
        Ok(key.map(|api_key| AntigravityRoute { api_key, custom: data.wallet.ordered(&main) }))
    }

    /// 马上要用的 Antigravity 线路：按页面上显示的那一边，拿不到时说清楚原因；同时记下这次用的是哪一边。
    async fn antigravity_access(&self) -> ApiResult<AntigravityRoute> {
        let data = self.line_info().await?;
        let mut choice = self.sources().get(ANTIGRAVITY_AGENT);
        let source = choice.shown(pick_gemini_token(&data.tokens).and_then(usable_key).is_some(), &data.wallet);
        let Some(route) = self.antigravity_route(source, &data, &choice, true).await? else {
            return Err(match source {
                Source::Plan => ApiError::code("当前账号暂未开通 Gemini 密钥，请联系客服开通", "NO_GEMINI_KEY"),
                Source::Cn => cn_not_ready(),
            });
        };
        choice.source = Some(source);
        self.save_choice(ANTIGRAVITY_AGENT, &choice)?;
        Ok(route)
    }

    /// 换「使用的模型」：先拿到新线路再记下选择，已经写进 Antigravity 配置的跟着换。
    async fn antigravity_source(&self, params: &Value) -> ApiResult<Value> {
        let choice = self.wanted_choice(ANTIGRAVITY_AGENT, params)?;
        let data = self.line_info().await?;
        let source = choice.line();
        let Some(route) = self.antigravity_route(source, &data, &choice, true).await? else {
            return Err(match source {
                Source::Plan => ApiError::code("当前账号还没有开通 Gemini", "NO_GEMINI_KEY"),
                Source::Cn => cn_not_ready(),
            });
        };
        self.save_choice(ANTIGRAVITY_AGENT, &choice)?;
        let line = self.antigravity_line();
        if line.in_use() {
            line.refresh(Some(&route)).map_err(|error| ApiError::code(format!("{error:#}"), "LINE_FAILED"))?;
        }
        Ok(self.antigravity_page(&data, &choice, Some(&route)))
    }

    /// 按 Google 官方企业网关模式启动 Antigravity 桌面版、VS Code（Antigravity 插件）或 `agy` CLI，
    /// 用页面上选的那一边：当前账号的 Gemini，或国产模型。
    async fn launch_antigravity(&self, params: &Value) -> ApiResult<Value> {
        let mode = params.get("mode").and_then(Value::as_str).unwrap_or("desktop");
        if mode != "desktop" && mode != "cli" && mode != "vscode" {
            return Err(ApiError::code("不支持的启动方式", "INVALID_INPUT"));
        }
        let isolated = params.get("isolated").and_then(Value::as_bool).unwrap_or(false);
        let route = self.antigravity_access().await?;
        // 独立窗口是为了和 Google 登录的主窗口并存，不写进共用的配置文件；其它启动方式保留线路，
        // 之后直接打开 Antigravity 也走 imgenai。写不进去（例如公司已配了网关）时仍按环境变量启动。
        let line_saved = !isolated && {
            let saved = self.antigravity_line().remember(&route);
            let active = saved.as_ref().is_ok_and(|active| *active);
            log_line_error("launch", saved.map(|_| ()));
            self.sync_antigravity_image_tool(true);
            active
        };
        let launched = match mode {
            "cli" => crate::imgenai_antigravity::launch_cli(&route, &self.data_dir, line_saved),
            "vscode" => crate::imgenai_antigravity::launch_vscode(&route, &self.data_dir, isolated, line_saved),
            _ => crate::imgenai_antigravity::launch_desktop(&route, &self.data_dir, isolated, line_saved),
        };
        match launched {
            Ok(message) => Ok(json!({ "mode": mode, "isolated": isolated, "message": message })),
            // 线路已经存好，正在运行的窗口重新打开一次就生效，不必再回客户端点启动。
            Err(error) if line_saved && error.code == "ANTIGRAVITY_RUNNING" => Err(ApiError::code(
                "imgenai 线路已经保存好。请完全退出正在运行的 Antigravity 再打开，就会走 imgenai",
                error.code,
            )),
            Err(error) => Err(ApiError::code(error.message, error.code)),
        }
    }

    /// 「一直使用 imgenai 线路」开关：打开就写进 Antigravity 的配置文件，关闭就放回原来的设置（Google 登录）。
    async fn antigravity_keep_line(&self, params: &Value) -> ApiResult<Value> {
        let Some(keep) = params.get("keep").and_then(Value::as_bool) else {
            return Err(ApiError::code("缺少开关状态", "INVALID_INPUT"));
        };
        let route = if keep { Some(self.antigravity_access().await?) } else { None };
        let line = self.antigravity_line();
        line.set_keep(keep, route.as_ref())
            .map_err(|error| ApiError::code(format!("{error:#}"), "LINE_FAILED"))?;
        self.sync_antigravity_image_tool(keep);
        Ok(json!({ "keepLine": line.keep(), "lineActive": line.active() }))
    }

    fn antigravity_line(&self) -> AntigravityLine {
        AntigravityLine::new(default_config_path(), &self.data_dir)
    }

    /// Claude 专享档的情况、线路和本机 Claude Code 的情况（只返回打码密钥）。
    /// 网站没对这个账号开放、也没开通过的，`visible` 为 false，页面不显示这个入口。
    async fn claude_status(&self) -> ApiResult<Value> {
        if self.read_sessions().active_entry().is_none() {
            return Ok(json!({ "loggedIn": false }));
        }
        let data = self.line_info().await?;
        let choice = self.sources().get(CLAUDE_AGENT);
        // 只看不建：密钥等真正写线路时再建。
        let route = self.claude_route(choice.line(), &data, &choice, false).await?;
        log_claude_line_error("refresh", self.claude_line().refresh(route.as_ref()));
        self.sync_image_tool(false);
        Ok(self.claude_page(&data, &choice))
    }

    fn claude_page(&self, data: &LineInfo, choice: &Choice) -> Value {
        let (plan, wallet) = (&data.plan, &data.wallet);
        let shown = choice.shown(plan.active, wallet);
        let line = self.claude_line();
        // 桌面版自己选一边，不跟着上面的选择走。
        let desktop = self.claude_desktop();
        let desktop_choice = self.sources().get(DESKTOP_AGENT);
        let key = match desktop_choice.line() {
            Source::Plan if plan.active => pick_claude_token(&data.tokens),
            Source::Cn if wallet.ready => pick_cn_token(&data.tokens, &self.current_cn_key),
            _ => None,
        };
        let desktop_line = key.and_then(usable_key).and_then(|key| data.desktop_line(desktop_choice.line(), &key));
        log_claude_line_error("refresh", desktop.refresh(desktop_line.as_ref()));
        let models: Vec<String> = match shown {
            Source::Plan => plan.models.clone(),
            Source::Cn => wallet.ordered(&wallet.main_model(choice.model.as_deref())).into_iter().map(|(id, _)| id).collect(),
        };
        let mut status = json!({
            "loggedIn": true,
            "visible": plan.visible,
            "available": match shown { Source::Plan => plan.active, Source::Cn => wallet.ready },
            "planActive": plan.active,
            "source": shown,
            "cn": wallet.page(choice.model.as_deref()),
            "models": models,
            "baseUrl": imgenai_claude_line::BASE_URL,
            "keepLine": line.keep(),
            "lineActive": line.active(),
            "settingsPath": line.settings_path().display().to_string(),
            "desktopConnected": desktop.connected(),
            "desktopSource": data.desktop_shown(&desktop_choice),
            "cliPath": claude_cli_path(),
            "installCommand": crate::imgenai_claude::install_command(),
        });
        status["plan"] = plan.raw.clone();
        status
    }

    /// 套餐、余额和密钥。两个请求一起发：有的客户连网站一趟就要一两秒。
    async fn line_info(&self) -> ApiResult<LineInfo> {
        let (sub, tokens) = tokio::try_join!(self.subscription(), self.tokens_at(ALL_TOKENS))?;
        Ok(LineInfo { plan: ClaudePlan::from_subscription(&sub), wallet: CnWallet::from_subscription(&sub), tokens })
    }

    async fn subscription(&self) -> ApiResult<Value> {
        Ok(unwrap(self.api(reqwest::Method::GET, "/api/relay/subscription", None, true).await?))
    }

    fn sources(&self) -> SourceStore {
        SourceStore::new(&self.data_dir)
    }

    fn save_choice(&self, agent: &str, choice: &Choice) -> ApiResult<()> {
        self.sources().set(agent, choice).map_err(|error| ApiError::code(format!("{error:#}"), "LINE_FAILED"))
    }

    /// 页面要换成的选择：`source` 是哪一边，`model` 是选中的国产模型（不带就沿用上次选的）。
    fn wanted_choice(&self, agent: &str, params: &Value) -> ApiResult<Choice> {
        let source = match params.get("source").and_then(Value::as_str) {
            Some("plan") => Source::Plan,
            Some("cn") => Source::Cn,
            _ => return Err(ApiError::code("模型来源无效", "INVALID_INPUT")),
        };
        let model = params.get("model").and_then(text_value).or_else(|| self.sources().get(agent).model);
        Ok(Choice { source: Some(source), model })
    }

    /// 国产模型的密钥；现在用不了返回 None。`create`：没有就在网站上建一把。
    async fn cn_key(&self, data: &LineInfo, create: bool) -> ApiResult<Option<String>> {
        if !data.wallet.ready {
            return Ok(None);
        }
        let key = pick_cn_token(&data.tokens, &self.current_cn_key).and_then(usable_key);
        if key.is_some() || !create {
            return Ok(key);
        }
        Ok(self.ensure_cn_key().await?.get("key").and_then(text_value))
    }

    /// Claude Code 用的线路；现在用不了返回 None。`create`：没有专用密钥时在网站上建一把。
    async fn claude_route(
        &self,
        source: Source,
        data: &LineInfo,
        choice: &Choice,
        create: bool,
    ) -> ApiResult<Option<ClaudeCodeRoute>> {
        if source == Source::Plan {
            return Ok(self.claude_key(data, create).await?.map(|key| ClaudeCodeRoute::claude(&key)));
        }
        let main = data.wallet.main_model(choice.model.as_deref());
        let small = data.wallet.small_model(&main);
        Ok(self.cn_key(data, create).await?.map(|key| ClaudeCodeRoute::with_models(&key, &main, &small)))
    }

    /// 换「使用的模型」：先拿到新线路再记下选择，已经接入的 Claude Code 跟着换。
    async fn claude_source(&self, params: &Value) -> ApiResult<Value> {
        let choice = self.wanted_choice(CLAUDE_AGENT, params)?;
        let data = self.line_info().await?;
        let source = choice.line();
        let Some(route) = self.claude_route(source, &data, &choice, true).await? else {
            return Err(claude_unavailable(source, data.plan.active));
        };
        self.save_choice(CLAUDE_AGENT, &choice)?;
        let line = self.claude_line();
        if line.in_use() {
            line.refresh(Some(&route)).map_err(|error| ApiError::code(format!("{error:#}"), "LINE_FAILED"))?;
        }
        Ok(self.claude_page(&data, &choice))
    }

    /// Claude 专用密钥，没开通返回 None。额度和 GPT 分开算，不能拿 Codex 那把代替；`create` 时没有就在网站上建一把。
    async fn claude_key(&self, data: &LineInfo, create: bool) -> ApiResult<Option<String>> {
        if !data.plan.active {
            return Ok(None);
        }
        let key = pick_claude_token(&data.tokens).and_then(usable_key);
        if key.is_some() || !create {
            return Ok(key);
        }
        let body = json!({ "name": KEY_NAME, "group": "claude" });
        self.api(reqwest::Method::POST, "/api/relay/tokens", Some(body), true).await?;
        Ok(pick_claude_token(&self.tokens_at(ALL_TOKENS).await?).and_then(usable_key))
    }

    /// 切换 Claude 渠道。只改网站上的账号设置，本机密钥和配置都不用动，新请求立即生效。
    async fn claude_channel(&self, params: &Value) -> ApiResult<Value> {
        let channel = params.get("channel").and_then(Value::as_str).unwrap_or_default();
        if !matches!(channel, "stable" | "pure") {
            return Err(ApiError::code("渠道无效", "INVALID_INPUT"));
        }
        self.api(reqwest::Method::POST, "/api/relay/claude-channel", Some(json!({ "channel": channel })), true).await?;
        self.claude_status().await
    }

    /// 写好线路，再在新终端里打开 Claude Code。`cwd` 是用户选的项目目录，为空时在用户目录打开。
    async fn launch_claude(&self, params: &Value) -> ApiResult<Value> {
        let Some(executable) = crate::imgenai_claude::detect_cli() else {
            return Err(ApiError::code("本机还没有安装 Claude Code，请先安装", "CLAUDE_NOT_INSTALLED"));
        };
        self.save_claude_line().await?;
        let cwd = params.get("cwd").and_then(Value::as_str).unwrap_or_default();
        crate::imgenai_claude::launch(&executable, cwd, &self.data_dir.join("tmp"))
            .map_err(|error| ApiError::code(format!("打开终端失败：{error:#}"), "LAUNCH_FAILED"))?;
        Ok(json!({ "message": "已在新的终端窗口打开 Claude Code（走 imgenai 线路）", "lineActive": true, "keepLine": true }))
    }

    fn install_claude(&self) -> ApiResult<Value> {
        match crate::imgenai_claude::install(&self.data_dir.join("tmp")) {
            Ok(true) => Ok(json!({ "message": "已在新的终端窗口开始安装，装好后这里会自动更新" })),
            Ok(false) => Err(ApiError::code("本机还没有 Node.js，请先安装 Node.js 再回来点安装", "NODE_NOT_INSTALLED")),
            Err(error) => Err(ApiError::code(format!("打开终端失败：{error:#}"), "LAUNCH_FAILED")),
        }
    }

    /// 「一直使用 imgenai 线路」开关：打开就写进 Claude Code 的配置文件，关闭就放回原来的设置。
    async fn claude_keep_line(&self, params: &Value) -> ApiResult<Value> {
        let Some(keep) = params.get("keep").and_then(Value::as_bool) else {
            return Err(ApiError::code("缺少开关状态", "INVALID_INPUT"));
        };
        let line = self.claude_line();
        if keep {
            self.save_claude_line().await?;
        } else {
            line.set_keep(false, None).map_err(|error| ApiError::code(format!("{error:#}"), "LINE_FAILED"))?;
            self.sync_image_tool(false);
        }
        Ok(json!({ "keepLine": line.keep(), "lineActive": line.active() }))
    }

    /// 给桌面版配好线路再打开。桌面版只在启动时读配置，正开着又要改配置时先让页面问一句（`restart`）。
    async fn open_claude_desktop(&self, params: &Value) -> ApiResult<Value> {
        let data = self.line_info().await?;
        let mut choice = self.sources().get(DESKTOP_AGENT);
        choice.source = Some(data.desktop_shown(&choice));
        self.apply_desktop(params, &data, choice, true).await?;
        Ok(json!({ "message": "已打开 Claude 桌面版（走 imgenai 线路）", "desktopConnected": true }))
    }

    /// 换「桌面版使用的模型」。没接入时只记下来；接入了就跟着换，正开着的话同样先问一句。
    async fn claude_desktop_source(&self, params: &Value) -> ApiResult<Value> {
        let choice = self.wanted_choice(DESKTOP_AGENT, params)?;
        let data = self.line_info().await?;
        if self.claude_desktop().connected() {
            self.apply_desktop(params, &data, choice.clone(), false).await?;
        } else {
            self.desktop_line(&data, choice.line()).await?;
            self.save_choice(DESKTOP_AGENT, &choice)?;
        }
        Ok(self.claude_page(&data, &self.sources().get(CLAUDE_AGENT)))
    }

    /// 桌面版的线路；没有密钥时在网站上建一把，用不了时说清楚原因。
    async fn desktop_line(&self, data: &LineInfo, source: Source) -> ApiResult<DesktopLine> {
        let key = match source {
            Source::Plan => self.claude_key(data, true).await?,
            Source::Cn => self.cn_key(data, true).await?,
        };
        key.and_then(|key| data.desktop_line(source, &key)).ok_or_else(|| claude_unavailable(source, data.plan.active))
    }

    /// 按 `choice` 写好桌面版的线路并记下选择；`open`：写好后打开桌面版。
    async fn apply_desktop(&self, params: &Value, data: &LineInfo, choice: Choice, open: bool) -> ApiResult<()> {
        let restart = params.get("restart").and_then(Value::as_bool) == Some(true);
        let line = self.desktop_line(data, choice.line()).await?;
        let (desktop, sources) = (self.claude_desktop(), self.sources());
        let save = move || sources.set(DESKTOP_AGENT, &choice);
        // 查安装位置、等旧进程退出都可能要好几秒。
        tokio::task::spawn_blocking(move || connect_desktop(&desktop, &line, restart, open, save))
            .await
            .map_err(|error| ApiError::code(format!("打开桌面版失败：{error}"), "LAUNCH_FAILED"))??;
        self.sync_image_tool(true);
        Ok(())
    }

    fn restore_claude_desktop(&self) -> ApiResult<Value> {
        let desktop = self.claude_desktop();
        desktop.disconnect().map_err(|error| ApiError::code(format!("{error:#}"), "LINE_FAILED"))?;
        self.sync_image_tool(false);
        Ok(json!({ "message": "已恢复桌面版原来的设置，重新打开后生效", "desktopConnected": desktop.connected() }))
    }

    /// 把 Claude Code 的线路写好：按页面上显示的那一边，拿不到时说清楚原因；同时记下这次用的是哪一边。
    async fn save_claude_line(&self) -> ApiResult<()> {
        let data = self.line_info().await?;
        let mut choice = self.sources().get(CLAUDE_AGENT);
        let source = choice.shown(data.plan.active, &data.wallet);
        let Some(route) = self.claude_route(source, &data, &choice, true).await? else {
            return Err(claude_unavailable(source, data.plan.active));
        };
        choice.source = Some(source);
        self.save_choice(CLAUDE_AGENT, &choice)?;
        let line = self.claude_line();
        line.set_keep(true, Some(&route)).map_err(|error| ApiError::code(format!("{error:#}"), "LINE_FAILED"))?;
        log_claude_line_error("onboarding", line.skip_onboarding());
        self.sync_image_tool(true);
        Ok(())
    }

    /// Claude Code 走着 imgenai 线路、又有生图密钥时，给它装上生图工具；否则把这里装的拿掉。装不上不影响线路本身。
    fn sync_image_tool(&self, asked: bool) {
        let line = self.claude_line();
        // 桌面版的 Code 会话读的也是 Claude Code 的这份配置。
        let wanted = line.in_use() && line.active() || self.claude_desktop().connected();
        let result = self.image_tool(wanted).and_then(|body| line.sync_image_tool(body.as_deref(), asked));
        log_claude_line_error("image_tool", result);
    }

    fn sync_antigravity_image_tool(&self, asked: bool) {
        let line = self.antigravity_line();
        let result = self.image_tool(line.in_use() && line.active()).and_then(|body| line.sync_image_tool(body.as_deref(), asked));
        log_line_error("image_tool", result);
    }

    /// 生图工具的启动配置；用不上或画不了时为 `None`。型号统一跟着「生图」卡，所以都按 Claude Code 的身份启动。
    fn image_tool(&self, wanted: bool) -> anyhow::Result<Option<String>> {
        if !wanted || !self.can_draw {
            return Ok(None);
        }
        let program = std::env::current_exe()?;
        crate::image_mcp::mcp_toml_body(&program, &crate::paths::default_app_state_dir(), &ToolId::Claude).map(Some)
    }

    fn claude_line(&self) -> ClaudeLine {
        ClaudeLine::new(imgenai_claude_line::default_paths(), &self.data_dir)
    }

    fn claude_desktop(&self) -> ClaudeDesktop {
        ClaudeDesktop::new(imgenai_claude_desktop::default_libraries(), &self.data_dir)
    }

    /// 打开官网的某个页面（注册、找回密码、财务中心等都在官网完成）。
    fn open_site(&self, params: &Value) -> ApiResult<Value> {
        let hash = params.get("hash").and_then(text_value).unwrap_or_default();
        let valid = hash.len() <= 40 && hash.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
        let suffix = if valid && !hash.is_empty() { format!("/#{hash}") } else { "/".into() };
        open_external(&format!("{}{suffix}", self.site))?;
        Ok(json!({}))
    }

    /// 拉取当前账号的未读弹窗站内信（`GET /api/messages/unread`）。未登录时直接返回空列表，不报 401。
    async fn unread_messages(&self) -> ApiResult<Value> {
        let sessions = self.read_sessions();
        if sessions.active_entry().is_none() {
            return Ok(json!({ "loggedIn": false, "accountId": Value::Null, "site": self.site, "messages": [] }));
        }
        let data = unwrap(self.api(reqwest::Method::GET, "/api/messages/unread", None, true).await?);
        let list = normalize_site_messages(&data);
        Ok(json!({ "loggedIn": true, "accountId": sessions.active, "site": self.site, "messages": list }))
    }

    /// 拉取当前账号的全部可见站内信（`GET /api/messages`，含已读状态）。未登录时直接返回空列表。
    async fn messages(&self) -> ApiResult<Value> {
        let sessions = self.read_sessions();
        if sessions.active_entry().is_none() {
            return Ok(json!({ "loggedIn": false, "accountId": Value::Null, "site": self.site, "messages": [] }));
        }
        let data = unwrap(self.api(reqwest::Method::GET, "/api/messages", None, true).await?);
        let list = normalize_site_messages(&data);
        Ok(json!({ "loggedIn": true, "accountId": sessions.active, "site": self.site, "messages": list }))
    }

    /// 标记站内信已读（`POST /api/messages/:id/read`，与网页端共用已读状态）。
    async fn read_message(&self, params: &Value) -> ApiResult<Value> {
        let Some(id) = parse_positive_id(params.get("id")) else {
            return Err(ApiError::code("无效的站内信编号", "INVALID_INPUT"));
        };
        self.api(reqwest::Method::POST, &format!("/api/messages/{id}/read"), Some(json!({})), true).await?;
        Ok(json!({ "id": id }))
    }

    /// 查询服务端是否启用微信服务号扫码登录（`GET /api/wechat/config`）。
    async fn wechat_config(&self) -> ApiResult<Value> {
        let res = self.api(reqwest::Method::GET, "/api/wechat/config", None, false).await?;
        Ok(json!({
            "enabled": res.get("enabled").is_some_and(truthy),
            "name": res.get("name").and_then(text_value).unwrap_or_default(),
        }))
    }

    /// 申请微信扫码登录二维码（`GET /api/wechat/qrcode`），转为 data URL 供客户端原生显示。
    async fn wechat_login_qrcode(&self) -> ApiResult<Value> {
        let res = self.api(reqwest::Method::GET, "/api/wechat/qrcode", None, false).await?;
        let scene = text_of(res.get("scene")).unwrap_or_default();
        let qrcode_url = text_of(res.get("qrcodeUrl")).unwrap_or_default();
        let expires_in = res.get("expiresIn").and_then(Value::as_u64).unwrap_or(300);
        if scene.is_empty() || qrcode_url.is_empty() {
            return Err(ApiError::new("未能生成微信登录二维码"));
        }
        let qr_data_url = image_data_url(&qrcode_url).await;
        Ok(json!({
            "scene": scene,
            "qrcodeUrl": qrcode_url,
            "qrDataUrl": qr_data_url,
            "expiresIn": expires_in,
        }))
    }

    /// 轮询微信登录扫码结果（`GET /api/wechat/check?scene=...`）；
    /// 已绑定账号扫码后直接由 Rust 侧持久化令牌，不把原始 token 交给前端。
    async fn wechat_login_check(&self, params: &Value) -> ApiResult<Value> {
        let scene = params.get("scene").and_then(text_value).unwrap_or_default();
        if !is_safe_token_param(&scene, 80) {
            return Err(ApiError::code("二维码参数不合法", "INVALID_INPUT"));
        }
        let res = self.api(reqwest::Method::GET, &format!("/api/wechat/check?scene={scene}"), None, false).await?;
        let status = text_of(res.get("status")).unwrap_or_else(|| "waiting".into());
        if status == "confirmed" {
            let saved = self.save_login_session(&res, "")?;
            return Ok(json!({
                "status": "confirmed",
                "user": saved.get("user").cloned().unwrap_or(Value::Null),
                "accounts": saved.get("accounts").cloned().unwrap_or(json!([])),
            }));
        }
        Ok(json!({
            "status": status,
            "bindTicket": text_of(res.get("bindTicket")).unwrap_or_default(),
            "expiresIn": res.get("expiresIn").and_then(Value::as_u64).unwrap_or(600),
            "message": text_of(res.get("message")).unwrap_or_default(),
        }))
    }

    /// 首次微信扫码选「直接进入」：免手机号用微信创建新账号并登录（`POST /api/wechat/register`）。
    async fn wechat_register(&self, params: &Value) -> ApiResult<Value> {
        let ticket = params.get("bindTicket").and_then(text_value).unwrap_or_default();
        if !is_safe_token_param(&ticket, 160) {
            return Err(ApiError::code("扫码凭证不合法或已过期，请重新扫码", "INVALID_INPUT"));
        }
        let invite_code = params.get("inviteCode").and_then(text_value).unwrap_or_default().trim().to_string();
        let mut payload = json!({ "bindTicket": ticket });
        if !invite_code.is_empty() {
            payload["inviteCode"] = json!(invite_code);
        }
        let res = self.api(reqwest::Method::POST, "/api/wechat/register", Some(payload), false).await?;
        self.save_login_session(&res, "")
    }

    /// 首次微信扫码选「关联原账号」：用手机号 + 密码或短信验证码验证并登录（`POST /api/wechat/bind`）。
    async fn wechat_bind_login(&self, params: &Value) -> ApiResult<Value> {
        let ticket = params.get("bindTicket").and_then(text_value).unwrap_or_default();
        if !is_safe_token_param(&ticket, 160) {
            return Err(ApiError::code("扫码凭证不合法或已过期，请重新扫码", "INVALID_INPUT"));
        }
        let phone = params.get("phone").and_then(text_value).unwrap_or_default().trim().to_string();
        let password = params.get("password").and_then(text_value).unwrap_or_default();
        let sms_code = params.get("smsCode").and_then(text_value).unwrap_or_default().trim().to_string();
        if phone.is_empty() || (password.is_empty() && sms_code.is_empty()) {
            return Err(ApiError::code("请填写手机号及密码或验证码", "INVALID_INPUT"));
        }
        let mut payload = json!({ "bindTicket": ticket, "phone": phone });
        if !password.is_empty() {
            payload["password"] = json!(password);
        }
        if !sms_code.is_empty() {
            payload["smsCode"] = json!(sms_code);
        }
        let res = self.api(reqwest::Method::POST, "/api/wechat/bind", Some(payload), false).await?;
        self.save_login_session(&res, &phone)
    }

    /// 查询当前账号的微信服务号绑定状态（`GET /api/wechat/me`）。
    async fn wechat_me(&self) -> ApiResult<Value> {
        let sessions = self.read_sessions();
        if sessions.active_entry().is_none() {
            return Ok(json!({ "loggedIn": false, "enabled": false, "bound": false }));
        }
        let user = sessions.user();
        let phone = text_of(user.get("phone")).unwrap_or_default();
        let res = self.api(reqwest::Method::GET, "/api/wechat/me", None, true).await?;
        Ok(json!({
            "loggedIn": true,
            "enabled": res.get("enabled").is_some_and(truthy),
            "name": res.get("name").and_then(text_value).unwrap_or_default(),
            "bound": res.get("bound").is_some_and(truthy),
            "hasPhone": res.get("hasPhone").is_some_and(truthy),
            "enterprise": res.get("enterprise").is_some_and(truthy),
            "phone": phone,
        }))
    }

    /// 申请微信绑定二维码，并把微信图片地址转成 data URL（桌面面板 CSP 不放行外部图片）。
    async fn wechat_bind_qrcode(&self) -> ApiResult<Value> {
        let res = self.api(reqwest::Method::GET, "/api/wechat/bind-qrcode", None, true).await?;
        let scene = text_of(res.get("scene")).unwrap_or_default();
        let qrcode_url = text_of(res.get("qrcodeUrl")).unwrap_or_default();
        let expires_in = res.get("expiresIn").and_then(Value::as_u64).unwrap_or(300);
        if scene.is_empty() || qrcode_url.is_empty() {
            return Err(ApiError::new("未能生成微信绑定二维码"));
        }
        let qr_data_url = image_data_url(&qrcode_url).await;
        Ok(json!({
            "scene": scene,
            "qrcodeUrl": qrcode_url,
            "qrDataUrl": qr_data_url,
            "expiresIn": expires_in,
        }))
    }

    /// 轮询微信扫码结果（`GET /api/wechat/check?scene=...`）。
    async fn wechat_check(&self, params: &Value) -> ApiResult<Value> {
        let scene = params.get("scene").and_then(text_value).unwrap_or_default();
        if !is_safe_token_param(&scene, 80) {
            return Err(ApiError::code("二维码参数不合法", "INVALID_INPUT"));
        }
        let res = self.api(reqwest::Method::GET, &format!("/api/wechat/check?scene={scene}"), None, false).await?;
        Ok(json!({
            "status": text_of(res.get("status")).unwrap_or_else(|| "waiting".into()),
            "confirmTicket": text_of(res.get("confirmTicket")).unwrap_or_default(),
            "message": text_of(res.get("message")).unwrap_or_default(),
        }))
    }

    /// 扫码后在客户端内确认手机号一致并完成微信绑定（`POST /api/wechat/bind-confirm`）。
    async fn wechat_bind_confirm(&self, params: &Value) -> ApiResult<Value> {
        let ticket = params.get("confirmTicket").and_then(text_value).unwrap_or_default();
        if !is_safe_token_param(&ticket, 160) {
            return Err(ApiError::code("确认凭证不合法", "INVALID_INPUT"));
        }
        let matched = params.get("match").and_then(Value::as_bool).unwrap_or(false);
        let res = self
            .api(
                reqwest::Method::POST,
                "/api/wechat/bind-confirm",
                Some(json!({ "confirmTicket": ticket, "match": matched })),
                true,
            )
            .await?;
        Ok(json!({ "bound": res.get("bound").is_some_and(truthy) }))
    }
}

/// 写好桌面版的线路，`save` 记下用的是哪一边；没换成时两样都不动。为了换线路关掉的，换好后一定重新打开。
fn connect_desktop(
    desktop: &ClaudeDesktop,
    line: &DesktopLine,
    restart: bool,
    mut open: bool,
    save: impl FnOnce() -> anyhow::Result<()>,
) -> ApiResult<()> {
    let failed = |error: anyhow::Error| ApiError::code(format!("{error:#}"), "LAUNCH_FAILED");
    let line_failed = |error: anyhow::Error| ApiError::code(format!("{error:#}"), "LINE_FAILED");
    let app = imgenai_claude_desktop::find_app().map_err(failed)?;
    if open && app.is_none() {
        return Err(ApiError::code("本机还没有安装 Claude 桌面版，请先下载安装", "DESKTOP_NOT_INSTALLED"));
    }
    if !desktop.up_to_date(line) {
        if let Some(app) = app.as_deref().filter(|app| imgenai_claude_desktop::running(app)) {
            if !restart {
                return Err(ApiError::code("桌面版正开着，要重启它才能生效", "DESKTOP_RUNNING"));
            }
            imgenai_claude_desktop::quit(app).map_err(failed)?;
            open = true;
        }
        desktop.connect(line).map_err(line_failed)?;
    }
    save().map_err(line_failed)?;
    if let Some(app) = app.filter(|_| open) {
        imgenai_claude_desktop::open(&app)
            .map_err(|error| ApiError::code(format!("线路已经配好，但没能打开桌面版，请手动打开：{error:#}"), "LAUNCH_FAILED"))?;
    }
    Ok(())
}

/// 一次取齐的账号情况，换模型、刷新页面都从这里拿，不用反复去问网站。
struct LineInfo {
    plan: ClaudePlan,
    wallet: CnWallet,
    tokens: Vec<Value>,
}

impl LineInfo {
    /// 桌面版那一行显示哪一边。网站没给桌面版型号时只有 Claude 套餐。
    fn desktop_shown(&self, choice: &Choice) -> Source {
        if self.wallet.desktop.is_empty() { Source::Plan } else { choice.shown(self.plan.active, &self.wallet) }
    }

    fn desktop_line(&self, source: Source, key: &str) -> Option<DesktopLine> {
        match source {
            Source::Plan => Some(DesktopLine::claude(key, &self.plan.models)),
            Source::Cn if self.wallet.desktop.is_empty() => None,
            Source::Cn => Some(DesktopLine::domestic(key, &self.wallet.desktop)),
        }
    }
}

fn claude_cli_path() -> Option<String> {
    crate::imgenai_claude::detect_cli().map(|path| path.display().to_string())
}

fn claude_unavailable(source: Source, plan_active: bool) -> ApiError {
    match source {
        Source::Cn => cn_not_ready(),
        Source::Plan if plan_active => ApiError::code("没有拿到 Claude 密钥，请到官网「中转 API」页面查看", "KEY_UNAVAILABLE"),
        Source::Plan => ApiError::code("当前账号还没有开通 Claude，或者已经到期", "CLAUDE_NOT_ENABLED"),
    }
}

fn cn_not_ready() -> ApiError {
    ApiError::code("国产模型现在还不能用，请到「imgenai 账户」页查看余额和套餐", "CN_NOT_READY")
}

/// 保留线路失败不影响登录、启动这些主要操作，只记日志。
fn log_line_error(step: &str, result: anyhow::Result<()>) {
    log_error("imgenai.antigravity_line_failed", step, result);
}

fn log_claude_line_error(step: &str, result: anyhow::Result<()>) {
    log_error("imgenai.claude_line_failed", step, result);
}

fn log_error(event: &str, step: &str, result: anyhow::Result<()>) {
    if let Err(error) = result {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            event,
            json!({ "step": step, "message": format!("{error:#}") }),
        );
    }
}

/// 网站返回的 Claude 开通情况：单独开通的专享档，或含 Claude 的档位。
#[derive(Debug, Default)]
struct ClaudePlan {
    visible: bool,
    active: bool,
    /// 当前渠道能用的型号。
    models: Vec<String>,
    /// 交给页面显示的价格、额度、到期日和渠道，数字都以网站为准。
    raw: Value,
}

impl ClaudePlan {
    fn from_subscription(sub: &Value) -> Self {
        let flag = |name: &str| sub.get(name).and_then(Value::as_bool) == Some(true);
        let field = |name: &str| sub.get(name).cloned().unwrap_or_default();
        let channel = sub.get("claude_channel").and_then(Value::as_str).unwrap_or("stable");
        let models = sub.get("claude_models").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        let in_channel = |model: &&Value| {
            model.get("channels").and_then(Value::as_array).is_none_or(|list| list.iter().any(|name| name == channel))
        };
        Self {
            visible: flag("claude_visible") || flag("claude_active"),
            active: flag("claude_active"),
            models: models.iter().filter(in_channel).filter_map(|model| Some(model.get("id")?.as_str()?.to_string())).collect(),
            raw: json!({
                "canBuy": flag("claude_can_buy"),
                "bundled": flag("claude_bundled"),
                "planKey": field("tier"),
                "planLabel": field("tier_label"),
                "reservedDays": field("claude_reserved_days"),
                "price": sub.pointer("/claude_plan/price"),
                "days": sub.pointer("/claude_plan/days"),
                "capUsd": sub.pointer("/claude_plan/cap_usd"),
                "remainingUsd": field("claude_daily_remaining_usd"),
                "expireAt": field("claude_expire_at"),
                "channel": channel,
                "channels": field("claude_channels"),
            }),
        }
    }
}

/// 在系统浏览器里打开：只接受 http(s) 地址。
fn open_url_param(params: &Value) -> ApiResult<Value> {
    let url = params.get("url").and_then(text_value).unwrap_or_default();
    if !is_http_url(&url) {
        return Err(ApiError::code("只能打开网页地址", "INVALID_INPUT"));
    }
    open_external(&url)?;
    Ok(json!({}))
}

fn open_external(url: &str) -> ApiResult<()> {
    #[cfg(windows)]
    let result = crate::windows_integration::open_url(url);
    #[cfg(not(windows))]
    let result = {
        let program = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        std::process::Command::new(program)
            .arg(url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map(|mut child| {
                // 打开命令很快就退出；后台收掉，不留僵尸进程。
                std::thread::spawn(move || child.wait());
            })
            .map_err(anyhow::Error::from)
    };
    result.map_err(|error| ApiError::new(format!("无法打开浏览器：{error:#}")))
}

/// 已经是 `data:image/…;base64,…` 的图片。只认常见位图格式，内容必须是能解开的 base64。
fn inline_image(url: &str) -> Option<&str> {
    let (kind, data) = url.strip_prefix("data:image/")?.split_once(";base64,")?;
    let valid = ["png", "jpeg", "gif", "webp"].contains(&kind)
        && data.len() / 4 * 3 <= MAX_IMAGE_BYTES
        && base64::engine::general_purpose::STANDARD.decode(data).is_ok_and(|bytes| !bytes.is_empty());
    valid.then_some(url)
}

/// 支付二维码转成 data URL（管理器面板的 CSP 不放行外部图片）。支付平台的二维码地址会先 302 到
/// 真正的图片，跟最多 3 次跳转。网站直接返回内嵌图片（微信、支付宝官方支付）时原样使用。
/// 拿不到时返回空串，页面改为显示「在浏览器中打开」。
async fn image_data_url(url: &str) -> String {
    if let Some(inline) = inline_image(url) {
        return inline.to_string();
    }
    let mut current = url.to_string();
    for _ in 0..=MAX_IMAGE_REDIRECTS {
        if !is_http_url(&current) {
            return String::new();
        }
        let Ok(client) = client_for(&current) else {
            return String::new();
        };
        let Ok((status, headers, bytes)) = send(client.get(&current).header("Accept", "image/*"), MAX_IMAGE_BYTES).await else {
            return String::new();
        };
        let location = headers.get(reqwest::header::LOCATION).and_then(|value| value.to_str().ok());
        let next = location.and_then(|location| reqwest::Url::parse(&current).ok()?.join(location).ok());
        if let (true, Some(next)) = ([301, 302, 303, 307, 308].contains(&status), next) {
            current = next.to_string();
            continue;
        }
        let kind = headers
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .unwrap_or_default()
            .trim()
            .to_string();
        if status != 200 || !kind.starts_with("image/") {
            return String::new();
        }
        return format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes));
    }
    String::new()
}

/// 不自动跟随跳转：接口的跳转原样当错误处理，二维码的跳转由 [`image_data_url`] 自己跟。
fn client_for(url: &str) -> ApiResult<reqwest::Client> {
    if reqwest::Url::parse(url).is_err() {
        return Err(ApiError::new(format!("地址不合法：{url}")));
    }
    crate::http_client::proxied_client_for_url_with_redirect(USER_AGENT, url, TIMEOUT, TIMEOUT, reqwest::redirect::Policy::none())
        .map_err(|error| ApiError::code(format!("连接 imgenai 失败：{error:#}"), "NETWORK"))
}

/// 发请求并读完响应体；超时、超长都按错误处理。
async fn send(request: reqwest::RequestBuilder, max_bytes: usize) -> ApiResult<(u16, reqwest::header::HeaderMap, Vec<u8>)> {
    let network = |error: reqwest::Error| {
        if error.is_timeout() {
            ApiError::code("连接 imgenai 超时，请检查网络后重试", "TIMEOUT")
        } else {
            ApiError::code(format!("连接 imgenai 失败：{}", describe(&error)), "NETWORK")
        }
    };
    let mut response = crate::http_client::send_with_direct_fallback(request).await.map_err(network)?;
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        if body.len() + chunk.len() > max_bytes {
            return Err(ApiError::new("imgenai 返回的内容过大"));
        }
        body.extend_from_slice(&chunk);
    }
    Ok((status, headers, body))
}

/// reqwest 的错误只说「error sending request」，真正原因（DNS、证书、连接被拒）在 source 链里。
fn describe(error: &reqwest::Error) -> String {
    let mut text = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        text.push('：');
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    text
}

fn normalize_site(value: Option<&Value>) -> String {
    let text = value.and_then(Value::as_str).unwrap_or_default().trim().trim_end_matches('/').to_string();
    let host_ok = text
        .split_once("://")
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        .and_then(|(_, rest)| rest.chars().next())
        .is_some_and(|first| first != '/' && !first.is_whitespace());
    if host_ok && !text.chars().any(char::is_whitespace) { text } else { DEFAULT_SITE.into() }
}

fn is_http_url(text: &str) -> bool {
    let lower = text.get(..8).unwrap_or(text).to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

/// 网站接口有的把结果放在 data 里，有的直接平铺；两种都认。
fn unwrap(json: Value) -> Value {
    match json {
        Value::Object(mut map) if map.contains_key("data") => map.remove("data").unwrap_or(Value::Null),
        other => other,
    }
}

/// 只留界面要用的用户字段，别把网站返回的其它信息落盘。
fn pick_user(user: Option<&Value>, phone: &str) -> Value {
    let field = |names: &[&str]| names.iter().find_map(|name| text_of(user.and_then(|user| user.get(*name))));
    json!({
        "id": user.and_then(|user| user.get("id")).cloned().unwrap_or(Value::Null),
        "phone": field(&["phone"]).unwrap_or_else(|| phone.to_string()),
        "nickname": field(&["enterpriseName", "nickname", "username", "name"]).unwrap_or_default(),
    })
}

/// 是否是 Gemini 分组专用密钥（走 new-api `gemini` 分组，不能给 Codex / GPT 渠道使用）。
fn is_gemini_token(token: &Value) -> bool {
    token.get("group").and_then(Value::as_str).is_some_and(|group| group.trim().eq_ignore_ascii_case("gemini"))
}

fn has_group(token: &Value, name: &str) -> bool {
    token.get("group").and_then(Value::as_str).is_some_and(|group| group.trim().eq_ignore_ascii_case(name))
}

/// Gemini、Claude、国产模型的专用密钥：额度分开算，不能当成 GPT 密钥。
fn is_dedicated_token(token: &Value) -> bool {
    ["gemini", "claude", "cn"].iter().any(|group| has_group(token, group))
}

/// 国产模型的专用密钥：正在用的那把还在就用它，否则按名字找，再不行用任意一把；都优先未停用的（status != 2）。
fn pick_cn_token<'a>(list: &'a [Value], current: &str) -> Option<&'a Value> {
    let named = |token: &&Value| token.get("name").and_then(Value::as_str) == Some(CN_KEY_NAME);
    let using = |token: &&Value| !current.is_empty() && usable_key(token).as_deref() == Some(current);
    let usable: Vec<&Value> = list.iter().filter(|token| has_group(token, "cn") && usable_key(token).is_some()).collect();
    let active: Vec<&Value> = usable.iter().copied().filter(|token| token.get("status").and_then(Value::as_i64) != Some(2)).collect();
    [active, usable].iter().find_map(|tokens| {
        let pick = |rule: &dyn Fn(&&Value) -> bool| tokens.iter().copied().find(|token| rule(token));
        pick(&using).or_else(|| pick(&named)).or_else(|| tokens.first().copied())
    })
}

/// 网站「API 密钥」里正常可用的那把生图密钥。
fn pick_image_key(data: &Value) -> Option<String> {
    data.get("keys")?
        .as_array()?
        .iter()
        .filter(|item| item.get("status").and_then(Value::as_str) == Some("active"))
        .find_map(|item| text_of(item.get("api_key")))
}

/// 列表里的默认 Codex 密钥：名字是「桌面客户端」、不是哪条线的专用密钥，且拿得到完整内容。
fn pick_token(list: &[Value]) -> Option<&Value> {
    list.iter()
        .find(|token| !is_dedicated_token(token) && token.get("name").and_then(Value::as_str) == Some(KEY_NAME) && usable_key(token).is_some())
}

/// 列表里可用的 Gemini 分组密钥：优先未禁用（status != 2），且拿得到完整内容。
fn pick_gemini_token(list: &[Value]) -> Option<&Value> {
    let eligible = |token: &&Value| is_gemini_token(token) && usable_key(token).is_some();
    list.iter()
        .find(|token| eligible(token) && token.get("status").and_then(Value::as_i64) != Some(2))
        .or_else(|| list.iter().find(eligible))
}

/// Claude 专享档的专用密钥：优先未禁用的（status != 2）。
fn pick_claude_token(list: &[Value]) -> Option<&Value> {
    let eligible = |token: &&Value| {
        token.get("group").and_then(Value::as_str).is_some_and(|group| group.trim().eq_ignore_ascii_case("claude"))
            && usable_key(token).is_some()
    };
    list.iter()
        .find(|token| eligible(token) && token.get("status").and_then(Value::as_i64) != Some(2))
        .or_else(|| list.iter().find(eligible))
}

/// 密钥的完整内容（补上 sk- 前缀）；空的或打码的（含 * 说明网站只给了掩码）返回 None。
fn usable_key(token: &Value) -> Option<String> {
    let key = token.get("key").and_then(Value::as_str)?.trim();
    (!key.is_empty() && !key.contains('*')).then(|| normalize_key(key))
}

fn token_id(token: &Value) -> Option<String> {
    text_of(token.get("id"))
}

/// 选中 / 默认密钥交给页面的内容：页面拿 key 填拓展配置 apiKey。
fn key_result(token: &Value) -> Value {
    json!({
        "key": usable_key(token).unwrap_or_default(),
        "name": token.get("name").and_then(text_value).unwrap_or_default(),
        "id": token_id(token),
    })
}

/// 列表里显示的样子：前 6 位 + … + 后 4 位，和账户页原来的写法一致。
fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 12 {
        return "sk-…".into();
    }
    let head: String = chars[..6].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

fn has_token(entry: &Value) -> bool {
    entry.get("token").and_then(Value::as_str).is_some_and(|token| !token.is_empty())
}

fn entry_id(entry: &Value) -> Option<String> {
    text_of(entry.get("id"))
}

/// 账号在本机的标识：网站的用户 id，没有时用手机号。
fn account_id(user: Option<&Value>) -> String {
    text_of(user.and_then(|user| user.get("id")))
        .or_else(|| text_of(user.and_then(|user| user.get("phone"))))
        .unwrap_or_else(|| "default".into())
}

fn normalize_key(key: &str) -> String {
    let text = key.trim();
    if text.is_empty() || text.starts_with("sk-") { text.to_string() } else { format!("sk-{text}") }
}

/// 字符串或数字转成文字；空串、0、false、null 当作没有（与页面原来的取值习惯一致）。
fn text_of(value: Option<&Value>) -> Option<String> {
    value.filter(|value| truthy(value)).and_then(text_value)
}

fn text_value(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// 解析正整数 ID（兼容 JSON number 与纯数字字符串）。
fn parse_positive_id(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::Number(number) => number.as_u64().filter(|id| *id > 0),
        Value::String(text) => text.trim().parse::<u64>().ok().filter(|id| *id > 0),
        _ => None,
    }
}

/// 校验 URL 参数 / 扫码 scene / 确认 ticket：只放行字母数字与 `_-`，防止路径穿越或参数注入。
fn is_safe_token_param(value: &str, max_len: usize) -> bool {
    (1..=max_len).contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// 把官网 `/api/messages` 或 `/api/messages/unread` 的原始数组整理成固定结构供前端展示。
fn normalize_site_messages(data: &Value) -> Vec<Value> {
    let Some(items) = data.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let id = parse_positive_id(item.get("id"))?;
            let title = item.get("title").and_then(text_value).unwrap_or_default().trim().to_string();
            let content = item.get("content").and_then(text_value).unwrap_or_default();
            if title.is_empty() && content.trim().is_empty() {
                return None;
            }
            let level_raw = item.get("level").and_then(text_value).unwrap_or_default();
            let level = match level_raw.trim().to_ascii_lowercase().as_str() {
                "important" => "important",
                "warn" | "warning" => "warn",
                _ => "info",
            };
            let wx_bind = item.get("wx_bind").or_else(|| item.get("wxBind")).is_some_and(truthy);
            let is_read = item.get("is_read").or_else(|| item.get("isRead")).is_some_and(truthy);
            let created_at = item.get("created_at").or_else(|| item.get("createdAt")).and_then(text_value).unwrap_or_default();
            Some(json!({
                "id": id,
                "title": title,
                "content": content,
                "level": level,
                "wxBind": wx_bind,
                "isRead": is_read,
                "createdAt": created_at,
            }))
        })
        .collect()
}

/// 套餐代号来自网站的套餐列表，这里只检查格式，是否在售由网站判断。
fn plan_key<'a>(params: &'a Value, name: &str) -> Option<&'a str> {
    let key = params.get(name)?.as_str()?;
    let valid = (1..=32).contains(&key.len()) && key.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_');
    valid.then_some(key)
}

fn order_request_body(params: &Value) -> ApiResult<Value> {
    if params.get("kind").and_then(Value::as_str) == Some("cn_topup") {
        // 金额来自网站给的几档；没选或不合理时不下单，不能悄悄换成别的金额。
        let amount = params.get("amount").and_then(Value::as_f64).filter(|amount| amount.is_finite() && (1.0..=10_000.0).contains(amount));
        let Some(amount) = amount else {
            return Err(ApiError::code("请重新选择充值金额", "INVALID_INPUT"));
        };
        return Ok(json!({ "type": "cn_topup", "amount": amount, "payMethod": "wxpay", "channel": "native" }));
    }
    if params.get("kind").and_then(Value::as_str) == Some("pack") {
        // 没带就是 GPT；带了不认识的不下单，不能悄悄充到别的额度里。
        let target = match params.get("packTarget").filter(|value| !value.is_null()).map(Value::as_str) {
            None => "gpt",
            Some(Some(target @ ("gpt" | "gemini" | "claude"))) => target,
            _ => return Err(ApiError::code("请重新选择加油包", "INVALID_INPUT")),
        };
        let mut body = json!({ "type": "relay_pack", "packTarget": target });
        // 规格代号来自网站的加油包列表；没带就是网站的默认规格，格式不对不下单，不能悄悄换成别的规格。
        if params.get("packKey").is_some_and(|value| !value.is_null()) {
            let Some(pack) = plan_key(params, "packKey") else {
                return Err(ApiError::code("请重新选择加油包", "INVALID_INPUT"));
            };
            body["packKey"] = json!(pack);
        }
        Ok(body)
    } else {
        let Some(plan) = plan_key(params, "plan") else {
            return Err(ApiError::code("请重新选择套餐", "INVALID_INPUT"));
        };
        Ok(json!({ "type": "subscription", "plan": plan }))
    }
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_millis() as u64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn site_falls_back_to_default() {
        assert_eq!(normalize_site(Some(&json!("https://imgenai.net/"))), "https://imgenai.net");
        assert_eq!(normalize_site(Some(&json!(" http://127.0.0.1:9000// "))), "http://127.0.0.1:9000");
        assert_eq!(normalize_site(Some(&json!("ftp://x"))), DEFAULT_SITE);
        assert_eq!(normalize_site(Some(&json!("https:///path"))), DEFAULT_SITE);
        assert_eq!(normalize_site(None), DEFAULT_SITE);
    }

    #[test]
    fn token_must_be_named_and_unmasked() {
        let list = vec![
            json!({ "id": 1, "name": KEY_NAME, "key": "sk-ab**cd" }),
            json!({ "id": 2, "name": "别的", "key": "sk-other" }),
            json!({ "id": 3, "name": KEY_NAME, "key": "plain" }),
            json!({ "id": 4, "name": KEY_NAME, "group": "gemini", "key": "geminikey" }),
        ];
        let picked = pick_token(&list).unwrap();
        assert_eq!(key_result(picked), json!({ "key": "sk-plain", "name": KEY_NAME, "id": "3" }));
        assert_eq!(usable_key(&list[0]), None, "打码的密钥用不了");
        assert_eq!(normalize_key("plain"), "sk-plain");
        assert_eq!(normalize_key("sk-x"), "sk-x");
    }

    /// 生图密钥：有就用现成的，没有才建；停用的不算；价目读不到也照样给密钥。
    #[tokio::test]
    async fn image_key_is_reused_or_created() {
        use wiremock::matchers::{body_json, header, method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};
        let site = MockServer::start().await;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("session.json"), json!({ "token": "jwt", "user": { "id": 3 } }).to_string()).unwrap();
        let config = json!({ "siteBase": site.uri() });
        let info = async |create: bool| call(&config, dir.path(), "imageInfo", &json!({ "create": create })).await.unwrap();
        let answer = |body: Value| ResponseTemplate::new(200).set_body_json(body);
        let old = json!({ "id": 1, "api_key": "sk_live_old", "status": "disabled" });

        let empty = Mock::given(method("GET")).and(path("/api/keys")).and(header("authorization", "Bearer jwt"))
            .respond_with(answer(json!({ "success": true, "data": { "sharedCredits": 1200, "keys": [old.clone()] } })))
            .mount_as_scoped(&site).await;
        let created = Mock::given(method("POST")).and(path("/api/keys/generate")).and(body_json(json!({ "name": KEY_NAME })))
            .respond_with(answer(json!({ "success": true, "data": { "api_key": "sk_live_new" } })))
            .expect(1).mount_as_scoped(&site).await;
        assert_eq!(info(false).await, json!({ "ok": true, "key": "", "credits": 1200, "models": [] }));
        assert_eq!(info(true).await, json!({ "ok": true, "key": "sk_live_new", "credits": 1200, "models": [] }));
        drop((empty, created));

        Mock::given(method("GET")).and(path("/api/keys"))
            .respond_with(answer(json!({ "data": { "sharedCredits": 600, "keys": [old, { "api_key": "sk_live_mine", "status": "active" }] } })))
            .mount(&site).await;
        Mock::given(method("GET")).and(path("/v1/models")).and(header("authorization", "Bearer sk_live_mine"))
            .respond_with(answer(json!({ "data": [{ "id": "gpt-image-2", "credits_per_call": 600, "supported_sizes": ["auto"] }] })))
            .mount(&site).await;
        assert_eq!(
            info(true).await,
            json!({ "ok": true, "key": "sk_live_mine", "credits": 600, "models": [{ "id": "gpt-image-2", "credits": 600, "sizes": [] }] })
        );
    }

    #[test]
    fn claude_page_follows_the_plan_on_the_site() {
        // 没开放也没开通的账号，网站什么 Claude 字段都不返回。
        let none = ClaudePlan::from_subscription(&json!({ "active": true, "tier": "pro" }));
        assert!(!none.visible && !none.active && none.models.is_empty());
        assert!(!ClaudePlan::from_subscription(&Value::Null).visible);

        let mut sub = json!({
            "claude_visible": true, "claude_can_buy": true, "claude_active": false,
            "claude_plan": { "price": 128, "days": 30, "cap_usd": 50 },
            "claude_channel": "stable",
            "claude_models": [
                { "id": "claude-opus-5-5", "channels": ["stable", "pure"] },
                { "id": "claude-fable-5-2", "channels": ["pure"] },
            ],
        });
        let offered = ClaudePlan::from_subscription(&sub);
        assert!(offered.visible && !offered.active);
        assert_eq!(offered.raw["price"], 128);
        assert_eq!(offered.models, ["claude-opus-5-5"]);

        // 切到纯血渠道后多出来的型号要跟着显示；到了不再开放的那天，已开通的人仍然看得到。
        sub["claude_channel"] = json!("pure");
        sub["claude_active"] = json!(true);
        sub["claude_visible"] = json!(false);
        let pure = ClaudePlan::from_subscription(&sub);
        assert!(pure.visible && pure.active);
        assert_eq!(pure.models, ["claude-opus-5-5", "claude-fable-5-2"]);
    }

    #[test]
    fn claude_uses_its_own_key_and_never_the_codex_one() {
        let codex = json!({ "id": 1, "name": KEY_NAME, "group": "", "key": "codexkey", "status": 1 });
        let disabled = json!({ "id": 2, "name": "a", "group": "claude", "key": "oldkey", "status": 2 });
        let masked = json!({ "id": 3, "name": "b", "group": "claude", "key": "abc****def", "status": 1 });
        let good = json!({ "id": 4, "name": "c", "group": "claude", "key": "goodkey", "status": 1 });
        assert!(pick_claude_token(&[codex.clone(), masked.clone()]).is_none());
        assert_eq!(pick_claude_token(&[codex.clone(), disabled.clone(), good.clone()]).unwrap()["id"], 4);
        assert_eq!(pick_claude_token(&[codex, disabled]).unwrap()["id"], 2);
    }

    #[test]
    fn cn_key_never_stands_in_for_the_other_lines() {
        let codex = json!({ "id": 1, "name": KEY_NAME, "group": "", "key": "codexkey123456", "status": 1 });
        let gemini = json!({ "id": 2, "name": KEY_NAME, "group": "gemini", "key": "geminikey123456", "status": 1 });
        let claude = json!({ "id": 3, "name": KEY_NAME, "group": "claude", "key": "claudekey123456", "status": 1 });
        // 名字故意和 GPT 那把一样：只看名字就会挑错。
        let same_name = json!({ "id": 4, "name": KEY_NAME, "group": "cn", "key": "cnkey-samename", "status": 1 });
        let named = json!({ "id": 5, "name": CN_KEY_NAME, "group": "cn", "key": "cnkey-named", "status": 1 });
        let off = json!({ "id": 6, "name": CN_KEY_NAME, "group": "cn", "key": "cnkey-off", "status": 2 });
        let all = [same_name.clone(), named.clone(), claude.clone(), gemini.clone(), codex.clone()];
        assert_eq!(pick_token(&all).unwrap()["id"], 1);
        assert_eq!(pick_gemini_token(&all).unwrap()["id"], 2);
        assert_eq!(pick_claude_token(&all).unwrap()["id"], 3);
        assert_eq!(pick_cn_token(&all, "").unwrap()["id"], 5);
        // 没有自己的密钥时宁可说没有，也不拿别的线的顶上。
        assert!(pick_token(&[same_name.clone(), named.clone(), claude.clone(), gemini.clone()]).is_none());
        assert!(pick_cn_token(&[codex, gemini, claude], "").is_none());
        // 正在用的那把优先；停用了就换没停用的，全停用时（订阅到期）仍给出原来那把，续费后接着用。
        assert_eq!(pick_cn_token(&[named.clone(), same_name.clone()], "sk-cnkey-samename").unwrap()["id"], 4);
        assert_eq!(pick_cn_token(&[off.clone(), same_name], "sk-cnkey-off").unwrap()["id"], 4);
        assert_eq!(pick_cn_token(&[off], "").unwrap()["id"], 6);
    }

    #[test]
    fn gemini_tokens_are_isolated_from_codex_tokens() {
        let list = vec![
            json!({ "id": 10, "name": KEY_NAME, "group": "gemini", "status": 2, "key": "disabledgemini123456" }),
            json!({ "id": 11, "name": "gemini", "group": "gemini", "status": 1, "key": "activegemini123456" }),
            json!({ "id": 12, "name": KEY_NAME, "group": "default", "status": 1, "key": "codexkey123456" }),
        ];
        assert!(is_gemini_token(&list[0]));
        assert!(is_gemini_token(&list[1]));
        assert!(!is_gemini_token(&list[2]));
        assert_eq!(token_id(pick_token(&list).unwrap()).as_deref(), Some("12"), "Codex 默认密钥不能挑中 gemini 分组");
        assert_eq!(token_id(pick_gemini_token(&list).unwrap()).as_deref(), Some("11"), "Gemini 密钥优先未禁用项");
    }

    #[test]
    fn key_mask_keeps_head_and_tail() {
        assert_eq!(mask_key("sk-abcdefghijklmnop"), "sk-abc…mnop");
        assert_eq!(mask_key("sk-short"), "sk-…");
    }

    #[test]
    fn old_single_session_reads_as_one_account() {
        let old = json!({ "token": "t", "user": { "id": 7, "phone": "138" }, "savedAt": 1 });
        let sessions = Sessions::parse(&old);
        assert_eq!(sessions.active.as_deref(), Some("7"));
        assert_eq!(sessions.active_entry().and_then(|entry| entry.get("token")), Some(&json!("t")));
        assert_eq!(sessions.summary(), json!([{ "id": "7", "phone": "138", "nickname": "", "active": true }]));
        assert!(Sessions::parse(&json!({ "token": "" })).accounts.is_empty());
    }

    #[test]
    fn sessions_drop_bad_entries_and_unknown_active() {
        let raw = json!({
            "active": "9",
            "accounts": [
                { "id": "1", "token": "a", "user": { "phone": "1" } },
                { "id": "2", "token": "" },
                { "token": "no-id" },
            ],
        });
        let sessions = Sessions::parse(&raw);
        assert_eq!(sessions.accounts.len(), 1);
        assert_eq!(sessions.active, None, "当前账号不在列表里时当作没有当前账号");
        assert_eq!(account_id(Some(&json!({ "id": null, "phone": "139" }))), "139");
    }

    #[test]
    fn user_keeps_only_display_fields() {
        let user = pick_user(Some(&json!({ "id": 7, "username": "u", "email": "secret" })), "138");
        assert_eq!(user, json!({ "id": 7, "phone": "138", "nickname": "u" }));
        let ent = pick_user(Some(&json!({ "id": 8, "phone": "", "username": "acme", "enterpriseName": "Acme 公司" })), "");
        assert_eq!(ent, json!({ "id": 8, "phone": "", "nickname": "Acme 公司" }));
        let wx = pick_user(Some(&json!({ "id": 9, "phone": null })), "");
        assert_eq!(wx, json!({ "id": 9, "phone": "", "nickname": "" }));
        assert_eq!(pick_user(None, "139"), json!({ "id": null, "phone": "139", "nickname": "" }));
    }

    #[test]
    fn unwrap_reads_data_or_flat() {
        assert_eq!(unwrap(json!({ "data": { "a": 1 } })), json!({ "a": 1 }));
        assert_eq!(unwrap(json!({ "data": null })), Value::Null);
        assert_eq!(unwrap(json!({ "a": 1 })), json!({ "a": 1 }));
    }

    #[test]
    fn site_messages_normalization_and_id_parsing() {
        assert_eq!(parse_positive_id(Some(&json!(14))), Some(14));
        assert_eq!(parse_positive_id(Some(&json!(" 27 "))), Some(27));
        assert_eq!(parse_positive_id(Some(&json!(0))), None);
        assert_eq!(parse_positive_id(Some(&json!(-5))), None);
        assert_eq!(parse_positive_id(Some(&json!("14/extra"))), None);

        let raw = json!([
            { "id": 14, "title": " Gemini 4 上线 ", "content": "支持申请试用", "level": "important", "wx_bind": 0, "is_read": 0, "created_at": "2026-12-05T03:00:00Z" },
            { "id": "15", "title": "绑定微信", "content": "接收通知", "level": "WARN", "wx_bind": 1, "is_read": 1, "created_at": "2026-12-04T10:00:00Z" },
            { "id": 0, "title": "无效编号", "content": "跳过" },
            { "id": 16, "title": "   ", "content": "  " },
        ]);
        let list = normalize_site_messages(&raw);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0], json!({
            "id": 14,
            "title": "Gemini 4 上线",
            "content": "支持申请试用",
            "level": "important",
            "wxBind": false,
            "isRead": false,
            "createdAt": "2026-12-05T03:00:00Z",
        }));
        assert_eq!(list[1], json!({
            "id": 15,
            "title": "绑定微信",
            "content": "接收通知",
            "level": "warn",
            "wxBind": true,
            "isRead": true,
            "createdAt": "2026-12-04T10:00:00Z",
        }));
    }

    #[tokio::test]
    async fn payment_qr_accepts_inline_images_from_the_site() {
        let png = "data:image/png;base64,iVBORw0KGgo=";
        assert_eq!(image_data_url(png).await, png);
        // 不是图片、格式不对或没有内容的都当成没有二维码，页面改为显示「在浏览器打开」。
        for bad in [
            "",
            "data:image/png;base64,",
            "data:image/png;base64,***",
            "data:image/svg+xml;base64,iVBORw0KGgo=",
            "data:text/html;base64,iVBORw0KGgo=",
            "data:image/png,iVBORw0KGgo=",
            "file:///etc/hosts",
        ] {
            assert_eq!(image_data_url(bad).await, "", "{bad}");
        }
    }

    #[test]
    fn order_request_body_supports_every_plan_and_pack_target() {
        let body = |params: Value| order_request_body(&params).ok();
        for plan in ["paid", "gemini_std", "pro", "gemini", "max", "max_claude", "claude", "next_plan_2"] {
            assert_eq!(body(json!({ "kind": "subscription", "plan": plan })), Some(json!({ "type": "subscription", "plan": plan })));
        }
        // 没选或格式不对时不下单，不能悄悄换成别的档位。
        for plan in [json!(null), json!(""), json!("Max"), json!("a/b"), json!("x".repeat(33))] {
            assert_eq!(body(json!({ "kind": "subscription", "plan": plan })), None);
        }
        assert_eq!(
            body(json!({ "kind": "cn_topup", "amount": 50 })),
            Some(json!({ "type": "cn_topup", "amount": 50.0, "payMethod": "wxpay", "channel": "native" }))
        );
        for amount in [json!(null), json!("50"), json!(0), json!(-10), json!(1_000_000)] {
            assert_eq!(body(json!({ "kind": "cn_topup", "amount": amount })), None);
        }
        assert_eq!(body(json!({ "kind": "pack" })), Some(json!({ "type": "relay_pack", "packTarget": "gpt" })));
        assert_eq!(body(json!({ "kind": "pack", "packTarget": "gemini" })), Some(json!({ "type": "relay_pack", "packTarget": "gemini" })));
        assert_eq!(body(json!({ "kind": "pack", "packTarget": null })), Some(json!({ "type": "relay_pack", "packTarget": "gpt" })));
        for target in [json!(""), json!("Claude"), json!("grok"), json!(1)] {
            assert_eq!(body(json!({ "kind": "pack", "packTarget": target })), None);
        }
        for target in ["gpt", "gemini", "claude"] {
            assert_eq!(
                body(json!({ "kind": "pack", "packTarget": target, "packKey": "plus" })),
                Some(json!({ "type": "relay_pack", "packTarget": target, "packKey": "plus" }))
            );
        }
        assert_eq!(body(json!({ "kind": "pack", "packKey": null })), Some(json!({ "type": "relay_pack", "packTarget": "gpt" })));
        for pack in [json!(""), json!("Plus"), json!("a/b"), json!(130)] {
            assert_eq!(body(json!({ "kind": "pack", "packKey": pack })), None);
        }
    }
}
