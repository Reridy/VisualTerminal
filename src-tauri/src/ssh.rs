//! SSH 접속과 인증. 화면(Tauri)은 모르는 모듈이다.

use std::{
    borrow::Cow,
    future::Future,
    io::ErrorKind,
    sync::{Arc, Mutex},
    time::Duration,
};

use russh::{
    client::{self, AuthResult, KeyboardInteractiveAuthResponse as KbdResponse},
    keys::{
        self, Algorithm, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey,
        PublicKeyOrCertificate,
    },
    MethodKind, MethodSet, Preferred,
};
use tokio::net::{lookup_host, TcpStream};
use zeroize::Zeroizing;

use crate::{
    error::{AppError, HostKeyInfo, Result},
    keys::{is_encrypted, Keys},
    store::{AuthKind, Host},
};

const TCP_TIMEOUT: Duration = Duration::from_secs(10);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const AUTH_TIMEOUT: Duration = Duration::from_secs(30);

pub struct Client {
    trusted: Option<PublicKey>,
    /// 서버가 내민 키. 저장된 지문과 다를 때만 채운다.
    rejected: Arc<Mutex<Option<PublicKey>>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_key: &PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        // 서버 인증서는 요청하지 않으므로(Preferred 기본값) 일반 키만 온다.
        let PublicKeyOrCertificate::PublicKey { key, .. } = server_key else {
            return Ok(false);
        };
        let ok = self.trusted.as_ref().is_some_and(|t| t.key_data() == key.key_data());
        if !ok {
            *self.rejected.lock().unwrap() = Some(key.clone());
        }
        Ok(ok)
    }
}

pub type Handle = client::Handle<Client>;

/// 인증에 쓸 자료. 네트워크에 접속하기 전에 준비해서, 빠진 것이 있으면 먼저 알린다.
pub enum Credential {
    Password(Zeroizing<String>),
    Key(Arc<PrivateKey>),
}

impl Credential {
    pub fn prepare(host: &Host, secret: Option<&str>, stored: &Keys) -> Result<Self> {
        match host.auth {
            AuthKind::Password => secret
                .map(|s| Self::Password(Zeroizing::new(s.to_owned())))
                .ok_or_else(|| AppError::new("password_required", "비밀번호를 입력해 주세요.")),
            AuthKind::Key if host.key_path.is_empty() => {
                Err(AppError::new("key_missing", "이 PC에서 쓸 SSH 키를 아직 고르지 않았습니다. 서버를 수정해 키를 골라 주세요."))
            }
            AuthKind::Key => Self::key(&read_key_file(&host.key_path)?, secret),
            AuthKind::Stored => Self::key(&stored.open(&host.key_id)?, secret),
        }
    }

    fn key(text: &str, passphrase: Option<&str>) -> Result<Self> {
        decode_key(text, passphrase).map(|k| Self::Key(Arc::new(k)))
    }
}

fn read_key_file(path: &str) -> Result<Zeroizing<String>> {
    let text = std::fs::read_to_string(path).map(Zeroizing::new).map_err(|e| {
        let why = match e.kind() {
            ErrorKind::NotFound => "파일이 없습니다",
            ErrorKind::PermissionDenied => "읽을 권한이 없습니다",
            ErrorKind::InvalidData => "SSH 키 파일이 아닙니다",
            _ => "파일을 읽지 못했습니다",
        };
        AppError::new("key_file", format!("SSH 키를 열 수 없습니다. {why}: {path}"))
    })?;
    if text.starts_with("ssh-") || text.starts_with("ecdsa-") {
        return Err(AppError::new(
            "key_file",
            "선택한 파일은 공개 키입니다. 이름 끝에 .pub이 없는 개인 키를 선택해 주세요.",
        ));
    }
    Ok(text)
}

fn decode_key(text: &str, passphrase: Option<&str>) -> Result<PrivateKey> {
    if !is_encrypted(text) {
        return keys::decode_secret_key(text, None)
            .map_err(|e| AppError::new("key_file", format!("SSH 키 형식을 읽을 수 없습니다. ({e})")));
    }
    let Some(passphrase) = passphrase else {
        return Err(AppError::new("passphrase_required", "이 SSH 키에는 암호가 걸려 있습니다."));
    };
    keys::decode_secret_key(text, Some(passphrase))
        .map_err(|_| AppError::new("passphrase_wrong", "SSH 키의 암호가 맞지 않습니다."))
}

async fn within<T>(limit: Duration, what: &str, f: impl Future<Output = T>) -> Result<T> {
    tokio::time::timeout(limit, f).await.map_err(|_| {
        AppError::new("timeout", format!("{what} 시간이 초과되었습니다. 서버가 응답하지 않습니다."))
    })
}

async fn tcp(address: &str, port: u16) -> Result<TcpStream> {
    let host = address.trim_start_matches('[').trim_end_matches(']');
    let addrs: Vec<_> = within(TCP_TIMEOUT, "주소 찾기", lookup_host((host, port)))
        .await?
        .map_err(|_| {
            AppError::new(
                "dns",
                format!("'{address}' 주소를 찾을 수 없습니다. 주소의 철자와 인터넷 연결을 확인해 주세요."),
            )
        })?
        .collect();
    let stream = within(TCP_TIMEOUT, "접속", TcpStream::connect(addrs.as_slice()))
        .await
        .map_err(|_| {
            AppError::new(
                "timeout",
                format!("{address}:{port}에서 응답이 없습니다. 주소, 서버 전원, 방화벽을 확인해 주세요."),
            )
        })?
        .map_err(|e| match e.kind() {
            ErrorKind::ConnectionRefused => AppError::new(
                "refused",
                format!("{address}의 {port}번 포트가 접속을 거부했습니다. 포트 번호와 SSH 서버 실행 여부를 확인해 주세요."),
            ),
            ErrorKind::HostUnreachable | ErrorKind::NetworkUnreachable => AppError::new(
                "unreachable",
                format!("{address}까지 연결할 경로가 없습니다. 네트워크나 VPN을 확인해 주세요."),
            ),
            ErrorKind::TimedOut => AppError::new(
                "timeout",
                format!("{address}:{port}에서 응답이 없습니다. 주소, 서버 전원, 방화벽을 확인해 주세요."),
            ),
            _ => AppError::new("network", format!("서버에 접속하지 못했습니다. ({e})")),
        })?;
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

/// 저장된 지문과 같은 종류의 키를 먼저 요청한다. 서버가 키를 여러 개 가졌을 때
/// 다른 종류의 키를 받아 '지문이 바뀌었다'고 잘못 경고하는 일을 막는다.
fn preferred(trusted: Option<&PublicKey>) -> Preferred {
    let mut preferred = Preferred::default();
    if let Some(trusted) = trusted {
        let same_kind = |a: &Algorithm| match (a, trusted.algorithm()) {
            (Algorithm::Rsa { .. }, Algorithm::Rsa { .. }) => true,
            (a, b) => *a == b,
        };
        let mut order = preferred.key.to_vec();
        order.sort_by_key(|a| !same_kind(a));
        preferred.key = Cow::Owned(order);
    }
    preferred
}

/// peer는 다른 PC에서 확인한 지문이다. 같아도 저절로 믿지 않고, 다르면 접속을 막는다.
pub async fn connect(
    host: &Host,
    known: Option<&str>,
    peer: Option<&str>,
    credential: Credential,
) -> Result<Handle> {
    let trusted = known
        .map(PublicKey::from_openssh)
        .transpose()
        .map_err(|e| AppError::storage("저장된 서버 지문이 손상되었습니다.", e))?;
    let mut config = client::Config::default();
    let peer = peer.filter(|_| trusted.is_none()).and_then(|k| PublicKey::from_openssh(k).ok());
    config.preferred = preferred(trusted.as_ref().or(peer.as_ref()));
    config.keepalive_interval = Some(Duration::from_secs(15));
    config.keepalive_max = 3;
    let config = Arc::new(config);
    let rejected = Arc::new(Mutex::new(None));
    let previous = trusted.as_ref().map(|k| k.fingerprint(HashAlg::Sha256).to_string());
    let handler = Client { trusted, rejected: rejected.clone() };

    let stream = tcp(&host.address, host.port).await?;
    let connected =
        tokio::time::timeout(HANDSHAKE_TIMEOUT, client::connect_stream(config, stream, handler))
            .await
            .map_err(|_| {
                AppError::new(
                    "timeout",
                    "서버에 연결됐지만 SSH 응답이 없습니다. 이 포트가 SSH 서버인지, 서버가 멈춰 있지 않은지 확인해 주세요.",
                )
            })?;
    let mut handle = match connected {
        Ok(handle) => handle,
        Err(e) => {
            return Err(match rejected.lock().unwrap().take() {
                Some(key) => host_key_error(key, previous, peer)?,
                None => AppError::new(
                    "handshake",
                    format!("SSH 연결을 시작하지 못했습니다. 이 포트가 SSH 서버인지 확인해 주세요. ({e})"),
                ),
            })
        }
    };

    within(AUTH_TIMEOUT, "로그인", authenticate(&mut handle, &host.user, credential)).await??;
    Ok(handle)
}

fn host_key_error(key: PublicKey, previous: Option<String>, peer: Option<PublicKey>) -> Result<AppError> {
    let was_known = previous.is_some();
    let peer_matches = peer.as_ref().map(|p| p.key_data() == key.key_data());
    let previous = previous.or_else(|| {
        peer.filter(|_| peer_matches == Some(false)).map(|p| p.fingerprint(HashAlg::Sha256).to_string())
    });
    let info = HostKeyInfo {
        algorithm: key.algorithm().to_string(),
        fingerprint: key.fingerprint(HashAlg::Sha256).to_string(),
        key: key
            .to_openssh()
            .map_err(|e| AppError::new("handshake", format!("서버 키를 읽지 못했습니다. ({e})")))?,
        previous,
        peer: peer_matches,
    };
    let (code, message) = if was_known {
        (
            "host_key_changed",
            "서버의 지문이 저장된 것과 달라서 접속을 막았습니다. 서버를 다시 설치했거나, 누군가 중간에서 서버인 척하고 있을 수 있습니다.",
        )
    } else if peer_matches == Some(false) {
        (
            "host_key_changed",
            "서버의 지문이 다른 PC에서 확인한 것과 달라서 접속을 막았습니다. 서버를 다시 설치했거나, 누군가 중간에서 서버인 척하고 있을 수 있습니다.",
        )
    } else {
        ("host_key_unknown", "처음 접속하는 서버입니다.")
    };
    Ok(AppError { host_key: Some(info), ..AppError::new(code, message) })
}

async fn authenticate(handle: &mut Handle, user: &str, credential: Credential) -> Result<()> {
    let lost = |e: russh::Error| {
        AppError::new("lost", format!("로그인 도중 서버가 연결을 끊었습니다. ({e})"))
    };
    let (result, is_password) = match credential {
        Credential::Password(password) => {
            let result = handle.authenticate_password(user, password.as_str()).await.map_err(lost)?;
            // 비밀번호를 '대화형'으로만 받는 서버가 있다. 비밀번호 방식 자체를 지원하지 않을 때만
            // 시도한다. 틀린 비밀번호를 두 번 보내 계정이 잠기는 일을 피하기 위해서다.
            let interactive_only = matches!(&result, AuthResult::Failure { remaining_methods, .. }
                if !remaining_methods.contains(&MethodKind::Password)
                    && remaining_methods.contains(&MethodKind::KeyboardInteractive));
            if interactive_only {
                return keyboard_interactive(handle, user, &password).await;
            }
            (result, true)
        }
        Credential::Key(key) => {
            let hash = if key.algorithm().is_rsa() {
                handle.best_supported_rsa_hash().await.map_err(lost)?.unwrap_or(Some(HashAlg::Sha256))
            } else {
                None
            };
            let key = PrivateKeyWithHashAlg::new(key, hash);
            (handle.authenticate_publickey(user, key).await.map_err(lost)?, false)
        }
    };
    match result {
        AuthResult::Success => Ok(()),
        AuthResult::Failure { partial_success: true, .. } => Err(AppError::new(
            "auth_unsupported",
            "서버가 추가 인증(2단계 인증 등)을 요구합니다. 아직 지원하지 않습니다.",
        )),
        AuthResult::Failure { remaining_methods, .. } => Err(auth_failure(is_password, &remaining_methods)),
    }
}

fn auth_failure(is_password: bool, remaining: &MethodSet) -> AppError {
    if !is_password {
        AppError::new(
            "key_rejected",
            "서버가 이 SSH 키를 받아들이지 않았습니다. 사용자 이름과, 서버의 ~/.ssh/authorized_keys에 공개 키가 등록되어 있는지 확인해 주세요.",
        )
    } else if remaining.contains(&MethodKind::Password) {
        AppError::new("auth_failed", "사용자 이름 또는 비밀번호가 맞지 않습니다.")
    } else {
        AppError::new(
            "auth_unsupported",
            "이 서버는 비밀번호 로그인을 허용하지 않습니다. 서버 정보를 수정해 SSH 키 방식으로 바꿔 주세요.",
        )
    }
}

async fn keyboard_interactive(handle: &mut Handle, user: &str, password: &str) -> Result<()> {
    let lost = |e: russh::Error| {
        AppError::new("lost", format!("로그인 도중 서버가 연결을 끊었습니다. ({e})"))
    };
    let mut answered = false;
    let mut reply =
        handle.authenticate_keyboard_interactive_start(user, None).await.map_err(lost)?;
    loop {
        reply = match reply {
            KbdResponse::Success => return Ok(()),
            KbdResponse::Failure { .. } => {
                return Err(AppError::new("auth_failed", "사용자 이름 또는 비밀번호가 맞지 않습니다."))
            }
            KbdResponse::InfoRequest { prompts, .. } => {
                let answers = match prompts.as_slice() {
                    [] => vec![],
                    // 가려서 입력받는 첫 질문만 비밀번호로 본다.
                    [p] if !p.echo && !answered => {
                        answered = true;
                        vec![password.to_owned()]
                    }
                    _ => {
                        return Err(AppError::new(
                            "auth_unsupported",
                            "서버가 추가 인증(2단계 인증 등)을 요구합니다. 아직 지원하지 않습니다.",
                        ))
                    }
                };
                handle.authenticate_keyboard_interactive_respond(answers).await.map_err(lost)?
            }
        };
    }
}
