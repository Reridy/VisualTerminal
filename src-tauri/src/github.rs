//! GitHub 로그인과, 비공개 저장소에 암호화한 서버 목록을 올리고 받는 일.
//!
//! 로그인은 앱에 뜬 코드를 GitHub 페이지에 입력하는 방식(device flow)이라 앱에 비밀값을 넣지 않는다.
//! 토큰은 화면(웹뷰)에 주지 않는다. 디스크에는 다시 받을 때 쓰는 토큰만 자격 증명 관리자에 둔다.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use reqwest::{header, Method, RequestBuilder, Response, StatusCode};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::json;
use tokio::sync::Notify;
use zeroize::Zeroizing;

use crate::{
    error::{AppError, Result},
    secrets,
    store::{Store, SyncState},
    sync::{self, Choice, Conflict, Key, Shared},
};

const fn or(value: Option<&'static str>, default: &'static str) -> &'static str {
    match value {
        Some(value) => value,
        None => default,
    }
}

/// GitHub App의 Client ID. 비밀이 아니다. 비어 있으면 동기화 기능을 보여주지 않는다.
const CLIENT_ID: &str = or(option_env!("VT_GITHUB_CLIENT_ID"), "Iv23liNQtxxBUTGTsLhs");
// 아래 두 주소는 시험용 앱을 빌드할 때만(tests/e2e/build.mjs) 바꾼다.
const WEB: &str = or(option_env!("VT_GITHUB_WEB"), "https://github.com");
const API: &str = or(option_env!("VT_GITHUB_API"), "https://api.github.com");

const FILE: &str = "visualterminal-sync.json";
const TOKEN: &str = "github-token";
const KEY: &str = "sync-key";

pub struct Sync {
    http: reqwest::Client,
    /// 한 번에 하나씩만 맞춘다.
    gate: tokio::sync::Mutex<()>,
    token: Mutex<Option<Token>>,
    device: Mutex<Option<Device>>,
    cancelled: Notify,
}

#[derive(Clone)]
struct Token {
    access: Zeroizing<String>,
    expires: Option<SystemTime>,
}

/// 자격 증명 관리자에 두는 것. 만료되는 토큰이면 새로 받을 때 쓰는 토큰만 남긴다.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Saved {
    Refresh(String),
    Access(String),
}

#[derive(Clone, Deserialize)]
struct Device {
    device_code: String,
    user_code: String,
    expires_in: u64,
    #[serde(default)]
    interval: u64,
}

#[derive(Deserialize)]
struct TokenReply {
    access_token: Option<String>,
    expires_in: Option<u64>,
    refresh_token: Option<String>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    supported: bool,
    logged_in: bool,
    /// 동기화 암호까지 확인했는지
    ready: bool,
    login: String,
    repo: String,
    synced_at: u64,
}

#[derive(Serialize)]
pub struct Prepared {
    repo: String,
    /// 다른 PC에서 올린 목록이 이미 있는지
    exists: bool,
}

#[derive(Default, Serialize)]
pub struct Report {
    /// 비어 있지 않으면 이것을 정하기 전까지 아무것도 바꾸지 않았다.
    conflicts: Vec<Conflict>,
    /// 충돌을 보여줄 때 본 GitHub 목록의 번호. 고른 답과 함께 돌려받는다.
    revision: u64,
    /// 다른 PC에서 지워서 여기서도 지운 서버
    removed: Vec<String>,
    /// 접속 정보가 바뀌어 저장된 비밀번호를 지운 서버
    forgotten: Vec<String>,
    /// 이 PC에는 반영했지만 GitHub에 올리지 못한 이유
    problem: Option<AppError>,
}

#[derive(Deserialize)]
pub struct Choices {
    revision: u64,
    hosts: HashMap<String, Choice>,
}

struct Remote {
    sha: String,
    bytes: Vec<u8>,
}

fn offline(e: reqwest::Error) -> AppError {
    let e = e.without_url();
    let what = if e.is_timeout() { "GitHub가 응답하지 않습니다." } else { "GitHub에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요." };
    AppError::new("sync_network", format!("{what} ({e})"))
}

fn login_needed() -> AppError {
    AppError::new("sync_login", "GitHub 로그인이 풀렸습니다. 다시 로그인해 주세요.")
}

fn refused(status: StatusCode) -> AppError {
    let why = match status.as_u16() {
        403 | 429 => "권한이 없거나 요청이 너무 많습니다. GitHub App의 Contents 권한이 '읽기와 쓰기'인지 확인하고, 잠시 뒤 다시 해 주세요.",
        500.. => "GitHub에 문제가 있습니다. 잠시 뒤 다시 해 주세요.",
        _ => "GitHub가 요청을 받아들이지 않았습니다.",
    };
    AppError::new("sync_refused", format!("{why} (HTTP {})", status.as_u16()))
}

async fn read<T: DeserializeOwned>(response: Response) -> Result<T> {
    if !response.status().is_success() {
        return Err(refused(response.status()));
    }
    let bytes = response.bytes().await.map_err(offline)?;
    serde_json::from_slice(&bytes)
        .map_err(|_| AppError::new("sync_refused", "GitHub의 답을 읽지 못했습니다. 잠시 뒤 다시 해 주세요."))
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// 암호를 키로 바꾸는 무거운 계산이 화면을 멈추지 않게 한다.
async fn derive(f: impl FnOnce() -> Result<Key> + Send + 'static) -> Result<Key> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| AppError::new("sync_key", format!("암호를 처리하지 못했습니다. ({e})")))?
}

impl Sync {
    pub fn new() -> Self {
        // 업데이트 기능(tauri-plugin-updater)이 쓰는 것과 같은 구현이다.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = reqwest::Client::builder()
            .user_agent("VisualTerminal")
            .timeout(Duration::from_secs(20))
            // 토큰이 다른 곳으로 따라가지 않게 한다.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("HTTP 클라이언트를 만들지 못했습니다");
        Self {
            http,
            gate: Default::default(),
            token: Default::default(),
            device: Default::default(),
            cancelled: Notify::new(),
        }
    }

    pub fn status(&self, store: &Store) -> Result<Status> {
        let supported = !CLIENT_ID.is_empty();
        let state = store.sync_state()?;
        Ok(Status {
            supported,
            logged_in: supported && secrets::get(TOKEN)?.is_some(),
            ready: supported && secrets::get(KEY)?.is_some(),
            login: state.login,
            repo: state.repo,
            synced_at: state.synced_at,
        })
    }

    // ---------- 로그인 ----------

    async fn ask_token(&self, form: &[(&str, &str)]) -> Result<TokenReply> {
        let request = self.http.post(format!("{WEB}/login/oauth/access_token")).header(header::ACCEPT, "application/json");
        read(request.form(form).send().await.map_err(offline)?).await
    }

    /// 사용자가 GitHub 페이지에 입력할 코드를 받아 온다.
    pub async fn start_login(&self) -> Result<String> {
        let request = self.http.post(format!("{WEB}/login/device/code")).header(header::ACCEPT, "application/json");
        let device: Device = read(request.form(&[("client_id", CLIENT_ID)]).send().await.map_err(offline)?).await?;
        let code = device.user_code.clone();
        *self.device.lock().unwrap() = Some(device);
        Ok(code)
    }

    /// 코드를 입력하는 곳. GitHub가 준 주소를 열지 않고 정해 둔 주소만 연다.
    pub fn open_login_page() -> Result<()> {
        open::that_detached(format!("{WEB}/login/device"))
            .map_err(|e| AppError::new("open", format!("브라우저를 열지 못했습니다. 직접 {WEB}/login/device 를 열어 주세요. ({e})")))
    }

    pub fn cancel_login(&self) {
        self.device.lock().unwrap().take();
        self.cancelled.notify_waiters();
    }

    pub async fn finish_login(&self, store: &Store) -> Result<()> {
        let cancelled = self.cancelled.notified();
        let device = self.device.lock().unwrap().clone();
        let Some(device) = device else { return Err(AppError::new("cancelled", "로그인을 취소했습니다.")) };
        tokio::select! {
            result = self.wait_login(store, &device) => result,
            _ = cancelled => Err(AppError::new("cancelled", "로그인을 취소했습니다.")),
        }
    }

    async fn wait_login(&self, store: &Store, device: &Device) -> Result<()> {
        let mut interval = if device.interval == 0 { 5 } else { device.interval };
        let end = now() + device.expires_in;
        let form = [
            ("client_id", CLIENT_ID),
            ("device_code", device.device_code.as_str()),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ];
        let expired = || AppError::new("sync_login", "코드의 유효 시간이 지났습니다. 다시 로그인해 주세요.");
        while now() < end {
            tokio::time::sleep(Duration::from_secs(interval)).await;
            let reply = match self.ask_token(&form).await {
                Ok(reply) => reply,
                // 브라우저에서 입력하는 동안 잠깐 끊긴 것은 넘어간다.
                Err(e) if e.code == "sync_network" => continue,
                Err(e) => return Err(e),
            };
            match reply.error.as_deref() {
                None => {
                    self.keep(reply)?;
                    let user: serde_json::Value = read(self.api(Method::GET, "/user", None).await?).await?;
                    let login = user["login"].as_str().unwrap_or_default().to_owned();
                    return store.set_sync_login(login);
                }
                Some("authorization_pending") => {}
                Some("slow_down") => interval += 5,
                Some("expired_token") => return Err(expired()),
                Some("access_denied") => return Err(AppError::new("sync_login", "GitHub에서 로그인을 거절했습니다.")),
                Some(other) => {
                    return Err(AppError::new("sync_login", format!("GitHub에 로그인하지 못했습니다. ({other})")))
                }
            }
        }
        Err(expired())
    }

    fn keep(&self, reply: TokenReply) -> Result<()> {
        let access = reply.access_token.ok_or_else(login_needed)?;
        // 만료 직전에 쓰다가 실패하지 않게 5분 일찍 새로 받는다.
        let expires = reply.expires_in.map(|s| SystemTime::now() + Duration::from_secs(s.saturating_sub(300)));
        *self.token.lock().unwrap() = Some(Token { access: Zeroizing::new(access.clone()), expires });
        let saved = reply.refresh_token.map_or(Saved::Access(access), Saved::Refresh);
        let text = serde_json::to_string(&saved).map(Zeroizing::new);
        secrets::set(TOKEN, &text.map_err(|e| AppError::storage("로그인 정보를 저장하지 못했습니다.", e))?)
    }

    async fn access(&self) -> Result<Zeroizing<String>> {
        if let Some(token) = self.token.lock().unwrap().clone() {
            if token.expires.is_none_or(|e| SystemTime::now() < e) {
                return Ok(token.access);
            }
        }
        let saved = secrets::get(TOKEN)?.ok_or_else(login_needed)?;
        match serde_json::from_str(&saved).map_err(|_| login_needed())? {
            Saved::Access(access) => Ok(Zeroizing::new(access)),
            Saved::Refresh(refresh) => {
                let form = [("client_id", CLIENT_ID), ("grant_type", "refresh_token"), ("refresh_token", &refresh)];
                let reply = self.ask_token(&form).await?;
                if reply.error.is_some() {
                    self.drop_token()?;
                    return Err(login_needed());
                }
                self.keep(reply)?;
                Ok(self.token.lock().unwrap().clone().ok_or_else(login_needed)?.access)
            }
        }
    }

    fn drop_token(&self) -> Result<()> {
        self.token.lock().unwrap().take();
        secrets::delete(TOKEN)
    }

    /// 이 PC의 로그인 정보와 키, 맞춘 기록을 지운다. 서버 목록은 그대로 둔다.
    pub async fn logout(&self, store: &Store) -> Result<()> {
        self.cancel_login();
        let _gate = self.gate.lock().await;
        self.drop_token()?;
        secrets::delete(KEY)?;
        store.clear_sync()
    }

    // ---------- 저장소 ----------

    async fn api(&self, method: Method, path: &str, body: Option<serde_json::Value>) -> Result<Response> {
        let build = |token: &str| -> RequestBuilder {
            let request = self
                .http
                .request(method.clone(), format!("{API}{path}"))
                .bearer_auth(token)
                .header(header::ACCEPT, "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28");
            match &body {
                Some(body) => request.json(body),
                None => request,
            }
        };
        for _ in 0..2 {
            let response = build(&*self.access().await?).send().await.map_err(offline)?;
            if response.status() != StatusCode::UNAUTHORIZED {
                return Ok(response);
            }
            // 시간이 남은 토큰도 GitHub에서 취소할 수 있다. 한 번만 새로 받아 본다.
            self.token.lock().unwrap().take();
        }
        self.drop_token()?;
        Err(login_needed())
    }

    /// GitHub App을 설치한 저장소. 매번 확인해서, 공개로 바뀐 저장소에는 올리지 않는다.
    async fn repository(&self) -> Result<String> {
        #[derive(Deserialize)]
        struct Installations {
            installations: Vec<Installation>,
        }
        #[derive(Deserialize)]
        struct Installation {
            id: u64,
        }
        #[derive(Deserialize)]
        struct Repositories {
            repositories: Vec<Repository>,
        }
        #[derive(Deserialize)]
        struct Repository {
            full_name: String,
            private: bool,
        }
        let list: Installations = read(self.api(Method::GET, "/user/installations?per_page=100", None).await?).await?;
        let mut found = vec![];
        for Installation { id } in list.installations {
            let path = format!("/user/installations/{id}/repositories?per_page=100");
            found.extend(read::<Repositories>(self.api(Method::GET, &path, None).await?).await?.repositories);
        }
        let setup = |message: String| Err(AppError::new("sync_setup", message));
        match found.as_slice() {
            [] => setup("목록을 둘 저장소가 없습니다. GitHub에서 비공개 저장소를 만들고, 이 앱(GitHub App)을 그 저장소에 설치해 주세요.".into()),
            [only] if only.private => Ok(only.full_name.clone()),
            [only] => setup(format!("{} 저장소가 공개되어 있어 목록을 올리지 않았습니다. 비공개로 바꿔 주세요.", only.full_name)),
            many => setup(format!(
                "GitHub App이 저장소 {}개에 설치되어 있습니다. 목록을 둘 비공개 저장소 하나만 고르도록 GitHub에서 바꿔 주세요.",
                many.len()
            )),
        }
    }

    async fn fetch(&self, repo: &str) -> Result<Option<Remote>> {
        #[derive(Deserialize)]
        struct Content {
            sha: String,
            content: String,
        }
        let response = self.api(Method::GET, &format!("/repos/{repo}/contents/{FILE}"), None).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let Content { sha, content } = read(response).await?;
        let text: String = content.split_whitespace().collect();
        // 해독하지 못하면 빈 내용이 되고, 여는 단계에서 손상으로 처리한다.
        Ok(Some(Remote { sha, bytes: BASE64.decode(text).unwrap_or_default() }))
    }

    /// 그사이 다른 PC가 먼저 올렸으면 false
    async fn put(&self, repo: &str, bytes: &[u8], sha: Option<&str>) -> Result<bool> {
        let mut body = json!({ "message": "서버 목록 맞춤", "content": BASE64.encode(bytes) });
        if let Some(sha) = sha {
            body["sha"] = sha.into();
        }
        let response = self.api(Method::PUT, &format!("/repos/{repo}/contents/{FILE}"), Some(body)).await?;
        match response.status() {
            StatusCode::CONFLICT | StatusCode::UNPROCESSABLE_ENTITY => Ok(false),
            status if status.is_success() => Ok(true),
            status => Err(refused(status)),
        }
    }

    pub async fn prepare(&self) -> Result<Prepared> {
        let repo = self.repository().await?;
        let exists = self.fetch(&repo).await?.is_some();
        Ok(Prepared { repo, exists })
    }

    /// 이 PC의 목록으로 새로 시작한다. replace가 아니면 이미 있는 목록을 덮어쓰지 않는다.
    pub async fn create(&self, store: &Store, passphrase: Zeroizing<String>, replace: bool) -> Result<()> {
        let _gate = self.gate.lock().await;
        let key = derive(move || Key::create(&passphrase)).await?;
        let repo = self.repository().await?;
        let old = self.fetch(&repo).await?;
        let taken = || AppError::new("sync_exists", "그사이 다른 PC에서 목록을 올렸습니다. 다시 시도해 주세요.");
        if old.is_some() && !replace {
            return Err(taken());
        }
        let local = store.local()?;
        let shared = Shared {
            lineage: uuid::Uuid::new_v4().to_string(),
            revision: 1,
            hosts: local.hosts,
            favorites: local.favorites,
            known: local.known.clone(),
        };
        if !self.put(&repo, &key.seal(&shared)?, old.as_ref().map(|o| o.sha.as_str())).await? {
            return Err(taken());
        }
        secrets::set(KEY, &key.to_secret())?;
        store.set_sync_base(repo, shared, local.known, now())
    }

    /// 다른 PC에서 정한 암호를 확인하고 보관한다.
    pub async fn unlock(&self, passphrase: Zeroizing<String>) -> Result<()> {
        let _gate = self.gate.lock().await;
        let repo = self.repository().await?;
        let file = self.fetch(&repo).await?.ok_or_else(missing)?.bytes;
        let copy = file.clone();
        let key = derive(move || Key::matching(&passphrase, &copy)).await?;
        key.open(&file).map_err(|e| match e.code {
            "sync_damaged" => AppError::new("sync_wrong", "암호가 맞지 않습니다. 확실히 맞는 암호라면 GitHub의 목록 파일이 손상된 것입니다."),
            _ => e,
        })?;
        secrets::set(KEY, &key.to_secret())
    }

    pub async fn run(&self, store: &Store, choices: Option<Choices>) -> Result<Report> {
        let _gate = self.gate.lock().await;
        let key = secrets::get(KEY)?
            .ok_or_else(|| AppError::new("sync_passphrase", "동기화 암호를 입력해 주세요."))?;
        let key = Key::from_secret(&key)?;
        let mut report = Report::default();
        // 다른 PC가 먼저 올렸거나 맞추는 사이에 목록을 고쳤으면 처음부터 다시 비교한다.
        for _ in 0..5 {
            let repo = self.repository().await?;
            let file = self.fetch(&repo).await?.ok_or_else(missing)?;
            let remote = key.open(&file.bytes)?;
            let mut state = store.sync_state()?;
            if state.base.lineage != remote.lineage {
                state = SyncState { login: state.login, ..Default::default() };
                store.adopt(&sync::adopt(&store.local()?.hosts, &remote.hosts))?;
            } else if remote.revision < state.base.revision {
                return Err(AppError::new(
                    "sync_damaged",
                    "GitHub의 목록이 이 PC가 마지막으로 본 것보다 옛날 것입니다. 누군가 되돌려 놓았을 수 있어 이 PC의 목록은 그대로 두었습니다.",
                ));
            } else if !store.has_hosts() {
                // 목록 파일이 사라진 것을 '모두 지웠다'로 보지 않는다.
                state.base.hosts.clear();
                state.base.favorites.clear();
            }
            let local = store.local()?;
            let empty = HashMap::new();
            let chosen = choices.as_ref().filter(|c| c.revision == remote.revision).map_or(&empty, |c| &c.hosts);
            let (hosts, favorites) = match sync::merge(&state.base, &local, &remote, chosen) {
                Ok(merged) => merged,
                Err(conflicts) => {
                    report.conflicts = conflicts;
                    report.revision = remote.revision;
                    return Ok(report);
                }
            };
            let known = sync::merge_known(&state.own_known, &local.known, &remote.known);
            let mut next = Shared { lineage: remote.lineage.clone(), revision: remote.revision, hosts, favorites, known };
            let upload = next != remote;
            state.repo = repo.clone();
            state.base = remote;
            let Some(applied) = store.apply(&local, &next.hosts, &next.favorites, &state)? else { continue };
            report.removed.extend(applied.removed);
            report.forgotten.extend(applied.forgotten);
            if upload {
                next.revision += 1;
                match self.put(&repo, &key.seal(&next)?, Some(&file.sha)).await {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(e) => {
                        report.problem = Some(e);
                        return Ok(report);
                    }
                }
            }
            store.set_sync_base(repo, next, local.known, now())?;
            return Ok(report);
        }
        Err(AppError::new("sync_busy", "다른 PC가 동시에 목록을 올리고 있습니다. 잠시 뒤 다시 해 주세요."))
    }
}

fn missing() -> AppError {
    AppError::new(
        "sync_missing",
        "GitHub에 목록 파일이 없습니다. 이 PC의 목록은 그대로 두었습니다. '암호 새로 정하기'로 이 PC의 목록을 다시 올릴 수 있습니다.",
    )
}
