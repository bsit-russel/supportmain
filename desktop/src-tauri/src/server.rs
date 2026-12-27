//! The saved server address, the device token, and the rules for what counts as a valid address.
//!
//! The token is kept in the operating system's credential store (Windows Credential Manager, or
//! the keyring on Linux). Where that isn't available it falls back to the settings file, which
//! only the signed-in user can read but which is less secure.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use url::Url;

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Config {
    pub server: Option<String>,
    /// The device token from pairing. It can only read this person's notifications, mark them
    /// read and set their status, and it can be cancelled any time in SupportMain. In the file
    /// only when there is no credential store.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// The token is in the credential store, not in this file.
    #[serde(default)]
    pub token_in_store: bool,
}

impl Config {
    /// The server's origin, checked again each time it is read from the file.
    pub fn origin(&self) -> Option<Url> {
        normalise(self.server.as_deref()?).ok()
    }

    /// Paired, even if the token hasn't been read from the credential store yet.
    pub fn paired(&self) -> bool {
        (self.token.is_some() || self.token_in_store) && self.origin().is_some()
    }
}

/// Where the token is kept, one entry per server address.
pub trait TokenStore {
    fn set(&self, server: &str, token: &str) -> Result<(), ()>;
    /// `Ok(None)` when there is no entry; `Err` when the store can't be reached (for example a
    /// keyring that is still locked).
    fn get(&self, server: &str) -> Result<Option<String>, ()>;
    /// Ok when there is no entry left.
    fn delete(&self, server: &str) -> Result<(), ()>;
}

/// One store operation at a time, so a slow one (a keyring prompt) can't finish after a newer
/// pairing and overwrite its token.
static STORE: Mutex<()> = Mutex::new(());

pub struct SystemStore;

impl SystemStore {
    fn entry(server: &str) -> Result<keyring::Entry, ()> {
        keyring::Entry::new("SupportMain desktop", server).map_err(|_| ())
    }
}

impl TokenStore for SystemStore {
    fn set(&self, server: &str, token: &str) -> Result<(), ()> {
        Self::entry(server)?.set_password(token).map_err(|_| ())
    }

    fn get(&self, server: &str) -> Result<Option<String>, ()> {
        match Self::entry(server)?.get_password() {
            Ok(token) => Ok(Some(token)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(()),
        }
    }

    fn delete(&self, server: &str) -> Result<(), ()> {
        match Self::entry(server)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(()),
        }
    }
}

/// What `settle` found.
#[derive(Debug, PartialEq, Eq)]
pub enum Settled {
    Nothing,
    /// The token moved into the store: the file needs writing.
    Moved,
    /// The store has no such entry. Not treated as unpairing: some keyrings hide entries while
    /// they are locked or starting up.
    Missing,
    /// The store can't be reached just now.
    Unavailable,
}

/// Brings the token up to date: reads it from the store after a start, or moves one still in
/// the file (from an older version, or from when there was no store) into the store. It may
/// block, for example on a keyring unlock prompt.
pub fn settle(config: &mut Config, store: &impl TokenStore) -> Settled {
    let Some(server) = config.server.clone() else {
        return Settled::Nothing;
    };
    let _one = STORE.lock().unwrap_or_else(|e| e.into_inner());
    match (&config.token, config.token_in_store) {
        (None, true) => match store.get(&server) {
            Ok(Some(token)) => {
                config.token = Some(token);
                Settled::Nothing
            }
            Ok(None) => Settled::Missing,
            Err(()) => Settled::Unavailable,
        },
        (Some(_), false) => {
            keep(config, store);
            if config.token_in_store {
                Settled::Moved
            } else {
                Settled::Unavailable
            }
        }
        _ => Settled::Nothing,
    }
}

/// Puts the token in the store if it will take it and give it back.
fn keep(config: &mut Config, store: &impl TokenStore) {
    config.token_in_store = match (&config.server, &config.token) {
        (Some(server), Some(token)) => {
            store.set(server, token).is_ok()
                && matches!(store.get(server), Ok(Some(ref back)) if back == token)
        }
        _ => false,
    };
}

/// Turns what the person typed into the origin we will talk to (`https://desk.example.com`).
/// https only; plain http is accepted for localhost so the app can be tried on one PC.
/// Paths, queries and logins in the address are dropped.
pub fn normalise(input: &str) -> Result<Url, String> {
    let typed = input.trim();
    if typed.is_empty() {
        return Err("Type your SupportMain address, for example desk.example.com.".into());
    }
    let with_scheme = if typed.contains("://") {
        typed.to_string()
    } else {
        format!("https://{typed}")
    };
    let parsed = Url::parse(&with_scheme)
        .map_err(|_| "That doesn't look like a web address.".to_string())?;
    let host = parsed
        .host_str()
        .ok_or("That doesn't look like a web address.")?
        .to_string();
    // Plain names or IPv4 addresses only: anything else could be read differently elsewhere.
    if host.is_empty()
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    {
        return Err("That doesn't look like a web address.".into());
    }
    let local = host == "localhost" || host == "127.0.0.1";
    match parsed.scheme() {
        "https" => {}
        "http" if local => {}
        "http" => {
            return Err(
                "The address must start with https:// (plain http is only allowed for localhost)."
                    .into(),
            )
        }
        _ => return Err("The address must start with https://.".into()),
    }
    let mut origin =
        Url::parse(&format!("{}://{}", parsed.scheme(), host)).map_err(|e| e.to_string())?;
    if let Some(port) = parsed.port() {
        origin
            .set_port(Some(port))
            .map_err(|_| "Bad port.".to_string())?;
    }
    Ok(origin)
}

/// The full address for a path the server sent with a notification. Anything that could lead
/// somewhere else than our own server is refused.
pub fn page(origin: &Url, path: &str) -> Option<Url> {
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') {
        return None;
    }
    let url = origin.join(path).ok()?;
    (url.origin() == origin.origin()).then_some(url)
}

fn file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("config.json"))
}

/// Reads the file only; `settle` fetches the token from the store.
pub fn load(app: &AppHandle) -> Config {
    file(app).ok().map(|path| read(&path)).unwrap_or_default()
}

fn read(path: &Path) -> Config {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// Saves a new pairing (or the lack of one): the token goes into the credential store when it
/// can, and the stored copy is removed when the computer is unpaired. `Ok(false)` means a
/// stored copy couldn't be removed.
pub fn save(app: &AppHandle, config: &mut Config) -> Result<bool, String> {
    let path = file(app)?;
    let mut removed = true;
    {
        let _one = STORE.lock().unwrap_or_else(|e| e.into_inner());
        if config.token.is_some() {
            keep(config, &SystemStore);
        } else if !config.token_in_store {
            if let Some(server) = &config.server {
                removed = SystemStore.delete(server).is_ok();
            }
        }
    }
    write(&path, config)?;
    Ok(removed)
}

/// Writes the file as it stands, leaving the token out when the store holds it.
pub fn write_file(app: &AppHandle, config: &Config) -> Result<(), String> {
    write(&file(app)?, config)
}

fn write(path: &Path, config: &Config) -> Result<(), String> {
    let mut on_disk = config.clone();
    if on_disk.token_in_store {
        on_disk.token = None;
    }
    let text = serde_json::to_string_pretty(&on_disk).map_err(|e| e.to_string())?;
    // Write beside the real file with owner-only rights from the start, then swap it in, so the
    // file is never readable by others. (On Windows the config folder already belongs to the
    // signed-in user only.)
    let temp = path.with_extension("json.tmp");
    {
        use std::io::Write;
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp).map_err(|e| e.to_string())?;
        file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    }
    fs::rename(&temp, path).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{cell::RefCell, collections::HashMap};

    use super::{normalise, page, read, settle, write, Config, Settled, SystemStore, TokenStore};

    /// A pretend credential store that can be switched off.
    #[derive(Default)]
    struct Fake {
        entries: RefCell<HashMap<String, String>>,
        down: bool,
    }

    impl TokenStore for Fake {
        fn set(&self, server: &str, token: &str) -> Result<(), ()> {
            if self.down {
                return Err(());
            }
            self.entries
                .borrow_mut()
                .insert(server.into(), token.into());
            Ok(())
        }
        fn get(&self, server: &str) -> Result<Option<String>, ()> {
            if self.down {
                return Err(());
            }
            Ok(self.entries.borrow().get(server).cloned())
        }
        fn delete(&self, server: &str) -> Result<(), ()> {
            self.entries.borrow_mut().remove(server);
            Ok(())
        }
    }

    const SERVER: &str = "https://desk.example.com";

    fn old_file() -> Config {
        Config {
            server: Some(SERVER.into()),
            token: Some("secret".into()),
            token_in_store: false,
        }
    }

    fn on_disk(config: &Config) -> (String, Config) {
        let path = std::env::temp_dir().join(format!(
            "supportmain-test-{}-{:p}.json",
            std::process::id(),
            config
        ));
        write(&path, config).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let back = read(&path);
        std::fs::remove_file(&path).unwrap();
        (text, back)
    }

    /// Needs a real credential store, so it is run by hand: `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn the_system_store_keeps_and_forgets_a_token() {
        let server = "https://store-test.example.com";
        SystemStore.set(server, "secret").unwrap();
        assert_eq!(SystemStore.get(server).unwrap().as_deref(), Some("secret"));
        SystemStore.delete(server).unwrap();
        assert_eq!(SystemStore.get(server).unwrap(), None);
    }

    #[test]
    fn moves_an_old_token_into_the_store_and_out_of_the_file() {
        let store = Fake::default();
        let mut config = old_file();
        assert_eq!(settle(&mut config, &store), Settled::Moved);
        let (text, mut back) = on_disk(&config);
        assert!(!text.contains("secret"), "{text}");
        assert!(back.paired() && back.token.is_none());
        assert_eq!(settle(&mut back, &store), Settled::Nothing);
        assert_eq!(back.token.as_deref(), Some("secret"));
    }

    #[test]
    fn keeps_the_token_in_the_file_without_a_store() {
        let store = Fake {
            down: true,
            ..Fake::default()
        };
        let mut config = old_file();
        assert_eq!(settle(&mut config, &store), Settled::Unavailable);
        let (_, back) = on_disk(&config);
        assert_eq!(back.token.as_deref(), Some("secret"));
        assert!(!back.token_in_store);
    }

    #[test]
    fn neither_a_locked_store_nor_a_missing_entry_unpairs() {
        let locked = Fake {
            down: true,
            ..Fake::default()
        };
        let mut config = Config {
            server: Some(SERVER.into()),
            token: None,
            token_in_store: true,
        };
        assert_eq!(settle(&mut config, &locked), Settled::Unavailable);
        assert!(config.paired());
        assert_eq!(settle(&mut config, &Fake::default()), Settled::Missing);
        assert!(config.paired());
    }

    #[test]
    fn opens_only_pages_of_our_own_server() {
        let origin = normalise("desk.example.com").unwrap();
        assert_eq!(
            page(&origin, "/tickets/261225-0001").unwrap().as_str(),
            "https://desk.example.com/tickets/261225-0001"
        );
        for path in [
            "https://evil.example/",
            "//evil.example/x",
            "/\\evil.example",
            "tickets/1",
            "",
        ] {
            assert!(page(&origin, path).is_none(), "{path}");
        }
    }

    #[test]
    fn adds_https_and_strips_the_rest() {
        assert_eq!(
            normalise("desk.example.com").unwrap().as_str(),
            "https://desk.example.com/"
        );
        assert_eq!(
            normalise(" https://desk.example.com/tickets?x=1 ")
                .unwrap()
                .as_str(),
            "https://desk.example.com/"
        );
        assert_eq!(
            normalise("https://user:pw@desk.example.com")
                .unwrap()
                .as_str(),
            "https://desk.example.com/"
        );
        assert_eq!(
            normalise("desk.example.com:8443").unwrap().as_str(),
            "https://desk.example.com:8443/"
        );
    }

    #[test]
    fn plain_http_only_for_localhost() {
        assert!(normalise("http://desk.example.com").is_err());
        assert!(normalise("http://localhost:5173").is_ok());
    }

    #[test]
    fn refuses_other_schemes_and_empty() {
        assert!(normalise("").is_err());
        assert!(normalise("file:///etc/passwd").is_err());
        assert!(normalise("javascript:alert(1)").is_err());
        assert!(normalise("ftp://desk.example.com").is_err());
    }

    #[test]
    fn refuses_odd_hosts() {
        assert!(normalise("https://*").is_err());
        assert!(normalise("https://a+b.com").is_err());
        assert!(normalise("https://(").is_err());
        assert!(normalise("http://[::1]:5173").is_err());
    }
}
