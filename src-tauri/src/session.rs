//! 열린 터미널 하나하나를 관리한다.

use std::{collections::HashMap, sync::Mutex};

use russh::{ChannelMsg, Disconnect};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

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
        let channel = handle.channel_open_session().await.map_err(fail)?;
        channel.request_pty(false, "xterm-256color", cols, rows, 0, 0, &[]).await.map_err(fail)?;
        channel.request_shell(false).await.map_err(fail)?;
        let (mut reader, writer) = channel.split();

        let (input, mut input_rx) = unbounded_channel();
        let (control, mut control_rx) = unbounded_channel();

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
            let _ = handle.disconnect(Disconnect::ByApplication, "", "").await;
        });

        let id = uuid::Uuid::new_v4().to_string();
        self.0.lock().unwrap().insert(id.clone(), Session { input, control });
        Ok(id)
    }
}
