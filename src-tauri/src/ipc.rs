//! AI 연결 프로그램(vt-mcp)과 앱 사이의 통로. 같은 Windows 계정만 열 수 있는 이름 있는 파이프를 쓴다.
//! 한 줄이 메시지 하나(JSON)다. 앱과 연결 프로그램이 이 파일을 함께 쓴다.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// 연결 프로그램이 보내는 것. Claude Desktop에 설치된 연결 프로그램은 앱과 함께 업데이트되지 않으므로
/// 이미 있는 항목의 뜻은 바꾸지 않는다.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Message {
    Call { id: u64, client: String, tool: String, args: Map<String, Value> },
    Cancel { id: u64 },
}

/// 앱의 답
#[derive(Debug, PartialEq, Serialize, Deserialize)]
pub struct Reply {
    pub id: u64,
    pub text: String,
    pub error: bool,
}

#[cfg(windows)]
pub use windows::{connect, Listener};
#[cfg(unix)]
pub use unix::{connect, Listener};

#[cfg(windows)]
mod windows {
    use std::{ffi::c_void, io, os::windows::io::AsRawHandle, ptr::null_mut, time::Duration};

    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, LocalFree, ERROR_PIPE_BUSY, HANDLE},
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo,
                SDDL_REVISION_1, SE_KERNEL_OBJECT,
            },
            GetTokenInformation, TokenUser, OWNER_SECURITY_INFORMATION, PSID, SECURITY_ATTRIBUTES, TOKEN_QUERY,
            TOKEN_USER,
        },
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };

    fn check(ok: i32) -> io::Result<()> {
        if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
    }

    /// 안전 조건: sid는 올바른 SID를 가리켜야 한다.
    unsafe fn sid_text(sid: PSID) -> io::Result<String> {
        let mut text = null_mut();
        check(ConvertSidToStringSidW(sid, &mut text))?;
        let length = (0..).take_while(|i| *text.add(*i) != 0).count();
        let owned = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        LocalFree(text.cast());
        Ok(owned)
    }

    /// 지금 실행 중인 Windows 계정
    fn user() -> io::Result<String> {
        unsafe {
            let mut token: HANDLE = null_mut();
            check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token))?;
            // TOKEN_USER 뒤에 SID가 붙어 온다. u64 배열이라 정렬도 맞는다.
            let mut buffer = [0u64; 64];
            let mut length = 0;
            let found = check(GetTokenInformation(
                token, TokenUser, buffer.as_mut_ptr().cast(), size_of_val(&buffer) as u32, &mut length,
            ));
            CloseHandle(token);
            found?;
            sid_text((*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid)
        }
    }

    fn name(user: &str) -> String {
        format!(r"\\.\pipe\io.github.reridy.visualterminal.ai.{user}")
    }

    /// 만든 계정만 열 수 있는 파이프. first면 같은 이름이 이미 있을 때 실패한다.
    fn create(user: &str, first: bool) -> io::Result<NamedPipeServer> {
        let rules: Vec<u16> = format!("O:{user}D:P(A;;GA;;;{user})\0").encode_utf16().collect();
        unsafe {
            let mut descriptor: *mut c_void = null_mut();
            check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
                rules.as_ptr(), SDDL_REVISION_1, &mut descriptor, null_mut(),
            ))?;
            let mut attributes = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            let pipe = ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(name(user), (&raw mut attributes).cast());
            LocalFree(descriptor);
            pipe
        }
    }

    pub struct Listener {
        user: String,
        next: NamedPipeServer,
    }

    impl Listener {
        pub async fn bind() -> io::Result<Self> {
            let user = user()?;
            Ok(Self { next: create(&user, true)?, user })
        }

        pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
            self.next.connect().await?;
            let next = create(&self.user, false)?;
            Ok(std::mem::replace(&mut self.next, next))
        }
    }

    pub async fn connect() -> io::Result<NamedPipeClient> {
        let user = user()?;
        let mut tries = 0;
        let pipe = loop {
            match ClientOptions::new().open(name(&user)) {
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) && tries < 20 => {
                    tries += 1;
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                other => break other?,
            }
        };
        // 앱이 꺼진 사이 다른 계정이 같은 이름의 파이프를 만들어 두었으면 쓰지 않는다.
        let owner = unsafe {
            let (mut owner, mut descriptor): (PSID, *mut c_void) = (null_mut(), null_mut());
            let code = GetSecurityInfo(
                pipe.as_raw_handle(), SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION,
                &mut owner, null_mut(), null_mut(), null_mut(), &mut descriptor,
            );
            if code != 0 {
                return Err(io::Error::from_raw_os_error(code as i32));
            }
            let text = sid_text(owner);
            LocalFree(descriptor);
            text?
        };
        if owner != user {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "다른 계정이 만든 통로입니다"));
        }
        Ok(pipe)
    }
}

/// 개발과 시험용
#[cfg(unix)]
mod unix {
    use std::{fs, io, os::unix::fs::PermissionsExt, path::PathBuf};

    use tokio::net::{UnixListener, UnixStream};

    fn path() -> PathBuf {
        let data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/share")
        });
        data.join("io.github.reridy.visualterminal/ai.sock")
    }

    pub struct Listener(UnixListener);

    impl Listener {
        pub async fn bind() -> io::Result<Self> {
            let path = path();
            if UnixStream::connect(&path).await.is_ok() {
                return Err(io::ErrorKind::AddrInUse.into());
            }
            let _ = fs::remove_file(&path);
            fs::create_dir_all(path.parent().unwrap())?;
            let listener = UnixListener::bind(&path)?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
            Ok(Self(listener))
        }

        pub async fn accept(&mut self) -> io::Result<UnixStream> {
            Ok(self.0.accept().await?.0)
        }
    }

    pub async fn connect() -> io::Result<UnixStream> {
        UnixStream::connect(path()).await
    }
}

#[cfg(test)]
mod tests {
    /// Windows에서는 실제 이름 있는 파이프로 확인한다. 앱이 켜져 있는 PC에서는 이름이 겹쳐 실패한다.
    #[cfg(windows)]
    #[tokio::test]
    async fn same_account_can_talk_and_the_name_is_taken_once() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut listener = super::Listener::bind().await.unwrap();
        assert!(super::Listener::bind().await.is_err());
        for _ in 0..2 {
            let (server, client) = tokio::join!(listener.accept(), super::connect());
            let (mut server, mut client) = (server.unwrap(), client.unwrap());
            client.write_all(b"hi").await.unwrap();
            let mut got = [0; 2];
            server.read_exact(&mut got).await.unwrap();
            assert_eq!(&got, b"hi");
            server.write_all(b"yo").await.unwrap();
            client.read_exact(&mut got).await.unwrap();
            assert_eq!(&got, b"yo");
        }
    }

    #[test]
    fn messages_keep_their_shape() {
        let call: super::Message =
            serde_json::from_str(r#"{"call":{"id":1,"client":"c","tool":"t","args":{}}}"#).unwrap();
        assert!(matches!(call, super::Message::Call { id: 1, .. }));
        assert_eq!(serde_json::to_string(&super::Message::Cancel { id: 2 }).unwrap(), r#"{"cancel":{"id":2}}"#);
    }
}
