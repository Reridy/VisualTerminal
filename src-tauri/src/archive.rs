//! 서버의 tar와 zip으로 압축하고 푼다. 결과를 숨은 임시 폴더에 다 만든 뒤 제자리로 옮겨서,
//! 취소하거나 실패해도 반쪽짜리가 남지 않고 이미 있는 파일을 덮어쓰지 않는다.

use std::sync::atomic::{AtomicBool, Ordering};

use russh_sftp::client::SftpSession;
use serde::Deserialize;

use crate::{
    error::{AppError, Result},
    files::{check_name, join, lstat},
    ops::{failure, free_name, script},
    session::{Lease, RawOutput},
};

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Format {
    Zip,
    TarGz,
}

/// 앞부분은 두 명령이 같다. $1 폴더, $2 임시 폴더, $3 결과
const BEGIN: &str = r#"clean() { chmod -R u+rwX -- "$part" 2>/dev/null; rm -rf -- "$part"; }
part=$2 target=$3
trap 'clean; exit 130' TERM HUP INT
cd -- "$1" && mkdir -- "$part" || exit 1
"#;
const END: &str = r#"
[ -z "$bad" ] || { clean; exit "$bad"; }
mv -n -T -- "$made" "$target"
if [ -e "$made" ]; then clean; exit 41; fi
clean"#;

/// $4 형식. 이름은 표준 입력으로 NUL로 구분해 받는다. 파일이 많아도 명령어 길이 제한에 걸리지 않는다.
const PACK: &str = r#"made=$part/out.zip bad=
if [ "$4" = zip ]; then
  command -v zip >/dev/null || { clean; exit 43; }
  xargs -0 zip -q -r -y -nw "$made" >&2 || bad=1
else
  tar -czf "$made" --null --verbatim-files-from -T - || bad=1
fi"#;

/// $4 압축 파일. 한글 Windows에서 만든 zip은 이름이 CP949라서 알려줘야 한다. UTF-8로 된 이름은 그대로 풀린다.
/// unzip의 1은 경고일 뿐 다 풀렸다는 뜻이다. ../ 같은 바깥 경로는 두 명령이 스스로 막는다.
const UNPACK: &str = r#"made=$part/out bad=
mkdir -- "$made"
case $4 in
*.[zZ][iI][pP])
  command -v unzip >/dev/null || { clean; exit 43; }
  korean=; unzip -Z1 -O CP949 "$4" >/dev/null 2>&1 && korean='-O CP949'
  unzip -q -o $korean "$4" -d "$made" </dev/null >&2 || { bad=$?; [ "$bad" -ne 1 ] || bad=; }
  [ -z "$bad" ] || bad=1 ;;
*) tar -xf "$4" -C "$made" --no-same-owner --no-same-permissions || bad=1 ;;
esac"#;

fn part() -> String {
    format!(".vt-{}.part", uuid::Uuid::new_v4().simple())
}

fn check(output: &RawOutput, cancel: &AtomicBool, tool: &str) -> Result<()> {
    match output.status {
        Some(0) => Ok(()),
        _ if cancel.load(Ordering::Relaxed) => Err(AppError::new("cancelled", "취소했습니다.")),
        Some(41) => Err(AppError::new("exists", "그사이 같은 이름의 파일이 생겼습니다.")),
        Some(43) => Err(AppError::new(
            "missing_tool",
            format!("서버에 {tool} 프로그램이 없습니다. 터미널에서 설치한 뒤 다시 해 주세요: sudo apt install zip unzip"),
        )),
        _ if output.stderr.contains("unable to get password") || output.stderr.contains("incorrect password") => {
            Err(AppError::new("password", "암호가 걸린 압축 파일은 풀 수 없습니다. 터미널에서 unzip으로 풀어 주세요."))
        }
        _ => Err(failure(output)),
    }
}

/// target은 확장자까지 붙은 이름이다.
pub async fn pack(
    server: &Lease,
    dir: &str,
    names: &[String],
    target: &str,
    format: Format,
    cancel: &AtomicBool,
) -> Result<()> {
    let mut list = vec![];
    for name in names {
        // zip이 -로 시작하는 이름을 옵션으로 읽지 않게 한다.
        if format == Format::Zip {
            list.extend_from_slice(b"./");
        }
        list.extend_from_slice(check_name(name)?.as_bytes());
        list.push(0);
    }
    let kind = if format == Format::Zip { "zip" } else { "tar" };
    let command = script(&[BEGIN, PACK, END].concat(), &[dir, &part(), check_name(target)?, kind]);
    let output = server.run_with(&command, &list[..], 1 << 16, None, Some(cancel)).await?;
    check(&output, cancel, "zip")
}

/// 풀어서 새로 만든 폴더의 이름
pub async fn unpack(
    server: &Lease,
    sftp: &SftpSession,
    dir: &str,
    name: &str,
    cancel: &AtomicBool,
) -> Result<String> {
    let name = check_name(name)?;
    let stem = folder_name(name);
    let at = dir.into();
    let target = match lstat(sftp, &join(&at, stem.as_bytes())).await? {
        Some(_) => free_name(sftp, &at, stem, true, false).await?,
        None => stem.to_owned(),
    };
    let command = script(&[BEGIN, UNPACK, END].concat(), &[dir, &part(), &target, &format!("./{name}")]);
    let output = server.run_with(&command, &b""[..], 1 << 16, None, Some(cancel)).await?;
    check(&output, cancel, "unzip")?;
    Ok(target)
}

fn folder_name(name: &str) -> &str {
    let lower = name.to_ascii_lowercase();
    let end = [".tar.gz", ".tar.xz", ".tar.bz2", ".tgz", ".tar", ".zip"].iter().find(|e| lower.ends_with(*e));
    match &name[..name.len() - end.map_or(0, |e| e.len())] {
        "" | "." | ".." => "압축 푼 폴더",
        stem => stem,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_takes_the_archive_name() {
        for (name, expected) in
            [("백업.tar.gz", "백업"), ("A.ZIP", "A"), ("v1.2.zip", "v1.2"), (".zip", "압축 푼 폴더"), ("...zip", "압축 푼 폴더")]
        {
            assert_eq!(folder_name(name), expected);
        }
    }
}
