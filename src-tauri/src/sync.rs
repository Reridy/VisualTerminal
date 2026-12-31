//! 서버 목록을 여러 PC에서 맞춘다. 여기에는 합치는 규칙과 암호화만 있고, 주고받는 일은 github.rs가 한다.
//!
//! 마지막으로 맞춘 목록(base)을 PC마다 기억해 두고 이 PC와 GitHub의 목록을 각각 그것과 비교한다.
//! 그래서 시계나 삭제 표시 없이도 누가 무엇을 고치고 지웠는지 알 수 있다.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305, NONCE_LEN},
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::error::{AppError, Result};

/// 옮기는 서버 정보. 비밀번호, 개인 키, 키 파일의 위치는 없다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SharedHost {
    pub name: String,
    pub address: String,
    pub port: u16,
    pub user: String,
    /// SSH 키로 로그인하는지. 어떤 키인지는 PC마다 다르다.
    pub key: bool,
}

impl SharedHost {
    pub fn same_login(&self, other: &Self) -> bool {
        self.address == other.address && self.port == other.port && self.user == other.user && self.key == other.key
    }

    fn same_account(&self, other: &Self) -> bool {
        self.address.eq_ignore_ascii_case(&other.address) && self.port == other.port && self.user == other.user
    }
}

pub type Hosts = BTreeMap<String, SharedHost>;
pub type Favorites = BTreeMap<String, Vec<String>>;
/// `주소:포트`마다 확인한 서버의 공개 키
pub type Known = BTreeMap<String, String>;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Shared {
    /// 목록을 새로 시작할 때마다 바뀐다. 다르면 예전에 맞춘 기록을 쓸 수 없다.
    pub lineage: String,
    /// 올릴 때마다 1씩 커진다. 옛 파일로 되돌려 놓은 것을 알아챈다.
    pub revision: u64,
    pub hosts: Hosts,
    pub favorites: Favorites,
    pub known: Known,
}

/// 이 PC의 목록
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Local {
    pub hosts: Hosts,
    pub favorites: Favorites,
    pub known: Known,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Choice {
    Mine,
    Theirs,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Conflict {
    pub id: String,
    /// 없으면 이 PC에서 지운 것이다.
    pub mine: Option<SharedHost>,
    /// 없으면 다른 PC에서 지운 것이다.
    pub theirs: Option<SharedHost>,
}

fn damaged() -> AppError {
    AppError::new(
        "sync_damaged",
        "GitHub에 있는 목록 파일이 손상됐습니다. 이 PC의 목록은 그대로 두었습니다.",
    )
}

impl Shared {
    /// 암호를 아는 PC가 올린 것이지만, 잘못된 값이 이 PC의 다른 저장 항목을 건드리지 못하게 한 번 더 본다.
    fn check(self) -> Result<Self> {
        let ok = self.hosts.iter().all(|(id, h)| {
            uuid::Uuid::parse_str(id).is_ok_and(|u| u.to_string() == *id)
                && !h.address.is_empty()
                && !h.address.contains(char::is_whitespace)
                && !h.user.is_empty()
                && h.port != 0
        });
        if ok { Ok(self) } else { Err(damaged()) }
    }
}

/// 처음 맞출 때, 두 PC에 따로 등록해 둔 같은 서버를 하나로 본다. 이 PC의 id → GitHub의 id.
pub fn adopt(local: &Hosts, remote: &Hosts) -> HashMap<String, String> {
    let mut free: BTreeSet<&String> = remote.keys().filter(|id| !local.contains_key(*id)).collect();
    let mut renamed = HashMap::new();
    for (id, host) in local.iter().filter(|(id, _)| !remote.contains_key(*id)) {
        if let Some(found) = free.iter().find(|r| remote[**r].same_account(host)).copied() {
            free.remove(found);
            renamed.insert(id.clone(), found.clone());
        }
    }
    renamed
}

/// 세 목록을 합친다. 고르지 않은 충돌이 있으면 그것만 돌려준다.
pub fn merge(
    base: &Shared,
    local: &Local,
    remote: &Shared,
    choices: &HashMap<String, Choice>,
) -> std::result::Result<(Hosts, Favorites), Vec<Conflict>> {
    let mut hosts = Hosts::new();
    let mut conflicts = vec![];
    let ids: BTreeSet<_> = base.hosts.keys().chain(local.hosts.keys()).chain(remote.hosts.keys()).collect();
    for id in ids {
        let (was, mine, theirs) = (base.hosts.get(id), local.hosts.get(id), remote.hosts.get(id));
        let merged = if mine == theirs || mine == was {
            theirs
        } else if theirs == was {
            mine
        } else {
            match choices.get(id) {
                Some(Choice::Mine) => mine,
                Some(Choice::Theirs) => theirs,
                None => {
                    conflicts.push(Conflict { id: id.clone(), mine: mine.cloned(), theirs: theirs.cloned() });
                    continue;
                }
            }
        };
        if let Some(host) = merged {
            hosts.insert(id.clone(), host.clone());
        }
    }
    if !conflicts.is_empty() {
        return Err(conflicts);
    }
    let mut favorites = Favorites::new();
    for id in hosts.keys() {
        let of = |all: &Favorites| all.get(id).cloned().unwrap_or_default();
        let (was, mine, theirs) = (of(&base.favorites), of(&local.favorites), of(&remote.favorites));
        // 한쪽에서 뺀 것은 빼고, 한쪽에서 넣은 것은 넣는다.
        let mut list: Vec<_> = theirs.iter().filter(|p| mine.contains(p) || !was.contains(p)).cloned().collect();
        list.extend(mine.iter().filter(|p| !theirs.contains(p) && !was.contains(p)).cloned());
        if !list.is_empty() {
            favorites.insert(id.clone(), list);
        }
    }
    Ok((hosts, favorites))
}

/// 이 PC에서 확인하거나 지운 지문만 함께 쓰는 목록에 반영한다.
/// 다른 PC의 지문은 여기서 믿는 것으로 바꾸지 않고, 처음 접속할 때 비교하는 데만 쓴다.
pub fn merge_known(was: &Known, now: &Known, shared: &Known) -> Known {
    let mut merged = shared.clone();
    for id in was.keys().chain(now.keys()) {
        let (old, new, theirs) = (was.get(id), now.get(id), shared.get(id));
        if old == new || (theirs.is_some() && theirs != old) {
            continue;
        }
        match new {
            Some(key) => drop(merged.insert(id.clone(), key.clone())),
            None => drop(merged.remove(id)),
        }
    }
    merged
}

// ---------- 암호화 ----------

const FORMAT: u32 = 1;
const SALT_LEN: usize = 16;
pub const MIN_PASSPHRASE: usize = 12;

/// 암호에서 만든 키. 소금값과 함께 자격 증명 관리자에 둬서 암호를 매번 묻지 않는다.
#[derive(Clone)]
pub struct Key {
    salt: [u8; SALT_LEN],
    bytes: Zeroizing<[u8; 32]>,
}

#[derive(Serialize, Deserialize)]
struct Envelope {
    app: String,
    format: u32,
    salt: String,
    nonce: String,
    data: String,
}

pub fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| AppError::new("random", "안전한 난수를 만들지 못했습니다."))?;
    Ok(bytes)
}

fn aad(salt: &[u8]) -> Vec<u8> {
    [b"VisualTerminal host list", FORMAT.to_be_bytes().as_slice(), salt].concat()
}

impl Key {
    /// 파일이 유출됐을 때 암호를 하나씩 넣어 보기 어렵도록 메모리 64 MB를 쓰는 계산을 거친다.
    fn derive(passphrase: &str, salt: [u8; SALT_LEN]) -> Result<Self> {
        let fail = |e: argon2::Error| AppError::new("sync_key", format!("암호를 처리하지 못했습니다. ({e})"));
        let params = Params::new(64 * 1024, 3, 1, Some(32)).map_err(fail)?;
        let mut bytes = Zeroizing::new([0; 32]);
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
            .hash_password_into(passphrase.as_bytes(), &salt, bytes.as_mut())
            .map_err(fail)?;
        Ok(Self { salt, bytes })
    }

    pub fn create(passphrase: &str) -> Result<Self> {
        if passphrase.chars().count() < MIN_PASSPHRASE {
            return Err(AppError::new("invalid", format!("암호는 {MIN_PASSPHRASE}자 이상이어야 합니다.")));
        }
        Self::derive(passphrase, random()?)
    }

    /// GitHub에 있는 파일과 같은 소금값으로 만든다.
    pub fn matching(passphrase: &str, file: &[u8]) -> Result<Self> {
        Self::derive(passphrase, envelope(file)?.1)
    }

    pub fn to_secret(&self) -> Zeroizing<String> {
        let joined = Zeroizing::new([self.salt.as_slice(), self.bytes.as_slice()].concat());
        Zeroizing::new(BASE64.encode(joined.as_slice()))
    }

    pub fn from_secret(text: &str) -> Result<Self> {
        let bad = || AppError::new("sync_key", "이 PC에 보관한 동기화 키가 손상됐습니다. 로그아웃한 뒤 다시 로그인해 주세요.");
        let bytes = Zeroizing::new(BASE64.decode(text).map_err(|_| bad())?);
        let (salt, key) = bytes.split_at_checked(SALT_LEN).ok_or_else(bad)?;
        let mut copy = Zeroizing::new([0; 32]);
        if key.len() != copy.len() {
            return Err(bad());
        }
        copy.copy_from_slice(key);
        Ok(Self { salt: salt.try_into().map_err(|_| bad())?, bytes: copy })
    }

    fn cipher(&self) -> Result<LessSafeKey> {
        Ok(LessSafeKey::new(UnboundKey::new(&CHACHA20_POLY1305, self.bytes.as_slice()).map_err(|_| damaged())?))
    }

    pub fn seal(&self, shared: &Shared) -> Result<Vec<u8>> {
        let fail = |e: serde_json::Error| AppError::storage("목록을 암호화하지 못했습니다.", e);
        let nonce: [u8; NONCE_LEN] = random()?;
        let mut data = serde_json::to_vec(shared).map_err(fail)?;
        self.cipher()?
            .seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(aad(&self.salt)), &mut data)
            .map_err(|_| AppError::new("sync_key", "목록을 암호화하지 못했습니다."))?;
        serde_json::to_vec_pretty(&Envelope {
            app: "VisualTerminal".into(),
            format: FORMAT,
            salt: BASE64.encode(self.salt),
            nonce: BASE64.encode(nonce),
            data: BASE64.encode(data),
        })
        .map_err(fail)
    }

    /// 다른 암호로 다시 만든 파일이면 sync_passphrase 오류를 돌려준다.
    pub fn open(&self, file: &[u8]) -> Result<Shared> {
        let (envelope, salt) = envelope(file)?;
        if salt != self.salt {
            return Err(AppError::new(
                "sync_passphrase",
                "다른 PC에서 동기화 암호를 바꿨습니다. 새 암호를 입력해 주세요.",
            ));
        }
        let nonce = BASE64.decode(&envelope.nonce).map_err(|_| damaged())?;
        let nonce = Nonce::try_assume_unique_for_key(&nonce).map_err(|_| damaged())?;
        let mut data = BASE64.decode(&envelope.data).map_err(|_| damaged())?;
        let plain =
            self.cipher()?.open_in_place(nonce, Aad::from(aad(&salt)), &mut data).map_err(|_| damaged())?;
        serde_json::from_slice::<Shared>(plain).map_err(|_| damaged())?.check()
    }
}

fn envelope(file: &[u8]) -> Result<(Envelope, [u8; SALT_LEN])> {
    let envelope: Envelope = serde_json::from_slice(file).map_err(|_| damaged())?;
    if envelope.format > FORMAT {
        return Err(AppError::new(
            "sync_version",
            "더 새로운 VisualTerminal이 올린 목록입니다. 이 PC의 앱을 먼저 업데이트해 주세요.",
        ));
    }
    let salt = BASE64.decode(&envelope.salt).ok().and_then(|s| s.try_into().ok()).ok_or_else(damaged)?;
    Ok((envelope, salt))
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "00000000-0000-4000-8000-00000000000a";
    const B: &str = "00000000-0000-4000-8000-00000000000b";

    fn host(name: &str) -> SharedHost {
        SharedHost { name: name.into(), address: format!("{name}.test"), port: 22, user: "me".into(), key: false }
    }

    fn hosts(list: &[(&str, &str)]) -> Hosts {
        list.iter().map(|(id, name)| (id.to_string(), host(name))).collect()
    }

    fn merged(base: Hosts, local: Hosts, remote: Hosts) -> std::result::Result<Hosts, Vec<Conflict>> {
        merge(
            &Shared { hosts: base, ..Default::default() },
            &Local { hosts: local, ..Default::default() },
            &Shared { hosts: remote, ..Default::default() },
            &HashMap::new(),
        )
        .map(|(hosts, _)| hosts)
    }

    #[test]
    fn different_servers_are_combined() {
        let base = hosts(&[(A, "a"), (B, "b")]);
        let both = merged(base.clone(), hosts(&[(A, "a2"), (B, "b")]), hosts(&[(A, "a"), (B, "b2")])).unwrap();
        assert_eq!(both, hosts(&[(A, "a2"), (B, "b2")]));
        assert_eq!(merged(Hosts::new(), hosts(&[(A, "a")]), hosts(&[(B, "b")])).unwrap(), base);
        assert_eq!(merged(base.clone(), hosts(&[(A, "a")]), base.clone()).unwrap(), hosts(&[(A, "a")]), "여기서 지움");
        assert_eq!(merged(base.clone(), base, hosts(&[(A, "a")])).unwrap(), hosts(&[(A, "a")]), "저기서 지움");
    }

    #[test]
    fn the_same_server_changed_twice_is_asked() {
        let base = hosts(&[(A, "a")]);
        assert_eq!(merged(base.clone(), hosts(&[(A, "x")]), hosts(&[(A, "x")])).unwrap(), hosts(&[(A, "x")]));
        let edited = merged(base.clone(), hosts(&[(A, "x")]), hosts(&[(A, "y")])).unwrap_err();
        assert_eq!(edited, [Conflict { id: A.into(), mine: Some(host("x")), theirs: Some(host("y")) }]);
        let removed = merged(base.clone(), hosts(&[(A, "x")]), Hosts::new()).unwrap_err();
        assert_eq!(removed[0].theirs, None);

        let choose = |choice| {
            merge(
                &Shared { hosts: base.clone(), ..Default::default() },
                &Local { hosts: hosts(&[(A, "x")]), ..Default::default() },
                &Shared::default(),
                &HashMap::from([(A.to_string(), choice)]),
            )
            .unwrap()
            .0
        };
        assert_eq!(choose(Choice::Mine), hosts(&[(A, "x")]));
        assert_eq!(choose(Choice::Theirs), Hosts::new());
    }

    #[test]
    fn favorites_are_merged_one_by_one() {
        let list = |paths: &[&str]| Favorites::from([(A.to_string(), paths.iter().map(|p| p.to_string()).collect())]);
        let one = hosts(&[(A, "a")]);
        let (_, favorites) = merge(
            &Shared { hosts: one.clone(), favorites: list(&["/keep", "/mine", "/theirs"]), ..Default::default() },
            &Local { hosts: one.clone(), favorites: list(&["/keep", "/theirs", "/new"]), ..Default::default() },
            &Shared { hosts: one, favorites: list(&["/keep", "/mine", "/other"]), ..Default::default() },
            &HashMap::new(),
        )
        .unwrap();
        assert_eq!(favorites, list(&["/keep", "/other", "/new"]));
    }

    #[test]
    fn only_fingerprints_changed_here_are_shared() {
        let known = |list: &[(&str, &str)]| -> Known { list.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect() };
        let none = Known::new();
        let shared = known(&[("a:22", "1")]);
        assert_eq!(merge_known(&none, &none, &shared), shared, "접속해 본 적이 없어도 지우지 않는다");
        assert_eq!(merge_known(&none, &known(&[("a:22", "2")]), &shared), shared, "다른 PC의 지문을 덮지 않는다");
        assert_eq!(merge_known(&shared, &known(&[("a:22", "2")]), &shared), known(&[("a:22", "2")]));
        assert_eq!(merge_known(&shared, &none, &shared), none);
        assert_eq!(merge_known(&none, &known(&[("b:22", "3")]), &shared), known(&[("a:22", "1"), ("b:22", "3")]));
    }

    #[test]
    fn the_same_account_registered_twice_becomes_one() {
        let found = adopt(&hosts(&[(A, "a")]), &hosts(&[(B, "a")]));
        assert_eq!(found, HashMap::from([(A.to_string(), B.to_string())]));
        assert!(adopt(&hosts(&[(A, "a")]), &hosts(&[(B, "b")])).is_empty());
        assert!(adopt(&hosts(&[(A, "a")]), &hosts(&[(A, "a"), (B, "a")])).is_empty());
    }

    #[test]
    fn sealed_lists_need_the_passphrase_and_reveal_nothing() {
        assert!(Key::create("짧은 암호").is_err());
        let key = Key::create("충분히 긴 동기화 암호").unwrap();
        let shared = Shared { lineage: "l".into(), revision: 3, hosts: hosts(&[(A, "secret-name")]), ..Default::default() };
        let file = key.seal(&shared).unwrap();
        assert!(!String::from_utf8_lossy(&file).contains("secret-name"));
        assert_eq!(key.open(&file).unwrap(), shared);
        assert_eq!(Key::from_secret(&key.to_secret()).unwrap().open(&file).unwrap(), shared);
        assert_eq!(Key::matching("충분히 긴 동기화 암호", &file).unwrap().open(&file).unwrap(), shared);
        assert_eq!(Key::matching("충분히 긴 다른 암호", &file).unwrap().open(&file).unwrap_err().code, "sync_damaged");
        let other = Key::create("충분히 긴 동기화 암호").unwrap();
        assert_eq!(other.open(&file).unwrap_err().code, "sync_passphrase");

        let mut changed: Envelope = serde_json::from_slice(&file).unwrap();
        let mut data = BASE64.decode(&changed.data).unwrap();
        data[5] ^= 1;
        changed.data = BASE64.encode(data);
        assert_eq!(key.open(&serde_json::to_vec(&changed).unwrap()).unwrap_err().code, "sync_damaged");
        assert_eq!(key.open(b"{}").unwrap_err().code, "sync_damaged");
    }

    #[test]
    fn ids_that_name_other_secrets_are_refused() {
        let key = Key::create("충분히 긴 동기화 암호").unwrap();
        let bad = Shared { hosts: hosts(&[("key-vault", "a")]), ..Default::default() };
        assert_eq!(key.open(&key.seal(&bad).unwrap()).unwrap_err().code, "sync_damaged");
    }
}
