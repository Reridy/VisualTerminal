//! 앱(apt 패키지)을 보고, 설치·제거·업데이트한다.
//!
//! 보는 것과 모의 실행은 접속한 사용자로 하고, 바꾸는 것만 관리자 권한으로 한다.
//! 바꾸는 작업은 SSH와 분리해서 실행한다. 접속이 끊겨도 서버에서 끝까지 진행되고, 결과는 서버의 파일에 남는다.

use std::{collections::HashSet, time::Duration};

use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};

use crate::{
    admin,
    error::{AppError, Result},
    ops::script,
    session::Lease,
};

/// 업데이트는 dist-upgrade로 모두 찾고, upgrade로도 되는 것만 설치할 수 있게 한다. 나머지는 기존 패키지를 지워야 한다.
const LIST: &str = r#"exec 2>/dev/null
command -v apt-get && command -v dpkg-query || exit 40
echo "@self $(id -u) $(dpkg --print-architecture)"
echo @packages
dpkg-query -W -f '${db:Status-Status}\t${binary:Package}\t${Version}\t${Installed-Size}\t${Essential}\t${Protected}\t${Priority}\t${binary:Summary}\n'
echo @manual; apt-mark showmanual
echo @safe; apt-get -s upgrade --with-new-pkgs
echo @updates; apt-get -s dist-upgrade && echo @complete
echo @checked
for f in /var/lib/visualterminal/checked /var/lib/apt/periodic/update-success-stamp; do stat -c %Y "$f"; done
eval "$(apt-config shell lists Dir::State::Lists/d)"
echo @lists; for f in "${lists%/}"/*_Packages*; do [ -e "$f" ] && stat -c %Z "$f"; done
echo @reboot; [ ! -e /run/reboot-required ] || echo yes
exit 0"#;

/// 실제로 설치하지 않는 두 옵션(-s, --print-uris)으로 바뀔 내용과 크기를 구한다. $@는 apt-get의 인자다.
const PLAN: &str = r#"apt-get -s "$@" || exit 41
echo; echo @size; apt-get --print-uris "$@" 2>/dev/null | grep -v "^'"
echo @essential; dpkg-query -W -f '${binary:Package} ${Essential} ${Protected} ${Priority}\n' 2>/dev/null
exit 0"#;

/// $1 작업 번호, $2 종류, $3 확인받은 내용의 해시, $4 WORK, 나머지는 apt-get의 인자
///
/// 결과 파일은 root의 폴더에 두고, 접속한 사용자의 그룹만 읽을 수 있게 한다.
/// 잠금은 작업이 끝날 때까지 WORK가 이어받아 쥐고 있다. 서버가 꺼지면 저절로 풀리므로 '도중에 멈춤'을 알 수 있다.
/// scope로 띄우면 로그인이 끝날 때 함께 종료되지 않고, 서비스가 아니라서 needrestart가 다시 시작하지도 않는다.
const START: &str = r#"set -eu
umask 027
dir=/var/lib/visualterminal
mkdir -p "$dir"
chmod 755 "$dir"
cd "$dir"
exec 9>>lock
flock -w 3 9 || exit 50
id=$1 action=$2 hash=$3 work=$4 group=${SUDO_GID:-0}
shift 4
rm -f status
: > log
: > progress
{ printf '%s\n' "$id" "$action" "$(date +%s)"; names=no
  for arg in "$@"; do [ "$names" = no ] || printf '%s\n' "$arg"; [ "$arg" != -- ] || names=yes; done; } > job
chgrp "$group" lock job log progress
set -- sh -c "$work" sh "$action" "$hash" "$group" "$@"
if [ -d /run/systemd/system ] && command -v systemd-run >/dev/null; then
  set -- systemd-run --scope --quiet --collect --unit="visualterminal-$id" -- "$@"
fi
setsid "$@" </dev/null >>log 2>&1 &"#;

/// $1 종류, $2 해시, $3 결과를 읽을 그룹, 나머지는 apt-get의 인자
///
/// - 설치 프로그램이 켠 서비스가 잠금(9)을 물려받으면 끝나도 '진행 중'으로 보이므로 닫고 실행한다.
/// - 고른 것만 업데이트하면 apt가 '직접 설치함'으로 바꿔 적는다. 자동으로 설치됐던 것은 되돌린다.
const WORK: &str = r#"umask 022
export LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive UCF_FORCE_CONFFOLD=1 PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"
cd /
dir=/var/lib/visualterminal
action=$1 hash=$2 group=$3
shift 3
finish() {
  (umask 027; echo "$1" > "$dir/status.new")
  chgrp "$group" "$dir/status.new"
  mv -f "$dir/status.new" "$dir/status"
  exit 0
}
apt() { apt-get -y -o DPkg::Lock::Timeout=60 -o APT::Status-Fd=3 "$@" 3>>"$dir/progress" 9>&-; }
if [ "$action" = refresh ]; then
  apt "$@" || finish $?
  ! grep -q '^W: .*[Ff]ailed' "$dir/log" || finish 42
  touch "$dir/checked"
  finish 0
fi
now=$(apt-get -s "$@" 2>/dev/null | grep -E '^(Inst|Remv) ' | sha256sum | cut -d" " -f1)
[ "$now" = "$hash" ] || finish 41
[ "$action" != upgrade ] || auto=$(apt-mark showauto | sort)
code=0
apt -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@" || code=$?
if [ "$action" = upgrade ]; then
  marked=$(apt-mark showmanual | sort | { printf '%s\n' "$auto" > "$dir/auto"; comm -12 "$dir/auto" -; })
  rm -f "$dir/auto"
  [ -z "$marked" ] || apt-mark auto $marked >/dev/null
fi
finish "$code""#;

const JOB: &str = r#"cd /var/lib/visualterminal 2>/dev/null && [ -r job ] || exit 0
echo @running; flock -s -n lock true || echo yes
echo @job; cat job
echo @status; cat status 2>/dev/null
echo @progress; tail -n 1 progress
echo @log; tail -c 20000 log"#;

const MAX_OUTPUT: usize = 8 << 20;
const MAX_FOUND: usize = 200;
/// 느린 서버에서는 apt가 목록을 계산하는 데 오래 걸린다.
const TIMEOUT: Duration = Duration::from_secs(90);

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    /// 업데이트가 있는지 확인한다. 설치된 것은 바뀌지 않는다.
    Refresh,
    Install,
    Remove,
    /// 이름이 없으면 전부 업데이트한다.
    Upgrade,
}

impl Action {
    fn name(self) -> &'static str {
        match self {
            Self::Refresh => "refresh",
            Self::Install => "install",
            Self::Remove => "remove",
            Self::Upgrade => "upgrade",
        }
    }
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Package {
    name: String,
    version: String,
    size: u64,
    summary: String,
    /// 직접 설치한 것. 다른 앱이 쓰는 부품이나 Ubuntu에 처음부터 들어 있는 것은 아니다.
    chosen: bool,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Update {
    name: String,
    old: String,
    new: String,
    security: bool,
    /// 기존 패키지를 지워야 해서 여기서는 설치하지 않는다.
    blocked: bool,
}

#[derive(Debug, Serialize)]
pub struct Packages {
    root: bool,
    installed: Vec<Package>,
    /// 패키지 사이의 관계가 깨져 있어 계산하지 못하면 None
    updates: Option<Vec<Update>>,
    /// 업데이트를 마지막으로 확인한 때(초)
    checked: Option<u64>,
    /// 설치할 수 있는 앱의 목록을 받아 둔 적이 있다.
    listed: bool,
    reboot: bool,
    /// 설치하다 만 패키지
    broken: Vec<String>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Change {
    name: String,
    /// 새로 설치하면 None
    old: Option<String>,
    new: String,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Plan {
    command: String,
    /// 확인받은 내용과 실제로 실행할 내용이 같은지 비교하는 값
    hash: String,
    changes: Vec<Change>,
    removes: Vec<String>,
    download: Option<String>,
    space: Option<String>,
    /// 지우면 서버를 못 쓰게 되는 것과 그 이유
    guarded: Vec<(String, &'static str)>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Job {
    id: String,
    action: String,
    started: u64,
    names: Vec<String>,
    running: bool,
    /// 끝났는데 제대로 되지 않았을 때의 이유
    problem: Option<String>,
    phase: &'static str,
    percent: Option<f64>,
    log: String,
}

/// `@이름` 줄로 나눈 출력에서 한 구역을 꺼낸다.
fn section<'a>(text: &'a str, name: &str) -> &'a str {
    let title = format!("@{name}\n");
    let start = if text.starts_with(&title) { title.len() } else {
        match text.find(&format!("\n{title}")) {
            Some(at) => at + 1 + title.len(),
            None => return "",
        }
    };
    let rest = &text[start..];
    if rest.starts_with('@') { "" } else { rest.split("\n@").next().unwrap_or("") }
}

/// `Inst 이름 [지금 버전] (새 버전 출처 [amd64])`. 새로 설치할 때는 지금 버전이 없다.
fn inst(line: &str) -> Option<(Change, &str)> {
    let (name, rest) = line.strip_prefix("Inst ")?.split_once(' ')?;
    let (old, rest) = match rest.strip_prefix('[') {
        Some(rest) => rest.split_once("] ").map(|(old, rest)| (Some(old.to_owned()), rest))?,
        None => (None, rest),
    };
    let (new, origin) = rest.strip_prefix('(')?.split_once(' ')?;
    Some((Change { name: name.into(), old, new: new.into() }, origin.split(')').next()?))
}

fn parse_list(text: &str) -> Packages {
    let mut me = text.lines().find_map(|l| l.strip_prefix("@self ")).unwrap_or("").split(' ');
    let root = me.next() == Some("0");
    let native = format!(":{}", me.next().unwrap_or(""));
    let manual: HashSet<&str> = section(text, "manual").lines().collect();
    let (mut installed, mut broken) = (vec![], vec![]);
    for line in section(text, "packages").lines() {
        let fields: Vec<&str> = line.splitn(8, '\t').collect();
        let [status, name, version, size, essential, protected, priority, summary] = fields[..] else { continue };
        let name = name.strip_suffix(&native).unwrap_or(name);
        match status {
            "installed" | "triggers-pending" | "triggers-awaited" => {}
            "half-installed" | "half-configured" | "unpacked" => broken.push(name.to_owned()),
            // 지웠지만 설정 파일이 남은 것
            _ => continue,
        }
        let built_in =
            essential == "yes" || protected == "yes" || ["required", "important", "standard"].contains(&priority);
        installed.push(Package {
            name: name.into(),
            version: version.into(),
            size: size.parse::<u64>().unwrap_or(0) * 1024,
            summary: summary.into(),
            chosen: manual.contains(name) && !built_in,
        });
    }
    let safe: HashSet<String> = section(text, "safe").lines().filter_map(inst).map(|(c, _)| c.name).collect();
    let updates = text.contains("\n@complete\n").then(|| {
        let mut updates: Vec<Update> = section(text, "updates").lines().filter_map(inst).filter_map(|(c, origin)| {
            Some(Update {
                security: origin.to_lowercase().contains("-security"),
                blocked: !safe.contains(&c.name),
                old: c.old?,
                name: c.name,
                new: c.new,
            })
        }).collect();
        updates.sort_by(|a, b| b.security.cmp(&a.security).then_with(|| a.name.cmp(&b.name)));
        updates
    });
    let times = |name| section(text, name).lines().filter_map(|n| n.parse::<u64>().ok()).max();
    let lists = times("lists");
    Packages {
        root,
        installed,
        updates,
        checked: times("checked").or(lists),
        listed: lists.is_some(),
        reboot: section(text, "reboot").starts_with("yes"),
        broken,
    }
}

async fn run(server: &Lease, command: &str) -> Result<(Option<u32>, String, String)> {
    let output = server.run_with(command, &b""[..], MAX_OUTPUT, Some(TIMEOUT), None).await?;
    Ok((output.status, String::from_utf8_lossy(&output.stdout).into_owned(), output.stderr))
}

pub async fn list(server: &Lease) -> Result<Packages> {
    match run(server, &script(LIST, &[])).await? {
        (Some(0), text, _) => Ok(parse_list(&text)),
        (Some(40), ..) => Err(AppError::new("unsupported", "이 서버에는 apt가 없습니다. Ubuntu와 Debian에서만 쓸 수 있습니다.")),
        (_, _, detail) => Err(AppError::new("failed", format!("앱 목록을 읽지 못했습니다. {}", detail.trim()))),
    }
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Found {
    name: String,
    summary: String,
}

fn parse_search(text: &str, query: &str) -> (Vec<Found>, bool) {
    let query = query.to_lowercase();
    let mut found: Vec<Found> = text
        .lines()
        .filter_map(|l| l.split_once(" - "))
        .map(|(name, summary)| Found { name: name.into(), summary: summary.into() })
        .collect();
    // 이름이 같은 것, 그 이름으로 시작하는 것, 이름에 들어 있는 것, 설명에만 있는 것 순서
    found.sort_by_cached_key(|f| {
        let rank = if f.name == query { 0 } else if f.name.starts_with(&query) { 1 } else if f.name.contains(&query) { 2 } else { 3 };
        (rank, f.name.clone())
    });
    let partial = found.len() > MAX_FOUND;
    found.truncate(MAX_FOUND);
    (found, partial)
}

/// apt-cache는 찾는 말을 정규식으로 읽으므로 글자 그대로 찾게 바꾼다. 낱말이 여럿이면 모두 들어 있는 것만 찾는다.
pub async fn search(server: &Lease, query: &str) -> Result<(Vec<Found>, bool)> {
    let words: Vec<String> = query
        .split_whitespace()
        .map(|word| {
            word.chars().fold(String::new(), |mut out, c| {
                if ".*+?[](){}^$|\\".contains(c) {
                    out.push('\\');
                }
                out.push(c);
                out
            })
        })
        .collect();
    if words.is_empty() {
        return Ok((vec![], false));
    }
    let args: Vec<&str> = words.iter().map(String::as_str).collect();
    let (status, text, detail) = run(server, &script(r#"exec apt-cache search -- "$@""#, &args)).await?;
    if status != Some(0) {
        return Err(AppError::new("failed", format!("앱을 찾지 못했습니다. {}", detail.trim())));
    }
    Ok(parse_search(&text, query.trim()))
}

/// 이름 끝의 -는 apt가 '제거'로 읽는다. 옵션이나 파일 경로로 읽힐 글자도 막는다.
fn check_name(name: &str) -> Result<()> {
    let ok = name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && !name.ends_with('-')
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "+-.:".contains(c));
    if ok { Ok(()) } else { Err(AppError::new("invalid", format!("'{name}'은(는) 앱 이름으로 쓸 수 없습니다."))) }
}

fn arguments(action: Action, names: &[String]) -> Result<Vec<&str>> {
    names.iter().try_for_each(|n| check_name(n))?;
    if names.is_empty() && matches!(action, Action::Install | Action::Remove) {
        return Err(AppError::new("invalid", "앱을 고르지 않았습니다."));
    }
    let mut args = match action {
        Action::Refresh => return Ok(vec!["update"]),
        Action::Install => vec!["--no-remove", "install", "--"],
        Action::Remove => vec!["remove", "--"],
        Action::Upgrade if names.is_empty() => return Ok(vec!["--with-new-pkgs", "upgrade"]),
        Action::Upgrade => vec!["--no-remove", "--only-upgrade", "install", "--"],
    };
    args.extend(names.iter().map(String::as_str));
    Ok(args)
}

/// 지우면 접속이나 부팅이 안 되거나, 다시 설치할 수도 없게 되는 것
fn guard(name: &str, essential: &HashSet<&str>) -> Option<&'static str> {
    let bare = name.split(':').next().unwrap_or(name);
    let starts = |prefixes: &[&str]| prefixes.iter().any(|p| bare.starts_with(p));
    if starts(&["openssh-server", "openssh-sftp-server", "dropbear"]) {
        Some("SSH 접속")
    } else if starts(&["sudo"]) {
        Some("관리자 권한")
    } else if starts(&["linux-image", "linux-modules", "linux-generic", "linux-virtual", "linux-server", "linux-aws",
        "linux-azure", "linux-gcp", "linux-oracle", "linux-kvm", "linux-raspi", "linux-lowlatency", "linux-firmware",
        "grub", "shim-signed", "initramfs-tools", "flash-kernel", "systemd-boot", "dracut"])
    {
        Some("커널과 부팅")
    } else if starts(&["netplan", "network-manager", "ifupdown", "isc-dhcp-client", "dhcpcd", "iproute2", "iputils", "wpasupplicant",
        "cloud-init", "systemd-resolved", "resolvconf", "bridge-utils", "ifenslave", "vlan", "nftables", "iptables", "ufw", "firewalld",
        "tailscale", "wireguard", "openvpn", "zerotier-one", "cloudflared"])
    {
        Some("네트워크")
    } else if essential.contains(name) || starts(&["systemd", "libpam", "dbus", "apt"]) && !bare.contains("apt-") || bare == "ubuntu-keyring" || bare == "debian-archive-keyring" {
        Some("시스템 필수")
    } else {
        None
    }
}

/// apt의 버전마다 문구가 다르다. 못 찾으면 보여주지 않는다.
fn sizes(text: &str) -> (Option<String>, Option<String>) {
    let find = |start: &str, end: &str| {
        text.lines().find_map(|l| Some(l.trim().strip_prefix(start)?.trim().split(end).next()?.trim().to_owned()))
    };
    let space = find("After this operation, ", " of additional disk")
        .filter(|s| !s.contains("freed"))
        .map(|s| format!("{s} 더 사용"))
        .or_else(|| find("After this operation, ", " disk space will be freed").map(|s| format!("{s} 비움")))
        .or_else(|| find("Space needed:", " /").map(|s| format!("{s} 더 사용")))
        .or_else(|| find("Freed space:", " /").map(|s| format!("{s} 비움")));
    let download = find("Need to get ", " of archives").or_else(|| find("Download size:", " /"));
    (download.map(|s| s.rsplit('/').next().unwrap_or("").trim().to_owned()), space)
}

fn parse_plan(text: &str, args: &[&str]) -> Plan {
    let (changes_text, rest) = text.split_once("\n@size\n").unwrap_or((text, ""));
    let (size, essential) = rest.split_once("@essential\n").unwrap_or((rest, ""));
    let essential: HashSet<&str> = essential
        .lines()
        .filter_map(|l| l.split_once(' '))
        .filter(|(_, flags)| flags.split(' ').any(|f| f == "yes" || f == "required"))
        .flat_map(|(name, _)| [name, name.split(':').next().unwrap_or(name)])
        .collect();
    let lines: Vec<&str> =
        changes_text.lines().filter(|l| l.starts_with("Inst ") || l.starts_with("Remv ")).collect();
    let joined: String = lines.iter().map(|l| format!("{l}\n")).collect();
    let removes: Vec<String> =
        lines.iter().filter_map(|l| l.strip_prefix("Remv ")?.split(' ').next()).map(str::to_owned).collect();
    let (download, space) = sizes(size);
    Plan {
        command: format!(
            "sudo DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold {}",
            args.join(" ")
        ),
        hash: digest(&SHA256, joined.as_bytes()).as_ref().iter().map(|b| format!("{b:02x}")).collect(),
        changes: lines.iter().filter_map(|l| inst(l)).map(|(c, _)| c).collect(),
        guarded: removes.iter().filter_map(|n| Some((n.clone(), guard(n, &essential)?))).collect(),
        removes,
        download,
        space,
    }
}

/// apt가 남긴 영어 오류에서 이유를 찾는다.
fn explain(log: &str) -> String {
    // 잠금을 기다렸다가 이어서 진행한 기록은 실패한 이유가 아니다.
    let lines: Vec<&str> = log.lines().filter(|l| !l.starts_with("Waiting for")).collect();
    let has = |parts: &[&str]| parts.iter().any(|p| lines.iter().any(|l| l.contains(p)));
    let reason = if has(&["Could not get lock", "Unable to acquire the dpkg", "Unable to lock"]) {
        "다른 설치나 자동 업데이트가 진행 중입니다. 끝난 뒤 다시 해 주세요."
    } else if has(&["No space left", "don't have enough free space", "not enough free space"]) {
        "서버의 디스크 공간이 부족합니다."
    } else if has(&["dpkg was interrupted", "--fix-broken", "fix-broken install"]) {
        "이전 설치가 끝나지 않은 채 깨져 있습니다. 먼저 복구해야 합니다."
    } else if has(&["Unable to locate package", "has no installation candidate"]) {
        "설치할 수 있는 앱 목록에 없습니다. '서버 업데이트 확인'을 누른 뒤 다시 찾아 주세요."
    } else if has(&["remove is disabled"]) {
        "이미 설치된 다른 앱을 지워야만 할 수 있어 멈췄습니다."
    } else if has(&["unmet dependencies", "held broken packages", "Unable to correct problems"]) {
        "필요한 부품의 버전이 서로 맞지 않습니다."
    } else if has(&["cannot be authenticated", "is not signed", "NO_PUBKEY", "couldn't be verified"]) {
        "저장소의 서명을 확인할 수 없어 멈췄습니다."
    } else if has(&["Temporary failure resolving", "Could not resolve", "Could not connect", "Cannot initiate the connection", "Unable to connect", "onnection timed out", "Failed to fetch", "Unable to fetch"]) {
        "저장소에서 내려받지 못했습니다. 서버의 인터넷 연결을 확인해 주세요."
    } else if has(&["Sub-process /usr/bin/dpkg returned an error"]) {
        "설치 프로그램이 실패했습니다. 아래 기록에서 이유를 확인해 주세요."
    } else {
        "apt가 작업을 마치지 못했습니다."
    };
    reason.into()
}

pub async fn plan(server: &Lease, action: Action, names: &[String]) -> Result<Plan> {
    let args = arguments(action, names)?;
    let (status, text, detail) = run(server, &script(PLAN, &args)).await?;
    if status != Some(0) {
        let all = format!("{text}\n{detail}");
        let first = all.lines().find_map(|l| l.strip_prefix("E: ")).unwrap_or("");
        return Err(AppError::new("failed", format!("{} {first}", explain(&all))));
    }
    Ok(parse_plan(&text, &args))
}

fn changed() -> AppError {
    AppError::new("changed", "확인하는 사이에 바뀔 내용이 달라져 시작하지 않았습니다. 창을 닫고 다시 확인해 주세요.")
}

/// 작업을 서버에 맡기고 바로 돌아온다. hash는 사용자가 확인한 내용의 것이다.
pub async fn start(server: &Lease, action: Action, names: &[String], hash: &str) -> Result<()> {
    let args = arguments(action, names)?;
    if action != Action::Refresh {
        let plan = plan(server, action, names).await?;
        if plan.hash != hash {
            return Err(changed());
        }
        if !plan.guarded.is_empty() {
            return Err(AppError::new("guarded", "서버를 못 쓰게 될 수 있어 막았습니다."));
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    let args: Vec<&str> = [&id, action.name(), hash, WORK].into_iter().chain(args).collect();
    let output = admin::run_script(server, START, &args).await?;
    match output.status {
        Some(0) => Ok(()),
        Some(50) => Err(AppError::new("busy", "이 앱에서 시작한 다른 작업이 아직 진행 중입니다. 끝난 뒤 다시 해 주세요.")),
        _ => Err(AppError::new("failed", format!("작업을 시작하지 못했습니다. {}", output.stderr.trim()))),
    }
}

fn parse_job(text: &str) -> Option<Job> {
    let (head, log) = text.split_once("\n@log\n")?;
    let head = format!("{head}\n");
    let mut job = section(&head, "job").lines();
    let (id, action, started) = (job.next()?, job.next()?, job.next()?.parse().ok()?);
    let names = job.map(str::to_owned).collect();
    let code: Option<i32> = section(&head, "status").trim().parse().ok();
    // 결과를 쓴 뒤 잠금을 풀기 전일 수 있다.
    let running = code.is_none() && section(&head, "running").starts_with("yes");
    let mut progress = section(&head, "progress").splitn(4, ':');
    let phase = match progress.next().unwrap_or("").trim() {
        "dlstatus" => "download",
        "pmstatus" | "pmconffile" | "pmerror" => "apply",
        _ => "prepare",
    };
    let problem = match code {
        Some(0) => None,
        Some(41) => Some("시작하기 직전에 바뀔 내용이 달라져 아무것도 바꾸지 않고 멈췄습니다. 다시 확인해 주세요.".into()),
        Some(42) => Some("일부 저장소를 확인하지 못했습니다. 서버의 인터넷 연결이나 아래 기록의 저장소 주소를 확인해 주세요.".into()),
        Some(_) => Some(explain(log)),
        None if running => None,
        None => Some("작업이 도중에 멈췄습니다. 서버가 꺼졌거나 작업이 강제로 종료됐을 수 있습니다.".into()),
    };
    Some(Job {
        id: id.into(),
        action: action.into(),
        started,
        names,
        running,
        problem,
        phase,
        percent: progress.nth(1).and_then(|p| p.parse().ok()),
        // 한 줄을 고쳐 쓰는 진행률은 마지막 것만 남긴다.
        log: log.lines().map(|l| l.trim_end_matches('\r').rsplit('\r').next().unwrap_or("")).collect::<Vec<_>>().join("\n"),
    })
}

/// 이 앱이 마지막으로 시작한 작업. 접속이 끊겼다가 다시 접속해도 읽을 수 있다.
pub async fn job(server: &Lease) -> Result<Option<Job>> {
    let (_, text, _) = run(server, &script(JOB, &[])).await?;
    Ok(parse_job(&text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_installed_packages_and_updates() {
        let list = parse_list(
            "/usr/bin/apt-get\n/usr/bin/dpkg-query\n@self 1000 amd64\n@packages\n\
            installed\tbash\t5.2\t1900\tyes\tno\trequired\tShell\n\
            installed\tlibc6:amd64\t2.39\t10\tno\t\toptional\tC library\n\
            installed\tlibc6:i386\t2.39\t10\tno\t\toptional\tC library\n\
            config-files\told\t1\t10\tno\tno\toptional\tGone\n\
            half-configured\tnginx\t1.24-2\t44\tno\tno\toptional\tweb\tserver\n\
            @manual\nbash\nnginx\n@safe\nReading\n\
            Inst libc6 [2.39] (2.40 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64]) []\n\
            Inst linux-image-9 (9 Ubuntu:24.04/noble-updates [amd64])\n\
            @updates\nInst bash [5.2] (5.3 Ubuntu:24.04/noble-updates [amd64])\n\
            Inst linux-image-9 (9 Ubuntu:24.04/noble-updates [amd64])\n\
            Inst libc6 [2.39] (2.40 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64]) []\n\
            Remv junk [1]\n@complete\n@checked\n@lists\n5\n9\n@reboot\nyes\n",
        );
        let names: Vec<_> = list.installed.iter().map(|p| (p.name.as_str(), p.chosen)).collect();
        assert_eq!(names, [("bash", false), ("libc6", false), ("libc6:i386", false), ("nginx", true)]);
        assert_eq!((list.installed[3].size, list.installed[3].summary.as_str()), (44 * 1024, "web\tserver"));
        assert_eq!(list.broken, ["nginx"]);
        assert_eq!((list.root, list.checked, list.listed, list.reboot), (false, Some(9), true, true));
        let updates: Vec<_> = list.updates.unwrap().into_iter().map(|u| (u.name, u.old, u.new, u.security, u.blocked)).collect();
        assert_eq!(updates, [
            ("libc6".into(), "2.39".into(), "2.40".into(), true, false),
            ("bash".into(), "5.2".into(), "5.3".into(), false, true),
        ]);
    }

    #[test]
    fn an_empty_section_is_not_mistaken_for_the_next() {
        let list = parse_list("@self 0 amd64\n@packages\n@manual\n@safe\n@updates\n@checked\n@lists\n@reboot\n");
        assert!(list.root && list.installed.is_empty() && list.updates.is_none());
        assert_eq!((list.checked, list.listed, list.reboot), (None, false, false));
    }

    #[test]
    fn plan_shows_changes_and_stops_dangerous_removals() {
        let plan = parse_plan(
            "NOTE\nRemv openssh-server [1:9.6]\nRemv ssh-import-id [5]\nRemv mawk [1]\nRemv nginx [1]\nInst gawk (2 Ubuntu [amd64])\nConf gawk (2)\n\
            \n@size\nNeed to get 1,024 kB/4985 kB of archives.\nAfter this operation, 2151 kB disk space will be freed.\n\
            @essential\nmawk no no required\nnginx no no optional\n",
            &["remove", "--", "nginx"],
        );
        assert_eq!(plan.removes, ["openssh-server", "ssh-import-id", "mawk", "nginx"]);
        assert_eq!(plan.guarded, [("openssh-server".into(), "SSH 접속"), ("mawk".into(), "시스템 필수")]);
        assert_eq!(plan.changes, [Change { name: "gawk".into(), old: None, new: "2".into() }]);
        assert_eq!((plan.download.as_deref(), plan.space.as_deref()), (Some("4985 kB"), Some("2151 kB 비움")));
        assert!(plan.command.ends_with("--force-confold remove -- nginx"));
    }

    #[test]
    fn protects_what_keeps_the_server_reachable() {
        let none = HashSet::new();
        for name in ["sudo", "linux-image-6.8.0-1-generic", "netplan.io", "systemd", "tailscale", "libpam-modules:amd64", "apt", "ufw"] {
            assert!(guard(name, &none).is_some(), "{name}");
        }
        for name in ["nginx", "apt-transport-https", "linux-tools-common", "docker.io", "openssh-client", "screen"] {
            assert!(guard(name, &none).is_none(), "{name}");
        }
    }

    #[test]
    fn sizes_from_old_and_new_apt() {
        let show = |text| { let (a, b) = sizes(text); (a.unwrap_or_default(), b.unwrap_or_default()) };
        assert_eq!(show("Need to get 47.4 kB of archives.\nAfter this operation, 111 kB of additional disk space will be used."), ("47.4 kB".into(), "111 kB 더 사용".into()));
        assert_eq!(show("  Download size: 47.4 kB\n  Space needed: 111 kB / 50 GB available"), ("47.4 kB".into(), "111 kB 더 사용".into()));
        assert_eq!(show("  Freed space: 111 kB"), (String::new(), "111 kB 비움".into()));
    }

    #[test]
    fn rejects_names_apt_would_read_differently() {
        for name in ["", "nginx-", "-y", "./a.deb", "a b", "A", "nginx=1", "nginx/noble", "a*"] {
            assert!(check_name(name).is_err(), "{name}");
        }
        for name in ["g++", "libc6:i386", "python3.12", "7zip"] {
            assert!(check_name(name).is_ok(), "{name}");
        }
        assert!(arguments(Action::Install, &[]).is_err());
    }

    #[test]
    fn search_puts_matching_names_first() {
        let (found, partial) = parse_search("anginx - x\nlibfoo - uses nginx - really\nnginx-core - a\nnginx - web\n", "Nginx");
        assert_eq!(found.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["nginx", "nginx-core", "anginx", "libfoo"]);
        assert_eq!(found[3].summary, "uses nginx - really");
        assert!(!partial);
    }

    #[test]
    fn job_tells_running_finished_and_interrupted_apart() {
        let job = |running: &str, status: &str, log: &str| {
            parse_job(&format!("@running\n{running}@job\nid\ninstall\n100\nnginx\n@status\n{status}@progress\npmstatus:nginx:42.5:Unpacking\n@log\n{log}")).unwrap()
        };
        let running = job("yes\n", "", "a\n@log\nb");
        assert_eq!((running.running, running.phase, running.percent, running.log.as_str()), (true, "apply", Some(42.5), "a\n@log\nb"));
        assert_eq!((running.names, running.problem), (vec!["nginx".to_owned()], None));
        let done = job("yes\n", "0\n", "");
        assert_eq!((done.running, done.problem), (false, None));
        assert!(job("", "", "").problem.unwrap().contains("도중에 멈췄습니다"));
        assert!(job("", "100\n", "E: Could not get lock /var/lib/dpkg/lock").problem.unwrap().contains("다른 설치"));
        let waited = job("", "100\n", "Waiting for cache lock: Could not get lock x\nReading 5%\rReading 100%\nE: Sub-process /usr/bin/dpkg returned an error code (1)");
        assert!(waited.problem.unwrap().contains("설치 프로그램이 실패"));
        assert_eq!(waited.log.lines().nth(1), Some("Reading 100%"));
        assert_eq!(parse_job(""), None);
    }
}
