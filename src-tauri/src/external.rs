//! 서버의 문서를 내 PC의 프로그램(Word, 한글 등)으로 열고, 저장하면 서버에 다시 올린다.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};

use russh_sftp::{client::SftpSession, protocol::SftpString};
use tauri::ipc::Channel;

use crate::{
    document::{self, changed, version},
    error::{AppError, Result},
    files::{explain, local_error, local_name, mark_untrusted},
};

const MAX_SIZE: u64 = 200 << 20;
const KEEP_LEFTOVERS: Duration = Duration::from_secs(7 * 24 * 3600);

/// 서버가 준 파일을 더블클릭만으로 실행하지 않도록, 문서와 사진·영상만 연다.
const DOCUMENTS: &[&str] = &[
    "doc", "docx", "rtf", "odt", "hwp", "hwpx", "xls", "xlsx", "ods", "ppt", "pptx", "odp", "pdf", "png", "jpg",
    "jpeg", "gif", "bmp", "webp", "tif", "tiff", "heic", "mp3", "wav", "flac", "m4a", "mp4", "mkv", "mov", "avi",
    "webm",
];

pub fn supports(name: &str) -> bool {
    let extension = Path::new(name).extension().and_then(|e| e.to_str()).unwrap_or("");
    DOCUMENTS.contains(&extension.to_ascii_lowercase().as_str())
}

type Stamp = (SystemTime, u64);

fn stamp(path: &Path) -> Option<Stamp> {
    let meta = path.metadata().ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

/// 마지막으로 서버와 맞춘 상태
struct Synced {
    remote: (Option<u32>, u64),
    content: String,
}

struct External {
    local: PathBuf,
    remote: SftpString,
    synced: tokio::sync::Mutex<Synced>,
}

impl External {
    fn is_synced(&self) -> bool {
        let Ok(synced) = self.synced.try_lock() else { return false };
        std::fs::read(&self.local).is_ok_and(|bytes| version(&bytes) == synced.content)
    }
}

#[derive(Default)]
pub struct Externals(Mutex<HashMap<String, Arc<External>>>);

async fn remote_stamp(sftp: &SftpSession, path: &SftpString) -> Result<(Option<u32>, u64)> {
    let meta = sftp.metadata(path).await.map_err(explain)?;
    Ok((meta.mtime, meta.len()))
}

fn launch(path: &Path) -> Result<()> {
    open::that_detached(path).map_err(|e| {
        AppError::new("launch", format!("PC에서 이 파일을 열 프로그램을 찾지 못했습니다. ({e})"))
    })
}

impl Externals {
    fn get(&self, id: &str) -> Result<Arc<External>> {
        self.0.lock().unwrap().get(id).cloned().ok_or_else(|| AppError::new("missing", "이미 편집을 끝낸 파일입니다."))
    }

    /// base 아래에 받아서 열고, PC에서 저장할 때마다 on_change로 알린다.
    pub async fn open(&self, sftp: &SftpSession, path: &str, base: &Path, on_change: Channel<()>) -> Result<String> {
        let remote = document::resolve(sftp, path).await?;
        // 링크 이름은 문서인데 실제로는 다른 종류일 수 있어, 실제 이름으로 판단한다.
        let slash = remote.as_bytes().iter().rposition(|b| *b == b'/').map_or(0, |i| i + 1);
        let name = local_name(&remote.as_bytes()[slash..]);
        if !supports(&name) {
            return Err(AppError::new("invalid", "문서가 아닌 파일은 PC 프로그램으로 바로 열지 않습니다."));
        }
        let before = remote_stamp(sftp, &remote).await?;
        let bytes = document::read(sftp, &remote, MAX_SIZE)
            .await?
            .ok_or_else(|| AppError::new("too_big", "200 MB보다 큰 파일은 다운로드해서 여세요."))?;
        let id = uuid::Uuid::new_v4().to_string();
        let dir = base.join(&id);
        let local = dir.join(name);
        std::fs::create_dir_all(&dir).map_err(local_error)?;
        let prepared = std::fs::write(&local, &bytes)
            .and_then(|()| mark_untrusted(&local))
            .map_err(local_error)
            .and_then(|()| launch(&local));
        if let Err(e) = prepared {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(e);
        }
        let synced = tokio::sync::Mutex::new(Synced { remote: before, content: version(&bytes) });
        let external = Arc::new(External { local, remote, synced });
        let watched = Arc::downgrade(&external);
        self.0.lock().unwrap().insert(id.clone(), external);

        tauri::async_runtime::spawn(async move {
            let mut last = watched.upgrade().and_then(|e| stamp(&e.local));
            let mut announced = last;
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Some(external) = watched.upgrade() else { return };
                let now = stamp(&external.local);
                // 프로그램이 다 쓸 때까지 기다린다. 저장하는 동안에는 파일이 잠깐 없을 수도 있다.
                if now.is_some() && now == last && now != announced {
                    announced = now;
                    if on_change.send(()).is_err() {
                        return;
                    }
                }
                last = now;
            }
        });
        Ok(id)
    }

    pub fn show(&self, id: &str) -> Result<()> {
        launch(&self.get(id)?.local)
    }

    /// 내용이 바뀌었으면 서버에 올리고 true를 돌려준다.
    pub async fn sync(&self, sftp: &SftpSession, id: &str, overwrite: bool) -> Result<bool> {
        let external = self.get(id)?;
        let mut synced = external.synced.lock().await;
        let bytes = tokio::fs::read(&external.local).await.map_err(local_error)?;
        let content = version(&bytes);
        if content == synced.content {
            return Ok(false);
        }
        if !overwrite && remote_stamp(sftp, &external.remote).await? != synced.remote {
            return Err(changed());
        }
        document::replace(sftp, &external.remote, &bytes).await?;
        *synced = Synced { remote: remote_stamp(sftp, &external.remote).await?, content };
        Ok(true)
    }

    /// 앱을 닫을 때, 서버에 있는 것과 내용이 같은 사본을 지운다. 올리지 못한 내용은 purge가 지울 때까지 남긴다.
    pub fn close_synced(&self) {
        let ids: Vec<_> = self.0.lock().unwrap().iter().filter(|(_, e)| e.is_synced()).map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.close(&id);
        }
    }

    pub fn close(&self, id: &str) {
        if let Some(external) = self.0.lock().unwrap().remove(id) {
            // 프로그램이 아직 열고 있으면 지워지지 않는다. 남은 것은 나중에 purge가 지운다.
            if let Some(dir) = external.local.parent() {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }
}

/// 앱이 갑자기 꺼져 남은 파일. 올리지 못한 내용이 있을 수 있어 일주일 동안은 둔다.
pub fn purge(base: &Path) {
    for entry in std::fs::read_dir(base).into_iter().flatten().flatten() {
        let age = entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
        if age.is_some_and(|a| a > KEEP_LEFTOVERS) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_the_app_keeps_only_unsent_copies() {
        let dir = tempfile::tempdir().unwrap();
        let externals = Externals::default();
        for (id, sent) in [("sent", "v1"), ("unsent", "v0")] {
            let local = dir.path().join(id).join("a.docx");
            std::fs::create_dir(local.parent().unwrap()).unwrap();
            std::fs::write(&local, "v1").unwrap();
            let synced = tokio::sync::Mutex::new(Synced { remote: (None, 2), content: version(sent.as_bytes()) });
            let external = Arc::new(External { local, remote: "/a.docx".into(), synced });
            externals.0.lock().unwrap().insert(id.into(), external);
        }
        externals.close_synced();
        assert!(!dir.path().join("sent").exists());
        assert!(dir.path().join("unsent/a.docx").exists());
    }

    #[test]
    fn only_documents_open_outside() {
        assert!(supports("보고서.DOCX") && supports("a.hwp"));
        for bad in ["a.exe", "a.docx.lnk", "a.js", "docx", "a.docm", "a.html", "a.svg", "a"] {
            assert!(!supports(bad), "{bad}");
        }
    }
}
