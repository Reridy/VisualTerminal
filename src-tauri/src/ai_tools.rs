//! AI가 쓰는 도구가 서버에서 하는 일. 무엇을 허용할지는 ai.rs가 먼저 판단하고 부른다.
//! 읽기는 정해진 스크립트만 실행한다. AI가 준 값은 스크립트의 인자로만 들어간다.

use std::{sync::atomic::{AtomicBool, Ordering}, time::{Duration, Instant}};

use serde_json::{json, Value};

use crate::{
    error::{AppError, Result},
    files::{failed, turns_text},
    ops::script,
    packages,
    session::{Lease, RawOutput, Rest},
};

/// 파일을 한 번에 읽는 양
const READ: usize = 50_000;
const MAX_ENTRIES: usize = 500;
const MAX_COMMAND: usize = 4000;
/// 명령 결과에서 AI에 보내는 양. 넘으면 가운데를 뺀다.
const MAX_STDOUT: usize = 40_000;
const MAX_STDERR: usize = 10_000;
const COMMAND_SECONDS: u64 = 120;

const SECRET_FILE: &str = "비밀번호나 개인 키가 들어 있는 것으로 알려진 파일이라 AI에 보여주지 않습니다.";

// ---------- 글자 다루기 ----------

/// 눈에 보이지 않거나 다른 글자처럼 보이는 문자
fn hidden(c: char) -> bool {
    c.is_control()
        || turns_text(c)
        || (c.is_whitespace() && c != ' ')
        || matches!(c, '\u{ad}' | '\u{34f}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}' | '\u{180b}'..='\u{180f}'
            | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{2800}' | '\u{3164}'
            | '\u{fe00}'..='\u{fe0f}' | '\u{feff}' | '\u{ffa0}' | '\u{fff0}'..='\u{fffb}' | '\u{e0000}'..='\u{e0fff}')
}

/// AI 앱이 준 글을 화면과 기록에 쓸 수 있게 한 줄로 줄인다.
pub fn clean(text: &str, max: usize) -> String {
    let mut short: String = text.chars().take(max).map(|c| if hidden(c) { ' ' } else { c }).collect();
    if text.chars().nth(max).is_some() {
        short.push('…');
    }
    short.trim().to_owned()
}

/// 가운데를 빼서 max 바이트 안팎으로 줄인다. 오류는 대개 끝에 있어 앞과 뒤를 모두 남긴다.
fn clip(text: &str, max: usize) -> String {
    cut(text, max, 0)
}

/// 이미 버린 바이트가 있으면 뺀 양에 더해 알린다.
fn cut(text: &str, max: usize, dropped: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let (head, tail) = (text.floor_char_boundary(max / 2), text.ceil_char_boundary(text.len() - max / 2));
    format!("{}\n\n[… 너무 길어 가운데 {}바이트를 뺐습니다 …]\n\n{}", &text[..head], tail - head + dropped, &text[tail..])
}

/// 앞부분과, 정한 양을 넘어 끝만 남긴 부분을 합쳐 줄인다.
fn join(start: &[u8], rest: &Rest, max: usize) -> String {
    cut(&String::from_utf8_lossy(&[start, &rest.tail].concat()), max, rest.dropped)
}

/// 어떤 결과에든 개인 키가 섞여 있으면 가린다.
pub fn without_keys(text: String) -> String {
    const END: &str = "PRIVATE KEY-----";
    let mut rest = text.as_str();
    let mut shown = String::new();
    while let Some(at) = rest.find("-----BEGIN ") {
        let Some(title) = rest[at..].find(END).filter(|n| !rest[at..at + n].contains('\n')) else {
            shown.push_str(&rest[..at + 11]);
            rest = &rest[at + 11..];
            continue;
        };
        shown.push_str(&rest[..at]);
        shown.push_str("[개인 키를 가렸습니다]");
        let body = &rest[at + title + END.len()..];
        rest = body.find(END).map_or("", |end| &body[end + END.len()..]);
    }
    shown + rest
}

// ---------- 읽기 ----------

async fn read(server: &Lease, body: &str, args: &[&str]) -> Result<RawOutput> {
    server.run_with(&script(body, args), &b""[..], 4 << 20, Some(Duration::from_secs(30)), None).await
}

fn text(output: RawOutput) -> Result<String> {
    match output.status {
        Some(0) => Ok(String::from_utf8_lossy(&output.stdout).into_owned()),
        Some(40) => Err(AppError::new("unsupported", "이 서버는 systemd를 쓰지 않아 서비스를 볼 수 없습니다.")),
        _ => Err(failed(format!("서버에서 읽지 못했습니다. {}", clip(output.stderr.trim(), 1000)))),
    }
}

pub async fn services(server: &Lease, failed_only: bool) -> Result<String> {
    const LIST: &str = r#"command -v systemctl >/dev/null || exit 40
timeout 20 systemctl list-units --type=service --all --plain --no-legend --no-pager ${1:+"$1"}"#;
    let found = text(read(server, LIST, &[if failed_only { "--state=failed" } else { "" }]).await?)?;
    let (found, missing) = installed(&found);
    let note = if missing > 0 { format!("(설치되지 않은 서비스 {missing}개는 뺐습니다.)\n") } else { String::new() };
    if found.is_empty() {
        return Ok(format!("{note}{}", if failed_only { "실패한 서비스가 없습니다." } else { "서비스가 없습니다." }));
    }
    Ok(format!("{note}이름 LOAD ACTIVE SUB 설명\n{}", clip(&found, READ)))
}

/// 다른 서비스가 이름만 언급할 뿐 설치되지 않은 것을 빼고, 몇 개를 뺐는지 센다.
/// 설치 파일이 지워졌어도 실행 중이거나 실패한 것은 남긴다.
fn installed(list: &str) -> (String, usize) {
    let lines: Vec<_> = list.lines().filter(|l| !l.trim().is_empty()).collect();
    let kept: Vec<_> = lines.iter().copied().filter(|line| {
        let mut columns = line.split_whitespace().skip(1);
        (columns.next(), columns.next()) != (Some("not-found"), Some("inactive"))
    }).collect();
    (kept.join("\n"), lines.len() - kept.len())
}

/// 빈칸이나 *처럼 여러 서비스를 뜻하거나, 옵션으로 읽힐 수 있는 이름은 거절한다.
pub fn check_service(name: &str) -> Result<()> {
    let ok = |c: char| c.is_ascii_alphanumeric() || "@._:-\\".contains(c);
    if name.is_empty() || name.len() > 255 || name.starts_with('-') || !name.chars().all(ok) {
        return Err(AppError::new("invalid", "서비스 이름이 올바르지 않습니다. 예: nginx.service"));
    }
    Ok(())
}

pub async fn logs(server: &Lease, service: Option<&str>, lines: u64, errors_only: bool) -> Result<String> {
    // systemctl status는 실행 명령 전체를 보여주고, 거기에는 비밀번호가 섞일 수 있어 쓰지 않는다.
    // 접속한 계정이 로그를 다 볼 수 없으면 journalctl이 오류 출력으로 알려 준다.
    const LOGS: &str = r#"command -v journalctl >/dev/null || exit 40
if [ -n "$1" ]; then
  timeout 10 systemctl show --no-pager -p Id,LoadState,ActiveState,SubState,Result,ExecMainStatus,NRestarts,ActiveEnterTimestamp -- "$1"
  echo
fi
timeout 20 journalctl --no-pager -q -o short-iso -n "$2" ${1:+-u "$1"} ${3:+-p "$3"} 2>&1"#;
    if let Some(name) = service {
        check_service(name)?;
    }
    let lines = lines.clamp(1, 1000).to_string();
    let found = text(read(server, LOGS, &[service.unwrap_or(""), &lines, if errors_only { "err" } else { "" }]).await?)?;
    if found.trim().is_empty() {
        return Ok("로그가 없습니다. 접속한 계정이 시스템 로그를 볼 권한이 없을 수도 있습니다(adm 그룹).".into());
    }
    Ok(clip(&found, READ))
}

pub async fn packages(server: &Lease, updates: bool, query: &str) -> Result<String> {
    let all = serde_json::to_value(packages::list(server).await?).map_err(|e| failed(e.to_string()))?;
    if updates {
        return Ok(json!({
            "updates": all["updates"], "last_checked_unix": all["checked"],
            "reboot_required": all["reboot"], "broken_packages": all["broken"],
        }).to_string());
    }
    let query = query.trim().to_lowercase();
    let has = |p: &Value, key: &str| p[key].as_str().is_some_and(|s| s.to_lowercase().contains(&query));
    let found: Vec<_> = all["installed"].as_array().into_iter().flatten()
        .filter(|p| if query.is_empty() { p["chosen"] == true } else { has(p, "name") || has(p, "summary") })
        .map(|p| json!({ "name": p["name"], "version": p["version"], "summary": p["summary"] }))
        .collect();
    let shown = &found[..found.len().min(MAX_ENTRIES)];
    Ok(json!({ "installed": shown, "total": found.len() }).to_string())
}

// ---------- 파일 ----------

/// 폴더 안의 경로인지. 둘 다 정리된 전체 경로여야 한다.
fn inside(path: &str, folder: &str) -> bool {
    // 서버 전체를 허용하는 것은 허용 범위를 두지 않는 것과 같다.
    folder != "/" && path.strip_prefix(folder).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// 전체 경로를 정리한다. 전체 경로가 아니거나 보이지 않는 문자가 있으면 없다.
pub fn tidy(path: &str) -> Option<String> {
    let path = path.trim();
    if !path.starts_with('/') || path.split('/').any(|p| p == "..") || path.chars().any(hidden) {
        return None;
    }
    let parts: Vec<_> = path.split('/').filter(|p| !p.is_empty() && *p != ".").collect();
    Some(format!("/{}", parts.join("/")))
}

/// 허용할 폴더를 정리한다. 전체 경로가 아니거나 서버 전체면 거절한다.
pub fn check_folder(path: &str) -> Result<String> {
    let path = tidy(path).ok_or_else(|| AppError::new("invalid", "폴더는 /로 시작하는 전체 경로로 적어 주세요. 예: /var/www"))?;
    if path == "/" {
        return Err(AppError::new("invalid", "서버 전체(/)는 허용할 수 없습니다. 필요한 폴더만 골라 주세요."));
    }
    if system(&path) {
        return Err(AppError::new("invalid", SYSTEM));
    }
    Ok(path)
}

const SYSTEM: &str = "/proc, /sys, /dev에는 실행 중인 프로그램의 비밀이 드러날 수 있어 AI에 보여주지 않습니다.";

fn system(path: &str) -> bool {
    ["/proc", "/sys", "/dev"].iter().any(|f| inside(path, f))
}

/// 허용한 폴더 밖이라는 오류의 code. 사용자에게 물어볼지 정할 때 본다.
pub const OUTSIDE: &str = "outside";

fn outside() -> AppError {
    AppError::new(OUTSIDE, "사용자가 허용한 폴더 밖입니다. 필요하면 사용자에게 VisualTerminal의 'AI 연결'에서 폴더를 추가하거나 파일 보기 범위를 바꿔 달라고 하세요.")
}

/// 어디까지 볼 수 있는지
pub enum Scope<'a> {
    Folders(&'a [String]),
    /// 사용자가 이번만 허락한 실제 위치 하나
    Only(&'a str),
    Everywhere,
}

impl Scope<'_> {
    fn folders(&self) -> &[String] {
        if let Self::Folders(folders) = self { folders } else { &[] }
    }

    /// folders는 허용한 폴더의 위치들이다.
    fn check(&self, path: &str, folders: &[String]) -> Result<()> {
        let ok = match self {
            Self::Folders(_) => folders.iter().any(|f| inside(path, f)),
            Self::Only(only) => path == *only,
            Self::Everywhere => true,
        };
        if !ok {
            return Err(outside());
        }
        check_known(path)
    }
}

/// 범위와 상관없이 늘 막는 곳
fn check_known(path: &str) -> Result<()> {
    if system(path) {
        return Err(AppError::new("denied", SYSTEM));
    }
    if secret(path) {
        return Err(AppError::new("denied", SECRET_FILE));
    }
    Ok(())
}

/// AI가 보려는 것
pub struct Look<'a> {
    pub path: &'a str,
    /// 폴더면 안의 목록을, 아니면 파일의 offset부터 본다.
    pub folder: bool,
    pub offset: i64,
}

/// 본 것의 실제 위치와 AI에 보낼 글
pub struct Seen {
    pub real: String,
    pub text: String,
}

pub async fn look(server: &Lease, look: &Look<'_>, scope: &Scope<'_>) -> Result<Seen> {
    if look.folder { folder(server, look.path, scope).await } else { file(server, look.path, look.offset, scope).await }
}

/// 사용자에게 물어볼 수 있게 실제 위치를 찾는다. 볼 수 없는 것이면 묻지 않고 거절한다.
pub async fn locate(server: &Lease, look: &Look<'_>) -> Result<String> {
    const LOCATE: &str = r#"[ -e "$1" ] || exit 43
if [ "$2" = folder ]; then [ -d "$1" ] || exit 44; [ -x "$1" ] || exit 45; else [ -f "$1" ] || exit 44; fi
[ -r "$1" ] || exit 45
readlink -z -e -- "$1""#;
    let path = check_path(look.path, &Scope::Everywhere)?;
    let output = read(server, LOCATE, &[&path, if look.folder { "folder" } else { "file" }]).await?;
    opened(&output)?;
    let real = output.stdout.strip_suffix(b"\0").and_then(|p| std::str::from_utf8(p).ok())
        // 확인 창에서 다르게 보일 수 있는 이름은 묻지 않는다.
        .filter(|p| tidy(p).as_deref() == Some(*p))
        .ok_or_else(|| AppError::new("invalid", "이름에 보이지 않는 문자가 있어 보여주지 않습니다."))?;
    check_known(real)?;
    Ok(real.to_owned())
}

/// 계속 허용할 때 추가할 폴더. 서버 전체가 되면 없다.
pub fn folder_of(real: &str, folder: bool) -> Option<String> {
    check_folder(if folder { real } else { real.rsplit_once('/')?.0 }).ok()
}

/// 비밀이 든 것으로 알려진 파일이나 폴더. 이름만 보므로 모두 걸러내지는 못한다.
fn secret(path: &str) -> bool {
    path.split('/').any(|part| {
        let name = part.to_lowercase();
        let starts = |list: &[&str]| list.iter().any(|p| name.starts_with(p));
        let ends = |list: &[&str]| list.iter().any(|p| name.ends_with(p));
        matches!(
            name.as_str(),
            ".ssh" | ".gnupg" | ".aws" | ".azure" | ".kube" | ".docker" | ".password-store" | ".netrc" | ".pgpass"
                | ".my.cnf" | ".npmrc" | ".pypirc" | ".htpasswd" | "shadow" | "shadow-" | "gshadow" | "gshadow-"
                | "wp-config.php" | "credentials" | "secrets" | "passwd-s3fs" | "debian.cnf" | "krb5.keytab"
        ) || starts(&[".env", ".git-credentials", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "ssh_host_", "credentials.", "secrets.", "secret."])
            || ends(&[".env", "_history", ".key", ".pem", ".p12", ".pfx", ".ppk", ".jks", ".keystore", ".kdbx", ".keytab"])
    })
}

/// 서버에 묻기 전에 글자만으로 거른다. 허용한 폴더 밖에 무엇이 있는지도 알려주지 않기 위해서다.
fn check_path(path: &str, scope: &Scope) -> Result<String> {
    let path = tidy(path).ok_or_else(|| AppError::new("invalid", "/로 시작하는 전체 경로로 요청하세요."))?;
    scope.check(&path, scope.folders())?;
    Ok(path)
}

/// 허용한 폴더의 실제 위치들, 연 것의 실제 위치, 나머지 출력
fn split(output: &[u8]) -> Option<(Vec<String>, String, &[u8])> {
    let mut rest = output;
    let mut next = || {
        let end = rest.iter().position(|b| *b == 0)?;
        let item = String::from_utf8(rest[..end].to_vec()).ok()?;
        rest = &rest[end + 1..];
        Some(item)
    };
    let mut folders = vec![];
    loop {
        match next()? {
            end if end.is_empty() => break,
            folder => folders.push(folder),
        }
    }
    let real = next()?;
    Some((folders, real, rest))
}

fn opened(output: &RawOutput) -> Result<()> {
    match output.status {
        Some(0) => Ok(()),
        Some(43) => Err(AppError::new("not_found", "없는 파일이나 폴더입니다.")),
        Some(44) => Err(AppError::new("invalid", "일반 파일이 아닙니다.")),
        Some(45) => Err(AppError::new("denied", "접속한 계정이 읽을 권한이 없습니다.")),
        _ => Err(failed(format!("서버에서 읽지 못했습니다. {}", clip(output.stderr.trim(), 1000)))),
    }
}

/// 연 것이 정말 볼 수 있는 곳에 있는지 확인하고 나머지 출력을 돌려준다.
fn confirm<'a>(output: &'a RawOutput, scope: &Scope) -> Result<(String, &'a [u8])> {
    opened(output)?;
    let (folders, real, rest) = split(&output.stdout).ok_or_else(|| failed("서버의 답을 읽지 못했습니다."))?;
    scope.check(&real, &folders)?;
    Ok((real, rest))
}

const FOLDERS: &str = r#"for d; do [ -d "$d" ] && readlink -z -e -- "$d"; done
printf '\0'
"#;

async fn folder(server: &Lease, path: &str, scope: &Scope<'_>) -> Result<Seen> {
    let path = check_path(path, scope)?;
    // 폴더 안으로 들어간 뒤 그 자리의 위치를 물어보므로, 도중에 링크를 바꿔도 다른 곳을 보여주지 않는다.
    let body = format!(
        r#"p=$1; shift
[ -d "$p" ] || {{ [ -e "$p" ] && exit 44; exit 43; }}
[ -r "$p" ] && [ -x "$p" ] || exit 45
{FOLDERS}cd -P -- "$p" || exit 1
readlink -z /proc/self/cwd
timeout 20 find . -mindepth 1 -maxdepth 1 -printf '%y%Y\t%s\t%TY-%Tm-%Td %TH:%TM\t%f\0' | head -z -n {}"#,
        MAX_ENTRIES + 1
    );
    let args: Vec<&str> = std::iter::once(path.as_str()).chain(scope.folders().iter().map(String::as_str)).collect();
    let output = read(server, &body, &args).await?;
    let (real, rest) = confirm(&output, scope)?;
    let mut entries: Vec<_> = rest.split(|b| *b == 0).filter_map(|line| entry(&real, &String::from_utf8_lossy(line))).collect();
    let partial = entries.len() > MAX_ENTRIES;
    entries.truncate(MAX_ENTRIES);
    entries.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    let text = json!({ "path": real, "entries": entries, "partial": partial }).to_string();
    Ok(Seen { real, text })
}

fn entry(folder: &str, line: &str) -> Option<Value> {
    let mut fields = line.splitn(4, '\t');
    let (kind, size, modified, name) = (fields.next()?, fields.next()?, fields.next()?, fields.next()?);
    let target = match kind.get(1..)? {
        "d" => "folder",
        "f" => "file",
        _ => "other",
    };
    Some(json!({
        "name": name, "type": target, "link": kind.starts_with('l'),
        "size_bytes": size.parse::<u64>().ok()?, "modified": modified,
        "blocked": check_known(&format!("{}/{name}", folder.trim_end_matches('/'))).is_err(),
    }))
}

async fn file(server: &Lease, path: &str, offset: i64, scope: &Scope<'_>) -> Result<Seen> {
    let path = check_path(path, scope)?;
    // 연 파일의 실제 위치를 /proc에서 읽는다. 확인한 뒤 링크를 바꿔치기해도 이미 연 파일은 바뀌지 않는다.
    let body = format!(
        r#"f=$1 o=$2; shift 2
[ -f "$f" ] || {{ [ -e "$f" ] && exit 44; exit 43; }}
[ -r "$f" ] || exit 45
{FOLDERS}exec 3<"$f"
[ -f /proc/self/fd/3 ] || exit 44
readlink -z /proc/self/fd/3
size=$(stat -L -c %s /proc/self/fd/3)
case $o in
  -*) start=$((size + o)); [ "$start" -ge 0 ] || start=0 ;;
  *) start=$o ;;
esac
printf '%s %s\n' "$size" "$start"
timeout 20 tail -c +$((start + 1)) <&3 | head -c {READ}"#
    );
    let offset = offset.to_string();
    let args: Vec<&str> = [path.as_str(), &offset].into_iter().chain(scope.folders().iter().map(String::as_str)).collect();
    let output = read(server, &body, &args).await?;
    let (real, rest) = confirm(&output, scope)?;
    let bad = || failed("서버의 답을 읽지 못했습니다.");
    let line = rest.iter().position(|b| *b == b'\n').ok_or_else(bad)?;
    let numbers = std::str::from_utf8(&rest[..line]).ok().and_then(|l| l.split_once(' ')).ok_or_else(bad)?;
    let (size, start): (u64, u64) = (numbers.0.parse().map_err(|_| bad())?, numbers.1.parse().map_err(|_| bad())?);
    let bytes = &rest[line + 1..];
    let content = decode(bytes)?;
    if without_keys(content.clone()) != content || content.contains("PRIVATE KEY-----") {
        return Err(AppError::new("denied", SECRET_FILE));
    }
    let text = format!("{real} (전체 {size}바이트 중 {start}~{}바이트)\n\n{content}", start + bytes.len() as u64);
    Ok(Seen { real, text })
}

/// 중간부터 읽어 앞뒤에서 잘린 글자는 버린다.
fn decode(bytes: &[u8]) -> Result<String> {
    if bytes.contains(&0) {
        return Err(AppError::new("binary", "글자 파일이 아니라서 읽을 수 없습니다."));
    }
    let skip = bytes.iter().take(3).take_while(|b| (0x80..0xc0).contains(*b)).count();
    let rest = &bytes[skip..];
    match std::str::from_utf8(rest) {
        Ok(text) => Ok(text.to_owned()),
        Err(e) if e.error_len().is_none() => Ok(String::from_utf8_lossy(&rest[..e.valid_up_to()]).into_owned()),
        // 옛 한글 파일
        Err(_) => Ok(encoding_rs::EUC_KR.decode_without_bom_handling(bytes).0.into_owned()),
    }
}

// ---------- 명령 ----------

/// 명령의 낱말들. 따옴표와 역슬래시로 이름을 쪼갠 것도 알아보게 그것들을 지우고 한 번 더 나눈다.
fn words(command: &str) -> Vec<String> {
    let split = |text: &str| -> Vec<String> {
        text.split(|c: char| !(c.is_alphanumeric() || "_-.".contains(c)))
            .filter(|w| !w.is_empty())
            .map(str::to_owned)
            .collect()
    };
    let joined: String = command.chars().filter(|c| !"'\"\\".contains(*c)).collect();
    let mut words = split(command);
    words.extend(split(&joined));
    words
}

pub fn check_command(command: &str) -> Result<()> {
    let refuse = |why: &str| Err(AppError::new("denied", why));
    if command.trim().is_empty() {
        return refuse("명령이 비어 있습니다.");
    }
    if command.chars().count() > MAX_COMMAND {
        return refuse("명령이 너무 깁니다. 4000자 안으로 나눠 요청하세요.");
    }
    if command.chars().any(|c| hidden(c) && c != '\n' && c != '\t') {
        return refuse("눈에 보이지 않는 문자가 있어 실행하지 않습니다. 보통 글자로만 다시 쓰세요.");
    }
    const ADMIN: [&str; 7] = ["sudo", "su", "sudoedit", "doas", "pkexec", "runuser", "run0"];
    if words(command).iter().any(|w| ADMIN.contains(&w.as_str())) {
        return refuse("관리자 권한을 얻는 명령은 실행하지 않습니다. 필요하면 사용자가 터미널에서 직접 실행할 명령을 알려 주세요.");
    }
    Ok(())
}

/// 확인 창에 보여줄 경고. 흔한 형태만 알아본다.
pub fn warnings(command: &str) -> Vec<&'static str> {
    let words = words(command);
    let any = |list: &[&str]| words.iter().any(|w| list.contains(&w.as_str()));
    let all = |list: &[&str]| list.iter().all(|l| words.iter().any(|w| w == l));
    // 오류 출력을 합치거나 버리는 것은 파일을 덮어쓰지 않는다.
    let plain = command.replace(' ', "").replace(">&1", "").replace(">&2", "").replace("&>/dev/null", "").replace(">/dev/null", "").replace(">>", "");
    let checks = [
        (any(&["rm", "rmdir", "unlink", "shred", "-delete"]), "파일을 지웁니다."),
        (plain.contains('>') || any(&["truncate", "tee", "dd", "mv", "cp"]) || all(&["sed", "-i"]),
            "파일을 덮어쓰거나 옮길 수 있습니다."),
        (any(&["reboot", "shutdown", "poweroff", "halt"]), "서버를 끄거나 다시 시작합니다."),
        (any(&["kill", "pkill", "killall"]), "실행 중인 프로그램을 끝냅니다."),
        (any(&["systemctl", "service"]) && any(&["stop", "restart", "disable", "mask", "kill"]), "서비스를 멈추거나 다시 시작합니다."),
        (any(&["chmod", "chown", "chgrp", "setfacl"]), "파일의 권한이나 주인을 바꿉니다."),
        (all(&["git", "reset"]) || all(&["git", "clean"]) || all(&["git", "checkout"]), "저장하지 않은 변경이 사라질 수 있습니다."),
        (any(&["curl", "wget", "nc", "ncat", "scp", "sftp", "rsync", "ssh", "ftp"]) || command.contains("/dev/tcp/"),
            "인터넷이나 다른 서버로 내용을 보내거나 받을 수 있습니다."),
        (any(&["docker", "podman", "lxc", "crontab", "at", "systemd-run"]), "컨테이너나 예약 작업을 다룹니다. 나중에도 실행되거나 관리자 권한을 얻을 수 있습니다."),
        (any(&["eval", "base64", "xxd", "python", "python3", "perl", "ruby", "node", "php"]), "다른 프로그램 코드를 실행합니다. 내용을 확인하세요."),
        (command.split('/').any(|p| secret(p.split_whitespace().next().unwrap_or(""))), "비밀번호나 키가 든 파일을 다룰 수 있습니다."),
    ];
    checks.into_iter().filter_map(|(hit, why)| hit.then_some(why)).collect()
}

/// 확인을 받기 전에 실행할 수 있는 서버인지 본다.
pub async fn can_run(server: &Lease) -> Result<()> {
    const CHECK: &str = r#"[ "$(id -u)" != 0 ] || exit 41
setpriv --no-new-privs true && command -v timeout >/dev/null || exit 42"#;
    match read(server, CHECK, &[]).await?.status {
        Some(0) => Ok(()),
        Some(41) => Err(AppError::new("denied", "root로 접속한 서버에서는 명령을 실행하지 않습니다.")),
        _ => Err(AppError::new("unsupported", "이 서버에는 관리자 권한을 막는 도구(setpriv)가 없어 명령을 실행하지 않습니다.")),
    }
}

/// $1 명령. TERM을 받으면 명령에 넘기고 끝날 때까지 기다린다.
/// no-new-privs를 켜면 sudo를 부르는 데 성공해도 커널이 권한을 올려 주지 않는다.
const RUN: &str = r#"[ "$(id -u)" != 0 ] || exit 41
p=
trap '[ -z "$p" ] || kill -TERM "$p" 2>/dev/null' TERM HUP INT
shell=$(command -v bash || echo sh)
timeout -k 5 120 setpriv --no-new-privs "$shell" -c "$1" </dev/null &
p=$!
wait "$p"; s=$?
while kill -0 "$p" 2>/dev/null; do wait "$p"; s=$?; done
exit "$s""#;

pub struct Ran {
    pub text: String,
    /// 기록에 남길 짧은 결과
    pub result: String,
}

pub async fn run(server: &Lease, command: &str, stop: &AtomicBool) -> Result<Ran> {
    let start = Instant::now();
    let limit = Duration::from_secs(COMMAND_SECONDS + 15);
    let output = server.run_with(&script(RUN, &[command]), &b""[..], 1 << 20, Some(limit), Some(stop)).await;
    let stopped = stop.load(Ordering::Relaxed);
    let output = match output {
        Ok(output) => output,
        Err(e) if e.code == "lost" => return Err(e),
        Err(_) => {
            let why = "멈추려 했지만 서버에서 정말 멈췄는지 확인하지 못했습니다. 시스템 화면에서 확인해 주세요.";
            return Ok(Ran { text: why.into(), result: "멈췄는지 확인하지 못함".into() });
        }
    };
    let (head, result) = if stopped {
        ("사용자가 명령을 멈췄습니다.".to_owned(), "멈춤".to_owned())
    } else if start.elapsed() >= Duration::from_secs(COMMAND_SECONDS) {
        ("2분이 지나 명령을 멈췄습니다.".to_owned(), "2분이 지나 멈춤".to_owned())
    } else {
        match output.status {
            Some(code) => (format!("종료 코드: {code}"), if code == 0 { "성공".into() } else { format!("실패(종료 코드 {code})") }),
            None => ("명령이 신호를 받아 끝났거나 연결이 끊겼습니다.".to_owned(), "결과를 알 수 없음".to_owned()),
        }
    };
    let stdout = join(&output.stdout, &output.stdout_rest, MAX_STDOUT);
    let stderr = join(output.stderr.as_bytes(), &output.stderr_rest, MAX_STDERR);
    Ok(Ran { text: format!("{head}\n\n[표준 출력]\n{stdout}\n\n[오류 출력]\n{stderr}"), result })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_allowed_folders() {
        let folders = ["/srv/app".to_owned()];
        let ok = |p: &str| check_path(p, &Scope::Folders(&folders)).is_ok();
        assert!(ok("/srv/app") && ok("/srv/app/a.txt") && ok("/srv//app/./a"));
        for bad in ["/srv/application", "/srv", "/srv/app/../x", "srv/app", "/srv/app/.env", "/srv/app/.ssh/config", "/srv/app/Server.KEY"] {
            assert!(!ok(bad), "{bad}");
        }
        assert!(check_folder("/").is_err() && check_folder("//.").is_err() && check_folder("~/a").is_err());
        assert_eq!(check_folder(" /var/www/ ").unwrap(), "/var/www");
    }

    #[test]
    fn some_places_are_never_shown() {
        let all = |p: &str| check_path(p, &Scope::Everywhere);
        assert!(all("/").is_ok() && all("/etc/hosts").is_ok() && all("/devices").is_ok());
        for bad in ["/proc/1/environ", "/sys", "//dev/./sda", "/home/a/.ssh/id_rsa", "/etc/shadow", "/opt/app/.env", "/etc/../proc/1/environ"] {
            assert!(all(bad).is_err(), "{bad}");
        }
        let real = |real: &str| RawOutput { status: Some(0), stdout: format!("\0{real}\0x").into_bytes(), ..Default::default() };
        assert!(confirm(&real("/etc/hosts"), &Scope::Everywhere).is_ok());
        assert!(confirm(&real("/proc/1/environ"), &Scope::Everywhere).is_err());
        // 이번만 허락한 뒤 링크를 바꾸면 열리지 않는다.
        assert!(confirm(&real("/srv/a"), &Scope::Only("/srv/a")).is_ok());
        assert_eq!(confirm(&real("/srv/b"), &Scope::Only("/srv/a")).unwrap_err().code, OUTSIDE);
        assert_eq!(folder_of("/srv/a/x.txt", false).as_deref(), Some("/srv/a"));
        assert_eq!((folder_of("/x.txt", false), folder_of("/", true)), (None, None));
        assert!(check_folder("/proc/1").is_err());
    }

    #[test]
    fn only_installed_services() {
        let list = "nginx.service loaded active running 웹 not-found inactive\nold.service not-found inactive dead old.service\n\
            cron.service loaded inactive dead Cron\ngone.service not-found failed failed gone.service\n\n";
        let (kept, missing) = installed(list);
        assert_eq!(missing, 1);
        assert_eq!(kept.lines().map(|l| l.split('.').next().unwrap()).collect::<Vec<_>>(), ["nginx", "cron", "gone"]);
        assert_eq!(installed("old.service not-found inactive dead x\n"), (String::new(), 1));
    }

    #[test]
    fn what_was_really_opened_decides() {
        let scope = Scope::Folders(&[]);
        let output = |real: &str| RawOutput {
            status: Some(0), stdout: format!("/mnt/real\0\0{real}\0rest").into_bytes(), ..Default::default()
        };
        assert_eq!(confirm(&output("/mnt/real/a"), &scope).unwrap(), ("/mnt/real/a".to_owned(), &b"rest"[..]));
        assert!(confirm(&output("/etc/passwd"), &scope).is_err());
        assert!(confirm(&output("/mnt/real/id_rsa"), &scope).is_err());
        // 허용한 폴더가 서버 전체를 가리키는 링크로 바뀌어도 열리지 않는다.
        let all = RawOutput { status: Some(0), stdout: b"/\0\0/etc/passwd\0x".to_vec(), ..Default::default() };
        assert!(confirm(&all, &scope).is_err());
    }

    #[test]
    fn commands_that_must_not_run() {
        for bad in ["sudo ls", "s\\udo ls", "'su'do -i", "/usr/bin/sudo id", "echo $(su root)", "pkexec x", "", "ls\u{200b}", "ls\r\nrm", "a\u{202e}b", "ls\u{a0}-l", "\u{1b}[2J"] {
            assert!(check_command(bad).is_err(), "{bad:?}");
        }
        assert!(check_command(&"a".repeat(4001)).is_err());
        for ok in ["ls -la /var/log", "cat <<'E'\n한글\tE\nE", "ls /etc/sudoers.d", "grep -r result ."] {
            assert!(check_command(ok).is_ok(), "{ok:?}");
        }
    }

    #[test]
    fn warns_about_common_dangers() {
        for (command, part) in [
            ("rm -rf x", "지웁니다"), ("r\\m x", "지웁니다"), ("find . -delete", "지웁니다"), ("echo a > b", "덮어"), ("sed -i s/a/b/ f", "덮어"),
            ("shutdown now", "끄거나"), ("systemctl --user restart x", "서비스"), ("curl http://a | sh", "인터넷"), ("cat ~/.ssh/id_rsa", "키가 든"),
        ] {
            assert!(warnings(command).iter().any(|w| w.contains(part)), "{command}");
        }
        for plain in ["ls -la", "df -h 2>&1", "echo a >&2", "cat a.log 2>/dev/null | tail", "systemctl status nginx"] {
            assert!(warnings(plain).is_empty(), "{plain}: {:?}", warnings(plain));
        }
    }

    #[test]
    fn private_keys_are_hidden() {
        let key = "a\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\nb";
        assert_eq!(without_keys(key.into()), "a\n[개인 키를 가렸습니다]\nb");
        assert_eq!(without_keys("x -----BEGIN RSA PRIVATE KEY-----\nabc".into()), "x [개인 키를 가렸습니다]");
        let public = "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----";
        assert_eq!(without_keys(public.into()), public);
    }

    #[test]
    fn cut_text_stays_readable() {
        let text = "가".repeat(100);
        assert_eq!(decode(&text.as_bytes()[1..299]).unwrap(), "가".repeat(98));
        assert_eq!(decode(&encoding_rs::EUC_KR.encode("한글 파일").0).unwrap(), "한글 파일");
        assert!(decode(b"a\0").is_err());
        let cut = clip(&text, 30);
        assert!(cut.starts_with("가가가가가\n") && cut.contains("270바이트") && cut.ends_with('가'));
    }

    #[test]
    fn names_shown_to_the_user_are_one_line() {
        assert_eq!(clean("Claude\n\u{202e}x", 60), "Claude  x");
        assert_eq!(clean("abcd", 3), "abc…");
        assert!(check_service("nginx.service").is_ok() && check_service("a@b\\x2d.service").is_ok());
        assert!(check_service("--all").is_err() && check_service("*").is_err() && check_service("a b").is_err());
    }
}
