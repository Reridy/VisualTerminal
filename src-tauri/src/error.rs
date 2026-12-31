use serde::Serialize;

/// 화면에 그대로 보여줄 한국어 설명과, 화면이 다음 행동을 고를 때 쓰는 코드.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: &'static str,
    pub message: String,
    /// 서버 지문 확인이 필요할 때만 채운다.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_key: Option<HostKeyInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HostKeyInfo {
    pub algorithm: String,
    pub fingerprint: String,
    /// OpenSSH 형식의 공개 키
    pub key: String,
    /// 저장돼 있던 지문. 지문이 바뀌었을 때만 있다.
    pub previous: Option<String>,
    /// 다른 PC에서 확인한 지문과 같은지. 비교할 것이 없으면 null
    pub peer: Option<bool>,
}

pub type Result<T> = std::result::Result<T, AppError>;

impl AppError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), host_key: None }
    }

    pub fn storage(what: &str, e: impl std::fmt::Display) -> Self {
        Self::new("storage", format!("{what} ({e})"))
    }
}
