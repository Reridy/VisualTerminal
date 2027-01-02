//! 앱 안에 보관하는 SSH 키.
//!
//! 개인 키는 이 모듈과 ssh.rs 밖으로 나가지 않는다. 화면에는 공개 키와 지문만 준다.
//! 디스크에는 무작위 보호 키로 암호화해 두고, 보호 키는 Windows 자격 증명 관리자에 둔다.
//! 키를 자격 증명 관리자에 바로 넣지 않는 이유는 항목당 2560바이트 제한 때문이다(RSA 키가 넘친다).

use std::{fs, io::ErrorKind, path::PathBuf, sync::Mutex};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305, NONCE_LEN},
    rand::{SecureRandom, SystemRandom},
};
use russh::keys::{
    self,
    ssh_key::{private::Ed25519Keypair, LineEnding},
    HashAlg, PrivateKey, PublicKey,
};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::{
    error::{AppError, Result},
    secrets,
};

const MASTER: &str = "key-vault";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyInfo {
    pub id: String,
    pub name: String,
    pub algorithm: String,
    pub fingerprint: String,
    /// 서버에 등록하는 한 줄. 암호 걸린 옛 형식의 키는 열기 전에 알 수 없어 비어 있다.
    pub public_key: String,
}

/// 보호 키를 두는 곳. 시험에서 바꿔 끼울 수 있게 나눴다.
trait MasterStore: Send + Sync {
    fn get(&self) -> Result<Option<Zeroizing<String>>>;
    fn set(&self, value: &str) -> Result<()>;
}

struct SystemStore;

impl MasterStore for SystemStore {
    fn get(&self) -> Result<Option<Zeroizing<String>>> {
        secrets::get(MASTER)
    }
    fn set(&self, value: &str) -> Result<()> {
        secrets::set(MASTER, value)
    }
}

pub struct Keys {
    dir: PathBuf,
    master: Box<dyn MasterStore>,
    lock: Mutex<()>,
}

fn random<const N: usize>() -> Result<Zeroizing<[u8; N]>> {
    let mut bytes = Zeroizing::new([0; N]);
    SystemRandom::new()
        .fill(bytes.as_mut())
        .map_err(|_| AppError::new("random", "안전한 난수를 만들지 못했습니다."))?;
    Ok(bytes)
}

fn damaged() -> AppError {
    AppError::new("vault", "보관된 SSH 키를 열지 못했습니다. 파일이 손상됐거나 다른 Windows 계정에서 만든 것입니다.")
}

fn cipher(master: &str) -> Result<LessSafeKey> {
    let bytes = Zeroizing::new(BASE64.decode(master).map_err(|_| damaged())?);
    Ok(LessSafeKey::new(UnboundKey::new(&CHACHA20_POLY1305, &bytes).map_err(|_| damaged())?))
}

impl Keys {
    pub fn new(app_dir: PathBuf) -> Self {
        Self { dir: app_dir.join("keys"), master: Box::new(SystemStore), lock: Mutex::new(()) }
    }

    fn index(&self) -> PathBuf {
        self.dir.join("index.json")
    }

    fn secret_file(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.key"))
    }

    fn read_index(&self) -> Result<Vec<KeyInfo>> {
        match fs::read(self.index()) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| AppError::storage("SSH 키 목록이 손상되었습니다.", e)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(vec![]),
            Err(e) => Err(AppError::storage("SSH 키 목록을 읽지 못했습니다.", e)),
        }
    }

    fn write_file(&self, path: PathBuf, bytes: &[u8]) -> Result<()> {
        let fail = |e: std::io::Error| AppError::storage("SSH 키를 저장하지 못했습니다.", e);
        fs::create_dir_all(&self.dir).map_err(fail)?;
        let tmp = path.with_extension("tmp");
        fs::write(&tmp, bytes).map_err(fail)?;
        fs::rename(&tmp, path).map_err(fail)
    }

    fn write_index(&self, keys: &[KeyInfo]) -> Result<()> {
        let json = serde_json::to_vec_pretty(keys)
            .map_err(|e| AppError::storage("SSH 키를 저장하지 못했습니다.", e))?;
        self.write_file(self.index(), &json)
    }

    pub fn list(&self) -> Result<Vec<KeyInfo>> {
        let _guard = self.lock.lock().unwrap();
        self.read_index()
    }

    fn find(&self, id: &str) -> Result<KeyInfo> {
        self.read_index()?
            .into_iter()
            .find(|k| k.id == id)
            .ok_or_else(|| AppError::new("not_found", "등록된 SSH 키를 찾을 수 없습니다. 서버 수정에서 키를 다시 골라 주세요."))
    }

    pub fn public_key(&self, id: &str) -> Result<String> {
        let _guard = self.lock.lock().unwrap();
        let key = self.find(id)?.public_key;
        if key.is_empty() {
            return Err(AppError::new("no_public", "이 키는 암호를 풀기 전에는 공개 키를 알 수 없는 형식입니다."));
        }
        Ok(key)
    }

    fn add(&self, name: &str, pem: &str, public: Option<&PublicKey>) -> Result<KeyInfo> {
        let name = name.trim();
        if name.is_empty() {
            return Err(AppError::new("invalid", "키 이름을 입력해 주세요."));
        }
        let _guard = self.lock.lock().unwrap();
        let mut keys = self.read_index()?;
        let fingerprint = public.map(|p| p.fingerprint(HashAlg::Sha256).to_string()).unwrap_or_default();
        if let Some(same) = keys.iter().find(|k| !fingerprint.is_empty() && k.fingerprint == fingerprint) {
            return Err(AppError::new("duplicate", format!("이미 '{}'(으)로 등록된 키입니다.", same.name)));
        }

        let master = match self.master.get()? {
            Some(master) => master,
            // 보호 키만 사라진 상태에서 새로 만들면 기존 키를 영영 못 연다. 먼저 알린다.
            None if !keys.is_empty() => return Err(damaged()),
            None => {
                let master = Zeroizing::new(BASE64.encode(random::<32>()?.as_ref()));
                self.master.set(&master)?;
                master
            }
        };
        let id = uuid::Uuid::new_v4().to_string();
        let nonce = random::<NONCE_LEN>()?;
        let mut sealed = pem.as_bytes().to_vec();
        // 키 번호를 함께 인증해서, 파일끼리 바꿔치기하면 열리지 않게 한다.
        cipher(&master)?
            .seal_in_place_append_tag(Nonce::assume_unique_for_key(*nonce), Aad::from(id.as_bytes()), &mut sealed)
            .map_err(|_| AppError::new("vault", "SSH 키를 암호화하지 못했습니다."))?;
        self.write_file(self.secret_file(&id), &[nonce.as_ref(), &sealed].concat())?;

        let info = KeyInfo {
            id,
            name: name.to_owned(),
            algorithm: public.map(|p| p.algorithm().to_string()).unwrap_or_else(|| "암호 걸린 키".into()),
            fingerprint,
            public_key: public.and_then(|p| p.to_openssh().ok()).unwrap_or_default(),
        };
        keys.push(info.clone());
        self.write_index(&keys)?;
        Ok(info)
    }

    pub fn generate(&self, name: &str) -> Result<KeyInfo> {
        let fail = |e: keys::ssh_key::Error| AppError::new("key", format!("SSH 키를 만들지 못했습니다. ({e})"));
        let pair = Ed25519Keypair::from_seed(&*random::<32>()?);
        let key = PrivateKey::new(pair.into(), "visualterminal").map_err(fail)?;
        let pem = key.to_openssh(LineEnding::LF).map_err(fail)?;
        self.add(name, &pem, Some(key.public_key()))
    }

    pub fn import(&self, name: &str, text: &str) -> Result<KeyInfo> {
        let text = Zeroizing::new(format!("{}\n", text.trim().replace("\r\n", "\n")));
        if text.starts_with("ssh-") || text.starts_with("ecdsa-") {
            return Err(AppError::new("invalid", "공개 키가 복사되어 있습니다. -----BEGIN으로 시작하는 개인 키 전체를 복사해 주세요."));
        }
        if !text.starts_with("-----BEGIN") && !text.starts_with("PuTTY-User-Key-File") {
            return Err(AppError::new("invalid", "클립보드에 SSH 개인 키가 없습니다. -----BEGIN 줄부터 -----END 줄까지 전부 복사해 주세요."));
        }
        match keys::decode_secret_key(&text, None) {
            Ok(key) => self.add(name, &text, Some(key.public_key())),
            // 암호 걸린 키. OpenSSH 형식은 암호 없이도 공개 키를 읽을 수 있다.
            Err(e) if matches!(e, keys::Error::KeyIsEncrypted) || is_encrypted(&text) => {
                let locked = PrivateKey::from_openssh(text.as_bytes()).ok();
                self.add(name, &text, locked.as_ref().map(|k| k.public_key()))
            }
            Err(_) => Err(AppError::new("invalid", "SSH 개인 키로 읽을 수 없습니다. 일부만 복사되지 않았는지 확인해 주세요.")),
        }
    }

    /// 접속할 때만 부른다. 돌려준 글자는 쓰고 나면 메모리에서 지워진다.
    pub fn open(&self, id: &str) -> Result<Zeroizing<String>> {
        let _guard = self.lock.lock().unwrap();
        self.find(id)?;
        let master = self.master.get()?.ok_or_else(damaged)?;
        let file = fs::read(self.secret_file(id)).map_err(|_| damaged())?;
        let (nonce, sealed) = file.split_at_checked(NONCE_LEN).ok_or_else(damaged)?;
        let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| damaged())?;
        let mut buffer = Zeroizing::new(sealed.to_vec());
        let plain = cipher(&master)?
            .open_in_place(nonce, Aad::from(id.as_bytes()), &mut buffer)
            .map_err(|_| damaged())?;
        Ok(Zeroizing::new(std::str::from_utf8(plain).map_err(|_| damaged())?.to_owned()))
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        let _guard = self.lock.lock().unwrap();
        let mut keys = self.read_index()?;
        match fs::remove_file(self.secret_file(id)) {
            Err(e) if e.kind() != ErrorKind::NotFound => {
                return Err(AppError::storage("SSH 키를 삭제하지 못했습니다.", e))
            }
            _ => {}
        }
        keys.retain(|k| k.id != id);
        self.write_index(&keys)
    }
}

pub fn is_encrypted(text: &str) -> bool {
    text.contains("ENCRYPTED")
        || (text.starts_with("PuTTY-User-Key-File") && !text.contains("Encryption: none"))
        || PrivateKey::from_openssh(text.as_bytes()).is_ok_and(|k| k.is_encrypted())
}

/// 서버의 authorized_keys에 공개 키를 더하는 명령. 이미 있으면 그대로 둔다.
/// 마지막 줄에 줄바꿈이 없는 파일이면 먼저 줄을 바꿔 기존 키가 깨지지 않게 한다.
pub fn install_command(public_key: &str) -> String {
    let key = shell_quote(public_key.trim());
    format!(
        "umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && cd ~/.ssh && \
         {{ grep -qxF -- {key} authorized_keys || \
         {{ [ -z \"$(tail -c1 authorized_keys)\" ] || echo >> authorized_keys; \
         printf '%s\\n' {key} >> authorized_keys; }}; }}"
    )
}

/// 로그인 셸이 무엇이든 글자 그대로 읽히게 한다. fish는 작은따옴표 안의 역슬래시도 해석하므로 따옴표 밖에 둔다.
pub fn shell_quote(text: &str) -> String {
    let mut quoted = String::from("'");
    for c in text.chars() {
        match c {
            '\'' => quoted.push_str(r"'\''"),
            '\\' => quoted.push_str(r"'\\'"),
            c => quoted.push(c),
        }
    }
    quoted.push('\'');
    quoted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoted_text_is_never_read_by_the_shell() {
        assert_eq!(shell_quote(r"a\'b"), r"'a'\\''\''b'");
        #[cfg(target_os = "linux")]
        for shell in ["sh", "bash", "fish"] {
            for text in ["", "가 나", r"a\", r"\'; echo no; #", "$(id)`id`!*\n-x\\\\'\""] {
                let command = format!("printf %s {}", shell_quote(text));
                // 개발용 PC에 없는 셸은 건너뛴다. CI에는 모두 설치한다.
                let Ok(output) = std::process::Command::new(shell).args(["-c", &command]).output() else { continue };
                assert_eq!(String::from_utf8_lossy(&output.stdout), text, "{shell}");
            }
        }
    }

    #[derive(Default)]
    struct Memory(Mutex<Option<String>>);
    impl MasterStore for Memory {
        fn get(&self) -> Result<Option<Zeroizing<String>>> {
            Ok(self.0.lock().unwrap().clone().map(Zeroizing::new))
        }
        fn set(&self, value: &str) -> Result<()> {
            *self.0.lock().unwrap() = Some(value.into());
            Ok(())
        }
    }

    fn vault(dir: &tempfile::TempDir) -> Keys {
        Keys { master: Box::new(Memory::default()), ..Keys::new(dir.path().into()) }
    }

    #[test]
    fn generated_key_round_trips_and_is_not_stored_in_plain_text() {
        let dir = tempfile::tempdir().unwrap();
        let keys = vault(&dir);
        let info = keys.generate(" 새 키 ").unwrap();
        assert_eq!((info.name.as_str(), info.algorithm.as_str()), ("새 키", "ssh-ed25519"));
        let key = keys::decode_secret_key(&keys.open(&info.id).unwrap(), None).unwrap();
        assert_eq!(key.public_key().to_openssh().unwrap(), info.public_key);
        for file in fs::read_dir(dir.path().join("keys")).unwrap() {
            let bytes = fs::read(file.unwrap().path()).unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains("PRIVATE"));
        }
        assert_ne!(keys.generate("b").unwrap().public_key, info.public_key);
    }

    #[test]
    fn tampered_or_swapped_files_do_not_open() {
        let dir = tempfile::tempdir().unwrap();
        let keys = vault(&dir);
        let (a, b) = (keys.generate("a").unwrap(), keys.generate("b").unwrap());
        fs::copy(keys.secret_file(&a.id), keys.secret_file(&b.id)).unwrap();
        assert_eq!(keys.open(&b.id).unwrap_err().code, "vault");
        let mut bytes = fs::read(keys.secret_file(&a.id)).unwrap();
        bytes[40] ^= 1;
        fs::write(keys.secret_file(&a.id), bytes).unwrap();
        assert_eq!(keys.open(&a.id).unwrap_err().code, "vault");
    }

    #[test]
    fn lost_master_key_is_reported_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        vault(&dir).generate("a").unwrap();
        assert_eq!(vault(&dir).generate("b").unwrap_err().code, "vault");
    }

    #[test]
    fn import_checks_content_and_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let keys = vault(&dir);
        let info = keys.generate("a").unwrap();
        let pem = keys.open(&info.id).unwrap().replace('\n', "\r\n");
        assert_eq!(keys.import("b", &pem).unwrap_err().code, "duplicate");
        keys.delete(&info.id).unwrap();
        assert_eq!(keys.import("b", &pem).unwrap().public_key, info.public_key);
        for bad in ["", "안녕", info.public_key.as_str(), &pem[..120]] {
            assert_eq!(keys.import("c", bad).unwrap_err().code, "invalid");
        }
    }
}
