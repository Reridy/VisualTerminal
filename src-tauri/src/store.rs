//! 서버 목록과 확인한 서버 지문을 앱 데이터 폴더의 JSON 파일로 보관한다.
//! 비밀번호는 여기에 저장하지 않는다(secrets.rs 참고).

use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::PathBuf,
    sync::Mutex,
};

use serde::{de::DeserializeOwned, Deserialize, Serialize};

use crate::{
    ai,
    error::{AppError, Result},
    secrets,
    sync::{self, Local, Shared, SharedHost},
};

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

    /// AI에 허용한 뒤 서버 정보가 바뀌었는지 비교하는 값
    pub fn login(&self) -> String {
        format!("{}@{}", self.user, known_id(&self.address, self.port))
    }

    fn same_login(&self, other: &Self) -> bool {
        self.address == other.address
            && self.port == other.port
            && self.user == other.user
            && self.auth == other.auth
            && self.key_path == other.key_path
            && self.key_id == other.key_id
    }

    fn shared(&self) -> SharedHost {
        SharedHost {
            name: self.name.clone(),
            address: self.address.clone(),
            port: self.port,
            user: self.user.clone(),
            key: self.auth != AuthKind::Password,
        }
    }

    /// 다른 PC에서 고친 내용을 받아들인다. 어떤 키를 쓰는지는 이 PC의 것을 유지한다.
    fn take(&mut self, new: &SharedHost) {
        self.name = new.name.clone();
        self.address = new.address.clone();
        self.port = new.port;
        self.user = new.user.clone();
        if new.key != (self.auth != AuthKind::Password) {
            // 키 방식인데 key_path와 key_id가 모두 비어 있으면 이 PC의 키를 아직 고르지 않은 것이다.
            self.auth = if new.key { AuthKind::Key } else { AuthKind::Password };
            self.key_path.clear();
            self.key_id.clear();
        }
    }
}

/// 다른 PC와 맞춘 기록
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SyncState {
    pub login: String,
    pub repo: String,
    pub synced_at: u64,
    /// 마지막으로 맞춘 목록. 지문(known)은 다른 PC에서 확인한 것까지 들어 있다.
    pub base: Shared,
    /// 그때 이 PC에서 믿고 있던 지문
    pub own_known: Known,
}

pub struct Applied {
    pub removed: Vec<String>,
    pub forgotten: Vec<String>,
}

pub struct Store {
    dir: PathBuf,
    lock: Mutex<()>,
}

const HOSTS: &str = "hosts.json";
const KNOWN: &str = "known_hosts.json";
const FAVORITES: &str = "favorites.json";
const SYNC: &str = "sync.json";
const AI: &str = "ai.json";
const AI_LOG: &str = "ai-log.json";

type Known = sync::Known;
/// 서버의 id마다 즐겨 찾는 폴더
type Favorites = sync::Favorites;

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
        self.write(KNOWN, &known)?;
        // 다른 PC의 지문도 함께 잊어야 새 지문을 확인할 수 있다.
        let mut state: SyncState = self.read(SYNC)?;
        if state.base.known.remove(&known_id(address, port)).is_some() {
            self.write(SYNC, &state)?;
        }
        Ok(())
    }

    // ---------- 다른 PC와 맞추기 ----------

    /// 다른 PC에서 확인한 지문. 믿는 데 쓰지 않고 비교만 한다.
    pub fn peer_key(&self, address: &str, port: u16) -> Result<Option<String>> {
        Ok(self.sync_state()?.base.known.remove(&known_id(address, port)))
    }

    pub fn sync_state(&self) -> Result<SyncState> {
        let _guard = self.lock.lock().unwrap();
        self.read(SYNC)
    }

    pub fn set_sync_login(&self, login: String) -> Result<()> {
        let _guard = self.lock.lock().unwrap();
        let state: SyncState = self.read(SYNC)?;
        self.write(SYNC, &SyncState { login, ..state })
    }

    pub fn set_sync_base(&self, repo: String, base: Shared, own_known: Known, synced_at: u64) -> Result<()> {
        let _guard = self.lock.lock().unwrap();
        let state: SyncState = self.read(SYNC)?;
        self.write(SYNC, &SyncState { login: state.login, repo, synced_at, base, own_known })
    }

    pub fn clear_sync(&self) -> Result<()> {
        let _guard = self.lock.lock().unwrap();
        match fs::remove_file(self.dir.join(SYNC)) {
            Err(e) if e.kind() != ErrorKind::NotFound => Err(AppError::storage("동기화 기록을 지우지 못했습니다.", e)),
            _ => Ok(()),
        }
    }

    // ---------- AI 연결 ----------

    pub fn ai(&self) -> Result<ai::Settings> {
        let _guard = self.lock.lock().unwrap();
        self.read(AI)
    }

    pub fn change_ai(&self, change: impl FnOnce(&mut ai::Settings)) -> Result<()> {
        let _guard = self.lock.lock().unwrap();
        let mut settings: ai::Settings = self.read(AI)?;
        change(&mut settings);
        self.write(AI, &settings)
    }

    pub fn ai_log(&self) -> Result<Vec<ai::Entry>> {
        let _guard = self.lock.lock().unwrap();
        self.read(AI_LOG)
    }

    pub fn change_ai_log(&self, change: impl FnOnce(&mut Vec<ai::Entry>)) -> Result<()> {
        let _guard = self.lock.lock().unwrap();
        let mut log: Vec<ai::Entry> = self.read(AI_LOG)?;
        change(&mut log);
        self.write(AI_LOG, &log)
    }

    pub fn has_hosts(&self) -> bool {
        self.dir.join(HOSTS).exists()
    }

    pub fn local(&self) -> Result<Local> {
        let _guard = self.lock.lock().unwrap();
        self.read_local()
    }

    fn read_local(&self) -> Result<Local> {
        let hosts: Vec<Host> = self.read(HOSTS)?;
        let hosts: sync::Hosts = hosts.iter().map(|h| (h.id.clone(), h.shared())).collect();
        let mut favorites: Favorites = self.read(FAVORITES)?;
        favorites.retain(|id, list| hosts.contains_key(id) && !list.is_empty());
        Ok(Local { hosts, favorites, known: self.read(KNOWN)? })
    }

    /// 두 PC에 따로 등록한 같은 서버가 하나가 되도록 이 PC의 id를 바꾼다. 저장된 비밀번호도 옮긴다.
    pub fn adopt(&self, renamed: &HashMap<String, String>) -> Result<()> {
        if renamed.is_empty() {
            return Ok(());
        }
        let _guard = self.lock.lock().unwrap();
        let mut hosts: Vec<Host> = self.read(HOSTS)?;
        let mut favorites: Favorites = self.read(FAVORITES)?;
        for host in &mut hosts {
            let Some(id) = renamed.get(&host.id) else { continue };
            if let Some(secret) = secrets::get(&host.id)? {
                secrets::set(id, &secret)?;
            }
            if let Some(list) = favorites.remove(&host.id) {
                favorites.insert(id.clone(), list);
            }
            host.id = id.clone();
        }
        self.write(HOSTS, &hosts)?;
        self.write(FAVORITES, &favorites)?;
        renamed.keys().try_for_each(|old| secrets::delete(old))
    }

    /// 합친 목록을 이 PC에 저장한다. 합치는 사이에 목록이 바뀌었으면 아무것도 하지 않고 None을 돌려준다.
    pub fn apply(
        &self,
        seen: &Local,
        new: &sync::Hosts,
        favorites: &Favorites,
        state: &SyncState,
    ) -> Result<Option<Applied>> {
        let _guard = self.lock.lock().unwrap();
        if self.read_local()? != *seen {
            return Ok(None);
        }
        let mut applied = Applied { removed: vec![], forgotten: vec![] };
        let mut hosts: Vec<Host> = self.read(HOSTS)?;
        // 바뀐 주소로 옛 비밀번호가 가는 일이 없도록, 목록을 쓰기 전에 비밀번호부터 지운다.
        for host in &mut hosts {
            match new.get(&host.id) {
                None => {
                    secrets::delete(&host.id)?;
                    applied.removed.push(host.name.clone());
                }
                Some(shared) => {
                    if !shared.same_login(&host.shared()) && secrets::get(&host.id)?.is_some() {
                        secrets::delete(&host.id)?;
                        applied.forgotten.push(shared.name.clone());
                    }
                    host.take(shared);
                }
            }
        }
        hosts.retain(|h| new.contains_key(&h.id));
        for (id, shared) in new {
            if hosts.iter().any(|h| h.id == *id) {
                continue;
            }
            let mut host = Host {
                id: id.clone(),
                name: String::new(),
                address: String::new(),
                port: 0,
                user: String::new(),
                auth: AuthKind::Password,
                key_path: String::new(),
                key_id: String::new(),
            };
            host.take(shared);
            hosts.push(host);
        }
        self.write(HOSTS, &hosts)?;
        self.write(FAVORITES, favorites)?;
        self.write(SYNC, state)?;
        Ok(Some(applied))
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

    #[test]
    fn merged_list_keeps_this_pcs_key_and_asks_for_missing_ones() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        let (mine, _) = store.save_host(Host { auth: AuthKind::Key, key_path: "/k".into(), ..host() }).unwrap();
        let local = store.local().unwrap();
        let mut new = local.hosts.clone();
        new.get_mut(&mine.id).unwrap().name = "바뀐 이름".into();
        new.insert("b".into(), SharedHost { key: true, ..local.hosts[&mine.id].clone() });
        let state = SyncState::default();
        // 비밀번호 저장소를 막아 둔 환경에서도 돌도록, 비밀번호를 건드리지 않는 변경만 한다.
        assert!(store.apply(&local, &new, &Favorites::new(), &state).unwrap().is_some());
        let hosts = store.hosts().unwrap();
        assert_eq!((hosts[0].name.as_str(), hosts[0].key_path.as_str()), ("바뀐 이름", "/k"));
        assert_eq!((hosts[1].auth, hosts[1].key_path.as_str()), (AuthKind::Key, ""));
        assert!(store.apply(&local, &new, &Favorites::new(), &state).unwrap().is_none(), "그사이 바뀐 목록");
    }

    #[test]
    fn peer_keys_are_only_hints() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        let base = Shared { known: Known::from([("host:22".into(), "a".into())]), ..Default::default() };
        store.set_sync_base("r".into(), base, Known::new(), 1).unwrap();
        assert_eq!(store.peer_key("Host", 22).unwrap().as_deref(), Some("a"));
        assert_eq!(store.known_key("host", 22).unwrap(), None);
        store.forget_key("host", 22).unwrap();
        assert_eq!(store.peer_key("host", 22).unwrap(), None);
    }
}
