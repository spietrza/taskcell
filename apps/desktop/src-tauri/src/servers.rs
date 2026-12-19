//! Saved remote hubs ("server mode"): the list lives in `servers.json` in the app config dir. The app
//! stores no credentials: sign-in happens on the hub's own page and its session cookie stays in the
//! webview's cookie store. Switching only changes which hub the window shows — see `Hub::switch` in
//! hub.rs; the commands here are the UI's server switcher.

use std::fs;
use std::io;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State, Url};

use crate::hub::Hub;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Server {
    pub id: String,
    pub name: String,
    /// Normalized origin (+ path prefix) of the hub, without a trailing slash.
    pub url: String,
}

/// What the switcher renders: every saved server and which one the window shows (`None` = Local).
#[derive(Debug, Clone, Serialize)]
pub struct ServerState {
    pub servers: Vec<Server>,
    pub active: Option<String>,
}

fn file(dir: &Path) -> PathBuf {
    dir.join("servers.json")
}

/// A missing file is an empty list; a file that exists but does not parse is an error, so the next
/// save can never overwrite a hand-edited list.
pub fn load(dir: &Path) -> Result<Vec<Server>, String> {
    match fs::read_to_string(file(dir)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("servers.json is unreadable: {e}")),
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("servers.json is unreadable: {e}")),
    }
}

/// Write via a temp file + rename so a crash never leaves a half-written list.
fn save(dir: &Path, servers: &[Server]) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(servers).map_err(|e| e.to_string())?;
    let tmp = dir.join("servers.json.tmp");
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, file(dir)).map_err(|e| e.to_string())
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]")
}

/// A hub URL the app may open: https (http only for loopback), with a host, no credentials in the URL,
/// no query or fragment. Trailing slash dropped.
pub fn normalize_url(raw: &str) -> Result<String, String> {
    let mut url = Url::parse(raw.trim()).map_err(|_| "Enter a full URL such as https://hub.example.com".to_string())?;
    let Some(host) = url.host_str() else { return Err("The hub URL needs a host".into()) };
    // The origin becomes a Tauri URLPattern (`grant`): a host with `*`, `(` or `{` would match other hosts.
    // `[...]` is an IPv6 literal the parser already validated.
    let plain = host.starts_with('[')
        || (!host.is_empty()
            && host.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-')));
    if !plain {
        return Err("The hub URL's host may only use letters, digits, dots and dashes".into());
    }
    match url.scheme() {
        "https" => {}
        "http" if is_loopback(host) => {}
        "http" => return Err("Use https:// — plain http is only allowed for localhost".into()),
        _ => return Err("The hub URL must start with https://".into()),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Do not put a username or password in the URL — sign in on the hub instead".into());
    }
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.as_str().trim_end_matches('/').to_string())
}

/// Can the host be reached at all (TCP connect)? Cheap liveness probe for the reconnect loop.
pub fn reachable(url: &str) -> bool {
    let Ok(u) = Url::parse(url) else { return false };
    u.socket_addrs(|| None)
        .map(|addrs| addrs.iter().any(|a| TcpStream::connect_timeout(a, Duration::from_secs(5)).is_ok()))
        .unwrap_or(false)
}

/// Origin (`scheme://host:port`) of a URL, or `None` if it does not parse.
pub fn origin_of(url: &str) -> Option<String> {
    Some(Url::parse(url).ok()?.origin().ascii_serialization())
}

/// Origin of the page a webview shows (its `url()`), or `None` if that is unavailable.
fn page_origin(url: tauri::Result<Url>) -> Option<String> {
    Some(url.ok()?.origin().ascii_serialization())
}

// `core:app:allow-version`: Settings shows the installed app's version (`getVersion`), the one About shows, which a
// release can override at bundle time — without it Settings falls back to the build-time version and may disagree.
// `allow-whats-new-*`: the What's new prefs (lib.rs), a fixed shape in one file, harmless from a remote hub.
const LOCAL_HUB_PERMISSIONS: &[&str] = &[
    "allow-servers-list", "allow-servers-add", "allow-servers-remove", "allow-servers-switch",
    "core:window:allow-start-dragging", "core:window:allow-destroy",
    "core:event:allow-listen", "core:event:allow-unlisten",
    "core:app:allow-version",
    "allow-whats-new-load", "allow-whats-new-save",
];
const SERVER_PERMISSIONS: &[&str] = &[
    "allow-servers-list", "allow-servers-switch",
    "core:window:allow-start-dragging", "core:window:allow-destroy",
    "core:event:allow-listen", "core:event:allow-unlisten",
    "core:app:allow-version",
    "allow-whats-new-load", "allow-whats-new-save",
];

fn add_origin_capability(app: &AppHandle, identifier: String, origin: &str, permissions: &[&str]) -> Result<(), String> {
    let capability = serde_json::json!({
        "identifier": identifier,
        "windows": ["main"],
        "remote": { "urls": [format!("{origin}/*")] },
        "permissions": permissions
    });
    app.add_capability(capability.to_string()).map_err(|e| e.to_string())
}

/// The local hub's UI: window chrome plus the whole server switcher — and only its exact launch origin
/// (never a loopback wildcard: any other local web server in the webview would get `servers_add`).
pub fn grant_local(app: &AppHandle, launch_url: &str) -> Result<(), String> {
    let origin = origin_of(launch_url).ok_or("Unparseable hub URL")?;
    add_origin_capability(
        app,
        "local-hub".into(),
        &origin,
        LOCAL_HUB_PERMISSIONS,
    )
}

/// Let a saved server's own pages switch servers (the way back to Local), list them (names only, see
/// `servers_list`) and use the window chrome the local hub's UI has — and only that origin (never every
/// http(s) page). Adding and removing servers stay with the local UI: a remote hub is untrusted.
pub fn grant(app: &AppHandle, server: &Server) -> Result<(), String> {
    // Re-checked: servers.json may be hand-edited or predate the host check in `normalize_url`.
    let url = normalize_url(&server.url)?;
    let origin = origin_of(&url).ok_or("Unparseable server URL")?;
    add_origin_capability(
        app,
        format!("server-{}", server.id),
        &origin,
        SERVER_PERMISSIONS,
    )
}

pub fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_config_dir().map_err(|e| e.to_string())
}

/// Grant every saved server's origin (startup).
pub fn grant_saved(app: &AppHandle) {
    let Ok(dir) = config_dir(app) else { return };
    for s in load(&dir).unwrap_or_default() {
        let _ = grant(app, &s);
    }
}

fn new_id() -> String {
    format!("srv-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_micros()))
}

/// True if the caller is the running local hub's UI. Checked at call time, so a grant left over from an
/// earlier launch's port gives nothing once the hub restarts on another one.
fn from_local(webview: &tauri::Webview, hub: &Hub) -> bool {
    let local = hub.local_origin();
    local.is_some() && page_origin(webview.url()) == local
}

fn require_local(webview: &tauri::Webview, hub: &Hub) -> Result<(), String> {
    if from_local(webview, hub) {
        Ok(())
    } else {
        Err("Only the local hub's UI can change saved servers".into())
    }
}

#[tauri::command]
pub fn servers_list(app: AppHandle, webview: tauri::Webview, hub: State<'_, Arc<Hub>>) -> Result<ServerState, String> {
    let mut servers = load(&config_dir(&app)?)?;
    // A remote hub is untrusted: it gets ids and names (enough to switch), never the other hubs' URLs.
    if !from_local(&webview, &hub) {
        servers.iter_mut().for_each(|s| s.url.clear());
    }
    Ok(ServerState { servers, active: hub.active() })
}

#[tauri::command]
pub fn servers_add(app: AppHandle, webview: tauri::Webview, hub: State<'_, Arc<Hub>>, name: String, url: String) -> Result<Server, String> {
    require_local(&webview, &hub)?;
    let dir = config_dir(&app)?;
    let url = normalize_url(&url)?;
    let mut servers = load(&dir)?;
    if servers.iter().any(|s| s.url == url) {
        return Err("That server is already saved".into());
    }
    let name = name.trim();
    let server = Server {
        id: new_id(),
        name: if name.is_empty() { url.clone() } else { name.to_string() },
        url,
    };
    grant(&app, &server)?;
    servers.push(server.clone());
    save(&dir, &servers)?;
    Ok(server)
}

#[tauri::command]
pub fn servers_remove(app: AppHandle, webview: tauri::Webview, hub: State<'_, Arc<Hub>>, id: String) -> Result<(), String> {
    require_local(&webview, &hub)?;
    let dir = config_dir(&app)?;
    let mut servers = load(&dir)?;
    if hub.active().as_deref() == Some(id.as_str()) {
        hub.switch(&app, None)?;
    }
    servers.retain(|s| s.id != id);
    save(&dir, &servers)
}

/// `None` switches back to the local hub.
#[tauri::command]
pub fn servers_switch(app: AppHandle, hub: State<'_, Arc<Hub>>, id: Option<String>) -> Result<(), String> {
    hub.switch(&app, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A unique scratch directory removed on drop.
    struct TmpDir(PathBuf);
    impl TmpDir {
        fn new() -> Self {
            static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!("servers-test-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn hub_pages_may_read_the_installed_app_version() {
        // Settings reads it via `getVersion`; without the grant it would show the build-time version, not About's.
        assert!(LOCAL_HUB_PERMISSIONS.contains(&"core:app:allow-version"));
        assert!(SERVER_PERMISSIONS.contains(&"core:app:allow-version"));
    }

    #[test]
    fn normalize_accepts_https_and_loopback_http_and_trims() {
        assert_eq!(normalize_url(" https://hub.example.com/ ").unwrap(), "https://hub.example.com");
        assert_eq!(normalize_url("http://127.0.0.1:7777").unwrap(), "http://127.0.0.1:7777");
        assert_eq!(normalize_url("https://x.io/hub/?a=1#f").unwrap(), "https://x.io/hub");
    }

    #[test]
    fn normalize_rejects_bad_urls() {
        assert!(normalize_url("hub.example.com").is_err());
        assert!(normalize_url("ftp://hub.example.com").is_err());
        assert!(normalize_url("http://10.0.0.5:7777").is_err());
        // Built at runtime so no credential-shaped literal sits in the source (secret scan).
        let with_userinfo = format!("https://{}@hub.example.com", "user:pass");
        assert!(normalize_url(&with_userinfo).is_err());
    }

    #[test]
    fn normalize_rejects_pattern_hosts() {
        // These would become wildcard URLPatterns in `grant`.
        for raw in ["https://*", "https://*.example.com", "https://(.*)", "https://{a,b}.example.com"] {
            assert!(normalize_url(raw).is_err(), "{raw}");
        }
        assert_eq!(normalize_url("https://[::1]:8443").unwrap(), "https://[::1]:8443");
        assert_eq!(normalize_url("https://Hub-1.Example.com").unwrap(), "https://hub-1.example.com");
    }

    #[test]
    fn list_roundtrips_and_missing_is_empty() {
        let tmp = TmpDir::new();
        assert!(load(tmp.path()).unwrap().is_empty());
        let s = vec![Server { id: "a".into(), name: "A".into(), url: "https://h".into() }];
        save(tmp.path(), &s).unwrap();
        assert_eq!(load(tmp.path()).unwrap(), s);
    }

    #[test]
    fn corrupt_list_is_an_error_not_empty() {
        let tmp = TmpDir::new();
        fs::write(file(tmp.path()), "{not json").unwrap();
        assert!(load(tmp.path()).is_err());
    }

    #[test]
    fn unreachable_host_is_not_reachable() {
        let port = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
        assert!(!reachable(&format!("http://127.0.0.1:{port}")));
    }
}
