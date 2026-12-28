//! 고른 파일의 미리보기. 글자는 앞부분만 읽고, 큰 사진은 사용자가 원할 때만 받는다.

use base64::{prelude::BASE64_STANDARD, Engine};
use russh_sftp::client::SftpSession;
use serde::Serialize;
use tokio::io::AsyncReadExt;

use crate::{
    document::{self, Document},
    error::Result,
    files::{explain, stream_error},
};

const TEXT: usize = 256 << 10;
/// 이보다 큰 사진은 물어보고 받는다.
const AUTO_IMAGE: u64 = 5 << 20;
const MAX_IMAGE: u64 = 30 << 20;

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Preview {
    Text { text: String, partial: bool },
    /// url은 내용이 그대로 들어 있는 data: 주소다.
    Image { url: String },
    /// 큰 사진. 원하면 받을 수 있다.
    Big,
    /// 미리 볼 수 없는 형식
    None,
}

/// 확장자는 믿지 않고 내용의 첫 부분으로 판단한다. SVG는 글자로 보여준다.
fn image_type(head: &[u8]) -> Option<&'static str> {
    Some(match head {
        [0x89, b'P', b'N', b'G', ..] => "image/png",
        [0xff, 0xd8, 0xff, ..] => "image/jpeg",
        [b'G', b'I', b'F', b'8', ..] => "image/gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
        [b'B', b'M', _, _, _, _, 0, 0, 0, 0, ..] => "image/bmp",
        [0, 0, 1, 0, n, 0, ..] if *n > 0 => "image/x-icon",
        _ => return None,
    })
}

fn text(head: &[u8]) -> Preview {
    let partial = head.len() > TEXT;
    let mut head = &head[..head.len().min(TEXT)];
    if partial {
        // 글자 하나의 중간에서 끊기지 않게 마지막 줄바꿈까지만 쓴다.
        if let Some(end) = head.iter().rposition(|b| *b == b'\n') {
            head = &head[..end];
        } else if let Err(e) = std::str::from_utf8(head) {
            if e.error_len().is_none() {
                head = &head[..e.valid_up_to()];
            }
        }
    }
    match Document::decode(String::new(), head) {
        Ok(d) => Preview::Text { text: d.text, partial },
        Err(_) => Preview::None,
    }
}

pub async fn read(sftp: &SftpSession, path: &str, big: bool) -> Result<Preview> {
    let path = path.into();
    let size = document::regular(sftp, &path).await?;
    let mut head = vec![];
    let file = sftp.open(&path).await.map_err(explain)?;
    file.take(TEXT as u64 + 1)
        .read_to_end(&mut head)
        .await
        .map_err(|e| stream_error("서버에서 읽지 못했습니다.", e))?;
    let Some(mime) = image_type(&head) else { return Ok(text(&head)) };
    if size > AUTO_IMAGE && size <= MAX_IMAGE && !big {
        return Ok(Preview::Big);
    }
    let whole = if head.len() <= TEXT { Some(head) } else { document::read(sftp, &path, MAX_IMAGE).await? };
    Ok(whole.map_or(Preview::None, |bytes| Preview::Image {
        url: format!("data:{mime};base64,{}", BASE64_STANDARD.encode(bytes)),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_text_is_cut_between_characters() {
        let long = "가".repeat(TEXT);
        let Preview::Text { text: shown, partial: true } = text(&long.as_bytes()[..=TEXT]) else { panic!() };
        assert!(shown.chars().all(|c| c == '가') && shown.len() > TEXT - 3);
        assert_eq!(text(b"a\nb"), Preview::Text { text: "a\nb".into(), partial: false });
        assert_eq!(text(b"\x7fELF\0\0\x01"), Preview::None);
    }

    #[test]
    fn images_are_known_by_content() {
        assert_eq!(image_type(b"\x89PNG\r\n"), Some("image/png"));
        assert_eq!(image_type(b"<svg onload="), None);
        assert_eq!(image_type(b"BMW is a car"), None);
    }
}
