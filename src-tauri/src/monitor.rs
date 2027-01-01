//! 서버의 상태를 읽고, 접속한 사용자의 프로세스를 종료한다.
//!
//! 한 번 읽은 값은 서버가 켜진 뒤의 누적값이다. CPU 사용률과 네트워크 속도는 화면이 앞의 값과 빼서 구한다.

use std::{collections::HashMap, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    error::{AppError, Result},
    ops::script,
    session::Lease,
};

/// 값 하나를 못 읽어도 나머지는 보여줄 수 있게, 실패를 무시하고 구역마다 제목을 붙인다.
/// 네트워크 드라이브나 멈춘 디스크 때문에 df가 끝나지 않을 수 있어 시간을 제한한다.
const SAMPLE: &str = r#"exec 2>/dev/null
echo "@self $$ $(id -u)"
echo @cpu; head -n 1 /proc/stat; getconf _NPROCESSORS_ONLN
echo @uptime; cat /proc/uptime
echo @memory; cat /proc/meminfo
echo @devices; for d in /sys/class/net/*/device; do [ -e "$d" ] && d=${d%/device} && echo "${d##*/}"; done
echo @network; cat /proc/net/dev
echo @disks; timeout 4 df -l -B1 -x tmpfs -x devtmpfs -x squashfs -x efivarfs -x iso9660 --output=fstype,size,used,avail,target
echo @owners; ps -eo pid=,uid=,rss=,user:32=
echo @processes; cat /proc/[0-9]*/stat
exit 0"#;

/// $1 번호, $2 시작 시각, $3 신호. 끝날 때까지 5초 기다리고, 남아 있으면 43으로 끝난다.
///
/// stat의 이름 칸에는 빈칸과 괄호가 들어갈 수 있어 마지막 괄호 뒤부터 센다.
const KILL: &str = r#"set -f
alive() {
  stat=$(cat "/proc/$pid/stat" 2>/dev/null) || return 1
  set -- ${stat##*) }
  [ "$1" != Z ] && [ "${20}" = "$start" ]
}
pid=$1 start=$2
[ "$(id -u)" != 0 ] || exit 41
alive || exit 0
kill -s "$3" "$pid" || { alive || exit 0; exit 42; }
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25; do
  alive || exit 0
  sleep 0.2
done
exit 43"#;

const MAX_OUTPUT: usize = 16 << 20;

#[derive(Debug, PartialEq, Serialize)]
pub struct Cpu {
    busy: u64,
    total: u64,
    cores: Option<u32>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Memory {
    total: u64,
    available: u64,
    swap_total: u64,
    swap_free: u64,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Disk {
    path: String,
    size: u64,
    used: u64,
    available: u64,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Process {
    pid: u32,
    /// 켜진 시각. 번호가 재사용돼도 다른 프로세스와 구분한다.
    start: u64,
    name: String,
    user: String,
    /// 접속한 사용자의 프로세스라서 종료할 수 있다.
    mine: bool,
    /// 지금까지 쓴 CPU 시간. Cpu의 값과 단위가 같다.
    ticks: u64,
    memory: u64,
}

/// 읽지 못한 값은 None이다.
#[derive(Debug, Serialize)]
pub struct Sample {
    root: bool,
    uptime: Option<f64>,
    cpu: Option<Cpu>,
    memory: Option<Memory>,
    /// 장치 이름별로 받은 양과 보낸 양
    network: Option<HashMap<String, (u64, u64)>>,
    disks: Option<Vec<Disk>>,
    processes: Option<Vec<Process>>,
}

fn cpu(section: &str) -> Option<Cpu> {
    let mut lines = section.lines();
    // user nice system idle iowait irq softirq steal. 뒤의 guest는 user에 이미 들어 있다.
    let fields: Vec<u64> = lines.next()?.strip_prefix("cpu ")?.split_whitespace().take(8).flat_map(str::parse).collect();
    let total = fields.iter().sum();
    let idle = fields.get(3)? + fields.get(4).unwrap_or(&0);
    Some(Cpu { busy: total - idle, total, cores: lines.next().and_then(|n| n.trim().parse().ok()) })
}

fn memory(section: &str) -> Option<Memory> {
    let field = |name: &str| {
        let line = section.lines().find_map(|l| l.strip_prefix(name)?.strip_prefix(':'))?;
        Some(line.split_whitespace().next()?.parse::<u64>().ok()? * 1024)
    };
    Some(Memory {
        total: field("MemTotal").filter(|n| *n > 0)?,
        available: field("MemAvailable")?,
        swap_total: field("SwapTotal").unwrap_or(0),
        swap_free: field("SwapFree").unwrap_or(0),
    })
}

/// Docker나 VPN의 가상 장치는 실제 장치로도 지나가므로 빼야 두 번 세지 않는다.
/// 컨테이너처럼 실제 장치가 하나도 없으면 자기 자신(lo)만 뺀다.
fn network(devices: &str, section: &str) -> Option<HashMap<String, (u64, u64)>> {
    let devices: Vec<_> = devices.lines().collect();
    let mut found = HashMap::new();
    for line in section.lines() {
        let Some((name, numbers)) = line.rsplit_once(':') else { continue };
        let name = name.trim();
        if name == "lo" || !devices.is_empty() && !devices.contains(&name) {
            continue;
        }
        let numbers: Vec<u64> = numbers.split_whitespace().flat_map(str::parse).collect();
        found.insert(name.to_owned(), (*numbers.first()?, *numbers.get(8)?));
    }
    (!section.trim().is_empty()).then_some(found)
}

fn disks(section: &str) -> Option<Vec<Disk>> {
    let disk = |line: &str| {
        let (kind, rest) = line.trim_start().split_once(' ')?;
        let (size, rest) = rest.trim_start().split_once(' ')?;
        let (used, rest) = rest.trim_start().split_once(' ')?;
        let (available, path) = rest.trim_start().split_once(' ')?;
        let size = size.parse().ok().filter(|n| *n > 0)?;
        // Docker는 컨테이너마다 같은 디스크를 overlay로 다시 보여준다.
        (kind != "overlay" || path == "/").then_some(())?;
        Some(Disk { path: path.to_owned(), size, used: used.parse().ok()?, available: available.parse().ok()? })
    };
    let disks: Vec<_> = section.lines().skip(1).filter_map(disk).collect();
    (!disks.is_empty()).then_some(disks)
}

fn processes(owners: &str, section: &str, me: u32, shell: u32) -> Option<Vec<Process>> {
    let owners: HashMap<u32, (u32, u64, &str)> = owners
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let mut number = || fields.next()?.parse::<u64>().ok();
            let (pid, uid, memory) = (number()? as u32, number()? as u32, number()? * 1024);
            Some((pid, (uid, memory, fields.next()?)))
        })
        .collect();
    // 프로그램이 이름에 줄바꿈을 넣을 수 있어, 줄이 아니라 번호와 여는 괄호로 시작을 찾는다.
    let mut records: Vec<String> = vec![];
    for line in section.lines() {
        let begins = line.split_once(" (").is_some_and(|(pid, _)| pid.parse::<u32>().is_ok());
        match records.last_mut() {
            Some(last) if !begins => {
                last.push(' ');
                last.push_str(line);
            }
            _ => records.push(line.to_owned()),
        }
    }
    let process = |record: &String| {
        let (pid, rest) = record.split_once(" (")?;
        let (name, rest) = rest.rsplit_once(") ")?;
        let fields: Vec<_> = rest.split_whitespace().collect();
        let number = |at: usize| fields.get(at)?.parse::<u64>().ok();
        let pid = pid.parse().ok()?;
        // 이 조회를 위해 잠깐 켜진 것과, 이미 끝나고 흔적만 남은 것은 뺀다.
        if pid == shell || number(1)? == u64::from(shell) || fields[0] == "Z" {
            return None;
        }
        let (uid, memory, user) = *owners.get(&pid)?;
        Some(Process {
            pid,
            start: number(19)?,
            name: name.chars().map(|c| if c.is_control() { ' ' } else { c }).collect(),
            user: user.to_owned(),
            mine: uid == me && me != 0,
            ticks: number(11)? + number(12)?,
            memory,
        })
    };
    let found: Vec<_> = records.iter().filter_map(process).collect();
    (!found.is_empty()).then_some(found)
}

fn parse(output: &str) -> Option<Sample> {
    let mut sections: HashMap<&str, &str> = HashMap::new();
    let (first, mut rest) = output.strip_prefix("@self ")?.split_once('\n')?;
    let (shell, me) = first.split_once(' ')?;
    let (shell, me) = (shell.parse().ok()?, me.parse().ok()?);
    // 프로세스 이름에 제목과 같은 글자가 있어도 속지 않게 정해진 순서대로만 자른다.
    let names = ["cpu", "uptime", "memory", "devices", "network", "disks", "owners", "processes"];
    for (i, name) in names.iter().enumerate() {
        rest = rest.strip_prefix(&format!("@{name}\n"))?;
        let end = names.get(i + 1).map_or(Some(rest.len()), |next| {
            let title = format!("@{next}\n");
            if rest.starts_with(&title) { Some(0) } else { rest.find(&format!("\n{title}")).map(|at| at + 1) }
        })?;
        sections.insert(name, &rest[..end]);
        rest = &rest[end..];
    }
    Some(Sample {
        root: me == 0,
        uptime: sections["uptime"].split_whitespace().next().and_then(|n| n.parse().ok()),
        cpu: cpu(sections["cpu"]),
        memory: memory(sections["memory"]),
        network: network(sections["devices"], sections["network"]),
        disks: disks(sections["disks"]),
        processes: processes(sections["owners"], sections["processes"], me, shell),
    })
}

pub async fn sample(server: &Lease) -> Result<Sample> {
    let output = server.run_with(&script(SAMPLE, &[]), &b""[..], MAX_OUTPUT, Some(Duration::from_secs(10)), None).await?;
    parse(&String::from_utf8_lossy(&output.stdout))
        .ok_or_else(|| AppError::new("failed", format!("서버의 상태를 읽지 못했습니다. {}", output.stderr.trim())))
}

/// AI에 알려 줄 요약. CPU 사용률은 1초 사이를 두고 두 번 재서 구한다.
pub async fn summary(server: &Lease) -> Result<Value> {
    let before = sample(server).await?;
    tokio::time::sleep(Duration::from_secs(1)).await;
    Ok(summarize(&before, &sample(server).await?))
}

fn summarize(before: &Sample, now: &Sample) -> Value {
    const TOP: usize = 10;
    let percent = |part: u64, whole: u64| (part as f64 / whole.max(1) as f64 * 1000.0).round() / 10.0;
    let elapsed = match (&before.cpu, &now.cpu) {
        (Some(a), Some(b)) if b.total > a.total => Some((b.total - a.total, b.busy.saturating_sub(a.busy))),
        _ => None,
    };
    let used = |p: &Process| {
        let old = before.processes.iter().flatten().find(|o| (o.pid, o.start) == (p.pid, p.start));
        p.ticks.saturating_sub(old.map_or(p.ticks, |o| o.ticks))
    };
    let top = |key: &dyn Fn(&Process) -> u64| {
        let mut sorted: Vec<_> = now.processes.iter().flatten().collect();
        sorted.sort_by_key(|p| std::cmp::Reverse(key(p)));
        sorted.truncate(TOP);
        let show = |p: &Process| {
            json!({
                "name": p.name, "pid": p.pid, "user": p.user, "memory_bytes": p.memory,
                "cpu_percent": elapsed.map(|(total, _)| percent(used(p), total)),
            })
        };
        sorted.into_iter().map(show).collect::<Vec<_>>()
    };
    json!({
        "uptime_seconds": now.uptime,
        "cpu_percent": elapsed.map(|(total, busy)| percent(busy, total)),
        "cpu_cores": now.cpu.as_ref().and_then(|c| c.cores),
        "memory": now.memory.as_ref().map(|m| json!({
            "total_bytes": m.total, "available_bytes": m.available,
            "swap_total_bytes": m.swap_total, "swap_free_bytes": m.swap_free,
        })),
        "disks": now.disks.as_ref().map(|disks| disks.iter().map(|d| json!({
            "path": d.path, "size_bytes": d.size, "available_bytes": d.available,
            "used_percent": percent(d.used, d.used + d.available),
        })).collect::<Vec<_>>()),
        "top_by_cpu": top(&used),
        "top_by_memory": top(&|p: &Process| p.memory),
    })
}

#[derive(Clone, Copy, Deserialize)]
pub enum Signal {
    #[serde(rename = "TERM")]
    Term,
    #[serde(rename = "KILL")]
    Kill,
}

/// 끝났으면 true, 신호를 보냈지만 아직 실행 중이면 false
pub async fn kill(server: &Lease, pid: u32, start: u64, signal: Signal) -> Result<bool> {
    let signal = match signal {
        Signal::Term => "TERM",
        Signal::Kill => "KILL",
    };
    let output = server.exec(&script(KILL, &[&pid.to_string(), &start.to_string(), signal])).await?;
    match output.status {
        Some(0) => Ok(true),
        Some(43) => Ok(false),
        Some(41) => Err(AppError::new("denied", "root로 접속했을 때는 프로세스를 종료하지 않습니다.")),
        Some(42) => Err(AppError::new("denied", "권한이 없어 종료하지 못했습니다. 다른 계정의 프로세스일 수 있습니다.")),
        _ => Err(output.failure()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OUTPUT: &str = "@self 900 1000\n\
        @cpu\ncpu  10 1 5 100 20 1 2 3 7 0\n4\n\
        @uptime\n3661.50 100.00\n\
        @memory\nMemTotal:       1000 kB\nMemFree:  1 kB\nMemAvailable:    250 kB\nSwapTotal: 8 kB\nSwapFree: 6 kB\n\
        @devices\neth0\n\
        @network\nInter-| Receive | Transmit\n face |bytes packets\n    lo: 9 1 0 0 0 0 0 0 9 1 0 0 0 0 0 0\n\
        \x20 eth0: 500 1 0 0 0 0 0 0 70 1 0 0 0 0 0 0\ndocker0: 400 1 0 0 0 0 0 0 60 1 0 0 0 0 0 0\n\
        @disks\nType 1B-blocks Used Avail Mounted on\next4   1000   600   300 /\n\
        overlay 1000 600 300 /var/lib/docker/overlay2/x/merged\next4 50 1 49 /mnt/my disk\nfuse.x - - - /gone\n\
        @owners\n    1     0  4 root\n   77  1000  8 me\n   78  1000 0 me\n  900 1000 1 me\n  901 1000 1 me\n\
        @processes\n1 (systemd) S 0 1 1 0 -1 4 1 1 1 1 11 22 0 0 20 0 1 0 5 1 1\n\
        77 (a) R 1 (b\n@owners\n1) S 1 1 1 0 -1 4 1 1 1 1 30 4 0 0 20 0 1 0 99 1 1\n\
        78 (dead) Z 1 1 1 0 -1 4 1 1 1 1 0 0 0 0 20 0 1 0 100 1 1\n\
        900 (sh) S 5 1 1 0 -1 4 1 1 1 1 0 0 0 0 20 0 1 0 100 1 1\n\
        901 (cat) R 900 1 1 0 -1 4 1 1 1 1 0 0 0 0 20 0 1 0 100 1 1\n";

    #[test]
    fn reads_every_value() {
        let s = parse(OUTPUT).unwrap();
        assert!(!s.root);
        assert_eq!(s.uptime, Some(3661.5));
        assert_eq!(s.cpu, Some(Cpu { busy: 22, total: 142, cores: Some(4) }));
        assert_eq!(
            s.memory,
            Some(Memory { total: 1024000, available: 256000, swap_total: 8192, swap_free: 6144 })
        );
        assert_eq!(s.network, Some(HashMap::from([("eth0".into(), (500, 70))])));
        let disks: Vec<_> = s.disks.unwrap().into_iter().map(|d| (d.path, d.size, d.used, d.available)).collect();
        assert_eq!(disks, [("/".into(), 1000, 600, 300), ("/mnt/my disk".into(), 50, 1, 49)]);
        let found: Vec<_> =
            s.processes.unwrap().into_iter().map(|p| (p.pid, p.start, p.name, p.mine, p.ticks, p.memory)).collect();
        let expected = [
            (1, 5, "systemd".into(), false, 33, 4096),
            (77, 99, "a) R 1 (b @owners 1".into(), true, 34, 8192),
        ];
        assert_eq!(found, expected);
    }

    #[test]
    fn missing_values_do_not_hide_the_rest() {
        let s = parse("@self 9 0\n@cpu\n@uptime\n5.0 1.0\n@memory\n@devices\n@network\n@disks\n@owners\n@processes\n").unwrap();
        assert!(s.root && s.uptime == Some(5.0));
        assert!(s.cpu.is_none() && s.memory.is_none() && s.network.is_none());
        assert!(s.disks.is_none() && s.processes.is_none());
        assert!(parse("").is_none());
        // 실제 네트워크 장치가 없는 컨테이너
        let only_virtual = network("", "h|x\neth0: 5 0 0 0 0 0 0 0 6 0\nlo: 1 0 0 0 0 0 0 0 1 0\n").unwrap();
        assert_eq!(only_virtual, HashMap::from([("eth0".into(), (5, 6))]));
    }

    #[test]
    fn root_processes_are_never_mine() {
        let found = processes("1 0 4 root\n", "1 (init) S 0 1 1 0 -1 4 1 1 1 1 1 1 0 0 20 0 1 0 5 1 1\n", 0, 9).unwrap();
        assert!(!found[0].mine);
    }

    /// 실제로 실행해, 번호가 같아도 시작 시각이 다르면 건드리지 않는지 본다.
    #[cfg(target_os = "linux")]
    #[test]
    fn kill_checks_which_process_it_is() {
        use std::{fs, os::unix::fs::MetadataExt, os::unix::process::CommandExt, process::Command};
        // root에서는 종료하지 않으므로 root로 시험할 때는 다른 사용자로 실행한다.
        let root = fs::metadata("/proc/self").unwrap().uid() == 0;
        let as_user = |command: &mut Command| {
            if root {
                command.uid(65534);
            }
        };
        let mut target = Command::new("sleep");
        as_user(target.arg("60"));
        let mut target = target.spawn().unwrap();
        let pid = target.id().to_string();
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
        let start: u64 = stat.rsplit_once(") ").unwrap().1.split(' ').nth(19).unwrap().parse().unwrap();
        let run = |start: u64| {
            let mut shell = Command::new("sh");
            as_user(shell.args(["-c", &script(KILL, &[&pid, &start.to_string(), "TERM"])]));
            shell.status().unwrap().code()
        };
        assert_eq!(run(start + 1), Some(0));
        assert!(target.try_wait().unwrap().is_none());
        assert_eq!(run(start), Some(0));
        assert!(!target.wait().unwrap().success());
    }
}
