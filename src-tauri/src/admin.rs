//! 관리자 권한(sudo)이 필요한 파일을 읽고 저장한다.
//!
//! sudo 비밀번호는 명령줄에 넣지 않고 표준 입력으로만 보낸다. 명령줄은 서버의 다른 사용자가 볼 수 있다.

use zeroize::Zeroizing;

use crate::{
    document::{changed, too_big, version, MAX_TEXT},
    error::{AppError, Result},
    keys::shell_quote,
    session::{Lease, RawOutput},
};

const READ: &str = r#"[ -f "$1" ] || exit 40
[ "$(stat -c %s -- "$1")" -le "$2" ] || exit 44
exec cat -- "$1""#;

/// $1 경로, $2 열었을 때의 해시(비교하지 않으면 -), $3 새 내용의 해시, $4 구분 줄, $5 검사 여부
///
/// - sudo가 비밀번호를 읽지 않는 서버에서는 비밀번호 줄이 그대로 남으므로 구분 줄까지 버린다.
/// - 백업은 다른 폴더에 둔다. sites-enabled나 sudoers.d처럼 폴더 안의 파일을 모두 읽는 곳이 있다.
const WRITE: &str = r#"set -eu
umask 077
while IFS= read -r line; do [ "$line" != "$4" ] || break; done
[ -f "$1" ] || exit 40
[ "$2" = - ] || [ "$(sha256sum < "$1" | cut -d" " -f1)" = "$2" ] || exit 41
new=$(mktemp -- "$(dirname -- "$1")/.vt-XXXXXXXX")
trap 'rm -f -- "$new"' EXIT
cat > "$new"
[ "$(sha256sum < "$new" | cut -d" " -f1)" = "$3" ] || exit 42
case "$1" in
  /etc/sudoers|/etc/sudoers.d/*) visudo -cf "$new" >&2 || exit 45 ;;
  /etc/ssh/sshd_config) [ "$5" = no ] || /usr/sbin/sshd -t -f "$new" >&2 || exit 43 ;;
  /etc/fstab) [ "$5" = no ] || findmnt --verify --tab-file "$new" >&2 || exit 43 ;;
esac
backup="/var/backups/visualterminal$1.$(date +%Y%m%d-%H%M%S)"
mkdir -p -- "$(dirname -- "$backup")"
cp -p -- "$1" "$backup"
cp --attributes-only --preserve=all -- "$1" "$new"
touch -- "$new"
mv -f -- "$new" "$1"
printf %s "$backup""#;

fn command(script: &str, args: &[&str]) -> String {
    // -k: 서버에 sudo 인증을 남기지 않는다. 같은 계정의 다른 프로그램이 이어서 쓰지 못한다.
    let mut command = format!("env LC_ALL=C sudo -k -S -p '' -- sh -c {} sh", shell_quote(script));
    for arg in args {
        command.push(' ');
        command.push_str(&shell_quote(arg));
    }
    command
}

fn locked() -> AppError {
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
        _ if ["ncorrect", "no password", "try again"].iter().any(|s| detail.contains(s)) => {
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
