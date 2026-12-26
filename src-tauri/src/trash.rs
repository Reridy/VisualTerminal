//! 서버의 휴지통. Ubuntu 데스크톱과 같은 규격(FreeDesktop Trash)이라 서로 보이고 복원된다.
//! 접속한 사용자의 ~/.local/share/Trash 하나만 쓴다.

use futures_util::future::join_all;
use russh_sftp::{
    client::SftpSession,
    protocol::{FileAttributes, OpenFlags, SftpString},
};
use serde::Serialize;
use tokio::io::AsyncWriteExt;

use crate::{
    document,
    error::{AppError, Result},
    files::{check_name, delete_one, explain, failed, join, lstat, parent, stream_error, Failure, Outcome},
};

struct Trash {
    files: SftpString,
    info: SftpString,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trashed {
    /// 휴지통 안의 이름
    id: String,
    /// 원래 위치
    path: String,
    deleted: String,
    is_dir: bool,
    size: u64,
}

async fn make_dirs(sftp: &SftpSession, path: &SftpString, mode: Option<u32>) -> Result<()> {
    let bytes = path.as_bytes();
    let ends = (1..bytes.len()).filter(|i| bytes[*i] == b'/').chain([bytes.len()]);
    for end in ends {
        let dir: SftpString = bytes[..end].to_vec().into();
        if sftp.metadata(&dir).await.is_ok_and(|m| m.is_dir()) {
            continue;
        }
        sftp.create_dir(&dir).await.map_err(explain)?;
        if let Some(mode) = mode {
            let mode = FileAttributes { permissions: Some(mode), ..FileAttributes::empty() };
            sftp.set_metadata(&dir, mode).await.map_err(explain)?;
        }
    }
    Ok(())
}

impl Trash {
    async fn locate(sftp: &SftpSession) -> Result<Self> {
        let home = sftp.canonicalize(".").await.map_err(explain)?;
        let root = join(&home, b".local/share/Trash");
        Ok(Self { files: join(&root, b"files"), info: join(&root, b"info") })
    }

    fn info_of(&self, id: &str) -> SftpString {
        join(&self.info, format!("{id}.trashinfo").as_bytes())
    }

    async fn read_info(&self, sftp: &SftpSession, id: &str) -> Result<(Vec<u8>, String)> {
        let bytes = document::read(sftp, &self.info_of(id), 64 << 10).await?.unwrap_or_default();
        parse_info(&String::from_utf8_lossy(&bytes)).ok_or_else(|| failed("원래 위치 정보를 읽을 수 없습니다."))
    }
}

fn encode_path(path: &[u8]) -> String {
    path.iter()
        .map(|b| match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => char::from(*b).to_string(),
            b => format!("%{b:02X}"),
        })
        .collect()
}

fn decode_path(text: &str) -> Option<Vec<u8>> {
    let mut bytes = text.bytes();
    let mut path = vec![];
    while let Some(b) = bytes.next() {
        path.push(if b == b'%' {
            let digits = [bytes.next()?, bytes.next()?];
            u8::from_str_radix(std::str::from_utf8(&digits).ok()?, 16).ok()?
        } else {
            b
        });
    }
    Some(path)
}

fn parse_info(text: &str) -> Option<(Vec<u8>, String)> {
    let value = |key: &str| text.lines().find_map(|l| l.strip_prefix(key));
    let path = decode_path(value("Path=")?)?;
    // 다른 프로그램이 이상한 값을 적어 두었어도 엉뚱한 곳에 복원하지 않는다.
    let plain = path.starts_with(b"/")
        && !path.contains(&0)
        && path[1..].split(|b| *b == b'/').all(|part| !part.is_empty() && part != b"." && part != b"..");
    plain.then(|| (path, value("DeletionDate=").unwrap_or("").to_owned()))
}

/// now는 내 PC의 현재 시각(2026-01-02T03:04:05)이다.
pub async fn put(sftp: &SftpSession, dir: &str, names: &[String], now: &str) -> Result<Outcome> {
    if !now.bytes().all(|b| b.is_ascii_digit() || b"-T:".contains(&b)) {
        return Err(AppError::new("invalid", "시각의 형식이 잘못되었습니다."));
    }
    let trash = Trash::locate(sftp).await?;
    make_dirs(sftp, &trash.files, Some(0o700)).await?;
    make_dirs(sftp, &trash.info, Some(0o700)).await?;
    let mut outcome = Outcome::default();
    for name in names {
        match put_one(sftp, &trash, &join(&dir.into(), check_name(name)?.as_bytes()), name, now).await {
            Ok(()) => outcome.files += 1,
            Err(e) if e.code == "lost" => return Err(e),
            Err(e) => outcome.failed.push(Failure { name: name.clone(), message: e.message }),
        }
    }
    Ok(outcome)
}

async fn put_one(sftp: &SftpSession, trash: &Trash, path: &SftpString, name: &str, now: &str) -> Result<()> {
    lstat(sftp, path).await?.ok_or_else(|| AppError::new("missing", "파일이나 폴더가 없습니다."))?;
    let text = format!("[Trash Info]\nPath={}\nDeletionDate={now}\n", encode_path(path.as_bytes()));
    // 정보 파일을 먼저 새로 만들어 이름을 차지한다. 이미 있으면 다른 이름을 쓴다.
    let mut n = 1;
    let (id, mut file) = loop {
        let id = if n == 1 { name.to_owned() } else { format!("{name}.{n}") };
        let taken = lstat(sftp, &join(&trash.files, id.as_bytes())).await?.is_some()
            || lstat(sftp, &trash.info_of(&id)).await?.is_some();
        if !taken {
            let flags = OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE;
            break (id.clone(), sftp.open_with_flags(trash.info_of(&id), flags).await.map_err(explain)?);
        }
        n += 1;
    };
    let moved = async {
        let written = async {
            file.write_all(text.as_bytes()).await?;
            file.shutdown().await
        };
        written.await.map_err(|e| stream_error("서버에 쓰지 못했습니다.", e))?;
        sftp.rename(path, join(&trash.files, id.as_bytes())).await.map_err(|e| match explain(e) {
            e if e.code == "failed" => failed(
                "휴지통으로 옮길 수 없는 위치입니다. 보통 다른 디스크에 있을 때 그렇습니다. 지우려면 Shift+Delete로 영구 삭제하세요.",
            ),
            e => e,
        })
    }
    .await;
    if moved.is_err() {
        let _ = sftp.remove_file(trash.info_of(&id)).await;
    }
    moved
}

pub async fn list(sftp: &SftpSession) -> Result<Vec<Trashed>> {
    let trash = Trash::locate(sftp).await?;
    if lstat(sftp, &trash.info).await?.is_none() {
        return Ok(vec![]);
    }
    let ids: Vec<String> = sftp
        .read_dir(&trash.info)
        .await
        .map_err(explain)?
        .filter_map(|e| Some(std::str::from_utf8(e.file_name().as_bytes()).ok()?.strip_suffix(".trashinfo")?.to_owned()))
        .collect();
    let mut found = vec![];
    for group in ids.chunks(32) {
        let read = group.iter().map(|id| async {
            let (path, deleted) = trash.read_info(sftp, id).await.ok()?;
            let meta = lstat(sftp, &join(&trash.files, id.as_bytes())).await.ok()??;
            Some(Trashed {
                id: id.clone(),
                path: String::from_utf8_lossy(&path).into_owned(),
                deleted,
                is_dir: meta.is_dir(),
                size: meta.len(),
            })
        });
        found.extend(join_all(read).await.into_iter().flatten());
    }
    found.sort_by(|a, b| b.deleted.cmp(&a.deleted).then_with(|| a.path.cmp(&b.path)));
    Ok(found)
}

pub async fn restore(sftp: &SftpSession, ids: &[String]) -> Result<Outcome> {
    let trash = Trash::locate(sftp).await?;
    let mut outcome = Outcome::default();
    for id in ids {
        let result = async {
            let (path, _) = trash.read_info(sftp, check_name(id)?).await?;
            let path: SftpString = path.into();
            if lstat(sftp, &path).await?.is_some() {
                return Err(failed("원래 위치에 같은 이름이 있습니다. 그 파일의 이름을 바꾼 뒤 복원하세요."));
            }
            make_dirs(sftp, &folder_of(&path), None).await?;
            sftp.rename(join(&trash.files, id.as_bytes()), &path).await.map_err(explain)?;
            // 이미 복원됐으므로 정보 파일이 남아도 실패로 보지 않는다.
            let _ = sftp.remove_file(trash.info_of(id)).await;
            Ok(())
        };
        match result.await {
            Ok(()) => outcome.files += 1,
            Err(e) if e.code == "lost" => return Err(e),
            Err(e) => outcome.failed.push(Failure { name: id.clone(), message: e.message }),
        }
    }
    Ok(outcome)
}

/// 끝의 /를 뗀 상위 폴더
fn folder_of(path: &SftpString) -> SftpString {
    let folder = parent(path);
    match folder.as_bytes() {
        b"/" => folder,
        bytes => bytes[..bytes.len() - 1].to_vec().into(),
    }
}

pub async fn erase(sftp: &SftpSession, ids: &[String]) -> Result<Outcome> {
    let trash = Trash::locate(sftp).await?;
    let mut outcome = Outcome::default();
    for id in ids {
        match delete_one(sftp, join(&trash.files, check_name(id)?.as_bytes())).await {
            Ok(_) => {
                let _ = sftp.remove_file(trash.info_of(id)).await;
                outcome.files += 1;
            }
            Err(e) if e.code == "lost" => return Err(e),
            Err(e) => outcome.failed.push(Failure { name: id.clone(), message: e.message }),
        }
    }
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn info_keeps_any_path_and_refuses_strange_ones() {
        let path = "/home/a/새 폴더/100%\n.txt".as_bytes();
        let text = format!("[Trash Info]\nPath={}\nDeletionDate=2026-01-02T03:04:05\n", encode_path(path));
        assert_eq!(parse_info(&text), Some((path.to_vec(), "2026-01-02T03:04:05".into())));
        for bad in ["relative", "/a/../etc/x", "/a//b", "/a%00", "/a%2", "/"] {
            assert_eq!(parse_info(&format!("Path={bad}\n")), None, "{bad}");
        }
    }
}
