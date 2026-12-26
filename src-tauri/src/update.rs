//! 앱 안에서 하는 업데이트. 새 버전은 GitHub Releases에서 받는다.
//! 서명이 맞지 않거나, 서명된 버전과 안내된 버전이 다르면 설치하지 않는다.

use std::sync::Mutex;

use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

use crate::error::{AppError, Result};

/// 확인해 둔 새 버전. 사용자가 누르면 이것을 설치한다.
#[derive(Default)]
pub struct Pending(Mutex<Option<Update>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    current: String,
    /// 서명 확인용 공개 키가 없는 빌드(개발용)는 업데이트할 수 없다.
    supported: bool,
    available: Option<Available>,
}

#[derive(Serialize)]
struct Available {
    version: String,
    notes: String,
}

fn supported(app: &AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|c| c.get("pubkey")?.as_str())
        .is_some_and(|key| !key.is_empty())
}

fn explain(e: Error) -> AppError {
    match e {
        Error::ReleaseNotFound => AppError::new("update", "올라온 업데이트 정보를 찾지 못했습니다."),
        Error::Reqwest(e) => AppError::new("update", format!("업데이트 서버에 연결하지 못했습니다. ({e})")),
        e => AppError::new("update", format!("업데이트하지 못했습니다. 설치된 버전은 그대로입니다. ({e})")),
    }
}

#[tauri::command]
pub async fn check_update(app: AppHandle, pending: State<'_, Pending>) -> Result<UpdateStatus> {
    let current = app.package_info().version.to_string();
    if !supported(&app) {
        return Ok(UpdateStatus { current, supported: false, available: None });
    }
    let update = app.updater().map_err(explain)?.check().await.map_err(explain)?;
    let available = update
        .as_ref()
        .map(|u| Available { version: u.version.clone(), notes: u.body.clone().unwrap_or_default() });
    *pending.0.lock().unwrap() = update;
    Ok(UpdateStatus { current, supported: true, available })
}

/// 받은 비율(0~100)을 알려주며 설치한다. Windows에서는 설치 프로그램이 앱을 닫고 다시 연다.
#[tauri::command]
pub async fn install_update(app: AppHandle, on_progress: Channel<u64>) -> Result<()> {
    let update = app.state::<Pending>().0.lock().unwrap().clone();
    let update = update.ok_or_else(|| AppError::new("update", "먼저 업데이트를 확인해 주세요."))?;
    let mut received = 0;
    update
        .download_and_install(
            |chunk, total| {
                received += chunk as u64;
                if let Some(total) = total.filter(|t| *t > 0) {
                    let _ = on_progress.send((received * 100 / total).min(100));
                }
            },
            || {},
        )
        .await
        .map_err(explain)?;
    app.restart()
}
