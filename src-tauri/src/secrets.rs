//! 비밀번호와 키 암호. Windows에서는 자격 증명 관리자(DPAPI로 암호화)에 보관한다.
//! Linux 구현(커널 키링, 재부팅하면 사라짐)은 개발과 시험용이다.

use zeroize::Zeroizing;

use crate::error::{AppError, Result};

const SERVICE: &str = "VisualTerminal";

fn entry(host_id: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(SERVICE, host_id)
        .map_err(|e| AppError::storage("비밀번호 저장소를 열지 못했습니다.", e))
}

pub fn get(host_id: &str) -> Result<Option<Zeroizing<String>>> {
    match entry(host_id)?.get_password() {
        Ok(secret) => Ok(Some(Zeroizing::new(secret))),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(AppError::storage("저장된 비밀번호를 읽지 못했습니다.", e)),
    }
}

pub fn set(host_id: &str, secret: &str) -> Result<()> {
    entry(host_id)?
        .set_password(secret)
        .map_err(|e| AppError::storage("비밀번호를 저장하지 못했습니다.", e))
}

pub fn delete(host_id: &str) -> Result<()> {
    match entry(host_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(AppError::storage("저장된 비밀번호를 지우지 못했습니다.", e)),
    }
}

#[cfg(test)]
mod tests {
    /// 커널 키링을 막아둔 Linux 환경이 있어 Windows에서만 필수로 확인한다.
    #[test]
    #[cfg(windows)]
    fn round_trip() {
        let id = format!("test-{}", uuid::Uuid::new_v4());
        assert_eq!(super::get(&id).unwrap(), None);
        super::set(&id, "비밀 pw").unwrap();
        assert_eq!(super::get(&id).unwrap().as_deref(), Some(&"비밀 pw".to_string()));
        super::delete(&id).unwrap();
        assert_eq!(super::get(&id).unwrap(), None);
        super::delete(&id).unwrap();
    }
}
