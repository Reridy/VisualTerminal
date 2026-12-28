//! 서버 목록과 확인한 서버 지문을 앱 데이터 폴더의 JSON 파일로 보관한다.
//! 비밀번호는 여기에 저장하지 않는다(secrets.rs 참고).

use std::{collections::BTreeMap, fs, io::ErrorKind, path::PathBuf, sync::Mutex};

use serde::{de::DeserializeOwned, Deserialize, Serialize};

use crate::error::{AppError, Result};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthKind {
    Password,
    /// 내 PC의 키 파일
    Key,
    /// 앱에 보관한 키(keys.rs)
    Stored,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    /// 비어 있으면 새 서버로 등록한다.
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub address: String,
    pub port: u16,
    pub user: String,
    pub auth: AuthKind,
    #[serde(default)]
    pub key_path: String,
    #[serde(default)]
    pub key_id: String,
}

impl Host {
    fn normalized(mut self) -> Result<Self> {
        for field in [&mut self.name, &mut self.address, &mut self.user, &mut self.key_path] {
            *field = field.trim().to_owned();
        }
        let invalid = |m: &str| Err(AppError::new("invalid", m));
        if self.address.is_empty() || self.address.contains(char::is_whitespace) {
            return invalid("서버 주소를 확인해 주세요. 빈칸 없이 입력해야 합니다.");
        }
        if self.user.is_empty() {
            return invalid("사용자 이름을 입력해 주세요.");
        }
        if self.port == 0 {
            return invalid("포트는 1에서 65535 사이여야 합니다.");
        }
        if self.auth == AuthKind::Key && self.key_path.is_empty() {
            return invalid("SSH 키 파일을 선택해 주세요.");
        }
        if self.auth == AuthKind::Stored && self.key_id.is_empty() {
            return invalid("앱에 보관한 SSH 키를 골라 주세요.");
        }
        if self.name.is_empty() {
            self.name = self.address.clone();
        }
        Ok(self)
    }

    /// 서버 지문을 함께 쓰는 주소인지
    pub fn same_server(&self, other: &Self) -> bool {
        known_id(&self.address, self.port) == known_id(&other.address, other.port)
    }

    fn same_login(&self, other: &Self) -> bool {
        self.address == other.address
            && self.port == other.port
            && self.user == other.user
            && self.auth == other.auth
            && self.key_path == other.key_path
            && self.key_id == other.key_id
    }
}

pub struct Store {
    dir: PathBuf,
    lock: Mutex<()>,
}

const HOSTS: &str = "hosts.json";
const KNOWN: &str = "known_hosts.json";
const FAVORITES: &str = "favorites.json";

type Known = BTreeMap<String, String>;
/// 서버의 id마다 즐겨 찾는 폴더
type Favorites = BTreeMap<String, Vec<String>>;

fn known_id(address: &str, port: u16) -> String {
    format!("{}:{port}", address.to_lowercase())
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir, lock: Mutex::new(()) }
    }

    /// 파일이 없으면 빈 값, 깨져 있으면 오류. 깨진 파일을 빈 목록으로 덮어쓰지 않기 위해서다.
    fn read<T: DeserializeOwned + Default>(&self, file: &str) -> Result<T> {
        let path = self.dir.join(file);
        match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| {
                AppError::storage(&format!("저장 파일이 손상되었습니다: {}", path.display()), e)
            }),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(T::default()),
            Err(e) => Err(AppError::storage("저장 파일을 읽지 못했습니다.", e)),
        }
    }

    /// 임시 파일에 쓴 뒤 바꿔치기해서, 도중에 꺼져도 기존 파일이 남게 한다.
    fn write<T: Serialize>(&self, file: &str, value: &T) -> Result<()> {
        let fail = |e: std::io::Error| AppError::storage("저장하지 못했습니다.", e);
        let json = serde_json::to_vec_pretty(value)
            .map_err(|e| AppError::storage("저장하지 못했습니다.", e))?;
        fs::create_dir_all(&self.dir).map_err(fail)?;
        let tmp = self.dir.join(format!("{file}.tmp"));
        fs::write(&tmp, json).map_err(fail)?;
        fs::rename(&tmp, self.dir.join(file)).map_err(fail)
    }

    pub fn hosts(&self) -> Result<Vec<Host>> {
        let _guard = self.lock.lock().unwrap();
        self.read(HOSTS)
    }

    pub fn host(&self, id: &str) -> Result<Host> {
        self.hosts()?
            .into_iter()
            .find(|h| h.id == id)
            .ok_or_else(|| AppError::new("not_found", "등록된 서버를 찾을 수 없습니다."))
    }

    /// 저장한 서버와, 로그인 정보가 바뀌어 저장된 비밀번호를 버려야 하는지를 돌려준다.
    pub fn save_host(&self, host: Host) -> Result<(Host, bool)> {
        let mut host = host.normalized()?;
        let _guard = self.lock.lock().unwrap();
        let mut hosts: Vec<Host> = self.read(HOSTS)?;
        let mut login_changed = false;
        if host.id.is_empty() {
            host.id = uuid::Uuid::new_v4().to_string();
            hosts.push(host.clone());
        } else {
            let old = hosts
                .iter_mut()
                .find(|h| h.id == host.id)
                .ok_or_else(|| AppError::new("not_found", "등록된 서버를 찾을 수 없습니다."))?;
            login_changed = !old.same_login(&host);
            *old = host.clone();
        }
        self.write(HOSTS, &hosts)?;
        Ok((host, login_changed))
    }

    pub fn delete_host(&self, id: &str) -> Result<()> {
        let _guard = self.lock.lock().unwrap();
        let mut hosts: Vec<Host> = self.read(HOSTS)?;
        hosts.retain(|h| h.id != id);
        self.write(HOSTS, &hosts)?;
        let mut favorites: Favorites = self.read(FAVORITES)?;
        if favorites.remove(id).is_some() {
            self.write(FAVORITES, &favorites)?;
        }
        Ok(())
    }

    pub fn favorites(&self, id: &str) -> Result<Vec<String>> {
        let _guard = self.lock.lock().unwrap();
        Ok(self.read::<Favorites>(FAVORITES)?.remove(id).unwrap_or_default())
    }

    pub fn set_favorite(&self, id: &str, path: &str, on: bool) -> Result<Vec<String>> {
        let _guard = self.lock.lock().unwrap();
        let mut favorites: Favorites = self.read(FAVORITES)?;
        let list = favorites.entry(id.to_owned()).or_default();
        list.retain(|p| p != path);
        if on {
            list.push(path.to_owned());
        }
        let list = list.clone();
        self.write(FAVORITES, &favorites)?;
        Ok(list)
    }

    pub fn known_key(&self, address: &str, port: u16) -> Result<Option<String>> {
        let _guard = self.lock.lock().unwrap();
        Ok(self.read::<Known>(KNOWN)?.remove(&known_id(address, port)))
    }

    /// 이미 다른 지문이 있으면 덮어쓰지 않는다. 바꾸려면 먼저 forget_key로 지워야 한다.
    pub fn trust_key(&self, address: &str, port: u16, key: &str) -> Result<()> {
        let _guard = self.lock.lock().unwrap();
        let mut known: Known = self.read(KNOWN)?;
        let id = known_id(address, port);
        if known.get(&id).is_some_and(|old| old != key) {
            return Err(AppError::new("host_key_changed", "이미 다른 지문이 저장되어 있습니다."));
        }
        known.insert(id, key.to_owned());
        self.write(KNOWN, &known)
    }

    pub fn forget_key(&self, address: &str, port: u16) -> Result<()> {
        let _guard = self.lock.lock().unwrap();
        let mut known: Known = self.read(KNOWN)?;
        known.remove(&known_id(address, port));
        self.write(KNOWN, &known)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host() -> Host {
        Host {
            id: String::new(),
            name: " 집 서버 ".into(),
            address: "example.test".into(),
            port: 22,
            user: "me".into(),
            auth: AuthKind::Password,
            key_path: String::new(),
            key_id: String::new(),
        }
    }

    #[test]
    fn hosts_survive_reopen_edit_and_delete() {
        let dir = tempfile::tempdir().unwrap();
        let (saved, _) = Store::new(dir.path().into()).save_host(host()).unwrap();
        assert_eq!(saved.name, "집 서버");

        let store = Store::new(dir.path().into());
        assert_eq!(store.hosts().unwrap(), vec![saved.clone()]);

        let renamed = Host { name: "새 이름".into(), ..saved.clone() };
        assert!(!store.save_host(renamed).unwrap().1);
        let moved = Host { address: "other.test".into(), ..saved.clone() };
        assert!(store.save_host(moved).unwrap().1, "주소가 바뀌면 비밀번호를 버린다");
        assert_eq!(store.hosts().unwrap().len(), 1);

        store.delete_host(&saved.id).unwrap();
        assert!(store.hosts().unwrap().is_empty());
    }

    #[test]
    fn favorites_belong_to_a_host() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        let (saved, _) = store.save_host(host()).unwrap();
        store.set_favorite(&saved.id, "/a", true).unwrap();
        store.set_favorite(&saved.id, "/b", true).unwrap();
        assert_eq!(store.set_favorite(&saved.id, "/a", true).unwrap(), ["/b", "/a"], "두 번 넣어도 하나다");
        assert_eq!(store.set_favorite(&saved.id, "/b", false).unwrap(), ["/a"]);
        assert_eq!(Store::new(dir.path().into()).favorites(&saved.id).unwrap(), ["/a"]);
        assert!(store.favorites("other").unwrap().is_empty());
        store.delete_host(&saved.id).unwrap();
        assert!(store.favorites(&saved.id).unwrap().is_empty());
    }

    #[test]
    fn rejects_invalid_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        for bad in [
            Host { address: " ".into(), ..host() },
            Host { user: "".into(), ..host() },
            Host { port: 0, ..host() },
            Host { auth: AuthKind::Key, ..host() },
            Host { auth: AuthKind::Stored, ..host() },
        ] {
            assert_eq!(store.save_host(bad).unwrap_err().code, "invalid");
        }
    }

    #[test]
    fn corrupt_file_is_reported_and_kept() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(HOSTS), "{broken").unwrap();
        let store = Store::new(dir.path().into());
        assert_eq!(store.save_host(host()).unwrap_err().code, "storage");
        assert_eq!(fs::read_to_string(dir.path().join(HOSTS)).unwrap(), "{broken");
    }

    #[test]
    fn known_key_is_never_silently_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        store.trust_key("Host", 22, "a").unwrap();
        assert_eq!(store.known_key("host", 22).unwrap().as_deref(), Some("a"));
        assert_eq!(store.known_key("host", 23).unwrap(), None);
        assert!(store.trust_key("host", 22, "b").is_err());
        store.forget_key("host", 22).unwrap();
        store.trust_key("host", 22, "b").unwrap();
    }
}
