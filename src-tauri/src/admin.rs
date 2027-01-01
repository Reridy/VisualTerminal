//! 관리자 권한(sudo)이 필요한 파일을 읽고 저장한다.
//!
//! sudo 비밀번호는 명령줄에 넣지 않고 표준 입력으로만 보낸다. 명령줄은 서버의 다른 사용자가 볼 수 있다.

use zeroize::Zeroizing;

use crate::{
    document::{changed, too_big, version, MAX_TEXT},
    error::{AppError, Result},
    keys::shell_quote,
    ops,
    session::{Lease, RawOutput},
};

const READ: &str = r#"[ -f "$1" ] || exit 40
[ "$(stat -c %s -- "$1")" -le "$2" ] || exit 44
exec cat -- "$1""#;

/// safe $1: $1이 든 폴더와 그 상위 폴더를 root와 접속한 사용자만 바꿀 수 있는지 본다.
macro_rules! safe_folder {
    () => {
        r#"me=${SUDO_UID:-0} mine=
[ "$(id -un -- "$me")" != "$(id -gn -- "$me")" ] || mine=$(id -g -- "$me")
safe() {
  dir=$1
  while [ -n "$dir" ]; do
    dir=${dir%/*}
    [ ! -L "${dir:-/}" ] || return 1
    set -- $(stat -c '%u %g %a' -- "${dir:-/}")
    [ "$1" = 0 ] || [ "$1" = "$me" ] || return 1
    [ $((0$3 & 2)) = 0 ] || return 1
    [ $((0$3 & 020)) = 0 ] || [ "$2" = "$mine" ] || return 1
  done
}
"#
    };
}
pub(crate) use safe_folder;

/// $1 경로, $2 열었을 때의 해시(비교하지 않으면 -), $3 새 내용의 해시, $4 구분 줄, $5 검사 여부
///
/// - sudo가 비밀번호를 읽지 않는 서버에서는 비밀번호 줄이 그대로 남으므로 구분 줄까지 버린다.
/// - 새 내용은 root만 볼 수 있는 곳에 먼저 다 받아서 확인한다.
/// - 백업은 다른 폴더에 둔다. sites-enabled나 sudoers.d처럼 폴더 안의 파일을 모두 읽는 곳이 있다.
/// - root로 바꿔치기하는 것은 그 폴더를 root와 접속한 사용자만 바꿀 수 있을 때뿐이다(safe).
///   그 밖의 폴더에서는 root를 내려놓고 파일 주인의 권한으로 제자리에 쓴다(as).
const WRITE: &str = concat!(r#"set -eu
umask 077
while IFS= read -r line; do [ "$line" != "$4" ] || break; done
[ -f "$1" ] && [ ! -L "$1" ] || exit 40
"#, safe_folder!(), r#"as() { "$@"; }
if safe "$1"; then safe=yes; else
  safe=no
  owner=$(stat -c %u -- "$1") group=$(stat -c %g -- "$1")
  [ "$owner" != 0 ] || exit 46
  if known=$(id -g -- "$owner" 2>/dev/null); then
    as() { setpriv --reuid "$owner" --regid "$known" --init-groups --no-new-privs -- "$@"; }
  else
    as() { setpriv --reuid "$owner" --regid "$group" --clear-groups --no-new-privs -- "$@"; }
  fi
fi
hash() { sha256sum | cut -d" " -f1; }
new= stage=$(mktemp /tmp/.vt-XXXXXXXX)
trap 'rm -f -- "$stage" ${new:+"$new"}' EXIT
cat > "$stage"
[ "$(hash < "$stage")" = "$3" ] || exit 42
[ "$2" = - ] || [ "$(as cat -- "$1" | hash)" = "$2" ] || exit 41
case "$1" in
  /etc/sudoers|/etc/sudoers.d/*) visudo -cf "$stage" >&2 || exit 45 ;;
  /etc/ssh/sshd_config) [ "$5" = no ] || /usr/sbin/sshd -t -f "$stage" >&2 || exit 43 ;;
  /etc/fstab) [ "$5" = no ] || findmnt --verify --tab-file "$stage" >&2 || exit 43 ;;
esac
backup="/var/backups/visualterminal$1.$(date +%Y%m%d-%H%M%S)"
mkdir -p -- "$(dirname -- "$backup")"
if [ "$safe" = yes ]; then
  cp -p -- "$1" "$backup"
  new=$(mktemp -- "$(dirname -- "$1")/.vt-XXXXXXXX")
  cat -- "$stage" > "$new"
  cp --attributes-only --preserve=all -- "$1" "$new"
  touch -- "$new"
  mv -f -- "$new" "$1"
else
  put() { as sh -c 'cat > "$1"' sh "$1"; }
  as cat -- "$1" > "$backup"
  put "$1" < "$stage" && [ "$(as cat -- "$1" | hash)" = "$3" ] || { put "$1" < "$backup" || :; exit 47; }
fi
printf %s "$backup""#);

pub fn command(script: &str, args: &[&str]) -> String {
    // -k: 서버에 sudo 인증을 남기지 않는다. 같은 계정의 다른 프로그램이 이어서 쓰지 못한다.
    let mut command = format!("env LC_ALL=C sudo -k -S -p '' -- sh -c {} sh", shell_quote(script));
    for arg in args {
        command.push(' ');
        command.push_str(&shell_quote(arg));
    }
    command
}

pub fn locked() -> AppError {
    AppError::new("locked", "sudo 비밀번호가 필요합니다.")
}

/// 비밀번호를 확인하고, 맞으면 이 연결이 살아 있는 동안 잠시만 메모리에 둔다.
/// 파일 내용을 보내기 전에 따로 확인해야, 틀렸을 때 내용이 다음 비밀번호로 읽히지 않는다.
pub async fn unlock(server: &Lease, password: Zeroizing<String>) -> Result<()> {
    if password.contains(['\n', '\r', '\0']) {
        return Err(AppError::new("invalid", "비밀번호에 줄바꿈을 넣을 수 없습니다."));
    }
    let output = run(server, &password, ":", &[], b"").await?;
    if output.status == Some(0) {
        server.set_admin(Some(password));
        return Ok(());
    }
    let detail = output.stderr.trim();
    let message = if output.status == Some(127) || detail.contains("sudo': No such file") {
        "이 서버에는 sudo가 없습니다.".into()
    } else if ["not in the sudoers", "not allowed", "may not run"].iter().any(|s| detail.contains(s)) {
        "이 사용자는 관리자 권한(sudo)을 쓸 수 없습니다.".into()
    } else if ["ncorrect", "try again", "no password", "uthentication fail"].iter().any(|s| detail.contains(s)) {
        "sudo 비밀번호가 맞지 않습니다.".into()
    } else {
        format!("관리자 권한을 얻지 못했습니다. {detail}")
    };
    Err(AppError::new("sudo", message))
}

async fn run(server: &Lease, password: &str, script: &str, args: &[&str], input: &[u8]) -> Result<RawOutput> {
    let mut stdin = Zeroizing::new(Vec::with_capacity(password.len() + 1 + input.len()));
    stdin.extend_from_slice(password.as_bytes());
    stdin.push(b'\n');
    stdin.extend_from_slice(input);
    server.run(&command(script, args), &stdin, MAX_TEXT as usize + 1).await
}

pub fn refused(detail: &str) -> bool {
    ["ncorrect", "no password", "try again"].iter().any(|s| detail.contains(s))
}

/// 스크립트를 root로 실행한다. root로 접속했으면 sudo가 없는 서버도 있어 그대로 실행한다.
pub async fn run_script(server: &Lease, script: &str, args: &[&str]) -> Result<RawOutput> {
    if server.exec("id -u").await?.stdout.trim() == "0" {
        return server.run(&ops::script(script, args), b"", MAX_TEXT as usize).await;
    }
    let password = server.admin().ok_or_else(locked)?;
    let output = run(server, &password, script, args, b"").await?;
    if output.status == Some(1) && refused(&output.stderr) {
        server.set_admin(None);
        return Err(locked());
    }
    Ok(output)
}

fn check(server: &Lease, output: RawOutput) -> Result<Vec<u8>> {
    let detail = output.stderr.trim();
    Err(match output.status {
        Some(0) => return Ok(output.stdout),
        Some(40) => AppError::new("missing", "파일이 없습니다. 목록을 새로 고쳐 주세요."),
        Some(41) => changed(),
        Some(42) => AppError::new("failed", "내용이 온전히 전달되지 않아 저장하지 않았습니다. 다시 시도해 주세요."),
        Some(43) => AppError::new("check", detail),
        Some(44) => too_big(),
        Some(45) => AppError::new(
            "failed",
            format!("문법이 틀려 저장하지 않았습니다. 그대로 저장하면 sudo를 쓸 수 없게 됩니다.\n{detail}"),
        ),
        Some(46) => AppError::new(
            "failed",
            "다른 계정도 바꿀 수 있는 폴더에 있는 root의 파일이라, 안전하게 저장할 수 없어 멈췄습니다. 서버의 파일은 그대로입니다. 폴더의 주인과 권한을 확인해 주세요.",
        ),
        Some(47) => AppError::new(
            "failed",
            format!("파일 주인의 권한으로 저장하지 못해 원래 내용으로 되돌렸습니다. 파일의 권한과 남은 디스크 공간을 확인해 주세요. {detail}"),
        ),
        _ if refused(detail) => {
            server.set_admin(None);
            locked()
        }
        _ => AppError::new("failed", format!("관리자 권한으로 처리하지 못했습니다. {detail}")),
    })
}

pub async fn read(server: &Lease, path: &str) -> Result<Vec<u8>> {
    let password = server.admin().ok_or_else(locked)?;
    check(server, run(server, &password, READ, &[path, &MAX_TEXT.to_string()], b"").await?)
}

/// 원본을 백업하고 저장한 뒤 백업 위치를 돌려준다.
pub async fn write(
    server: &Lease,
    path: &str,
    bytes: &[u8],
    expected: Option<&str>,
    skip_check: bool,
) -> Result<String> {
    let password = server.admin().ok_or_else(locked)?;
    let marker = uuid::Uuid::new_v4().to_string();
    let input = [marker.as_bytes(), b"\n", bytes].concat();
    let args = [path, expected.unwrap_or("-"), &version(bytes), &marker, if skip_check { "no" } else { "yes" }];
    let backup = check(server, run(server, &password, WRITE, &args, &input).await?)?;
    Ok(String::from_utf8_lossy(&backup).into_owned())
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::{
        fs,
        io::Write,
        os::unix::fs::{chown, symlink, MetadataExt, PermissionsExt},
        path::Path,
        process::{Command, Stdio},
    };

    const OTHER: u32 = 65534;

    fn save(path: &Path, text: &str) -> Option<i32> {
        let mut shell = Command::new("sh")
            .args(["-c", WRITE, "sh", path.to_str().unwrap(), "-", &version(text.as_bytes()), "MARK", "yes"])
            .env_remove("SUDO_UID")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        // 먼저 거절하고 끝나면 다 쓰지 못할 수 있다.
        let _ = write!(shell.stdin.take().unwrap(), "pw\nMARK\n{text}");
        shell.wait().unwrap().code()
    }

    fn put(path: &Path, text: &str, owner: u32) {
        fs::write(path, text).unwrap();
        chown(path, Some(owner), Some(owner)).unwrap();
    }

    /// root의 파일을 바꾸므로 root일 때만 시험한다. 전체 시험(e2e)도 같은 경우를 다룬다.
    #[test]
    fn root_only_replaces_files_in_folders_others_cannot_change() {
        if fs::metadata("/proc/self").unwrap().uid() != 0 {
            return;
        }
        let base = tempfile::Builder::new().prefix("vt-admin-").tempdir_in("/root").unwrap();
        let backups = format!("/var/backups/visualterminal{}", base.path().display());
        let safe = base.path().join("app.conf");
        put(&safe, "old", OTHER);
        fs::set_permissions(&safe, fs::Permissions::from_mode(0o640)).unwrap();
        assert_eq!(save(&safe, "new"), Some(0));
        let meta = fs::metadata(&safe).unwrap();
        assert_eq!((fs::read_to_string(&safe).unwrap().as_str(), meta.uid(), meta.mode() & 0o777), ("new", OTHER, 0o640));

        // /tmp는 누구나 쓸 수 있어 그 아래는 모두 '남이 바꿀 수 있는 폴더'다.
        let shared = tempfile::Builder::new().prefix("vt-admin-").tempdir_in("/tmp").unwrap();
        fs::set_permissions(shared.path(), fs::Permissions::from_mode(0o755)).unwrap();
        let theirs = shared.path().join("site.conf");
        put(&theirs, "old", OTHER);
        let inode = fs::metadata(&theirs).unwrap().ino();
        assert_eq!(save(&theirs, "new"), Some(0));
        let meta = fs::metadata(&theirs).unwrap();
        assert_eq!((fs::read_to_string(&theirs).unwrap().as_str(), meta.uid(), meta.ino()), ("new", OTHER, inode));
        let rooted = shared.path().join("root.conf");
        put(&rooted, "old", 0);
        assert_eq!(save(&rooted, "new"), Some(46));
        assert_eq!(fs::read_to_string(&rooted).unwrap(), "old");
        let link = shared.path().join("link.conf");
        symlink(&safe, &link).unwrap();
        assert_eq!(save(&link, "x"), Some(40));

        let _ = fs::remove_dir_all(backups);
        let _ = fs::remove_dir_all(format!("/var/backups/visualterminal{}", shared.path().display()));
    }
}
