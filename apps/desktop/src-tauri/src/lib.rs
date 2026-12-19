//! The desktop shell: opens the window and starts/stops the local hub (`hub.rs`). Every product
//! feature runs in the hub; the UI reaches it over the hub API. The only Tauri commands are the server
//! switcher's (`servers.rs`): which hub, local or a saved remote one, the window shows; and What's new's two prefs ones.

mod hub;
mod servers;

use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, SubmenuBuilder};
use tauri::{Emitter, RunEvent};

/// An update downloaded on consent, installed only after the hub has stopped (see `run`).
#[cfg(desktop)]
type PendingUpdate = Arc<std::sync::Mutex<Option<(tauri_plugin_updater::Update, Vec<u8>)>>>;

/// True once `plugins.updater.pubkey` is a real key; the placeholder means "updates not set up yet".
#[cfg(desktop)]
fn updater_configured(app: &tauri::AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .is_some_and(|k| !k.starts_with("REPLACE_"))
}

/// Checks the update manifest once on start and offers the new version. On consent it only
/// downloads: installing replaces the running app (on Windows it also exits it), which would end
/// in-flight runs, so the install happens on quit, after `hub.stop()` (see `install_pending`).
/// Offline or no manifest: silent. A failed download after consent is reported.
#[cfg(desktop)]
fn check_for_update(app: tauri::AppHandle, pending: PendingUpdate) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    use tauri_plugin_updater::UpdaterExt;
    if !updater_configured(&app) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let Ok(updater) = app.updater() else { return };
        let Ok(Some(update)) = updater.check().await else { return };
        let ask = app
            .dialog()
            .message(format!(
                "Taskcell {} is available. Download it now? It is installed when you quit Taskcell; running tasks are not interrupted.",
                update.version
            ))
            .title("Update available")
            .buttons(MessageDialogButtons::OkCancelCustom("Download".into(), "Later".into()));
        let yes = tauri::async_runtime::spawn_blocking(move || ask.blocking_show()).await.unwrap_or(false);
        if !yes {
            return;
        }
        let msg = match update.download(|_, _| {}, || {}).await {
            Ok(bytes) => {
                *pending.lock().unwrap() = Some((update, bytes));
                "Update downloaded. It will be installed when you quit Taskcell.".to_string()
            }
            Err(e) => format!("Update failed: {e}"),
        };
        app.dialog().message(msg).title("Taskcell update").show(|_| {});
    });
}

/// Installs a downloaded update. Runs on exit after `hub.stop()`, so no run is in flight.
#[cfg(desktop)]
fn install_pending(pending: &PendingUpdate) {
    let Some((update, bytes)) = pending.lock().unwrap().take() else { return };
    if let Err(e) = update.install(bytes) {
        eprintln!("taskcell: update install failed: {e}");
    }
}

/// What's new: the last version offered and whether to open it after updates. They live in a file, not the page's
/// localStorage, because the local hub's port (so the page's origin) changes on every launch. Typed commands, so a
/// hub page can only read and write this shape, never emit arbitrary events.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WhatsNewPrefs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seen: Option<String>,
    #[serde(default)]
    after_update: bool,
}

fn whats_new_file(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    servers::config_dir(app).map(|d| d.join("whats-new.json"))
}

/// The saved prefs, or `None` when there are none (or the file does not parse): the UI uses its defaults.
#[tauri::command]
fn whats_new_load(app: tauri::AppHandle) -> Option<WhatsNewPrefs> {
    let s = std::fs::read_to_string(whats_new_file(&app).ok()?).ok()?;
    serde_json::from_str(&s).ok()
}

#[tauri::command]
fn whats_new_save(app: tauri::AppHandle, prefs: WhatsNewPrefs) -> Result<(), String> {
    if prefs.seen.as_ref().is_some_and(|v| v.len() > 64) {
        return Err("version too long".into());
    }
    let f = whats_new_file(&app)?;
    if let Some(dir) = f.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(f, serde_json::to_vec(&prefs).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

/// Builds the main window from `tauri.conf.json` (`create: false` there). WebKit ignores
/// `target="_blank"`, so every link out of the hub UI asks for a new window: an http(s) one opens in
/// the system browser, anything else is dropped. The webview never gets a second window.
fn build_window(app: &tauri::App) -> tauri::Result<()> {
    use tauri::webview::NewWindowResponse;
    use tauri_plugin_opener::OpenerExt;
    let config = app.config().app.windows.first().ok_or(tauri::Error::WindowNotFound)?;
    let handle = app.handle().clone();
    tauri::WebviewWindowBuilder::from_config(app.handle(), config)?
        .on_new_window(move |url, _| {
            if matches!(url.scheme(), "http" | "https") {
                let _ = handle.opener().open_url(url.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let hub = Arc::new(hub::Hub::default());
    #[cfg(desktop)]
    let pending: PendingUpdate = Arc::default();
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init()).plugin(
        // Its injected click script would call `open_url` over IPC, which the hub's page may not use: the
        // click is swallowed. Links reach `on_new_window` in `build_window` instead.
        tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build(),
    );
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .manage(Arc::clone(&hub))
        .invoke_handler(tauri::generate_handler![
            servers::servers_list,
            servers::servers_add,
            servers::servers_remove,
            servers::servers_switch,
            whats_new_load,
            whats_new_save
        ])
        .setup({
            let hub = Arc::clone(&hub);
            #[cfg(desktop)]
            let pending = Arc::clone(&pending);
            move |app| {
                build_window(app)?;
                servers::grant_saved(app.handle());
                // The way back to Local from any page — including one without the rail (a sign-in
                // page, a proxy error), where the in-app switcher is not available.
                let local = MenuItem::with_id(app.handle(), "server-local", "Switch to Local Hub", true, Some("CmdOrCtrl+Shift+L"))?;
                let submenu = SubmenuBuilder::new(app.handle(), "Server").item(&local).build()?;
                let menu = Menu::default(app.handle())?;
                // Next to "About Taskcell" in the app menu (the first submenu on macOS); the UI opens the dialog.
                #[cfg(target_os = "macos")]
                if let Some(tauri::menu::MenuItemKind::Submenu(app_menu)) = menu.items()?.into_iter().next() {
                    let whats_new = MenuItem::with_id(app.handle(), "whats-new", "What's new", true, None::<&str>)?;
                    app_menu.insert(&whats_new, 1)?;
                }
                menu.append(&submenu)?;
                app.set_menu(menu)?;
                let menu_hub = Arc::clone(&hub);
                app.on_menu_event(move |handle, event| {
                    if event.id() == "whats-new" {
                        let _ = handle.emit("whats-new", ());
                    } else if event.id() == "server-local" {
                        let _ = menu_hub.switch(handle, None);
                    }
                });
                hub.start(app.handle().clone());
                #[cfg(desktop)]
                check_for_update(app.handle().clone(), pending);
                Ok(())
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(move |_handle, event| {
            if let RunEvent::Exit = event {
                hub.stop();
                #[cfg(desktop)]
                install_pending(&pending);
            }
        });
}
