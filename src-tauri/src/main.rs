// 배포판에서 검은 콘솔 창이 함께 뜨지 않게 한다.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod admin;
mod admin_files;
mod ai;
mod ai_tools;
mod archive;
mod document;
mod error;
mod external;
mod files;
mod github;
#[allow(dead_code, unused_imports)] // 연결 프로그램만 쓰는 함수가 있다.
mod ipc;
mod keys;
mod monitor;
mod ops;
mod packages;
mod preview;
mod screen;
mod secrets;
mod session;
mod ssh;
mod store;
mod sync;
mod trash;
mod update;

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

use serde::Serialize;
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    AppHandle, Manager, RunEvent, State,
};
use zeroize::Zeroizing;

use document::{Document, Encoding, LineEnd};
use error::{AppError, Result};
use external::Externals;
use files::{Control, Direction, Listing, Outcome, Progress, UploadOptions};
use github::Sync;
use keys::{KeyInfo, Keys};
use session::{Closed, Sessions};
use store::{AuthKind, Host, Store};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Connected {
    session_id: String,
    /// 접속은 됐지만 비밀번호 저장에 실패했을 때의 안내
    warning: Option<String>,
}

#[tauri::command]
fn list_hosts(store: State<Store>) -> Result<Vec<Host>> {
    store.hosts()
}

#[tauri::command]
fn save_host(store: State<Store>, host: Host) -> Result<Host> {
    let (host, login_changed) = store.save_host(host)?;
    if login_changed {
        secrets::delete(&host.id)?;
    }
    Ok(host)
}

#[tauri::command]
fn delete_host(store: State<Store>, id: String) -> Result<()> {
    secrets::delete(&id)?;
    store.delete_host(&id)
}

#[tauri::command]
fn list_favorites(store: State<Store>, host_id: String) -> Result<Vec<String>> {
    store.favorites(&host_id)
}

#[tauri::command]
fn set_favorite(store: State<Store>, host_id: String, path: String, on: bool) -> Result<Vec<String>> {
    store.set_favorite(&host_id, &path, on)
}

#[tauri::command]
fn trust_host_key(store: State<Store>, id: String, key: String) -> Result<()> {
    let host = store.host(&id)?;
    store.trust_key(&host.address, host.port, &key)
}

#[tauri::command]
fn forget_host_key(store: State<Store>, id: String) -> Result<()> {
    let host = store.host(&id)?;
    // 새 지문을 믿자마자 저장된 비밀번호가 저절로 전송되지 않게 한다. 지문은 주소에 딸려 있어 같은 주소를 모두 지운다.
    for h in store.hosts()? {
        if h.same_server(&host) && h.auth == AuthKind::Password {
            secrets::delete(&h.id)?;
        }
    }
    store.forget_key(&host.address, host.port)
}

#[tauri::command]
fn has_saved_secret(id: String) -> Result<bool> {
    Ok(secrets::get(&id)?.is_some())
}

#[tauri::command]
fn forget_secret(id: String) -> Result<()> {
    secrets::delete(&id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn connect(
    store: State<'_, Store>,
    sessions: State<'_, Sessions>,
    keys: State<'_, Keys>,
    id: String,
    secret: Option<String>,
    remember: bool,
    screen: Option<String>,
    size: (u32, u32),
    on_data: Channel<InvokeResponseBody>,
    on_closed: Channel<Closed>,
) -> Result<Connected> {
    let command = screen.as_deref().map(screen::attach_command).transpose()?;
    let host = store.host(&id)?;
    let known = store.known_key(&host.address, host.port)?;
    let peer = store.peer_key(&host.address, host.port)?;
    // 저장소를 못 읽으면 저장된 비밀번호가 없는 것으로 보고 직접 입력받는다.
    let secret = secret.map(Zeroizing::new).or_else(|| secrets::get(&id).ok().flatten());
    let credential = ssh::Credential::prepare(&host, secret.as_ref().map(|s| s.as_str()), &keys)?;
    let handle = ssh::connect(&host, known.as_deref(), peer.as_deref(), credential).await?;
    let session_id = sessions.open(handle, host, command, size, on_data, on_closed).await?;
    let warning = match secret {
        Some(secret) if remember => secrets::set(&id, &secret).err().map(|e| e.message),
        _ => None,
    };
    Ok(Connected { session_id, warning })
}

#[tauri::command]
fn write(sessions: State<Sessions>, session_id: String, data: String) {
    sessions.write(&session_id, data);
}

#[tauri::command]
fn resize(sessions: State<Sessions>, session_id: String, cols: u32, rows: u32) {
    sessions.resize(&session_id, cols, rows);
}

#[tauri::command]
fn seen(sessions: State<Sessions>, session_id: String, bytes: usize) {
    sessions.seen(&session_id, bytes);
}

#[tauri::command]
fn disconnect(sessions: State<Sessions>, session_id: String) {
    sessions.close(&session_id);
}

#[tauri::command]
fn list_keys(keys: State<Keys>) -> Result<Vec<KeyInfo>> {
    keys.list()
}

#[tauri::command]
fn generate_key(keys: State<Keys>, name: String) -> Result<KeyInfo> {
    keys.generate(&name)
}

/// 개인 키가 화면(웹뷰)을 거치지 않도록 클립보드를 여기서 직접 읽고, 저장한 뒤 비운다.
#[tauri::command]
fn import_key_from_clipboard(keys: State<Keys>, name: String) -> Result<KeyInfo> {
    let empty = |_| AppError::new("invalid", "클립보드에 글자가 없습니다. 개인 키를 먼저 복사해 주세요.");
    let mut clipboard = arboard::Clipboard::new()
        .map_err(|e| AppError::new("clipboard", format!("클립보드를 열지 못했습니다. ({e})")))?;
    let text = Zeroizing::new(clipboard.get_text().map_err(empty)?);
    let info = keys.import(&name, &text)?;
    clipboard.clear().map_err(|e| {
        AppError::new("clipboard", format!("키는 저장했지만 클립보드를 비우지 못했습니다. 다른 글자를 복사해 덮어써 주세요. ({e})"))
    })?;
    Ok(info)
}

/// 터미널의 오른쪽 클릭 메뉴에서 붙여넣을 글. 글자가 아닌 것이 복사되어 있으면 빈 글이다.
/// Linux에서는 이 앱의 화면이 클립보드 내용을 내줄 수 있어, 화면을 멈추지 않도록 다른 스레드에서 읽는다.
#[tauri::command(async)]
fn read_clipboard_text() -> Result<String> {
    match arboard::Clipboard::new().and_then(|mut c| c.get_text()) {
        Ok(text) => Ok(text),
        Err(arboard::Error::ContentNotAvailable) => Ok(String::new()),
        Err(e) => Err(AppError::new("clipboard", format!("클립보드를 읽지 못했습니다. ({e})"))),
    }
}

#[tauri::command]
fn delete_key(keys: State<Keys>, store: State<Store>, id: String) -> Result<()> {
    let users: Vec<_> = store.hosts()?.into_iter().filter(|h| h.key_id == id).map(|h| h.name).collect();
    if !users.is_empty() {
        return Err(AppError::new("in_use", format!("이 키를 쓰는 서버가 있습니다: {}", users.join(", "))));
    }
    keys.delete(&id)
}

#[tauri::command]
fn install_key_command(keys: State<Keys>, id: String) -> Result<String> {
    Ok(keys::install_command(&keys.public_key(&id)?))
}

#[tauri::command]
async fn install_key(
    keys: State<'_, Keys>,
    sessions: State<'_, Sessions>,
    session_id: String,
    id: String,
) -> Result<()> {
    let output = sessions.lease(&session_id)?.exec(&keys::install_command(&keys.public_key(&id)?)).await?;
    if output.status == Some(0) {
        Ok(())
    } else {
        Err(output.failure())
    }
}

#[tauri::command]
async fn list_files(sessions: State<'_, Sessions>, session_id: String, path: Option<String>) -> Result<Listing> {
    files::list(&*sessions.sftp(&session_id).await?, path.as_deref()).await
}

#[tauri::command]
async fn make_dir(
    sessions: State<'_, Sessions>,
    session_id: String,
    dir: String,
    name: String,
    admin: bool,
) -> Result<()> {
    if admin {
        let path = admin_files::target(&dir, &name)?;
        return admin_files::make_dir(&sessions.lease(&session_id)?, &path).await;
    }
    files::make_dir(&*sessions.sftp(&session_id).await?, &dir, &name).await
}

#[tauri::command]
async fn create_file(
    sessions: State<'_, Sessions>,
    session_id: String,
    dir: String,
    name: String,
    admin: bool,
) -> Result<()> {
    if admin {
        let path = admin_files::target(&dir, &name)?;
        return admin_files::create_file(&sessions.lease(&session_id)?, &path).await;
    }
    files::create_file(&*sessions.sftp(&session_id).await?, &dir, &name).await
}

/// admin이면 sudo로 읽는다. 비밀번호를 아직 확인하지 않았으면 locked 오류를 돌려준다.
#[tauri::command]
async fn open_document(
    sessions: State<'_, Sessions>,
    session_id: String,
    path: String,
    admin: bool,
) -> Result<Document> {
    let server = sessions.lease(&session_id)?;
    let sftp = sessions.sftp(&session_id).await?;
    let path = document::resolve(&sftp, &path).await?;
    let shown = String::from_utf8_lossy(path.as_bytes()).into_owned();
    let bytes = if admin {
        admin::read(&server, &shown).await?
    } else {
        document::read(&sftp, &path, document::MAX_TEXT).await?.ok_or_else(document::too_big)?
    };
    Document::decode(shown, &bytes)
}

#[derive(Serialize)]
struct Saved {
    version: String,
    /// 관리자 권한으로 저장했을 때 원본을 백업한 위치
    backup: Option<String>,
}

/// version은 열었을 때의 값이다. 없으면 그사이 바뀌었어도 덮어쓴다.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn save_document(
    sessions: State<'_, Sessions>,
    session_id: String,
    path: String,
    text: String,
    encoding: Encoding,
    line_end: LineEnd,
    version: Option<String>,
    admin: bool,
    skip_check: bool,
) -> Result<Saved> {
    let server = sessions.lease(&session_id)?;
    let bytes = document::encode(&text, encoding, line_end)?;
    if bytes.len() as u64 > document::MAX_TEXT {
        return Err(document::too_big());
    }
    let backup = if admin {
        Some(admin::write(&server, &path, &bytes, version.as_deref(), skip_check).await?)
    } else {
        let sftp = sessions.sftp(&session_id).await?;
        let path = path.as_str().into();
        if let Some(version) = version {
            let now = document::read(&sftp, &path, document::MAX_TEXT).await?;
            if now.is_none_or(|bytes| document::version(&bytes) != version) {
                return Err(document::changed());
            }
        }
        document::replace(&sftp, &path, &bytes).await?;
        None
    };
    Ok(Saved { version: document::version(&bytes), backup })
}

#[tauri::command]
fn admin_unlocked(sessions: State<Sessions>, session_id: String) -> Result<bool> {
    Ok(sessions.lease(&session_id)?.admin().is_some())
}

#[tauri::command]
async fn unlock_admin(sessions: State<'_, Sessions>, session_id: String, password: String) -> Result<()> {
    admin::unlock(&sessions.lease(&session_id)?, Zeroizing::new(password)).await
}

#[tauri::command]
fn opens_outside(name: String) -> bool {
    external::supports(&name)
}

fn external_dir(app: &AppHandle) -> Result<PathBuf> {
    let dir = app.path().app_local_data_dir().map_err(|e| AppError::storage("임시 폴더를 찾지 못했습니다.", e))?;
    Ok(dir.join("open"))
}

#[tauri::command]
async fn open_external(
    app: AppHandle,
    sessions: State<'_, Sessions>,
    externals: State<'_, Externals>,
    session_id: String,
    path: String,
    on_change: Channel<()>,
) -> Result<String> {
    let _lease = sessions.lease(&session_id)?;
    externals.open(&*sessions.sftp(&session_id).await?, &path, &external_dir(&app)?, on_change).await
}

#[tauri::command]
async fn sync_external(
    sessions: State<'_, Sessions>,
    externals: State<'_, Externals>,
    session_id: String,
    id: String,
    overwrite: bool,
) -> Result<bool> {
    let _lease = sessions.lease(&session_id)?;
    externals.sync(&*sessions.sftp(&session_id).await?, &id, overwrite).await
}

#[tauri::command]
fn show_external(externals: State<Externals>, id: String) -> Result<()> {
    externals.show(&id)
}

#[tauri::command]
fn close_external(externals: State<Externals>, id: String) {
    externals.close(&id);
}

#[tauri::command]
async fn rename_file(
    sessions: State<'_, Sessions>,
    session_id: String,
    dir: String,
    from: String,
    to: String,
) -> Result<()> {
    files::rename(&*sessions.sftp(&session_id).await?, &dir, &from, &to).await
}

#[tauri::command]
async fn delete_files(
    sessions: State<'_, Sessions>,
    session_id: String,
    dir: String,
    names: Vec<String>,
) -> Result<Outcome> {
    files::delete(&*sessions.sftp(&session_id).await?, &dir, &names).await
}

#[tauri::command]
async fn list_screens(sessions: State<'_, Sessions>, session_id: String) -> Result<screen::Screens> {
    screen::list(&sessions.lease(&session_id)?).await
}

#[tauri::command]
async fn create_screen(sessions: State<'_, Sessions>, session_id: String, name: String) -> Result<screen::Screen> {
    screen::create(&sessions.lease(&session_id)?, &name).await
}

#[tauri::command]
fn quit_screen_command(id: String) -> Result<String> {
    screen::quit_command(&id)
}

#[tauri::command]
async fn quit_screen(sessions: State<'_, Sessions>, session_id: String, id: String) -> Result<()> {
    screen::quit(&sessions.lease(&session_id)?, &id).await
}

#[tauri::command]
async fn read_status(sessions: State<'_, Sessions>, session_id: String) -> Result<monitor::Sample> {
    monitor::sample(&sessions.lease(&session_id)?).await
}

#[tauri::command]
async fn kill_process(
    sessions: State<'_, Sessions>,
    session_id: String,
    pid: u32,
    start: u64,
    signal: monitor::Signal,
) -> Result<bool> {
    monitor::kill(&sessions.lease(&session_id)?, pid, start, signal).await
}

#[tauri::command]
async fn list_packages(sessions: State<'_, Sessions>, session_id: String) -> Result<packages::Packages> {
    packages::list(&sessions.lease(&session_id)?).await
}

/// 찾은 앱과, 너무 많아 일부만 돌려줬는지
#[tauri::command]
async fn search_packages(
    sessions: State<'_, Sessions>,
    session_id: String,
    query: String,
) -> Result<(Vec<packages::Found>, bool)> {
    packages::search(&sessions.lease(&session_id)?, &query).await
}

#[tauri::command]
async fn plan_packages(
    sessions: State<'_, Sessions>,
    session_id: String,
    action: packages::Action,
    names: Vec<String>,
) -> Result<packages::Plan> {
    packages::plan(&sessions.lease(&session_id)?, action, &names).await
}

#[tauri::command]
async fn start_packages(
    sessions: State<'_, Sessions>,
    session_id: String,
    action: packages::Action,
    names: Vec<String>,
    hash: String,
) -> Result<()> {
    packages::start(&sessions.lease(&session_id)?, action, &names, &hash).await
}

#[tauri::command]
async fn package_job(sessions: State<'_, Sessions>, session_id: String) -> Result<Option<packages::Job>> {
    packages::job(&sessions.lease(&session_id)?).await
}

/// 이미 열린 탭의 연결로 screen 세션을 연다.
#[tauri::command]
async fn attach_screen(
    sessions: State<'_, Sessions>,
    session_id: String,
    screen: String,
    size: (u32, u32),
    on_data: Channel<InvokeResponseBody>,
    on_closed: Channel<Closed>,
) -> Result<Connected> {
    let command = screen::attach_command(&screen)?;
    let session_id = sessions.open_beside(&session_id, command, size, on_data, on_closed).await?;
    Ok(Connected { session_id, warning: None })
}

/// 진행 중인 전송의 취소 신호
#[derive(Default)]
struct Transfers(Mutex<HashMap<String, Arc<AtomicBool>>>);

impl Transfers {
    fn start(&self, id: &str) -> Arc<AtomicBool> {
        let cancel = Arc::new(AtomicBool::new(false));
        self.0.lock().unwrap().insert(id.to_owned(), cancel.clone());
        cancel
    }

    fn finish(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }
}

pub(crate) fn download_dir(app: &AppHandle) -> Result<PathBuf> {
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| AppError::storage("내 PC의 다운로드 폴더를 찾지 못했습니다.", e))?;
    std::fs::create_dir_all(&dir).map_err(|e| AppError::storage("다운로드 폴더를 만들지 못했습니다.", e))?;
    Ok(dir)
}

#[tauri::command]
async fn transfer_conflicts(
    app: AppHandle,
    sessions: State<'_, Sessions>,
    session_id: String,
    direction: Direction,
    dir: String,
    names: Vec<String>,
) -> Result<Vec<String>> {
    let sftp = sessions.sftp(&session_id).await?;
    files::conflicts(&sftp, direction, &names, &dir, &download_dir(&app)?).await
}

/// items는 올릴 때는 내 PC의 전체 경로, 받을 때는 dir 안의 이름이다.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn transfer(
    app: AppHandle,
    sessions: State<'_, Sessions>,
    transfers: State<'_, Transfers>,
    session_id: String,
    transfer_id: String,
    direction: Direction,
    dir: String,
    items: Vec<String>,
    overwrite: bool,
    admin: Option<Vec<String>>,
    on_progress: Channel<Progress>,
) -> Result<Outcome> {
    let cancel = transfers.start(&transfer_id);
    let report = move |p| drop(on_progress.send(p));
    let result = async {
        let sftp = sessions.sftp(&session_id).await?;
        let control = Control::new(&cancel, &report);
        match direction {
            Direction::Upload => {
                let server = sessions.lease(&session_id)?;
                let locals = items.into_iter().map(PathBuf::from).collect();
                files::upload(&server, &sftp, locals, &dir, UploadOptions { overwrite, admin }, control).await
            }
            Direction::Download => {
                files::download(&sftp, &dir, &items, &download_dir(&app)?, overwrite, control).await
            }
        }
    }
    .await;
    transfers.finish(&transfer_id);
    result
}

/// 서버 안에서 복사하거나 옮긴다.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn paste_files(
    sessions: State<'_, Sessions>,
    transfers: State<'_, Transfers>,
    session_id: String,
    transfer_id: String,
    from: String,
    names: Vec<String>,
    to: String,
    moving: bool,
    policy: ops::Policy,
    on_progress: Channel<Progress>,
) -> Result<Outcome> {
    let server = sessions.lease(&session_id)?;
    let sftp = sessions.sftp(&session_id).await?;
    let cancel = transfers.start(&transfer_id);
    let job = ops::Paste { from: &from, names: &names, to: &to, moving, policy };
    let result = ops::paste(&server, &sftp, job, &cancel, |p| drop(on_progress.send(p))).await;
    transfers.finish(&transfer_id);
    result
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn pack_files(
    sessions: State<'_, Sessions>,
    transfers: State<'_, Transfers>,
    session_id: String,
    transfer_id: String,
    dir: String,
    names: Vec<String>,
    target: String,
    format: archive::Format,
) -> Result<()> {
    let server = sessions.lease(&session_id)?;
    let cancel = transfers.start(&transfer_id);
    let result = archive::pack(&server, &dir, &names, &target, format, &cancel).await;
    transfers.finish(&transfer_id);
    result
}

#[tauri::command]
async fn unpack_file(
    sessions: State<'_, Sessions>,
    transfers: State<'_, Transfers>,
    session_id: String,
    transfer_id: String,
    dir: String,
    name: String,
) -> Result<String> {
    let server = sessions.lease(&session_id)?;
    let sftp = sessions.sftp(&session_id).await?;
    let cancel = transfers.start(&transfer_id);
    let result = archive::unpack(&server, &sftp, &dir, &name, &cancel).await;
    transfers.finish(&transfer_id);
    result
}

#[tauri::command]
async fn preview_file(
    sessions: State<'_, Sessions>,
    session_id: String,
    path: String,
    big: bool,
) -> Result<preview::Preview> {
    preview::read(&*sessions.sftp(&session_id).await?, &path, big).await
}

#[tauri::command]
async fn search_files(
    sessions: State<'_, Sessions>,
    session_id: String,
    dir: String,
    query: String,
) -> Result<ops::Found> {
    ops::search(&sessions.lease(&session_id)?, &dir, &query).await
}

#[tauri::command]
async fn file_properties(sessions: State<'_, Sessions>, session_id: String, path: String) -> Result<ops::Properties> {
    ops::properties(&sessions.lease(&session_id)?, &path).await
}

#[tauri::command]
async fn folder_size(sessions: State<'_, Sessions>, session_id: String, path: String) -> Result<Option<u64>> {
    ops::folder_size(&sessions.lease(&session_id)?, &path).await
}

#[tauri::command]
async fn set_file_mode(sessions: State<'_, Sessions>, session_id: String, path: String, mode: u32) -> Result<()> {
    ops::set_mode(&*sessions.sftp(&session_id).await?, &path, mode).await
}

#[tauri::command]
async fn trash_files(
    sessions: State<'_, Sessions>,
    session_id: String,
    dir: String,
    names: Vec<String>,
    now: String,
) -> Result<Outcome> {
    trash::put(&*sessions.sftp(&session_id).await?, &dir, &names, &now).await
}

#[tauri::command]
async fn list_trash(sessions: State<'_, Sessions>, session_id: String) -> Result<Vec<trash::Trashed>> {
    trash::list(&*sessions.sftp(&session_id).await?).await
}

#[tauri::command]
async fn restore_trash(sessions: State<'_, Sessions>, session_id: String, ids: Vec<String>) -> Result<Outcome> {
    trash::restore(&*sessions.sftp(&session_id).await?, &ids).await
}

#[tauri::command]
async fn erase_trash(sessions: State<'_, Sessions>, session_id: String, ids: Vec<String>) -> Result<Outcome> {
    trash::erase(&*sessions.sftp(&session_id).await?, &ids).await
}

#[tauri::command]
fn sync_status(sync: State<Sync>, store: State<Store>) -> Result<github::Status> {
    sync.status(&store)
}

#[tauri::command]
async fn sync_login_start(sync: State<'_, Sync>) -> Result<String> {
    sync.start_login().await
}

#[tauri::command]
fn sync_login_page() -> Result<()> {
    Sync::open_login_page()
}

/// 사용자가 GitHub 페이지에서 허용할 때까지 기다린다.
#[tauri::command]
async fn sync_login_finish(sync: State<'_, Sync>, store: State<'_, Store>) -> Result<()> {
    sync.finish_login(&store).await
}

#[tauri::command]
fn sync_login_cancel(sync: State<Sync>) {
    sync.cancel_login();
}

#[tauri::command]
async fn sync_prepare(sync: State<'_, Sync>) -> Result<github::Prepared> {
    sync.prepare().await
}

#[tauri::command]
async fn sync_create(sync: State<'_, Sync>, store: State<'_, Store>, passphrase: String, replace: bool) -> Result<()> {
    sync.create(&store, Zeroizing::new(passphrase), replace).await
}

#[tauri::command]
async fn sync_unlock(sync: State<'_, Sync>, passphrase: String) -> Result<()> {
    sync.unlock(Zeroizing::new(passphrase)).await
}

#[tauri::command]
async fn sync_run(
    sync: State<'_, Sync>,
    store: State<'_, Store>,
    choices: Option<github::Choices>,
) -> Result<github::Report> {
    sync.run(&store, choices).await
}

#[tauri::command]
async fn sync_logout(sync: State<'_, Sync>, store: State<'_, Store>) -> Result<()> {
    sync.logout(&store).await
}

#[tauri::command]
fn cancel_transfer(transfers: State<Transfers>, transfer_id: String) {
    if let Some(cancel) = transfers.0.lock().unwrap().get(&transfer_id) {
        cancel.store(true, Ordering::Relaxed);
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            app.manage(Store::new(dir.clone()));
            app.manage(Keys::new(dir));
            app.manage(Transfers::default());
            app.manage(Sync::new());
            app.manage(update::Pending::default());
            app.manage(Sessions::default());
            app.manage(Externals::default());
            app.manage(ai::Ai::new(app.handle().clone()));
            external::purge(&external_dir(app.handle()).map_err(|e| e.message)?);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_hosts,
            save_host,
            delete_host,
            list_favorites,
            set_favorite,
            trust_host_key,
            forget_host_key,
            has_saved_secret,
            forget_secret,
            connect,
            write,
            resize,
            seen,
            disconnect,
            list_keys,
            generate_key,
            read_clipboard_text,
            import_key_from_clipboard,
            delete_key,
            install_key_command,
            install_key,
            list_files,
            make_dir,
            create_file,
            rename_file,
            open_document,
            save_document,
            admin_unlocked,
            unlock_admin,
            opens_outside,
            open_external,
            sync_external,
            show_external,
            close_external,
            delete_files,
            list_screens,
            create_screen,
            quit_screen_command,
            quit_screen,
            attach_screen,
            read_status,
            kill_process,
            list_packages,
            search_packages,
            plan_packages,
            start_packages,
            package_job,
            transfer_conflicts,
            transfer,
            cancel_transfer,
            paste_files,
            pack_files,
            unpack_file,
            preview_file,
            search_files,
            file_properties,
            folder_size,
            set_file_mode,
            trash_files,
            list_trash,
            restore_trash,
            erase_trash,
            sync_status,
            sync_login_start,
            sync_login_page,
            sync_login_finish,
            sync_login_cancel,
            sync_prepare,
            sync_create,
            sync_unlock,
            sync_run,
            sync_logout,
            ai::ai_state,
            ai::ai_log,
            ai::ai_clear_log,
            ai::ai_enable,
            ai::ai_set_grant,
            ai::ai_answer,
            ai::ai_connection,
            ai::ai_stop,
            ai::ai_setup,
            ai::ai_make_extension,
            update::check_update,
            update::install_update,
        ])
        .build(tauri::generate_context!())
        .expect("VisualTerminal을 시작하지 못했습니다")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<Externals>().close_synced();
            }
        });
}

// Linux 시험 환경에는 화면이 없을 수 있어, 실제로 쓰는 Windows에서만 확인한다.
#[cfg(all(test, windows))]
mod tests {
    #[test]
    fn reads_windows_clipboard() {
        let mut clipboard = arboard::Clipboard::new().unwrap();
        clipboard.set_text("echo 붙여넣기\r\nls").unwrap();
        assert_eq!(super::read_clipboard_text().unwrap(), "echo 붙여넣기\r\nls");
        clipboard.clear().unwrap();
        assert_eq!(super::read_clipboard_text().unwrap(), "");
    }
}
