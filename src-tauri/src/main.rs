// 배포판에서 검은 콘솔 창이 함께 뜨지 않게 한다.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod error;
mod secrets;
mod session;
mod ssh;
mod store;

use serde::Serialize;
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    Manager, State,
};

use error::Result;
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
    id: String,
    secret: Option<String>,
    remember: bool,
    size: (u32, u32),
    on_data: Channel<InvokeResponseBody>,
    on_closed: Channel<Closed>,
) -> Result<Connected> {
    let host = store.host(&id)?;
    let known = store.known_key(&host.address, host.port)?;
    // 저장소를 못 읽으면 저장된 비밀번호가 없는 것으로 보고 직접 입력받는다.
    let secret = secret.or_else(|| secrets::get(&id).ok().flatten());
    let credential = ssh::Credential::prepare(&host, secret.as_deref())?;
    let handle = ssh::connect(&host, known.as_deref(), credential).await?;
    let session_id = sessions.open(handle, size, on_data, on_closed).await?;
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

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.manage(Store::new(app.path().app_data_dir()?));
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
        ])
        .run(tauri::generate_context!())
        .expect("VisualTerminal을 시작하지 못했습니다");
}
