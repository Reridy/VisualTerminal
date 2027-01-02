//! 열린 터미널 하나하나를 관리한다.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use russh::{ChannelMsg, Disconnect, Sig};
use russh_sftp::client::SftpSession;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::{io::AsyncRead, sync::{
    mpsc::{unbounded_channel, UnboundedSender},
    Notify, OnceCell,
}};

use zeroize::Zeroizing;

use crate::{
    error::{AppError, Result},
    ssh::Handle,
    store::Host,
};

/// 화면이 아직 그리지 못한 출력이 이만큼 쌓이면 서버에서 읽기를 멈춘다.
/// `yes`처럼 출력이 끝없이 쏟아져도 메모리가 늘지 않고 Ctrl+C가 바로 듣는다.
const MAX_UNSEEN: usize = 512 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Closed {
    /// 사용자가 exit 등으로 끝냄
    Exited,
    /// 네트워크나 서버 문제로 끊김
    Lost,
}

enum Input {
    Data(String),
    Resize(u32, u32),
}

enum Control {
    Seen(usize),
    Close,
}

/// SSH 연결 하나. 터미널 탭과 screen 탭이 함께 쓴다.
struct Connection {
    handle: Handle,
    /// 접속할 때의 서버 정보. 그 뒤에 고친 내용은 들어 있지 않다.
    host: Host,
    leases: AtomicUsize,
    /// 파일 화면을 처음 열 때 만들고 연결이 끝날 때까지 함께 쓴다.
    sftp: OnceCell<Arc<SftpSession>>,
    admin: Arc<AdminSecret>,
}

/// 확인된 sudo 비밀번호와 확인한 때. 디스크에는 저장하지 않는다.
#[derive(Default)]
struct AdminSecret(Mutex<Option<(Zeroizing<String>, Instant)>>);

impl AdminSecret {
    /// 다시 쓰지 않더라도 ttl이 지나면 메모리에서 지운다.
    fn set(self: &Arc<Self>, password: Option<Zeroizing<String>>, ttl: Duration) {
        let stored = password.is_some();
        *self.0.lock().unwrap() = password.map(|p| (p, Instant::now()));
        if stored {
            let secret = Arc::downgrade(self);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(ttl).await;
                if let Some(secret) = secret.upgrade() {
                    secret.get(ttl);
                }
            });
        }
    }

    fn get(&self, ttl: Duration) -> Option<Zeroizing<String>> {
        let mut secret = self.0.lock().unwrap();
        // PC가 절전 상태였으면 타이머가 늦을 수 있어 여기서도 본다.
        secret.take_if(|(_, since)| since.elapsed() >= ttl);
        secret.as_ref().map(|(password, _)| password.clone())
    }
}

/// sudo의 기본값과 같다.
const ADMIN_TTL: Duration = Duration::from_secs(15 * 60);

/// 연결을 쓰고 있다는 표시. 마지막 하나가 사라질 때 연결을 끊는다.
pub struct Lease(Arc<Connection>);

impl Lease {
    fn new(connection: Arc<Connection>) -> Self {
        connection.leases.fetch_add(1, Ordering::AcqRel);
        Self(connection)
    }

    pub fn admin(&self) -> Option<Zeroizing<String>> {
        self.0.admin.get(ADMIN_TTL)
    }

    pub fn set_admin(&self, password: Option<Zeroizing<String>>) {
        self.0.admin.set(password, ADMIN_TTL);
    }

    /// 터미널과 별개로 명령 하나를 실행하고 끝날 때까지 기다린다.
    pub async fn exec(&self, command: &str) -> Result<Output> {
        let RawOutput { status, stdout, stderr, .. } = self.run(command, b"", EXEC_MAX_OUTPUT).await?;
        Ok(Output { status, stdout: String::from_utf8_lossy(&stdout).into_owned(), stderr })
    }

    /// 표준 입력을 주고 명령을 실행한다. 출력이 max를 넘으면 뒤를 버린다.
    pub async fn run(&self, command: &str, stdin: &[u8], max: usize) -> Result<RawOutput> {
        self.run_with(command, stdin, max, Some(EXEC_TIMEOUT), None).await
    }

    /// cancel이 켜지면 서버의 명령에 종료 신호를 보내고, 뒷정리를 마칠 때까지 잠시 기다린다.
    pub async fn run_with(
        &self,
        command: &str,
        stdin: impl AsyncRead + Unpin,
        max: usize,
        timeout: Option<Duration>,
        cancel: Option<&AtomicBool>,
    ) -> Result<RawOutput> {
        let lost = |e: russh::Error| AppError::new("lost", format!("서버에서 명령을 실행하지 못했습니다. ({e})"));
        let run = async {
            let channel = self.0.handle.channel_open_session().await.map_err(lost)?;
            channel.exec(true, command).await.map_err(lost)?;
            let (mut reader, writer) = channel.split();
            let feed = async {
                let _ = writer.data(stdin).await;
                let _ = writer.eof().await;
                std::future::pending::<()>().await
            };
            let read = async {
                let (mut status, mut stdout, mut stderr) = (None, vec![], vec![]);
                let (mut stdout_rest, mut stderr_rest) = (Rest::default(), Rest::default());
                while let Some(msg) = reader.wait().await {
                    match msg {
                        ChannelMsg::Data { data } if stdout.len() < max => stdout.extend_from_slice(&data),
                        ChannelMsg::ExtendedData { data, .. } if stderr.len() < EXEC_MAX_OUTPUT => {
                            stderr.extend_from_slice(&data)
                        }
                        ChannelMsg::Data { data } => stdout_rest.push(&data),
                        ChannelMsg::ExtendedData { data, .. } => stderr_rest.push(&data),
                        ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                        _ => {}
                    }
                }
                RawOutput { status, stdout, stderr: String::from_utf8_lossy(&stderr).into_owned(), stdout_rest, stderr_rest }
            };
            let stop = async {
                let Some(cancel) = cancel else { return std::future::pending().await };
                while !cancel.load(Ordering::Relaxed) {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                let _ = writer.signal(Sig::TERM).await;
                tokio::time::sleep(Duration::from_secs(10)).await;
            };
            // 명령이 입력을 다 읽지 않고 끝나도 기다리지 않는다.
            tokio::select! {
                () = feed => unreachable!(),
                output = read => Ok(output),
                () = stop => Err(AppError::new(
                    "failed",
                    "취소했지만 서버가 멈췄는지 확인하지 못했습니다. 목록을 새로 고쳐 확인해 주세요.",
                )),
            }
        };
        tokio::time::timeout(timeout.unwrap_or(Duration::MAX), run)
            .await
            .map_err(|_| AppError::new("timeout", "서버가 명령에 응답하지 않습니다."))?
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if self.0.leases.fetch_sub(1, Ordering::AcqRel) == 1 {
            let connection = self.0.clone();
            tauri::async_runtime::spawn(async move {
                let _ = connection.handle.disconnect(Disconnect::ByApplication, "", "").await;
            });
        }
    }
}

#[derive(Default)]
pub struct RawOutput {
    pub status: Option<u32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
    /// 정한 양을 넘은 출력
    pub stdout_rest: Rest,
    pub stderr_rest: Rest,
}

/// 정한 양을 넘은 출력은 끝부분만 남긴다. 오류는 대개 끝에 있다.
#[derive(Default)]
pub struct Rest {
    pub tail: Vec<u8>,
    /// tail에도 남기지 않고 버린 바이트
    pub dropped: usize,
}

impl Rest {
    const KEEP: usize = 64 << 10;

    fn push(&mut self, data: &[u8]) {
        self.tail.extend_from_slice(data);
        if self.tail.len() > 2 * Self::KEEP {
            let extra = self.tail.len() - Self::KEEP;
            self.tail.drain(..extra);
            self.dropped += extra;
        }
    }
}

/// 터미널 없이 실행한 명령의 결과
pub struct Output {
    pub status: Option<u32>,
    pub stdout: String,
    pub stderr: String,
}

impl Output {
    pub fn failure(&self) -> AppError {
        let detail = [&self.stderr, &self.stdout].map(|s| s.trim()).into_iter().find(|s| !s.is_empty()).unwrap_or("");
        AppError::new("command", format!("서버에서 명령이 실패했습니다. {detail}"))
    }
}

const EXEC_TIMEOUT: Duration = Duration::from_secs(20);
const EXEC_MAX_OUTPUT: usize = 1 << 20;

struct Session {
    input: UnboundedSender<Input>,
    control: UnboundedSender<Control>,
    connection: Arc<Connection>,
}

#[derive(Default)]
pub struct Sessions(Mutex<HashMap<String, Session>>, Arc<Notify>);

impl Sessions {
    fn with(&self, id: &str, f: impl FnOnce(&Session)) {
        // 이미 끝난 세션에 늦게 도착한 입력은 버린다.
        if let Some(session) = self.0.lock().unwrap().get(id) {
            f(session);
        }
    }

    pub fn write(&self, id: &str, data: String) {
        self.with(id, |s| drop(s.input.send(Input::Data(data))));
    }

    pub fn resize(&self, id: &str, cols: u32, rows: u32) {
        self.with(id, |s| drop(s.input.send(Input::Resize(cols, rows))));
    }

    pub fn seen(&self, id: &str, bytes: usize) {
        self.with(id, |s| drop(s.control.send(Control::Seen(bytes))));
    }

    pub fn close(&self, id: &str) {
        if let Some(session) = self.0.lock().unwrap().remove(id) {
            let _ = session.control.send(Control::Close);
            self.1.notify_one();
        }
    }

    /// 터미널이 열리거나 끝날 때 울린다. 기다리는 곳은 하나여야 한다.
    pub fn changed(&self) -> Arc<Notify> {
        self.1.clone()
    }

    fn connection(&self, id: &str) -> Result<Arc<Connection>> {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .map(|s| s.connection.clone())
            .ok_or_else(|| AppError::new("lost", "서버와의 연결이 끊어졌습니다."))
    }

    pub async fn sftp(&self, id: &str) -> Result<Arc<SftpSession>> {
        let connection = self.connection(id)?;
        let sftp = connection
            .sftp
            .get_or_try_init(|| async {
                let fail = |e: String| {
                    AppError::new(
                        "sftp",
                        format!("이 서버에서 파일 기능을 열지 못했습니다. 서버의 SFTP 설정이 꺼져 있을 수 있습니다. ({e})"),
                    )
                };
                let channel = connection.handle.channel_open_session().await.map_err(|e| fail(e.to_string()))?;
                channel.request_subsystem(true, "sftp").await.map_err(|e| fail(e.to_string()))?;
                let sftp = SftpSession::new(channel.into_stream()).await.map_err(|e| fail(e.to_string()))?;
                sftp.set_timeout(30);
                Ok::<_, AppError>(Arc::new(sftp))
            })
            .await?;
        Ok(sftp.clone())
    }

    /// 지금 접속해 있는 서버들. 한 서버에 여러 번 접속했으면 하나만 돌려준다.
    pub fn hosts(&self) -> Vec<(String, Host)> {
        let mut found: Vec<(String, Host)> = vec![];
        for (id, session) in self.0.lock().unwrap().iter() {
            let connection = &session.connection;
            // 터미널이 끝나면 control을 받는 쪽이 사라진다. 그 탭이 남아 있어도 접속한 것이 아니다.
            let open = !session.control.is_closed() && !connection.handle.is_closed();
            if open && found.iter().all(|(_, h)| *h != connection.host) {
                found.push((id.clone(), connection.host.clone()));
            }
        }
        found
    }

    /// 명령을 실행하는 동안 탭이 닫혀도 끝까지 마칠 수 있게 연결을 붙잡아 둔다.
    pub fn lease(&self, id: &str) -> Result<Lease> {
        self.connection(id).map(Lease::new)
    }

    /// 새 연결에서 터미널을 연다. command가 있으면 셸 대신 그 명령을 실행한다.
    pub async fn open(
        &self,
        handle: Handle,
        host: Host,
        command: Option<String>,
        size: (u32, u32),
        on_data: Channel<InvokeResponseBody>,
        on_closed: Channel<Closed>,
    ) -> Result<String> {
        let connection = Arc::new(Connection { handle, host, leases: AtomicUsize::new(0), sftp: OnceCell::new(), admin: Arc::default() });
        self.open_on(connection, command, size, on_data, on_closed).await
    }

    /// 이미 열린 탭의 연결에 터미널을 하나 더 연다. 다시 로그인하지 않는다.
    pub async fn open_beside(
        &self,
        id: &str,
        command: String,
        size: (u32, u32),
        on_data: Channel<InvokeResponseBody>,
        on_closed: Channel<Closed>,
    ) -> Result<String> {
        self.open_on(self.connection(id)?, Some(command), size, on_data, on_closed).await
    }

    async fn open_on(
        &self,
        connection: Arc<Connection>,
        command: Option<String>,
        (cols, rows): (u32, u32),
        on_data: Channel<InvokeResponseBody>,
        on_closed: Channel<Closed>,
    ) -> Result<String> {
        let fail = |e: russh::Error| {
            AppError::new("shell", format!("로그인은 됐지만 터미널을 열지 못했습니다. ({e})"))
        };
        let channel = connection.handle.channel_open_session().await.map_err(fail)?;
        channel.request_pty(false, "xterm-256color", cols, rows, 0, 0, &[]).await.map_err(fail)?;
        match command {
            Some(command) => channel.exec(false, command).await.map_err(fail)?,
            None => channel.request_shell(false).await.map_err(fail)?,
        }
        let (mut reader, writer) = channel.split();

        let (input, mut input_rx) = unbounded_channel();
        let (control, mut control_rx) = unbounded_channel();
        let lease = Lease::new(connection.clone());
        let changed = self.changed();

        // 입력과 출력을 다른 작업으로 나눈다. 큰 붙여넣기로 쓰기가 막혀도 출력은 계속 읽힌다.
        tauri::async_runtime::spawn(async move {
            while let Some(msg) = input_rx.recv().await {
                let sent = match msg {
                    Input::Data(data) => writer.data_bytes(data.into_bytes()).await,
                    Input::Resize(cols, rows) => writer.window_change(cols, rows, 0, 0).await,
                };
                if sent.is_err() {
                    break;
                }
            }
            // 연결을 함께 쓰는 다른 탭은 두고 이 터미널만 닫는다.
            let _ = writer.close().await;
        });

        tauri::async_runtime::spawn(async move {
            let mut unseen = 0usize;
            let mut exited = false;
            loop {
                tokio::select! {
                    msg = control_rx.recv() => match msg {
                        Some(Control::Seen(n)) => unseen = unseen.saturating_sub(n),
                        Some(Control::Close) | None => break,
                    },
                    msg = reader.wait(), if unseen < MAX_UNSEEN => match msg {
                        Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                            unseen += data.len();
                            if on_data.send(InvokeResponseBody::Raw(data.to_vec())).is_err() {
                                break;
                            }
                        }
                        Some(ChannelMsg::ExitStatus { .. } | ChannelMsg::ExitSignal { .. }) => exited = true,
                        Some(ChannelMsg::Close) | None => break,
                        Some(_) => {}
                    },
                }
            }
            let _ = on_closed.send(if exited { Closed::Exited } else { Closed::Lost });
            drop(lease);
            drop(control_rx);
            changed.notify_one();
        });

        let id = uuid::Uuid::new_v4().to_string();
        self.0.lock().unwrap().insert(id.clone(), Session { input, control, connection });
        self.1.notify_one();
        Ok(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admin_password_is_erased_without_being_used_again() {
        let secret = Arc::new(AdminSecret::default());
        let ttl = Duration::from_millis(100);
        secret.set(Some(Zeroizing::new("pw".into())), ttl);
        assert_eq!(secret.get(ttl).as_deref().map(String::as_str), Some("pw"));
        std::thread::sleep(Duration::from_millis(600));
        assert!(secret.0.lock().unwrap().is_none());
    }
}
