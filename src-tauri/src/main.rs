// 배포판에서 검은 콘솔 창이 함께 뜨지 않게 한다.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod error;
mod files;
mod keys;
mod screen;
mod secrets;
mod session;
mod ssh;
mod store;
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
    AppHandle, Manager, State,
};
use zeroize::Zeroizing;

use error::{AppError, Result};
use files::{Control, Direction, Listing, Outcome, Progress};
use keys::{KeyInfo, Keys};
use session::{Closed, Sessions};
use store::{Host, Store};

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
fn trust_host_key(store: State<Store>, id: String, key: String) -> Result<()> {
    let host = store.host(&id)?;
    store.trust_key(&host.address, host.port, &key)
}

#[tauri::command]
fn forget_host_key(store: State<Store>, id: String) -> Result<()> {
    let host = store.host(&id)?;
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
    // 저장소를 못 읽으면 저장된 비밀번호가 없는 것으로 보고 직접 입력받는다.
    let secret = secret.or_else(|| secrets::get(&id).ok().flatten());
    let credential = ssh::Credential::prepare(&host, secret.as_deref(), &keys)?;
    let handle = ssh::connect(&host, known.as_deref(), credential).await?;
    let session_id = sessions.open(handle, command, size, on_data, on_closed).await?;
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
async fn make_dir(sessions: State<'_, Sessions>, session_id: String, dir: String, name: String) -> Result<()> {
    files::make_dir(&*sessions.sftp(&session_id).await?, &dir, &name).await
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

fn download_dir(app: &AppHandle) -> Result<PathBuf> {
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
    on_progress: Channel<Progress>,
) -> Result<Outcome> {
    let cancel = Arc::new(AtomicBool::new(false));
    transfers.0.lock().unwrap().insert(transfer_id.clone(), cancel.clone());
    let report = move |p| drop(on_progress.send(p));
    let result = async {
        let sftp = sessions.sftp(&session_id).await?;
        let control = Control::new(&cancel, &report);
        match direction {
            Direction::Upload => {
                files::upload(&sftp, items.into_iter().map(PathBuf::from).collect(), &dir, overwrite, control).await
            }
            Direction::Download => {
                files::download(&sftp, &dir, &items, &download_dir(&app)?, overwrite, control).await
            }
        }
    }
    .await;
    transfers.0.lock().unwrap().remove(&transfer_id);
    result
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
            app.manage(update::Pending::default());
            app.manage(Sessions::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_hosts,
            save_host,
            delete_host,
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
            import_key_from_clipboard,
            delete_key,
            install_key_command,
            install_key,
            list_files,
            make_dir,
            rename_file,
            delete_files,
            list_screens,
            create_screen,
            quit_screen_command,
            quit_screen,
            attach_screen,
            transfer_conflicts,
            transfer,
            cancel_transfer,
            update::check_update,
            update::install_update,
        ])
        .run(tauri::generate_context!())
        .expect("VisualTerminal을 시작하지 못했습니다");
}
