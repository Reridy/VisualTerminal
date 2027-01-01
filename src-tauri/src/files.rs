//! SFTP로 서버의 파일을 다룬다. 화면(Tauri)은 모르는 모듈이다.
//!
//! 새 파일은 임시 이름으로 다 쓴 뒤 제자리로 옮긴다. 도중에 취소하거나 끊겨도
//! 원래 있던 파일은 그대로 남는다.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

use futures_util::future::join_all;
use russh_sftp::{
    client::{error::Error as SftpError, fs::Metadata, SftpSession},
    protocol::{FileAttributes, OpenFlags, SftpString, StatusCode},
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::{
    admin_files,
    error::{AppError, Result},
    ops,
    session::Lease,
};

const CHUNK: usize = 128 * 1024;
const PROGRESS_EVERY: Duration = Duration::from_millis(100);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub is_dir: bool,
    pub is_link: bool,
    pub size: u64,
    pub modified: Option<u32>,
    /// 이름이 UTF-8이 아니면 화면과 주고받을 수 없어 보여주기만 한다.
    pub usable: bool,
}

#[derive(Debug, Serialize)]
pub struct Listing {
    pub path: String,
    pub entries: Vec<Entry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    pub done: u64,
    pub total: u64,
    pub name: String,
}

#[derive(Debug, Default, Serialize)]
pub struct Outcome {
    pub files: usize,
    pub failed: Vec<Failure>,
    pub cancelled: bool,
}

#[derive(Debug, Serialize)]
pub struct Failure {
    pub name: String,
    /// 화면이 관리자 권한으로 다시 할지 물을 때 본다.
    pub code: &'static str,
    pub message: String,
}

impl Failure {
    pub fn new(name: impl Into<String>, e: AppError) -> Self {
        Self { name: name.into(), code: e.code, message: e.message }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Upload,
    Download,
}

pub fn status(e: &SftpError) -> Option<StatusCode> {
    match e {
        SftpError::Status(s) => Some(s.status_code),
        _ => None,
    }
}

/// 요청하는 도중에 연결이 끊기면 라이브러리가 종류 구분 없이 이런 글자로만 알려준다.
fn is_lost(e: &SftpError) -> bool {
    match e {
        SftpError::Status(s) => matches!(s.status_code, StatusCode::ConnectionLost | StatusCode::NoConnection),
        SftpError::IO(_) => true,
        SftpError::UnexpectedBehavior(m) => {
            ["sender dropped", "session closed", "SendError", "RecvError"].iter().any(|s| m.contains(s))
        }
        _ => false,
    }
}

/// 파일 내용을 주고받는 중의 오류. what은 "서버에 쓰지 못했습니다."처럼 그 밖의 경우에 보여줄 말이다.
pub fn stream_error(what: &str, e: std::io::Error) -> AppError {
    match e.get_ref().and_then(|e| e.downcast_ref::<SftpError>()) {
        Some(inner) if is_lost(inner) => AppError::new("lost", "서버와의 연결이 끊어졌습니다."),
        _ => failed(format!("{what} ({e})")),
    }
}

pub fn explain(e: SftpError) -> AppError {
    let (code, message) = match status(&e) {
        Some(StatusCode::NoSuchFile) => ("missing", "파일이나 폴더가 없습니다. 목록을 새로 고쳐 주세요.".into()),
        Some(StatusCode::PermissionDenied) => {
            ("denied", "권한이 없습니다. 접속한 사용자가 이 위치를 읽거나 바꿀 수 없습니다.".into())
        }
        _ if is_lost(&e) => ("lost", "서버와의 연결이 끊어졌습니다.".into()),
        _ => match e {
            SftpError::Timeout => ("timeout", "서버가 응답하지 않습니다.".into()),
            e => ("failed", format!("서버가 요청을 처리하지 못했습니다. ({e})")),
        },
    };
    AppError::new(code, message)
}

pub fn failed(message: impl Into<String>) -> AppError {
    AppError::new("failed", message)
}

pub fn local_error(e: std::io::Error) -> AppError {
    use std::io::ErrorKind::*;
    match e.kind() {
        StorageFull => AppError::new("full", "내 PC의 디스크가 가득 찼습니다."),
        PermissionDenied => AppError::new("local", "내 PC에서 이 파일을 읽거나 쓸 권한이 없습니다."),
        NotFound => AppError::new("missing", "내 PC에서 파일을 찾을 수 없습니다."),
        _ => failed(format!("내 PC에서 파일을 처리하지 못했습니다. ({e})")),
    }
}

pub fn join(dir: &SftpString, name: &[u8]) -> SftpString {
    let mut path = dir.as_bytes().to_vec();
    if !path.ends_with(b"/") {
        path.push(b'/');
    }
    path.extend_from_slice(name);
    path.into()
}

pub fn parent(path: &SftpString) -> SftpString {
    let slash = path.as_bytes().iter().rposition(|b| *b == b'/').unwrap_or(0);
    path.as_bytes()[..=slash].to_vec().into()
}

/// SFTP는 디스크가 가득 찬 것을 그냥 '실패'로만 알려준다. 남은 공간으로 판단한다.
pub async fn write_error(sftp: &SftpSession, path: &SftpString, e: std::io::Error) -> AppError {
    match sftp.fs_info(&parent(path)).await {
        Ok(Some(fs)) if fs.blocks > 0 && fs.blocks_avail.saturating_mul(fs.fragment_size) < CHUNK as u64 => {
            AppError::new("full", "서버의 디스크가 가득 찼습니다.")
        }
        _ => stream_error("서버에 쓰지 못했습니다.", e),
    }
}

/// 화면이 준 이름은 한 단계 이름이어야 한다.
pub fn check_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\0']) {
        return Err(AppError::new("invalid", "이름에는 / 를 쓸 수 없고, 비워 둘 수 없습니다."));
    }
    Ok(name)
}

pub async fn lstat(sftp: &SftpSession, path: &SftpString) -> Result<Option<Metadata>> {
    match sftp.symlink_metadata(path).await {
        Ok(m) => Ok(Some(m)),
        Err(e) if status(&e) == Some(StatusCode::NoSuchFile) => Ok(None),
        Err(e) => Err(explain(e)),
    }
}

/// path가 없으면 홈 폴더를 연다.
pub async fn list(sftp: &SftpSession, path: Option<&str>) -> Result<Listing> {
    let path = sftp.canonicalize(path.unwrap_or(".")).await.map_err(explain)?;
    let found: Vec<_> = sftp.read_dir(&path).await.map_err(explain)?.collect();
    let mut entries = Vec::with_capacity(found.len());
    for group in found.chunks(32) {
        // 링크는 가리키는 대상이 폴더인지 알아야 열 수 있다.
        entries.extend(
            join_all(group.iter().map(|entry| async {
                let own = entry.metadata();
                let is_link = own.is_symlink();
                let target = if is_link { sftp.metadata(entry.path()).await.ok() } else { None };
                let shown = target.unwrap_or(own);
                let name = entry.file_name();
                Entry {
                    usable: std::str::from_utf8(name.as_bytes()).is_ok(),
                    name: String::from_utf8_lossy(name.as_bytes()).into_owned(),
                    is_dir: shown.is_dir(),
                    is_link,
                    size: shown.len(),
                    modified: shown.mtime,
                }
            }))
            .await,
        );
    }
    Ok(Listing { path: String::from_utf8_lossy(path.as_bytes()).into_owned(), entries })
}

pub async fn make_dir(sftp: &SftpSession, dir: &str, name: &str) -> Result<()> {
    let path = join(&dir.into(), check_name(name)?.as_bytes());
    if lstat(sftp, &path).await?.is_some() {
        return Err(AppError::new("exists", "같은 이름의 파일이나 폴더가 이미 있습니다."));
    }
    sftp.create_dir(path).await.map_err(explain)
}

pub async fn create_file(sftp: &SftpSession, dir: &str, name: &str) -> Result<()> {
    let path = join(&dir.into(), check_name(name)?.as_bytes());
    if lstat(sftp, &path).await?.is_some() {
        return Err(AppError::new("exists", "같은 이름의 파일이나 폴더가 이미 있습니다."));
    }
    let flags = OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE;
    let mut file = sftp.open_with_flags(path, flags).await.map_err(explain)?;
    file.shutdown().await.map_err(|e| stream_error("서버에 쓰지 못했습니다.", e))
}

pub async fn rename(sftp: &SftpSession, dir: &str, from: &str, to: &str) -> Result<()> {
    let dir = dir.into();
    let to = join(&dir, check_name(to)?.as_bytes());
    if lstat(sftp, &to).await?.is_some() {
        return Err(AppError::new("exists", "같은 이름의 파일이나 폴더가 이미 있습니다."));
    }
    sftp.rename(join(&dir, check_name(from)?.as_bytes()), to).await.map_err(explain)
}

/// 폴더는 안의 내용까지 지운다. 링크는 링크만 지우고 가리키는 대상은 건드리지 않는다.
pub async fn delete(sftp: &SftpSession, dir: &str, names: &[String]) -> Result<Outcome> {
    let mut outcome = Outcome::default();
    for name in names {
        match delete_one(sftp, join(&dir.into(), check_name(name)?.as_bytes())).await {
            Ok(count) => outcome.files += count,
            Err(e) if e.code == "lost" => return Err(e),
            Err(e) => outcome.failed.push(Failure::new(name, e)),
        }
    }
    Ok(outcome)
}

pub async fn delete_one(sftp: &SftpSession, path: SftpString) -> Result<usize> {
    let meta = sftp.symlink_metadata(&path).await.map_err(explain)?;
    if !meta.is_dir() {
        return sftp.remove_file(&path).await.map_err(explain).map(|()| 1);
    }
    let mut pending = vec![path];
    let mut dirs = vec![];
    let mut count = 0;
    while let Some(dir) = pending.pop() {
        for entry in sftp.read_dir(&dir).await.map_err(explain)? {
            if entry.metadata().is_dir() {
                pending.push(entry.path());
            } else {
                sftp.remove_file(entry.path()).await.map_err(explain)?;
                count += 1;
            }
        }
        dirs.push(dir);
    }
    // 안쪽 폴더부터 지운다.
    for dir in dirs.into_iter().rev() {
        sftp.remove_dir(dir).await.map_err(explain)?;
        count += 1;
    }
    Ok(count)
}

/// 인터넷에서 받은 파일이라는 표시. Windows가 실행 전에 경고하고, Office가 매크로를 막고 '제한된 보기'로 연다.
#[cfg(windows)]
pub fn mark_untrusted(path: &Path) -> std::io::Result<()> {
    let mut stream = path.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    std::fs::write(stream, "[ZoneTransfer]\r\nZoneId=3\r\n")
}
#[cfg(not(windows))]
pub fn mark_untrusted(_: &Path) -> std::io::Result<()> {
    Ok(())
}

/// 글자의 방향을 바꾸는 보이지 않는 문자. exe 파일을 'png'로 끝나는 것처럼 보이게 할 수 있다.
pub fn turns_text(c: char) -> bool {
    matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// 서버가 준 이름을 내 PC에서 안전한 파일 이름으로 바꾼다.
/// 악의적인 서버가 `..\..\`나 `C:` 같은 이름으로 다른 폴더에 쓰지 못하게 한다.
pub fn local_name(name: &[u8]) -> String {
    let mut safe: String = String::from_utf8_lossy(name)
        .chars()
        .map(|c| if c.is_control() || turns_text(c) || r#"<>:"/\|?*"#.contains(c) { '_' } else { c })
        .collect();
    // Windows는 끝의 점과 빈칸을 조용히 떼어 다른 이름으로 만든다.
    while safe.ends_with(['.', ' ']) {
        safe.pop();
    }
    let stem = safe.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let numbered = |p: &str| {
        stem.strip_prefix(p).is_some_and(|n| n.chars().count() == 1 && n.chars().all(|c| "123456789¹²³".contains(c)))
    };
    let reserved = ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&stem.as_str())
        || numbered("COM")
        || numbered("LPT");
    if safe.is_empty() || reserved {
        safe.insert(0, '_');
    }
    safe
}

/// 받을 위치에 같은 이름이 있는 것들. 화면이 덮어쓸지 물어볼 때 쓴다.
pub async fn conflicts(
    sftp: &SftpSession,
    direction: Direction,
    names: &[String],
    remote_dir: &str,
    local_dir: &Path,
) -> Result<Vec<String>> {
    let mut found = vec![];
    for name in names {
        let exists = match direction {
            Direction::Upload => lstat(sftp, &join(&remote_dir.into(), check_name(name)?.as_bytes())).await?.is_some(),
            Direction::Download => local_dir.join(local_name(name.as_bytes())).symlink_metadata().is_ok(),
        };
        if exists {
            found.push(name.clone());
        }
    }
    Ok(found)
}

/// 전송 하나의 진행 상황과 취소 신호.
pub struct Control<'a> {
    cancel: &'a AtomicBool,
    report: &'a (dyn Fn(Progress) + Send + Sync),
    progress: Progress,
    reported: Instant,
}

impl<'a> Control<'a> {
    pub fn new(cancel: &'a AtomicBool, report: &'a (dyn Fn(Progress) + Send + Sync)) -> Self {
        let progress = Progress { done: 0, total: 0, name: String::new() };
        Self { cancel, report, progress, reported: Instant::now() }
    }

    pub fn check(&self) -> Result<()> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(AppError::new("cancelled", "취소했습니다."));
        }
        Ok(())
    }

    fn start_file(&mut self, name: &str) {
        self.progress.name = name.to_owned();
        (self.report)(self.progress.clone());
    }

    pub fn advance(&mut self, bytes: u64) {
        self.progress.done += bytes;
        if self.reported.elapsed() >= PROGRESS_EVERY {
            self.reported = Instant::now();
            (self.report)(self.progress.clone());
        }
    }
}

enum CopyError {
    Cancelled(AppError),
    Read(std::io::Error),
    Write(std::io::Error),
}

/// 마지막 쓰기의 실패는 부른 쪽에서 닫거나 비워 봐야 안다.
async fn copy(
    from: &mut (impl AsyncRead + Unpin),
    to: &mut (impl AsyncWrite + Unpin),
    control: &mut Control<'_>,
) -> std::result::Result<(), CopyError> {
    let mut buffer = vec![0; CHUNK];
    loop {
        control.check().map_err(CopyError::Cancelled)?;
        let n = from.read(&mut buffer).await.map_err(CopyError::Read)?;
        if n == 0 {
            return Ok(());
        }
        to.write_all(&buffer[..n]).await.map_err(CopyError::Write)?;
        control.advance(n as u64);
    }
}

struct Item<S, T> {
    from: S,
    to: T,
    label: String,
    size: u64,
    is_dir: bool,
}

/// 항목을 하나씩 처리하고 결과를 모은다. 한 파일이 실패해도 나머지는 계속한다.
macro_rules! run_items {
    ($items:expr, $outcome:expr, $control:expr, $item:ident => $work:expr) => {
        for $item in $items {
            let before = $control.progress.done;
            match $work.await {
                Ok(()) => $outcome.files += usize::from(!$item.is_dir),
                Err(e) if e.code == "cancelled" => {
                    $outcome.cancelled = true;
                    break;
                }
                Err(e) => {
                    let stop = ["lost", "full", "locked"].contains(&e.code);
                    $outcome.failed.push(Failure::new(&$item.label, e));
                    if stop {
                        break;
                    }
                }
            }
            $control.progress.done = before + $item.size;
        }
    };
}

pub struct UploadOptions {
    pub overwrite: bool,
    /// 있으면 이 이름들만 관리자 권한으로 올린다. 앞서 권한이 없어 실패한 것들이다.
    pub admin: Option<Vec<String>>,
}

pub async fn upload(
    server: &Lease,
    sftp: &SftpSession,
    locals: Vec<PathBuf>,
    dir: &str,
    UploadOptions { overwrite, admin }: UploadOptions,
    mut control: Control<'_>,
) -> Result<Outcome> {
    let dir: SftpString = dir.into();
    let mut outcome = Outcome::default();
    let root = dir.clone();
    let (mut items, skipped) = tokio::task::spawn_blocking(move || walk_local(locals, &root))
        .await
        .map_err(|e| failed(e.to_string()))?;
    if let Some(only) = &admin {
        admin_files::ready(server)?;
        let only: HashSet<_> = only.iter().collect();
        items.retain(|item| only.contains(&item.label));
    } else {
        outcome.failed = skipped;
    }
    control.progress.total = items.iter().map(|i| i.size).sum();
    if let Ok(Some(fs)) = sftp.fs_info(&dir).await {
        let free = fs.blocks_avail.saturating_mul(fs.fragment_size);
        if fs.blocks > 0 && free < control.progress.total {
            return Err(AppError::new("full", format!(
                "서버의 디스크 공간이 부족합니다. {} MB가 필요한데 {} MB만 남아 있습니다.",
                control.progress.total.div_ceil(1 << 20), free >> 20
            )));
        }
    }
    if admin.is_some() {
        run_items!(&items, outcome, control, item => admin_item(server, sftp, item, overwrite, &mut control));
    } else {
        run_items!(&items, outcome, control, item => upload_item(server, sftp, item, overwrite, &mut control));
    }
    Ok(outcome)
}

fn walk_local(roots: Vec<PathBuf>, dir: &SftpString) -> (Vec<Item<PathBuf, SftpString>>, Vec<Failure>) {
    let mut items = vec![];
    let mut skipped = vec![];
    let mut pending: Vec<_> = roots.into_iter().rev().map(|p| (p, dir.clone(), String::new())).collect();
    while let Some((from, dir, parent)) = pending.pop() {
        let mut skip = |message: String| {
            skipped.push(Failure::new(from.display().to_string(), AppError::new("local", message)));
        };
        let Some(name) = from.file_name().and_then(|n| n.to_str()) else {
            skip("파일 이름을 읽을 수 없습니다.".into());
            continue;
        };
        let label = format!("{parent}{name}");
        let to = join(&dir, name.as_bytes());
        // 폴더 링크는 서로를 가리켜 끝없이 돌 수 있어 따라가지 않는다.
        let is_link = from.symlink_metadata().is_ok_and(|m| m.is_symlink());
        match from.metadata() {
            Ok(m) if m.is_dir() && is_link => skip("폴더 링크는 올리지 않습니다.".into()),
            Ok(m) if m.is_dir() => {
                match std::fs::read_dir(&from) {
                    Ok(children) => pending.extend(
                        children.flatten().map(|c| (c.path(), to.clone(), format!("{label}/"))),
                    ),
                    Err(e) => skip(local_error(e).message),
                }
                items.push(Item { from, to, label, size: 0, is_dir: true });
            }
            Ok(m) if m.is_file() => items.push(Item { from, to, label, size: m.len(), is_dir: false }),
            Ok(_) => skip("일반 파일이 아닙니다.".into()),
            Err(e) => skip(local_error(e).message),
        }
    }
    (items, skipped)
}

async fn admin_item(
    server: &Lease,
    sftp: &SftpSession,
    item: &Item<PathBuf, SftpString>,
    overwrite: bool,
    control: &mut Control<'_>,
) -> Result<()> {
    control.check()?;
    control.start_file(&item.label);
    let mut target = item.to.clone();
    // 접속한 사용자가 볼 수 없는 것은 서버의 스크립트가 root로 확인한다.
    if let Ok(Some(existing)) = lstat(sftp, &target).await {
        if existing.is_symlink() {
            target = sftp.canonicalize(&target).await.map_err(explain)?;
        }
    }
    let path = utf8(&target)?;
    if item.is_dir {
        return match admin_files::make_dir(server, path).await {
            Err(e) if e.code == "folder" => Ok(()),
            result => result,
        };
    }
    let source = tokio::fs::File::open(&item.from).await.map_err(local_error)?;
    admin_files::upload(server, path, source, overwrite, control).await
}

fn utf8(path: &SftpString) -> Result<&str> {
    std::str::from_utf8(path.as_bytes()).map_err(|_| failed("경로에 읽을 수 없는 글자가 있어 처리할 수 없습니다."))
}

/// $1 대상, $2 다 올린 임시 파일. 폴더에는 쓸 수 없고 파일에만 쓸 수 있을 때 제자리에서 내용을 바꾼다.
const FILL: &str = r#"umask 077
target=$1 part=$2
trap 'rm -f -- "$part" "$part.old"' EXIT
trap 'exit 1' HUP INT TERM
cat -- "$target" > "$part.old" || exit 1
put() { dd if="$1" of="$target" bs=1M conv=nocreat oflag=nofollow status=none; }
put "$part" && cmp -s -- "$part" "$target" || { put "$part.old" || exit 48; exit 47; }"#;

async fn upload_item(
    server: &Lease,
    sftp: &SftpSession,
    item: &Item<PathBuf, SftpString>,
    overwrite: bool,
    control: &mut Control<'_>,
) -> Result<()> {
    control.check()?;
    control.start_file(&item.label);
    let mut target = item.to.clone();
    let mut existing = lstat(sftp, &target).await?;
    if existing.as_ref().is_some_and(|m| m.is_symlink()) {
        // 링크를 파일로 바꿔 버리지 않고, 가리키는 파일의 내용을 바꾼다.
        target = sftp.canonicalize(&target).await.map_err(explain)?;
        existing = Some(sftp.metadata(&target).await.map_err(explain)?);
    }
    if item.is_dir {
        return match existing {
            Some(m) if m.is_dir() => Ok(()),
            Some(_) => Err(failed("같은 이름의 파일이 있어 폴더를 만들 수 없습니다.")),
            None => sftp.create_dir(target).await.map_err(explain),
        };
    }
    match &existing {
        Some(m) if m.is_dir() => return Err(failed("같은 이름의 폴더가 있습니다.")),
        Some(_) if !overwrite => return Err(AppError::new("exists", "같은 이름의 파일이 이미 있습니다.")),
        _ => {}
    }

    let mut source = tokio::fs::File::open(&item.from).await.map_err(local_error)?;
    let part_name = format!(".vt-{}.part", uuid::Uuid::new_v4().simple());
    let mut part = join(&parent(&target), part_name.as_bytes());
    // 비공개 파일을 바꾸는 중에 남이 임시 파일을 읽지 못하게, 다 쓴 뒤에 원래 권한을 준다.
    let private = FileAttributes { permissions: Some(0o600), ..FileAttributes::empty() };
    let attributes = if existing.is_some() { private } else { FileAttributes::empty() };
    let flags = OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE;
    let mut in_place = false;
    let mut file = match sftp.open_with_flags_and_attributes(&part, flags, attributes.clone()).await {
        Err(e) if existing.is_some() && status(&e) == Some(StatusCode::PermissionDenied) => {
            // 폴더에는 쓸 수 없어도 파일이 내 것일 수 있다. 홈 폴더에 다 올린 뒤 제자리에 쓴다.
            drop(sftp.open_with_flags(&target, OpenFlags::WRITE).await.map_err(explain)?);
            in_place = true;
            part = join(&sftp.canonicalize(".").await.map_err(explain)?, part_name.as_bytes());
            sftp.open_with_flags_and_attributes(&part, flags, attributes).await.map_err(explain)?
        }
        opened => opened.map_err(explain)?,
    };

    let result = async {
        match copy(&mut source, &mut file, control).await {
            Ok(()) => {}
            Err(CopyError::Cancelled(e)) => return Err(e),
            Err(CopyError::Read(e)) => return Err(local_error(e)),
            Err(CopyError::Write(e)) => return Err(write_error(sftp, &target, e).await),
        }
        if let Some(mode) = existing.as_ref().filter(|_| !in_place).and_then(|old| old.permissions) {
            // 이름이 아니라 열어 둔 파일에 준다. 남이 바꿀 수 있는 폴더에서는 이름이 다른 파일을 가리킬 수 있다.
            let mode = FileAttributes { permissions: Some(mode & 0o7777), ..FileAttributes::empty() };
            file.set_metadata(mode).await.map_err(explain)?;
        }
        if let Err(e) = file.shutdown().await {
            return Err(write_error(sftp, &target, e).await);
        }
        if in_place {
            let command = ops::script(FILL, &[utf8(&target)?, utf8(&part)?]);
            let output = server.run_with(&command, &b""[..], 1 << 16, None, None).await?;
            return match output.status {
                Some(0) => Ok(()),
                Some(47) => Err(failed("파일에 쓰지 못해 원래 내용으로 되돌렸습니다. 서버의 남은 디스크 공간을 확인해 주세요.")),
                Some(48) => Err(failed("파일에 쓰지 못했고 원래 내용도 되돌리지 못했습니다. 서버의 파일이 잘렸을 수 있으니 확인한 뒤 다시 올려 주세요.")),
                None => Err(AppError::new("lost", "서버와의 연결이 끊어졌습니다.")),
                _ => Err(ops::failure(&output)),
            };
        }
        if existing.is_none() {
            // 그사이 같은 이름이 생겼으면 서버가 거절한다.
            return sftp.rename(&part, &target).await.map_err(explain);
        }
        if !sftp.posix_rename(&part, &target).await.map_err(explain)? {
            sftp.remove_file(&target).await.map_err(explain)?;
            sftp.rename(&part, &target).await.map_err(explain)?;
        }
        Ok(())
    }
    .await;
    drop(file);
    if result.is_err() {
        let _ = sftp.remove_file(&part).await;
    }
    result
}

pub async fn download(
    sftp: &SftpSession,
    dir: &str,
    names: &[String],
    local_dir: &Path,
    overwrite: bool,
    mut control: Control<'_>,
) -> Result<Outcome> {
    let mut outcome = Outcome::default();
    let mut items = vec![];
    for name in names {
        let from = join(&dir.into(), check_name(name)?.as_bytes());
        walk_remote(sftp, from, local_dir, &control, &mut items, &mut outcome).await?;
    }
    control.progress.total = items.iter().map(|i: &Item<_, _>| i.size).sum();
    run_items!(&items, outcome, control, item => download_item(sftp, item, overwrite, &mut control));
    Ok(outcome)
}

async fn walk_remote(
    sftp: &SftpSession,
    root: SftpString,
    local_dir: &Path,
    control: &Control<'_>,
    items: &mut Vec<Item<SftpString, PathBuf>>,
    outcome: &mut Outcome,
) -> Result<()> {
    let mut pending = vec![(root, local_dir.to_owned(), String::new(), true)];
    while let Some((from, dir, parent, is_root)) = pending.pop() {
        if control.check().is_err() {
            outcome.cancelled = true;
            items.clear();
            return Ok(());
        }
        let slash = from.as_bytes().iter().rposition(|b| *b == b'/').map_or(0, |i| i + 1);
        let name = local_name(&from.as_bytes()[slash..]);
        let label = format!("{parent}{name}");
        let to = dir.join(&name);
        let mut skip = |message: String| outcome.failed.push(Failure::new(&label, failed(message)));
        let stat = async {
            let is_link = sftp.symlink_metadata(&from).await?.is_symlink();
            Ok::<_, SftpError>((is_link, sftp.metadata(&from).await?))
        };
        match stat.await {
            Ok((true, m)) if m.is_dir() && !is_root => skip("폴더 링크는 받지 않습니다.".into()),
            Ok((_, m)) if m.is_dir() => {
                match sftp.read_dir(&from).await {
                    Ok(children) => pending
                        .extend(children.map(|c| (c.path(), to.clone(), format!("{label}/"), false))),
                    Err(e) => skip(explain(e).message),
                }
                items.push(Item { from, to, label, size: 0, is_dir: true });
            }
            // 파이프나 장치 파일은 읽기가 끝나지 않을 수 있다.
            Ok((_, m)) if !m.is_regular() => skip("일반 파일이 아닙니다.".into()),
            Ok((_, m)) => items.push(Item { from, to, label, size: m.len(), is_dir: false }),
            Err(e) => {
                let e = explain(e);
                if e.code == "lost" {
                    return Err(e);
                }
                skip(e.message);
            }
        }
    }
    Ok(())
}

async fn download_item(
    sftp: &SftpSession,
    item: &Item<SftpString, PathBuf>,
    overwrite: bool,
    control: &mut Control<'_>,
) -> Result<()> {
    control.check()?;
    control.start_file(&item.label);
    let existing = tokio::fs::metadata(&item.to).await.ok();
    if item.is_dir {
        return match existing {
            Some(m) if m.is_dir() => Ok(()),
            Some(_) => Err(failed("같은 이름의 파일이 있어 폴더를 만들 수 없습니다.")),
            None => tokio::fs::create_dir(&item.to).await.map_err(local_error),
        };
    }
    match existing {
        Some(m) if m.is_dir() => return Err(failed("같은 이름의 폴더가 있습니다.")),
        Some(_) if !overwrite => return Err(AppError::new("exists", "같은 이름의 파일이 이미 있습니다.")),
        _ => {}
    }
    let mut source = sftp.open(&item.from).await.map_err(explain)?;
    let part = item.to.with_file_name(format!(".vt-{}.part", uuid::Uuid::new_v4().simple()));
    let mut file = tokio::fs::File::create_new(&part).await.map_err(local_error)?;
    let copied = match copy(&mut source, &mut file, control).await {
        Ok(()) => file.flush().await.map_err(CopyError::Write),
        e => e,
    };
    let result = match copied {
        Ok(()) => {
            drop(file);
            // FAT처럼 표시를 붙일 수 없는 디스크에도 받을 수는 있어야 한다.
            let _ = mark_untrusted(&part);
            tokio::fs::rename(&part, &item.to).await.map_err(local_error)
        }
        Err(e) => {
            drop(file);
            Err(match e {
                CopyError::Cancelled(e) => e,
                CopyError::Read(e) => stream_error("서버에서 읽지 못했습니다.", e),
                CopyError::Write(e) => local_error(e),
            })
        }
    };
    if result.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 표시는 임시 이름의 파일에 붙이므로, 이름을 바꿔도 따라가야 한다.
    #[cfg(windows)]
    #[test]
    fn download_mark_survives_rename() {
        let dir = tempfile::tempdir().unwrap();
        let (part, done) = (dir.path().join("a.part"), dir.path().join("a.exe"));
        std::fs::write(&part, "x").unwrap();
        mark_untrusted(&part).unwrap();
        std::fs::rename(&part, &done).unwrap();
        let mut mark = done.into_os_string();
        mark.push(":Zone.Identifier");
        assert!(std::fs::read_to_string(mark).unwrap().contains("ZoneId=3"));
    }

    #[test]
    fn a_file_blocked_by_this_pc_is_not_mistaken_for_the_server() {
        let e = local_error(std::io::ErrorKind::PermissionDenied.into());
        assert_eq!(e.code, "local");
        assert!(e.message.starts_with("내 PC에서"));
    }

    #[test]
    fn hostile_remote_names_stay_inside_the_folder() {
        for (remote, local) in [
            ("보고서.txt", "보고서.txt"),
            (".bashrc", ".bashrc"),
            (r"..\..\evil.exe", ".._.._evil.exe"),
            ("C:evil", "C_evil"),
            ("a:stream", "a_stream"),
            ("..", "_"),
            ("...", "_"),
            ("name. ", "name"),
            ("con", "_con"),
            ("NUL.txt", "_NUL.txt"),
            ("com1.log", "_com1.log"),
            ("com10", "com10"),
            ("a\nb", "a_b"),
            ("사진\u{202e}gnp.exe", "사진_gnp.exe"),
        ] {
            let safe = local_name(remote.as_bytes());
            assert_eq!(safe, local, "{remote:?}");
            assert_eq!(Path::new(&safe).components().count(), 1);
        }
    }

    #[test]
    fn a_connection_lost_mid_request_is_recognised() {
        let dropped = || SftpError::UnexpectedBehavior("sender dropped".into());
        assert_eq!(explain(dropped()).code, "lost");
        assert_eq!(stream_error("", dropped().into()).code, "lost");
        assert_eq!(stream_error("", std::io::Error::other("x")).code, "failed");
    }

    #[test]
    fn names_from_the_screen_must_be_a_single_level() {
        for bad in ["", " ", ".", "..", "a/b", "/etc", "a\0"] {
            assert!(check_name(bad).is_err(), "{bad:?}");
        }
        assert_eq!(check_name(" 새 폴더 ").unwrap(), "새 폴더");
    }
}
