//! 서버 안에서 하는 복사·이동, 검색, 속성. 내용이 내 PC를 거치지 않게 서버의 명령을 쓴다.

use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use russh_sftp::{
    client::SftpSession,
    protocol::{FileAttributes, SftpString},
};
use serde::{Deserialize, Serialize};

use crate::{
    error::{AppError, Result},
    files::{check_name, explain, failed, join, lstat, Entry, Failure, Outcome, Progress},
    keys::shell_quote,
    session::{Lease, RawOutput},
};

const MAX_FOUND: usize = 1000;

/// 붙여넣을 곳에 같은 이름이 있을 때
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Policy {
    Overwrite,
    KeepBoth,
    Skip,
}

/// $1 원본, $2 대상, $3 임시 이름, $4 replace | merge | new, $5 이동이면 yes
///
/// 임시 이름으로 다 복사한 뒤 바꿔 놓는다. 취소하거나 실패해도 반쪽짜리가 남지 않는다.
/// 링크를 거쳐 원본과 대상이 같은 파일이면 원본을 지우게 되므로 먼저 막는다.
/// 폴더끼리 합칠 때만 제자리에 쓴다. 이동은 복사가 모두 성공했을 때만 원본을 지운다.
const COPY: &str = r#"trap 'rm -rf -- "$3"; exit 130' TERM HUP INT
[ ! "$1" -ef "$2" ] || exit 42
if [ "$4" = merge ]; then
  cp -a -T --remove-destination -- "$1" "$2" || exit 1
else
  cp -a -T -- "$1" "$3" || { rm -rf -- "$3"; exit 1; }
  if [ "$4" = replace ]; then mv -f -T -- "$3" "$2"; else mv -n -T -- "$3" "$2"; fi
  if [ -e "$3" ] || [ -L "$3" ]; then rm -rf -- "$3"; exit 41; fi
fi
[ "$5" != yes ] || rm -rf -- "$1""#;

pub fn script(script: &str, args: &[&str]) -> String {
    let mut command = format!("env LC_ALL=C.UTF-8 sh -c {} sh", shell_quote(script));
    for arg in args {
        command.push(' ');
        command.push_str(&shell_quote(arg));
    }
    command
}

pub fn failure(output: &RawOutput) -> AppError {
    let detail = output.stderr.trim();
    if detail.contains("No space left") {
        AppError::new("full", "서버의 디스크가 가득 찼습니다.")
    } else if detail.contains("Permission denied") {
        AppError::new("denied", "권한이 없습니다. 접속한 사용자가 읽거나 바꿀 수 없는 파일이 있습니다.")
    } else {
        failed(format!("서버에서 처리하지 못했습니다. {}", detail.lines().next().unwrap_or("")))
    }
}

/// 겹치지 않는 이름. 같은 폴더에 복사하면 Windows처럼 '- 복사본'을 붙인다.
fn numbered(name: &str, is_dir: bool, copy: bool, n: usize) -> String {
    let dot = if is_dir { None } else { name.rfind('.').filter(|i| *i > 0) };
    let (stem, extension) = name.split_at(dot.unwrap_or(name.len()));
    match (copy, n) {
        (true, 1) => format!("{stem} - 복사본{extension}"),
        (true, n) => format!("{stem} - 복사본 ({n}){extension}"),
        (false, n) => format!("{stem} ({}){extension}", n + 1),
    }
}

pub async fn free_name(sftp: &SftpSession, dir: &SftpString, name: &str, is_dir: bool, copy: bool) -> Result<String> {
    for n in 1..1000 {
        let candidate = numbered(name, is_dir, copy, n);
        if lstat(sftp, &join(dir, candidate.as_bytes())).await?.is_none() {
            return Ok(candidate);
        }
    }
    Err(failed("비슷한 이름의 파일이 너무 많습니다."))
}

pub struct Paste<'a> {
    pub from: &'a str,
    pub names: &'a [String],
    pub to: &'a str,
    pub moving: bool,
    pub policy: Policy,
}

pub async fn paste(
    server: &Lease,
    sftp: &SftpSession,
    job: Paste<'_>,
    cancel: &AtomicBool,
    report: impl Fn(Progress),
) -> Result<Outcome> {
    let mut outcome = Outcome::default();
    for (i, name) in job.names.iter().enumerate() {
        report(Progress { done: i as u64, total: job.names.len() as u64, name: name.clone() });
        if cancel.load(Ordering::Relaxed) {
            outcome.cancelled = true;
            break;
        }
        match paste_one(server, sftp, &job, check_name(name)?, cancel).await {
            Ok(done) => outcome.files += usize::from(done),
            Err(e) if e.code == "cancelled" => {
                outcome.cancelled = true;
                break;
            }
            Err(e) if e.code == "lost" => return Err(e),
            Err(e) => {
                let stop = e.code == "full";
                outcome.failed.push(Failure { name: name.clone(), message: e.message });
                if stop {
                    break;
                }
            }
        }
    }
    Ok(outcome)
}

/// 건너뛰었으면 false
async fn paste_one(
    server: &Lease,
    sftp: &SftpSession,
    job: &Paste<'_>,
    name: &str,
    cancel: &AtomicBool,
) -> Result<bool> {
    let to: SftpString = job.to.into();
    let source = join(&job.from.into(), name.as_bytes());
    let meta = lstat(sftp, &source).await?.ok_or_else(|| AppError::new("missing", "원본이 없습니다."))?;
    let same_folder = job.from == job.to;
    if same_folder && job.moving {
        return Ok(false);
    }
    if meta.is_dir() {
        let inside = [source.as_bytes(), b"/"].concat();
        if to.as_bytes() == source.as_bytes() || to.as_bytes().starts_with(&inside) {
            return Err(failed("폴더를 그 폴더 안으로 복사하거나 옮길 수 없습니다."));
        }
    }
    let mut target = join(&to, name.as_bytes());
    let mut how = "new";
    if let Some(existing) = lstat(sftp, &target).await? {
        if same_folder || job.policy == Policy::KeepBoth {
            target = join(&to, free_name(sftp, &to, name, meta.is_dir(), same_folder).await?.as_bytes());
        } else if job.policy == Policy::Skip {
            return Ok(false);
        } else if existing.is_dir() != meta.is_dir() {
            return Err(failed("같은 이름의 파일과 폴더는 서로 덮어쓸 수 없습니다."));
        } else {
            how = if meta.is_dir() { "merge" } else { "replace" };
        }
    }
    // 같은 디스크 안의 이동은 이름만 바꾸면 된다. 다른 디스크면 실패하므로 복사해서 옮긴다.
    if job.moving && how == "new" {
        match sftp.rename(&source, &target).await.map_err(explain) {
            Ok(()) => return Ok(true),
            Err(e) if e.code != "failed" => return Err(e),
            Err(_) => {}
        }
    }
    let part = join(&to, format!(".vt-{}.part", uuid::Uuid::new_v4().simple()).as_bytes());
    let text = |p: &SftpString| String::from_utf8_lossy(p.as_bytes()).into_owned();
    let moving = if job.moving { "yes" } else { "no" };
    let command = script(COPY, &[&text(&source), &text(&target), &text(&part), how, moving]);
    let output = server.run_with(&command, b"", 1 << 16, None, Some(cancel)).await?;
    match output.status {
        Some(0) => Ok(true),
        _ if cancel.load(Ordering::Relaxed) => Err(AppError::new("cancelled", "취소했습니다.")),
        Some(41) => Err(AppError::new("exists", "그사이 같은 이름의 파일이 생겼습니다.")),
        Some(42) => Err(failed("원본과 대상이 같은 파일입니다.")),
        _ => Err(failure(&output)),
    }
}

#[derive(Serialize)]
pub struct Found {
    /// name은 dir에서부터의 경로다.
    entries: Vec<Entry>,
    /// 너무 많거나 오래 걸려 중간에 멈췄다.
    partial: bool,
}

/// $1 폴더, $2 패턴, $3 최대 개수. /proc 같은 가상 폴더는 건너뛴다.
const FIND: &str = r#"timeout 15 find "$1" -mindepth 1 \( -fstype proc -o -fstype sysfs \) -prune -o -iname "$2" -printf '%y%Y %s %T@ %P\0' 2>/dev/null | head -z -n "$3""#;

fn pattern(query: &str) -> String {
    let mut pattern = String::from("*");
    for c in query.chars() {
        if r"*?[]\".contains(c) {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('*');
    pattern
}

fn parse_found(line: &[u8]) -> Option<Entry> {
    let mut fields = line.splitn(4, |b| *b == b' ');
    let mut text = || std::str::from_utf8(fields.next()?).ok();
    let (kinds, size, modified) = (text()?, text()?, text()?);
    let name = fields.next()?;
    Some(Entry {
        usable: std::str::from_utf8(name).is_ok(),
        name: String::from_utf8_lossy(name).into_owned(),
        is_dir: kinds.ends_with('d'),
        is_link: kinds.starts_with('l'),
        size: size.parse().ok()?,
        modified: modified.split('.').next()?.parse().ok(),
    })
}

pub async fn search(server: &Lease, dir: &str, query: &str) -> Result<Found> {
    let query = query.trim();
    if query.is_empty() {
        return Err(AppError::new("invalid", "찾을 이름을 입력하세요."));
    }
    let start = std::time::Instant::now();
    let command = script(FIND, &[dir, &pattern(query), &(MAX_FOUND + 1).to_string()]);
    let output = server.run_with(&command, b"", 16 << 20, Some(Duration::from_secs(25)), None).await?;
    let mut entries: Vec<_> = output.stdout.split(|b| *b == 0).filter_map(parse_found).collect();
    let partial = entries.len() > MAX_FOUND || start.elapsed() >= Duration::from_secs(15);
    entries.truncate(MAX_FOUND);
    Ok(Found { entries, partial })
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Properties {
    mode: u32,
    owner: String,
    group: String,
    size: u64,
    modified: i64,
    kind: String,
    /// 접속한 사용자가 권한을 바꿀 수 있다.
    mine: bool,
    target: Option<String>,
}

const STAT: &str = r#"stat -c '%a/%U/%G/%s/%Y/%F' -- "$1" || exit 1
me=$(id -u); [ "$me" = 0 ] || [ "$me" = "$(stat -c %u -- "$1")" ] && echo yes || echo no
[ ! -L "$1" ] || readlink -- "$1""#;

fn parse_properties(text: &str) -> Option<Properties> {
    let mut lines = text.splitn(3, '\n');
    let mut fields = lines.next()?.splitn(6, '/');
    let mut next = || fields.next();
    Some(Properties {
        mode: u32::from_str_radix(next()?, 8).ok()?,
        owner: next()?.into(),
        group: next()?.into(),
        size: next()?.parse().ok()?,
        modified: next()?.parse().ok()?,
        kind: next()?.into(),
        mine: lines.next()? == "yes",
        target: lines.next().map(|t| t.trim_end_matches('\n').to_owned()).filter(|t| !t.is_empty()),
    })
}

pub async fn properties(server: &Lease, path: &str) -> Result<Properties> {
    let output = server.run(&script(STAT, &[path]), b"", 1 << 16).await?;
    if output.status == Some(1) {
        return Err(failure(&output));
    }
    parse_properties(&String::from_utf8_lossy(&output.stdout)).ok_or_else(|| failure(&output))
}

/// 폴더 안의 파일을 모두 더한 크기. 읽을 수 없는 곳이 있거나 오래 걸리면 None
pub async fn folder_size(server: &Lease, path: &str) -> Result<Option<u64>> {
    let output = server.run(&script(r#"timeout 15 du -sb -- "$1""#, &[path]), b"", 1 << 16).await?;
    let text = String::from_utf8_lossy(&output.stdout);
    Ok((output.status == Some(0)).then(|| text.split('\t').next()?.parse().ok()).flatten())
}

pub async fn set_mode(sftp: &SftpSession, path: &str, mode: u32) -> Result<()> {
    let path = path.into();
    // SFTP는 링크를 따라가 엉뚱한 파일의 권한을 바꾼다.
    if lstat(sftp, &path).await?.is_some_and(|m| m.is_symlink()) {
        return Err(AppError::new("invalid", "링크의 권한은 바꿀 수 없습니다."));
    }
    let mode = FileAttributes { permissions: Some(mode & 0o7777), ..FileAttributes::empty() };
    sftp.set_metadata(path, mode).await.map_err(explain)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_are_named_like_windows() {
        for (name, is_dir, copy, n, expected) in [
            ("a.txt", false, true, 1, "a - 복사본.txt"),
            ("a.txt", false, true, 2, "a - 복사본 (2).txt"),
            ("a.txt", false, false, 1, "a (2).txt"),
            ("v1.2", true, true, 1, "v1.2 - 복사본"),
            (".bashrc", false, true, 1, ".bashrc - 복사본"),
        ] {
            assert_eq!(numbered(name, is_dir, copy, n), expected);
        }
    }

    #[test]
    fn search_text_is_not_a_pattern() {
        assert_eq!(pattern(r"a*[1]\"), r"*a\*\[1\]\\*");
    }

    #[test]
    fn reads_find_and_stat_output() {
        let found = parse_found("ld 12 1700000000.5 하위/빈 폴더".as_bytes()).unwrap();
        assert_eq!((found.name.as_str(), found.is_dir, found.is_link), ("하위/빈 폴더", true, true));
        assert_eq!((found.size, found.modified), (12, Some(1_700_000_000)));
        assert!(parse_found(b"").is_none());
        let p = parse_properties("4755/root/adm/10/1700000000/symbolic link\nno\n/a b\n").unwrap();
        assert_eq!((p.mode, p.group.as_str(), p.mine), (0o4755, "adm", false));
        assert_eq!(p.target.as_deref(), Some("/a b"));
        assert_eq!(parse_properties("644/a/a/0/1/regular file\nyes\n").unwrap().target, None);
    }
}
