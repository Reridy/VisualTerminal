//! 앱 안에서 편집하는 글자 파일. 읽은 그대로의 글자 형식(인코딩)과 줄바꿈으로 되돌려 저장한다.

use russh_sftp::{
    client::SftpSession,
    protocol::{FileAttributes, OpenFlags, SftpString, StatusCode},
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::{
    error::{AppError, Result},
    files::{explain, failed, join, parent, status, stream_error, write_error},
};

pub const MAX_TEXT: u64 = 5 << 20;
const BOM: &[u8] = b"\xef\xbb\xbf";

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum Encoding {
    #[serde(rename = "UTF-8")]
    Utf8,
    #[serde(rename = "UTF-8 BOM")]
    Utf8Bom,
    #[serde(rename = "EUC-KR")]
    EucKr,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum LineEnd {
    #[serde(rename = "LF")]
    Lf,
    #[serde(rename = "CRLF")]
    CrLf,
    /// 섞여 있으면 저장할 때 LF로 맞춘다.
    #[serde(rename = "mixed")]
    Mixed,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    /// 링크를 따라간 실제 위치
    pub path: String,
    pub text: String,
    pub encoding: Encoding,
    pub line_end: LineEnd,
    /// 저장할 때 그사이 파일이 바뀌었는지 비교하는 값
    pub version: String,
}

pub fn version(bytes: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, bytes).as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn too_big() -> AppError {
    AppError::new("too_big", "5 MB보다 큰 파일은 앱 안에서 편집할 수 없습니다. 다운로드해서 여세요.")
}

pub fn changed() -> AppError {
    AppError::new("changed", "편집하는 동안 서버의 파일이 다른 곳에서 바뀌었습니다.")
}

impl Document {
    pub fn decode(path: String, bytes: &[u8]) -> Result<Self> {
        let unreadable =
            || AppError::new("binary", "글자 파일이 아니거나 지원하지 않는 글자 형식이라 편집할 수 없습니다.");
        if bytes.contains(&0) {
            return Err(unreadable());
        }
        let (text, encoding) = if let Some(rest) = bytes.strip_prefix(BOM) {
            (std::str::from_utf8(rest).map_err(|_| unreadable())?.to_owned(), Encoding::Utf8Bom)
        } else if let Ok(text) = std::str::from_utf8(bytes) {
            (text.to_owned(), Encoding::Utf8)
        } else {
            // 되돌렸을 때 원본과 똑같지 않으면 저장하면서 내용이 망가지므로 열지 않는다.
            let text = encoding_rs::EUC_KR
                .decode_without_bom_handling_and_without_replacement(bytes)
                .ok_or_else(unreadable)?;
            if encoding_rs::EUC_KR.encode(&text).0 != bytes {
                return Err(unreadable());
            }
            (text.into_owned(), Encoding::EucKr)
        };
        let pairs = text.matches("\r\n").count();
        let line_end = match (pairs, text.matches('\n').count() - pairs, text.matches('\r').count() - pairs) {
            (0, _, 0) => LineEnd::Lf,
            (_, 0, 0) => LineEnd::CrLf,
            _ => LineEnd::Mixed,
        };
        Ok(Self { path, text, encoding, line_end, version: version(bytes) })
    }
}

/// 화면의 글자는 줄바꿈이 항상 \n이다.
pub fn encode(text: &str, encoding: Encoding, line_end: LineEnd) -> Result<Vec<u8>> {
    let text = if line_end == LineEnd::CrLf { text.replace('\n', "\r\n") } else { text.to_owned() };
    Ok(match encoding {
        Encoding::Utf8 => text.into_bytes(),
        Encoding::Utf8Bom => [BOM, text.as_bytes()].concat(),
        Encoding::EucKr => {
            let (bytes, _, lossy) = encoding_rs::EUC_KR.encode(&text);
            if lossy {
                return Err(AppError::new(
                    "encoding",
                    "이 파일의 글자 형식(EUC-KR)으로 저장할 수 없는 글자가 있습니다. 이모지나 특수 문자를 지워 주세요.",
                ));
            }
            bytes.into_owned()
        }
    })
}

/// 링크를 따라간 실제 위치. 일반 파일이 아니면(폴더, 장치, 파이프) 거절한다.
pub async fn resolve(sftp: &SftpSession, path: &str) -> Result<SftpString> {
    let path = sftp.canonicalize(path).await.map_err(explain)?;
    if std::str::from_utf8(path.as_bytes()).is_err() {
        return Err(failed("경로의 글자 형식을 읽을 수 없습니다."));
    }
    if !sftp.metadata(&path).await.map_err(explain)?.is_regular() {
        return Err(AppError::new("binary", "일반 파일이 아니라서 열 수 없습니다."));
    }
    Ok(path)
}

/// 일반 파일인지 확인하고 크기를 돌려준다. 파이프나 장치를 열면 서버의 SFTP가 그 자리에서 멈춘다.
pub async fn regular(sftp: &SftpSession, path: &SftpString) -> Result<u64> {
    let meta = sftp.metadata(path).await.map_err(explain)?;
    if meta.file_type().is_other() {
        return Err(failed("파이프나 장치 같은 특수 파일이라 열 수 없습니다."));
    }
    Ok(meta.len())
}

pub async fn read(sftp: &SftpSession, path: &SftpString, limit: u64) -> Result<Option<Vec<u8>>> {
    regular(sftp, path).await?;
    let mut bytes = vec![];
    let file = sftp.open(path).await.map_err(explain)?;
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| stream_error("서버에서 읽지 못했습니다.", e))?;
    Ok((bytes.len() as u64 <= limit).then_some(bytes))
}

/// 파일 내용을 바꾼다. 새 파일을 다 쓴 뒤 바꿔치기해서, 도중에 끊겨도 원래 내용이 남는다.
pub async fn replace(sftp: &SftpSession, path: &SftpString, bytes: &[u8]) -> Result<()> {
    // 폴더에 쓸 권한만 있어도 바꿔치기는 되므로, 파일 자체에 쓸 권한이 있는지 먼저 본다.
    drop(sftp.open_with_flags(path, OpenFlags::WRITE).await.map_err(explain)?);
    let old = sftp.metadata(path).await.map_err(explain)?;
    let part = join(&parent(path), format!(".vt-{}.part", uuid::Uuid::new_v4().simple()).as_bytes());
    let private = FileAttributes { permissions: Some(0o600), ..FileAttributes::empty() };
    let flags = OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE;
    let mut file = match sftp.open_with_flags_and_attributes(&part, flags, private).await {
        Ok(file) => file,
        Err(e) if status(&e) == Some(StatusCode::PermissionDenied) => return overwrite(sftp, path, bytes).await,
        Err(e) => return Err(explain(e)),
    };
    let result = async {
        if let Err(e) = file.write_all(bytes).await {
            return Err(write_error(sftp, path, e).await);
        }
        // 주인과 권한은 이름이 아니라 열어 둔 파일에 준다. 남이 바꿀 수 있는 폴더에서는 이름이 다른 파일을 가리킬 수 있다.
        // 주인과 그룹이 달라지면 다른 프로그램이 읽지 못할 수 있다. 똑같이 만들 수 없으면 바꿔치기하지 않는다.
        let owner = |m: &FileAttributes| (m.uid, m.gid);
        if owner(&file.metadata().await.map_err(explain)?) != owner(&old) {
            let same = FileAttributes { uid: old.uid, gid: old.gid, ..FileAttributes::empty() };
            if file.set_metadata(same).await.is_err() {
                return Ok(false);
            }
        }
        if let Some(mode) = old.permissions {
            let mode = FileAttributes { permissions: Some(mode & 0o7777), ..FileAttributes::empty() };
            file.set_metadata(mode).await.map_err(explain)?;
        }
        if let Err(e) = file.shutdown().await {
            return Err(write_error(sftp, path, e).await);
        }
        sftp.posix_rename(&part, path).await.map_err(explain)
    }
    .await;
    drop(file);
    if !matches!(result, Ok(true)) {
        let _ = sftp.remove_file(&part).await;
    }
    match result? {
        true => Ok(()),
        false => overwrite(sftp, path, bytes).await,
    }
}

/// 바꿔치기할 수 없을 때 제자리에 쓴다. 실패하면 읽어 둔 원래 내용을 되돌려 놓는다.
async fn overwrite(sftp: &SftpSession, path: &SftpString, bytes: &[u8]) -> Result<()> {
    let old = read(sftp, path, u64::MAX - 1).await?.unwrap_or_default();
    let write = |content: Vec<u8>| async move {
        let mut file = sftp.open_with_flags(path, OpenFlags::WRITE | OpenFlags::TRUNCATE).await.map_err(explain)?;
        let written = async {
            file.write_all(&content).await?;
            file.shutdown().await
        };
        match written.await {
            Ok(()) => Ok(()),
            Err(e) => Err(write_error(sftp, path, e).await),
        }
    };
    let Err(e) = write(bytes.to_vec()).await else { return Ok(()) };
    if write(old).await.is_err() {
        return Err(failed(format!(
            "{} 원래 내용도 되돌리지 못해 서버의 파일이 잘렸을 수 있습니다. 이 창을 닫지 말고 다시 저장해 주세요.",
            e.message
        )));
    }
    Err(e)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(bytes: &[u8]) -> Result<Document> {
        Document::decode("/f".into(), bytes)
    }

    #[test]
    fn saving_unchanged_text_keeps_every_byte() {
        let euc_kr = encoding_rs::EUC_KR.encode("한글 설정\n").0.into_owned();
        for (bytes, encoding, line_end) in [
            (b"".as_slice(), Encoding::Utf8, LineEnd::Lf),
            ("가\n나".as_bytes(), Encoding::Utf8, LineEnd::Lf),
            (b"a\r\nb\r\n", Encoding::Utf8, LineEnd::CrLf),
            (b"\xef\xbb\xbfa\n", Encoding::Utf8Bom, LineEnd::Lf),
            (&euc_kr, Encoding::EucKr, LineEnd::Lf),
        ] {
            let doc = open(bytes).unwrap();
            assert_eq!((doc.encoding, doc.line_end), (encoding, line_end));
            let shown = doc.text.replace("\r\n", "\n");
            assert_eq!(encode(&shown, encoding, line_end).unwrap(), bytes);
        }
        assert_eq!(open(b"a\r\nb\n").unwrap().line_end, LineEnd::Mixed);
    }

    #[test]
    fn unsafe_conversions_are_refused() {
        assert_eq!(open(b"\x7fELF\0\0").unwrap_err().code, "binary");
        assert_eq!(open(b"\xff\xfe\xff").unwrap_err().code, "binary");
        assert_eq!(encode("😀", Encoding::EucKr, LineEnd::Lf).unwrap_err().code, "encoding");
    }
}
