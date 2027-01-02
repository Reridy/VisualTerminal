//! 서버의 GNU screen 세션을 다룬다. 접속이 끊겨도 세션 안의 작업은 서버에서 계속 실행된다.

use serde::Serialize;

use crate::{
    error::{AppError, Result},
    keys::shell_quote,
    session::Lease,
};

/// screen은 소켓 이름이 길면 성공했다고 답하면서 만들지 않는다. 한글은 한 글자가 3바이트다.
const MAX_NAME_BYTES: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Attached,
    Detached,
    /// 프로세스는 죽고 흔적만 남음
    Dead,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Screen {
    /// `번호.이름`. 이름이 같은 세션이 있어도 하나를 가리킨다.
    pub id: String,
    pub name: String,
    pub state: State,
}

#[derive(Debug, Serialize)]
pub struct Screens {
    pub installed: bool,
    pub screens: Vec<Screen>,
}

fn parse(output: &str) -> Vec<Screen> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.strip_prefix('\t')?.trim_end().split('\t');
            let id = fields.next()?;
            let state = fields.next_back()?;
            check_id(id).ok()?;
            Some(Screen {
                id: id.to_owned(),
                name: id.split_once('.')?.1.to_owned(),
                state: match state {
                    s if s.contains("Dead") => State::Dead,
                    s if s.to_ascii_lowercase().contains("attached") => State::Attached,
                    s if s.contains("Detached") => State::Detached,
                    _ => return None,
                },
            })
        })
        .collect()
}

fn check_id(id: &str) -> Result<()> {
    let valid = id
        .split_once('.')
        .is_some_and(|(pid, name)| !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()) && !name.is_empty())
        && !id.contains(char::is_control);
    valid.then_some(()).ok_or_else(|| AppError::new("invalid", "screen 세션 번호가 올바르지 않습니다."))
}

fn check_name(name: &str) -> Result<&str> {
    let name = name.trim();
    let allowed = |c: char| c.is_alphanumeric() || "-_.".contains(c);
    if name.is_empty() || name.starts_with(['-', '.']) || !name.chars().all(allowed) {
        return Err(AppError::new("invalid", "이름에는 글자, 숫자, - _ . 만 쓸 수 있습니다. 빈칸은 쓸 수 없습니다."));
    }
    if name.len() > MAX_NAME_BYTES {
        return Err(AppError::new("invalid", "이름이 너무 깁니다. 한글은 20자, 영문은 60자까지 쓸 수 있습니다."));
    }
    Ok(name)
}

/// 이미 다른 곳에서 열려 있어도 그쪽을 끊지 않고 같은 화면을 함께 본다(-x).
pub fn attach_command(id: &str) -> Result<String> {
    check_id(id)?;
    Ok(format!("screen -U -x {}", shell_quote(id)))
}

pub fn quit_command(id: &str) -> Result<String> {
    check_id(id)?;
    Ok(format!("screen -S {} -X quit", shell_quote(id)))
}

pub async fn list(server: &Lease) -> Result<Screens> {
    // screen -ls는 세션이 없으면 실패로 끝나므로 결과 코드로는 판단하지 않는다.
    let command = "command -v screen >/dev/null 2>&1 || exit 127; screen -ls; exit 0";
    let output = server.exec(command).await?;
    match output.status {
        Some(127) => Ok(Screens { installed: false, screens: vec![] }),
        Some(0) => Ok(Screens { installed: true, screens: parse(&output.stdout) }),
        _ => Err(output.failure()),
    }
}

pub async fn create(server: &Lease, name: &str) -> Result<Screen> {
    let name = check_name(name)?;
    let find = |found: Screens| found.screens.into_iter().find(|s| s.name == name);
    if find(list(server).await?).is_some() {
        return Err(AppError::new("exists", "같은 이름의 세션이 이미 있습니다."));
    }
    let output = server.exec(&format!("screen -U -dmS {}", shell_quote(name))).await?;
    find(list(server).await?).ok_or_else(|| output.failure())
}

pub async fn quit(server: &Lease, id: &str) -> Result<()> {
    check_id(id)?;
    let find = |found: Screens| found.screens.into_iter().find(|s| s.id == id);
    let output = match find(list(server).await?) {
        None => return Ok(()),
        Some(s) if s.state == State::Dead => {
            server.exec(&format!("screen -wipe {}", shell_quote(id))).await?
        }
        Some(_) => server.exec(&quit_command(id)?).await?,
    };
    // quit은 요청만 보내고 바로 돌아온다. 실제로 끝날 때까지 잠깐 기다린다.
    for _ in 0..10 {
        if find(list(server).await?).is_none() {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    Err(output.failure())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_output() {
        let output = "There are screens on:\r\n\
            \t23511.a.b\t(12/26/26 12:11:35)\t(Dead ???)\n\
            \t23508.작업-1\t(12/26/26 12:11:35)\t(Detached)\n\
            \t7.x\t(12/26/26 12:11:35)\t(Attached)\r\n\
            \t8.old\t(Multi, attached)\n\
            Remove dead screens with 'screen -wipe'.\n4 Sockets in /run/screen/S-me.\r\n";
        let found: Vec<_> = parse(output).into_iter().map(|s| (s.id, s.name, s.state)).collect();
        let expected = [
            ("23511.a.b", "a.b", State::Dead),
            ("23508.작업-1", "작업-1", State::Detached),
            ("7.x", "x", State::Attached),
            ("8.old", "old", State::Attached),
        ];
        assert_eq!(found, expected.map(|(i, n, s)| (i.to_owned(), n.to_owned(), s)));
        assert!(parse("No Sockets found in /run/screen/S-me.\r\n\r\n").is_empty());
    }

    #[test]
    fn names_and_ids_cannot_smuggle_commands() {
        for bad in ["", "-X", ".a", "a b", "a;b", "$(id)", "a'b", "a/b", "a\n", &"가".repeat(21)] {
            assert!(check_name(bad).is_err() || bad == "a\n", "{bad:?}");
        }
        for bad in ["", "a.b", "1.", "1", "-1.a", "1.a\nb"] {
            assert!(attach_command(bad).is_err(), "{bad:?}");
        }
        assert_eq!(attach_command("1.a'; id").unwrap(), r"screen -U -x '1.a'\''; id'");
    }
}
