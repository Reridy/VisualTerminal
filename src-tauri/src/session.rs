//! 열린 터미널 하나하나를 관리한다.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use russh::{ChannelMsg, Disconnect};
use russh_sftp::client::SftpSession;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::{
    mpsc::{unbounded_channel, UnboundedSender},
    OnceCell,
};

use crate::{
    error::{AppError, Result},
    ssh::Handle,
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

struct Session {
    input: UnboundedSender<Input>,
    control: UnboundedSender<Control>,
    handle: Arc<Handle>,
    /// 파일 화면을 처음 열 때 만들고 접속이 끝날 때까지 함께 쓴다.
    sftp: Arc<OnceCell<Arc<SftpSession>>>,
}

#[derive(Default)]
pub struct Sessions(Mutex<HashMap<String, Session>>);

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
        }
    }

    fn connection(&self, id: &str) -> Result<(Arc<Handle>, Arc<OnceCell<Arc<SftpSession>>>)> {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .map(|s| (s.handle.clone(), s.sftp.clone()))
            .ok_or_else(|| AppError::new("lost", "서버와의 연결이 끊어졌습니다."))
    }

    pub async fn sftp(&self, id: &str) -> Result<Arc<SftpSession>> {
        let (handle, cell) = self.connection(id)?;
        let sftp = cell
            .get_or_try_init(|| async {
                let fail = |e: String| {
                    AppError::new(
                        "sftp",
                        format!("이 서버에서 파일 기능을 열지 못했습니다. 서버의 SFTP 설정이 꺼져 있을 수 있습니다. ({e})"),
                    )
                };
                let channel = handle.channel_open_session().await.map_err(|e| fail(e.to_string()))?;
                channel.request_subsystem(true, "sftp").await.map_err(|e| fail(e.to_string()))?;
                let sftp = SftpSession::new(channel.into_stream()).await.map_err(|e| fail(e.to_string()))?;
                sftp.set_timeout(30);
                Ok::<_, AppError>(Arc::new(sftp))
            })
            .await?;
        Ok(sftp.clone())
    }

    /// 터미널과 별개로 명령 하나를 실행하고 성공할 때까지 기다린다.
    pub async fn exec(&self, id: &str, command: &str) -> Result<()> {
        let (handle, _) = self.connection(id)?;
        let lost = |e: russh::Error| AppError::new("lost", format!("서버에서 명령을 실행하지 못했습니다. ({e})"));
        let mut channel = handle.channel_open_session().await.map_err(lost)?;
        channel.exec(true, command).await.map_err(lost)?;
        let mut status = None;
        let mut errors = Vec::new();
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::ExtendedData { data, .. } if errors.len() < 2000 => errors.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                _ => {}
            }
        }
        if status == Some(0) {
            return Ok(());
        }
        let detail = String::from_utf8_lossy(&errors).trim().to_owned();
        Err(AppError::new("command", format!("서버에서 명령이 실패했습니다. {detail}")))
    }

    pub async fn open(
        &self,
        handle: Handle,
        (cols, rows): (u32, u32),
        on_data: Channel<InvokeResponseBody>,
        on_closed: Channel<Closed>,
    ) -> Result<String> {
        let fail = |e: russh::Error| {
            AppError::new("shell", format!("로그인은 됐지만 터미널을 열지 못했습니다. ({e})"))
        };
        let handle = Arc::new(handle);
        let channel = handle.channel_open_session().await.map_err(fail)?;
        channel.request_pty(false, "xterm-256color", cols, rows, 0, 0, &[]).await.map_err(fail)?;
        channel.request_shell(false).await.map_err(fail)?;
        let (mut reader, writer) = channel.split();

        let (input, mut input_rx) = unbounded_channel();
        let (control, mut control_rx) = unbounded_channel();
        let connection = handle.clone();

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
            let _ = connection.disconnect(Disconnect::ByApplication, "", "").await;
        });

        let id = uuid::Uuid::new_v4().to_string();
        self.0.lock().unwrap().insert(id.clone(), Session { input, control, handle, sftp: Arc::default() });
        Ok(id)
    }
}
