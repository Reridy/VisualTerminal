//! 접속한 사용자가 쓸 수 없는 폴더에 관리자 권한(sudo)으로 파일과 폴더를 만들고 올린다.
//!
//! 내용은 sudo 비밀번호 다음에 표준 입력으로 이어서 보낸다. 취소하거나 끊기면 입력이 일찍 끝나고,
//! 서버의 스크립트는 크기가 다르면 임시 파일을 지우고 멈춘다.

use std::{
    io::Cursor,
    pin::Pin,
    task::{Context, Poll},
};

use tokio::io::{AsyncRead, AsyncReadExt, ReadBuf, Take};
use zeroize::Zeroizing;

use crate::{
    admin::{command, locked, refused, safe_folder},
    error::{AppError, Result},
    files::{check_name, failed, local_error, Control},
    session::Lease,
};

/// $1 경로, $2 dir | new(빈 파일) | put, $3 구분 줄, $4 내용의 크기, $5 덮어써도 되면 yes
///
/// - 폴더 안으로 들어가서(cd) 그 폴더의 이름만으로 일한다. 확인한 뒤 경로가 다른 폴더로 바뀌어도 영향이 없다.
/// - root로 쓰는 것은 그 폴더를 root와 접속한 사용자만 바꿀 수 있을 때뿐이다(safe).
///   그 밖의 폴더에서는 root를 내려놓고 폴더 주인의 권한으로 쓴다(as). 주인이 root면 멈춘다.
/// - 덮어쓸 때는 새 내용을 다 받고 크기를 확인한 뒤에 백업하고 바꾼다.
const MAKE: &str = concat!(r#"set -eu
umask 077
while IFS= read -r line; do [ "$line" != "$3" ] || break; done
"#, safe_folder!(), r#"parent=${1%/*}
parent=${parent:-/}
file=./${1##*/}
cd -P -- "$parent" 2>/dev/null || exit 40
[ "$(pwd -P)" = "$parent" ] || exit 44
owner=$(stat -c %u .) group=$(stat -c %g .)
if safe "$1"; then
  safe=yes
  as() { "$@"; }
else
  safe=no
  [ "$owner" != 0 ] || exit 46
  if known=$(id -g -- "$owner" 2>/dev/null); then
    as() { setpriv --reuid "$owner" --regid "$known" --init-groups --no-new-privs -- "$@"; }
  else
    as() { setpriv --reuid "$owner" --regid "$group" --clear-groups --no-new-privs -- "$@"; }
  fi
fi
exists() { [ -e "$1" ] || [ -L "$1" ]; }
if [ "$2" = dir ]; then
  if exists "$file"; then
    [ ! -d "$file" ] || [ -L "$file" ] || exit 48
    exit 41
  fi
  as mkdir -m 755 -- "$file"
  [ "$safe" = no ] || chown -- "$owner:$group" "$file"
  exit 0
fi
if [ "$2" = put ]; then
  case "$1" in /etc/sudoers|/etc/sudoers.d/*|/etc/ssh/sshd_config|/etc/fstab) exit 45 ;; esac
fi
old=no
if exists "$file"; then
  [ "$2" = put ] && [ "$5" = yes ] || exit 41
  [ -f "$file" ] && [ ! -L "$file" ] || exit 43
  [ "$safe" = yes ] || [ "$(stat -c %u -- "$file")" = "$owner" ] || exit 46
  old=yes
fi
new= stage=
trap '[ -z "$stage" ] || rm -f -- "$stage"; [ -z "$new" ] || as rm -f -- "$new"' EXIT
trap 'exit 1' HUP INT TERM
backups=/var/backups/visualterminal
backup="$backups$1.$(date +%Y%m%d-%H%M%S)"
if [ "$safe" = yes ] || [ "$old" = no ]; then
  new=$(as mktemp ./.vt-XXXXXXXX)
  as sh -c 'cat > "$1"' sh "$new"
  [ "$(stat -c %s -- "$new")" = "$4" ] || exit 42
  if [ "$old" = yes ]; then
    mkdir -p -- "$(dirname -- "$backup")"
    cp -p -- "$file" "$backup"
    cp --attributes-only --preserve=all -- "$file" "$new"
    touch -- "$new"
    mv -f -T -- "$new" "$file"
  else
    [ "$safe" = no ] || chown -- "$owner:$group" "$new"
    as chmod 644 -- "$new"
    as mv -n -T -- "$new" "$file" || :
    if exists "$new"; then
      ! exists "$file" || exit 41
      exit 1
    fi
  fi
  new=
else
  mkdir -p -- "$(dirname -- "$backup")"
  stage=$(mktemp "$backups/.vt-XXXXXXXX")
  cat > "$stage"
  [ "$(stat -c %s -- "$stage")" = "$4" ] || exit 42
  as dd if="$file" bs=1M iflag=nofollow status=none > "$backup"
  put() { as dd of="$file" bs=1M iflag=fullblock conv=nocreat oflag=nofollow status=none; }
  put < "$stage" && as cat -- "$file" | cmp -s -- - "$stage" || { put < "$backup" || :; exit 47; }
fi"#);

/// 비밀번호와 구분 줄, 파일 내용을 차례로 보낸다.
/// 취소하거나 PC의 파일을 읽지 못하면 이유를 적어 두고 거기서 끝낸다.
struct Feed<'a, 'c, R> {
    head: Cursor<Zeroizing<Vec<u8>>>,
    source: Take<R>,
    control: Option<&'a mut Control<'c>>,
    stopped: Option<AppError>,
}

impl<R: AsyncRead + Unpin> AsyncRead for Feed<'_, '_, R> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let this = &mut *self;
        let at = this.head.position() as usize;
        let head = &this.head.get_ref()[at..];
        if !head.is_empty() {
            let n = head.len().min(buf.remaining());
            buf.put_slice(&head[..n]);
            this.head.set_position((at + n) as u64);
            return Poll::Ready(Ok(()));
        }
        if this.stopped.is_some() {
            return Poll::Ready(Ok(()));
        }
        if let Some(Err(e)) = this.control.as_ref().map(|c| c.check()) {
            this.stopped = Some(e);
            return Poll::Ready(Ok(()));
        }
        let before = buf.filled().len();
        match Pin::new(&mut this.source).poll_read(cx, buf) {
            Poll::Ready(Err(e)) => this.stopped = Some(local_error(e)),
            Poll::Ready(Ok(())) => {
                let read = (buf.filled().len() - before) as u64;
                if let Some(control) = this.control.as_mut().filter(|_| read > 0) {
                    control.advance(read);
                }
            }
            Poll::Pending => return Poll::Pending,
        }
        Poll::Ready(Ok(()))
    }
}

/// sudo 비밀번호를 확인해 두었는지 본다.
pub fn ready(server: &Lease) -> Result<()> {
    server.admin().map(drop).ok_or_else(locked)
}

/// 화면이 준 폴더와 이름으로 전체 경로를 만든다.
pub fn target(dir: &str, name: &str) -> Result<String> {
    Ok(format!("{}/{}", dir.trim_end_matches('/'), check_name(name)?))
}

pub async fn make_dir(server: &Lease, path: &str) -> Result<()> {
    run(server, path, "dir", false, (tokio::io::empty(), 0), None).await
}

pub async fn create_file(server: &Lease, path: &str) -> Result<()> {
    run(server, path, "new", false, (tokio::io::empty(), 0), None).await
}

pub async fn upload(
    server: &Lease,
    path: &str,
    source: tokio::fs::File,
    overwrite: bool,
    control: &mut Control<'_>,
) -> Result<()> {
    let size = source.metadata().await.map_err(local_error)?.len();
    run(server, path, "put", overwrite, (source, size), Some(control)).await
}

async fn run(
    server: &Lease,
    path: &str,
    what: &str,
    overwrite: bool,
    (source, size): (impl AsyncRead + Unpin, u64),
    control: Option<&mut Control<'_>>,
) -> Result<()> {
    let password = server.admin().ok_or_else(|| {
        AppError::new("locked", "sudo 비밀번호를 확인한 지 15분이 지나 여기서 멈췄습니다. 나머지를 다시 올리면 비밀번호를 다시 묻습니다.")
    })?;
    let marker = uuid::Uuid::new_v4().to_string();
    let head = Zeroizing::new([password.as_bytes(), b"\n", marker.as_bytes(), b"\n"].concat());
    let mut feed = Feed { head: Cursor::new(head), source: source.take(size), control, stopped: None };
    let args = [path, what, &marker, &size.to_string(), if overwrite { "yes" } else { "no" }];
    let output = server.run_with(&command(MAKE, &args), &mut feed, 1 << 16, None, None).await?;
    let detail = output.stderr.trim();
    Err(match output.status {
        Some(0) => return Ok(()),
        Some(40) => AppError::new("missing", "폴더가 없습니다. 목록을 새로 고쳐 주세요."),
        Some(41) => AppError::new("exists", "같은 이름의 파일이나 폴더가 이미 있습니다."),
        Some(42) => feed.stopped.unwrap_or_else(|| failed("내용이 온전히 전달되지 않아 올리지 않았습니다. 다시 시도해 주세요.")),
        Some(43) => failed("같은 이름의 폴더나 특수 파일이 있어 바꿀 수 없습니다."),
        Some(44) => failed("경로에 다른 곳을 가리키는 링크가 있어 멈췄습니다. 링크가 가리키는 폴더를 직접 열어 다시 해 주세요."),
        Some(45) => failed("틀리면 서버를 못 쓰게 될 수 있는 파일이라 올리지 않습니다. 앱의 편집기로 열어 고치면 저장하기 전에 검사합니다."),
        Some(46) => failed("다른 계정도 바꿀 수 있는 폴더인데 주인이 root이거나 파일의 주인이 달라서, 안전하게 쓸 수 없어 멈췄습니다. 폴더의 주인과 권한을 확인해 주세요."),
        Some(47) => failed("폴더 주인의 권한으로 쓰지 못해 원래 내용으로 되돌렸습니다. 파일의 권한과 남은 디스크 공간을 확인해 주세요."),
        Some(48) => AppError::new("folder", "같은 이름의 폴더가 이미 있습니다."),
        None => AppError::new("lost", "서버와의 연결이 끊어졌습니다."),
        _ if refused(detail) => {
            server.set_admin(None);
            locked()
        }
        _ if detail.contains("No space left") => AppError::new("full", "서버의 디스크가 가득 찼습니다."),
        _ if detail.contains("Read-only file system") => {
            failed("서버의 이 디스크는 읽기 전용이라 관리자 권한으로도 쓸 수 없습니다.")
        }
        _ => failed(format!("관리자 권한으로 처리하지 못했습니다. {detail}")),
    })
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

    fn make(path: &Path, what: &str, text: &str, size: usize, overwrite: &str) -> Option<i32> {
        let mut shell = Command::new("sh")
            .args(["-c", MAKE, "sh", path.to_str().unwrap(), what, "MARK", &size.to_string(), overwrite])
            .env_remove("SUDO_UID")
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        // 먼저 거절하고 끝나면 다 쓰지 못할 수 있다.
        let _ = write!(shell.stdin.take().unwrap(), "pw\nMARK\n{text}");
        shell.wait().unwrap().code()
    }

    fn put(path: &Path, text: &str, overwrite: &str) -> Option<i32> {
        make(path, "put", text, text.len(), overwrite)
    }

    fn state(path: &Path) -> (String, u32, u32) {
        let meta = fs::metadata(path).unwrap();
        let text = if meta.is_dir() { String::new() } else { fs::read_to_string(path).unwrap() };
        (text, meta.uid(), meta.mode() & 0o7777)
    }

    fn folder(base: &Path, name: &str, owner: u32, mode: u32) -> std::path::PathBuf {
        let path = base.join(name);
        fs::create_dir(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        chown(&path, Some(owner), Some(owner)).unwrap();
        path
    }

    fn names(path: &Path) -> Vec<String> {
        let mut names: Vec<_> =
            fs::read_dir(path).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }

    /// root가 필요하다. 전체 시험(e2e)도 같은 경우를 다룬다.
    #[test]
    fn new_things_belong_to_the_folder_owner_and_nothing_half_done_stays() {
        if fs::metadata("/proc/self").unwrap().uid() != 0 {
            return;
        }
        let base = tempfile::Builder::new().prefix("vt-make-").tempdir_in("/srv").unwrap();
        fs::set_permissions(base.path(), fs::Permissions::from_mode(0o755)).unwrap();
        let backups = format!("/var/backups/visualterminal{}", base.path().display());

        let rooted = folder(base.path(), "rooted", 0, 0o755);
        let a = rooted.join("한글 'a'.txt");
        assert_eq!(put(&a, "one", "no"), Some(0));
        assert_eq!(state(&a), ("one".into(), 0, 0o644));
        assert_eq!(put(&a, "two", "no"), Some(41));
        fs::set_permissions(&a, fs::Permissions::from_mode(0o600)).unwrap();
        chown(&a, Some(OTHER), Some(OTHER)).unwrap();
        assert_eq!(make(&a, "put", "hal", 5, "yes"), Some(42), "다 오지 않았다");
        assert_eq!(state(&a).0, "one");
        assert_eq!(put(&a, "two", "yes"), Some(0));
        assert_eq!(state(&a), ("two".into(), OTHER, 0o600));
        assert_eq!(make(&rooted.join("sub"), "dir", "", 0, "no"), Some(0));
        assert_eq!(state(&rooted.join("sub")).1, 0);
        assert_eq!(state(&rooted.join("sub")).2, 0o755);
        assert_eq!(make(&rooted.join("sub"), "dir", "", 0, "no"), Some(48));
        assert_eq!(put(&rooted.join("sub"), "x", "yes"), Some(43));
        assert_eq!(make(&rooted.join("empty"), "new", "", 0, "no"), Some(0));
        assert_eq!(make(&rooted.join("empty"), "new", "", 0, "yes"), Some(41));
        assert_eq!(names(&rooted), ["empty", "sub", "한글 'a'.txt"]);

        let theirs = folder(base.path(), "theirs", OTHER, 0o755);
        let b = theirs.join("b.txt");
        assert_eq!(put(&b, "one", "no"), Some(0));
        assert_eq!(state(&b), ("one".into(), OTHER, 0o644));
        let inode = fs::metadata(&b).unwrap().ino();
        assert_eq!(make(&b, "put", "tw", 3, "yes"), Some(42));
        assert_eq!(state(&b).0, "one");
        assert_eq!(put(&b, "three", "yes"), Some(0));
        assert_eq!((state(&b).0.as_str(), fs::metadata(&b).unwrap().ino()), ("three", inode));
        assert_eq!(make(&theirs.join("sub"), "dir", "", 0, "no"), Some(0));
        assert_eq!(state(&theirs.join("sub")), (String::new(), OTHER, 0o755));
        fs::write(theirs.join("root.txt"), "old").unwrap();
        assert_eq!(put(&theirs.join("root.txt"), "x", "yes"), Some(46));
        assert_eq!(names(&theirs), ["b.txt", "root.txt", "sub"]);

        // 주인은 root인데 누구나 바꿀 수 있는 폴더, 링크를 거치는 경로, 검사해야 하는 파일
        let open = folder(base.path(), "open", 0, 0o777);
        assert_eq!(put(&open.join("x"), "x", "no"), Some(46));
        symlink(&rooted, theirs.join("link")).unwrap();
        assert_eq!(put(&theirs.join("link/x"), "x", "no"), Some(44));
        symlink(&a, rooted.join("alias")).unwrap();
        assert_eq!(put(&rooted.join("alias"), "x", "yes"), Some(43));
        assert_eq!(put(Path::new("/etc/fstab"), "x", "yes"), Some(45));
        assert_eq!(put(Path::new("/etc/sudoers.d/vt-x"), "x", "no"), Some(45));
        assert_eq!(put(&base.path().join("none/x"), "x", "no"), Some(40));
        assert_eq!(state(&a).0, "two");

        let saved = names(Path::new(&backups).join("rooted").as_path());
        assert_eq!(saved.len(), 1);
        assert_eq!(fs::read_to_string(format!("{backups}/rooted/{}", saved[0])).unwrap(), "one");
        assert!(names(Path::new("/var/backups/visualterminal")).iter().all(|n| !n.starts_with(".vt-")));
        let _ = fs::remove_dir_all(backups);
    }
}
