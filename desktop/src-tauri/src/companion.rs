//! The SupportMain desktop companion: a tray app that shows notifications and keeps the
//! person's status up to date. All real work stays in the browser.

use std::{sync::Mutex, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use crate::{
    cards::{self, Card},
    icon, quiet,
    server::{self, Config},
    update,
};

const POLL_SECONDS: u64 = 10;
/// The computer counts as idle after this long without keyboard or mouse use.
#[cfg(not(windows))]
const IDLE_AFTER_SECONDS: u64 = 300;
const STATUSES: [(&str, &str); 4] = [
    ("online", "Online"),
    ("away", "Away"),
    ("lunch", "Lunch"),
    ("dnd", "Do not disturb"),
];

/// What the app's window shows. Sent to the page whenever it changes.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct UiState {
    server: Option<String>,
    paired: bool,
    /// What colleagues see right now.
    status: String,
    /// Away, Lunch or Do not disturb when picked by hand.
    chosen: Option<String>,
    lunch_used_today: bool,
    /// Unread notifications, as on the bell.
    unread: u32,
    /// Whether the app starts by itself when the person signs in to the computer.
    autostart: bool,
    /// The token is in a file because there is no credential store.
    token_in_file: bool,
    /// A short problem to show, such as "Can't reach the server".
    error: Option<String>,
    /// The version of this app.
    pub(crate) version: String,
    /// New versions install by themselves.
    pub(crate) auto_update: bool,
    /// A newer version waiting for the person's answer (Update now, auto-update or Not now).
    pub(crate) update_prompt: Option<String>,
    /// What the new version brings, from its release notes.
    pub(crate) update_notes: Option<String>,
    /// A line about updating, such as "You have the newest version.".
    pub(crate) update_message: Option<String>,
    /// An update is being installed.
    pub(crate) update_busy: bool,
    /// This build can check for updates (releases can; developer builds can't).
    pub(crate) can_update: bool,
}

#[derive(Clone)]
struct Tray {
    items: Vec<(String, CheckMenuItem<tauri::Wry>)>,
    autostart: CheckMenuItem<tauri::Wry>,
    auto_update: CheckMenuItem<tauri::Wry>,
    /// What the icon shows now, so it is only redrawn when that changes.
    drawn: Option<(u32, Option<String>)>,
}

pub(crate) struct Shared {
    config: Mutex<Config>,
    pub(crate) ui: Mutex<UiState>,
    tray: Mutex<Option<Tray>>,
    http: reqwest::Client,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Feed {
    items: Vec<Card>,
    cursor: String,
    status: String,
    chosen: Option<String>,
    lunch_used_today: bool,
    /// Missing from older servers.
    #[serde(default)]
    unread: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Mine {
    status: String,
    chosen: Option<String>,
    lunch_used_today: bool,
}

fn api(origin: &url::Url, path: &str) -> String {
    format!("{}api{}", origin.as_str(), path)
}

/// True when the computer should show as Away. On Windows that means the screen is locked or
/// switched off: the lock screen is a separate desktop, and a
/// program in the signed-in session cannot open it; `display_state` watches the screen. Elsewhere it means five minutes without keyboard or
/// mouse use, as far as the system can tell.
#[cfg(windows)]
fn is_away() -> bool {
    use std::ffi::c_void;
    #[link(name = "user32")]
    extern "system" {
        fn OpenInputDesktop(flags: u32, inherit: i32, access: u32) -> *mut c_void;
        fn CloseDesktop(desktop: *mut c_void) -> i32;
    }
    const DESKTOP_SWITCHDESKTOP: u32 = 0x0100;
    // SAFETY: plain Win32 calls; the handle is closed straight away.
    unsafe {
        if crate::display_state::display_is_off() {
            return true;
        }
        let desktop = OpenInputDesktop(0, 0, DESKTOP_SWITCHDESKTOP);
        if desktop.is_null() {
            return true;
        }
        CloseDesktop(desktop);
    }
    false
}

#[cfg(target_os = "linux")]
fn is_away() -> bool {
    crate::idle_linux::idle_seconds() >= IDLE_AFTER_SECONDS
}

#[cfg(all(not(windows), not(target_os = "linux")))]
fn is_away() -> bool {
    user_idle::UserIdle::get_time()
        .map(|t| t.as_seconds())
        .unwrap_or(0)
        >= IDLE_AFTER_SECONDS
}

fn device_name() -> String {
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::fs::read_to_string("/etc/hostname"))
        .or_else(|_| std::env::var("HOSTNAME"))
        .map(|h| h.trim().to_string())
        .ok()
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| "My computer".into());
    host.chars().take(60).collect()
}

pub(crate) fn publish(app: &AppHandle, change: impl FnOnce(&mut UiState)) {
    let shared = app.state::<Shared>();
    let snapshot = {
        let mut ui = shared.ui.lock().unwrap();
        change(&mut ui);
        ui.clone()
    };
    let _ = app.emit("state", &snapshot);
    refresh_tray(app, &snapshot);
}

fn refresh_tray(app: &AppHandle, ui: &UiState) {
    let shared = app.state::<Shared>();
    let status = ui.paired.then(|| ui.status.clone());
    let unread = if ui.paired { ui.unread } else { 0 };
    let mut redraw = false;
    // Copied out first: menu calls wait for the main thread, so no lock is held across them.
    let tray = shared.tray.lock().unwrap().as_mut().map(|tray| {
        let shows = Some((unread, status.clone()));
        redraw = tray.drawn != shows;
        tray.drawn = shows;
        tray.clone()
    });
    if let Some(tray) = tray {
        // Online ticks when nothing is chosen by hand (automatic).
        let current = ui.chosen.clone().unwrap_or_else(|| "online".into());
        let _ = tray.autostart.set_checked(ui.autostart);
        let _ = tray.auto_update.set_checked(ui.auto_update);
        for (id, item) in &tray.items {
            let _ = item.set_checked(*id == current);
            let _ = item.set_enabled(
                ui.paired && !(id == "lunch" && ui.lunch_used_today && current != "lunch"),
            );
        }
    }
    if let Some(icon) = app.tray_by_id("main") {
        let label = if ui.paired {
            format!("SupportMain: {}", ui.status)
        } else {
            "SupportMain: not paired".into()
        };
        let label = if unread > 0 {
            format!("{label}, {unread} unread")
        } else {
            label
        };
        let _ = icon.set_tooltip(Some(label));
        if redraw {
            const BASE: tauri::image::Image<'static> = tauri::include_image!("icons/32x32.png");
            let size = icon::SIZE as u32;
            let pixels = icon::draw(BASE.rgba(), unread, status.as_deref());
            let _ = icon.set_icon(Some(tauri::image::Image::new_owned(pixels, size, size)));
        }
    }
}

pub(crate) fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn open_web(app: &AppHandle) {
    let origin = app.state::<Shared>().config.lock().unwrap().origin();
    if let Some(origin) = origin {
        let _ = app.opener().open_url(origin.as_str(), None::<&str>);
    }
}

#[tauri::command]
fn get_state(app: AppHandle) -> UiState {
    app.state::<Shared>().ui.lock().unwrap().clone()
}

#[tauri::command]
async fn pair(app: AppHandle, address: String, code: String) -> Result<(), String> {
    let origin = server::normalise(&address)?;
    let shared = app.state::<Shared>();
    let reply = shared
        .http
        .post(api(&origin, "/desktop/pair"))
        .json(&serde_json::json!({ "code": code.trim(), "name": device_name() }))
        .send()
        .await
        .map_err(|_| "Can't reach that address. Check it and your connection.".to_string())?;
    if !reply.status().is_success() {
        return Err(if reply.status().as_u16() == 429 {
            "Too many tries. Wait a minute and try again.".into()
        } else if reply.status().as_u16() != 400 {
            "That address doesn't look like a SupportMain server.".into()
        } else {
            "That code didn't work. Get a new one in SupportMain, under Settings, Desktop app."
                .into()
        });
    }
    #[derive(Deserialize)]
    struct Paired {
        token: String,
    }
    let paired: Paired = reply
        .json()
        .await
        .map_err(|_| "Unexpected answer from the server.".to_string())?;
    let mut config = Config {
        server: Some(origin.origin().ascii_serialization()),
        token: Some(paired.token),
        token_in_store: false,
    };
    // Off the main loop: a keyring may ask to be unlocked.
    let handle = app.clone();
    let config = tauri::async_runtime::spawn_blocking(move || {
        server::save(&handle, &mut config).map(|_| config)
    })
    .await
    .map_err(|e| e.to_string())??;
    let token_in_file = !config.token_in_store;
    *shared.config.lock().unwrap() = config;
    publish(&app, |ui| {
        ui.token_in_file = token_in_file;
        ui.server = Some(origin.origin().ascii_serialization());
        ui.paired = true;
        ui.error = None;
    });
    Ok(())
}

/// Forgets this computer here, and asks the server to cancel its token too.
#[tauri::command]
async fn unpair(app: AppHandle) -> Result<(), String> {
    forget(&app, true).await;
    Ok(())
}

async fn forget(app: &AppHandle, tell_server: bool) {
    let shared = app.state::<Shared>();
    settle_token(app).await;
    let (origin, token) = {
        let c = shared.config.lock().unwrap();
        (c.origin(), c.token.clone())
    };
    let had_token = token.is_some();
    if let (true, Some(origin), Some(token)) = (tell_server, origin, token) {
        let _ = shared
            .http
            .delete(api(&origin, "/desktop/self"))
            .bearer_auth(token)
            .send()
            .await;
    }
    let mut config = Config {
        server: shared.config.lock().unwrap().server.clone(),
        token: None,
        token_in_store: false,
    };
    // Off the main loop: the keyring may ask to be unlocked.
    let handle = app.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        server::save(&handle, &mut config).map(|removed| (config, removed))
    })
    .await;
    let removed = match saved {
        Ok(Ok((config, removed))) => {
            *shared.config.lock().unwrap() = config;
            removed
        }
        _ => false,
    };
    // Without the token the server was never told, or a copy is still in the keyring.
    let left_behind = !removed || (tell_server && !had_token);
    cards::clear(app);
    publish(app, |ui| {
        ui.unread = 0;
        ui.paired = false;
        ui.token_in_file = false;
        ui.status = "offline".into();
        ui.chosen = None;
        ui.error = left_behind.then(|| {
            "Unpaired here, but the old login may remain. Also remove this computer in \
             SupportMain, under Settings, Desktop app."
                .into()
        });
    });
}

/// Starts the app when the person signs in to the computer (or stops doing so).
#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    let launcher = app.autolaunch();
    if enabled {
        launcher.enable().map_err(|e| e.to_string())?;
    } else {
        launcher.disable().map_err(|e| e.to_string())?;
    }
    let now = launcher.is_enabled().unwrap_or(enabled);
    publish(&app, |ui| ui.autostart = now);
    Ok(())
}

#[tauri::command]
fn open_browser(app: AppHandle) {
    open_web(&app);
}

#[tauri::command]
async fn set_status(app: AppHandle, status: String) -> Result<(), String> {
    if !STATUSES.iter().any(|(id, _)| *id == status) {
        return Err("Unknown status.".into());
    }
    let shared = app.state::<Shared>();
    let (origin, token) = {
        let c = shared.config.lock().unwrap();
        (c.origin(), c.token.clone())
    };
    let (Some(origin), Some(token)) = (origin, token) else {
        return Err("Not paired.".into());
    };
    let reply = shared
        .http
        .put(api(&origin, "/desktop/status"))
        .bearer_auth(token)
        .json(&serde_json::json!({ "status": status }))
        .send()
        .await
        .map_err(|_| "Can't reach the server.".to_string())?;
    if reply.status().as_u16() == 409 {
        return Err("You have already had Lunch today.".into());
    }
    if !reply.status().is_success() {
        return Err("The server did not accept that.".into());
    }
    let mine: Mine = reply
        .json()
        .await
        .map_err(|_| "Unexpected answer.".to_string())?;
    publish(&app, |ui| {
        ui.status = mine.status;
        ui.chosen = mine.chosen;
        ui.lunch_used_today = mine.lunch_used_today;
    });
    Ok(())
}

/// Fetches the token from the credential store, or moves one from the file into it.
async fn settle_token(app: &AppHandle) -> server::Settled {
    let mut config = app.state::<Shared>().config.lock().unwrap().clone();
    let before = (config.token.clone(), config.token_in_store);
    let Ok((config, settled)) = tauri::async_runtime::spawn_blocking(move || {
        let settled = server::settle(&mut config, &server::SystemStore);
        (config, settled)
    })
    .await
    else {
        return server::Settled::Unavailable;
    };
    let shared = app.state::<Shared>();
    {
        let mut current = shared.config.lock().unwrap();
        // Paired or unpaired while we waited: that newer state stands.
        if (current.token.clone(), current.token_in_store) != before {
            return server::Settled::Nothing;
        }
        *current = config.clone();
    }
    if settled == server::Settled::Moved {
        let _ = server::write_file(app, &config);
        publish(app, |ui| ui.token_in_file = false);
    }
    settled
}

/// Once every few seconds: say "I'm here" (and whether the computer is idle), pick up new
/// notifications and the current status.
async fn poll_forever(app: AppHandle) {
    let mut cursor: Option<String> = None;
    // A token still in the file is moved into the store once per start, on the side, so that a
    // keyring prompt never stops the polling.
    let mover = app.clone();
    tauri::async_runtime::spawn(async move {
        let in_file = {
            let shared = mover.state::<Shared>();
            let c = shared.config.lock().unwrap();
            c.token.is_some() && !c.token_in_store
        };
        if in_file {
            settle_token(&mover).await;
        }
    });
    // Polls to wait before asking the store again, and how often it has failed, so a dismissed
    // unlock prompt doesn't come straight back.
    let (mut wait, mut failed) = (0u32, 0u32);
    loop {
        tokio_sleep(POLL_SECONDS).await;
        let unread_token = {
            let shared = app.state::<Shared>();
            let c = shared.config.lock().unwrap();
            c.token.is_none() && c.token_in_store
        };
        if unread_token {
            if wait > 0 {
                wait -= 1;
                continue;
            }
            let settled = settle_token(&app).await;
            if matches!(
                settled,
                server::Settled::Missing | server::Settled::Unavailable
            ) {
                wait = (6u32 << failed.min(5)).min(180);
                failed += 1;
                publish(&app, |ui| {
                    ui.error = Some(
                        "Can't read this computer's login from the keyring. Unlock it, or unpair \
                         and pair again."
                            .into(),
                    )
                });
                continue;
            }
            failed = 0;
        } else {
            (wait, failed) = (0, 0);
        }
        let shared = app.state::<Shared>();
        let (origin, token) = {
            let c = shared.config.lock().unwrap();
            (c.origin(), c.token.clone())
        };
        let (Some(origin), Some(token)) = (origin, token) else {
            cursor = None;
            continue;
        };
        let idle = tauri::async_runtime::spawn_blocking(is_away)
            .await
            .unwrap_or(false);
        let mut url = format!("{}?idle={}", api(&origin, "/desktop/feed"), u8::from(idle));
        if let Some(c) = &cursor {
            url.push_str(&format!("&cursor={}", urlencode(c)));
        }
        let sent_token = token.clone();
        match shared.http.get(url).bearer_auth(token).send().await {
            Ok(reply) if reply.status().as_u16() == 401 => {
                // Unpaired in SupportMain (or the account was disabled): stop quietly.
                cursor = None;
                let same = app
                    .state::<Shared>()
                    .config
                    .lock()
                    .unwrap()
                    .token
                    .as_deref()
                    == Some(sent_token.as_str());
                if same {
                    forget(&app, false).await;
                }
                publish(&app, |ui| {
                    ui.error = Some("This computer was unpaired in SupportMain.".into())
                });
            }
            Ok(reply) if reply.status().is_success() => match reply.json::<Feed>().await {
                Ok(feed) => {
                    for mut item in feed.items {
                        item.title = item.title.chars().take(120).collect();
                        item.body = item.body.chars().take(400).collect();
                        if app.get_webview_window("cards").is_some() {
                            cards::add(&app, item);
                        } else {
                            // Linux with Wayland: the system's own pop-up.
                            let _ = app
                                .notification()
                                .builder()
                                .title(item.title)
                                .body(item.body)
                                .show();
                        }
                    }
                    cursor = Some(feed.cursor);
                    if feed.chosen.as_deref() == Some("dnd") || feed.unread == 0 {
                        // Do not disturb drops waiting cards, and so does reading everything.
                        cards::clear(&app);
                    } else {
                        cards::present(&app, idle || quiet::full_screen());
                    }
                    publish(&app, |ui| {
                        ui.status = feed.status;
                        ui.chosen = feed.chosen;
                        ui.lunch_used_today = feed.lunch_used_today;
                        ui.unread = feed.unread;
                        ui.error = None;
                    });
                }
                Err(_) => publish(&app, |ui| {
                    ui.error = Some("Unexpected answer from the server.".into())
                }),
            },
            _ => publish(&app, |ui| {
                ui.error = Some("Can't reach the server. Trying again...".into())
            }),
        }
    }
}

pub(crate) async fn tokio_sleep(seconds: u64) {
    tauri::async_runtime::spawn_blocking(move || std::thread::sleep(Duration::from_secs(seconds)))
        .await
        .ok();
}

fn urlencode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// A card was clicked: open it in the browser and mark it read, as the bell does.
#[tauri::command]
async fn card_open(app: AppHandle, id: String) {
    let Some(card) = cards::remove(&app, &id) else {
        return;
    };
    let shared = app.state::<Shared>();
    let (origin, token) = {
        let c = shared.config.lock().unwrap();
        (c.origin(), c.token.clone())
    };
    let (Some(origin), Some(token)) = (origin, token) else {
        return;
    };
    if let Some(url) = server::page(&origin, &card.url) {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
    // The id goes into an address, so it must look like the ids the server makes.
    if !card.id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return;
    }
    let sent = shared
        .http
        .post(api(
            &origin,
            &format!("/desktop/notifications/{}/read", card.id),
        ))
        .bearer_auth(token)
        .send()
        .await;
    if sent.is_ok_and(|reply| reply.status().is_success()) {
        publish(&app, |ui| ui.unread = ui.unread.saturating_sub(1));
    }
}

/// The close button, or a card's time running out: it stays unread.
#[tauri::command]
fn card_done(app: AppHandle, id: String) {
    cards::remove(&app, &id);
}

/// "+N more": open SupportMain, where the bell lists them all.
#[tauri::command]
fn cards_more(app: AppHandle) {
    cards::clear(&app);
    open_web(&app);
}

pub fn run() {
    #[cfg(windows)]
    crate::display_state::watch();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_window(app)
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("SupportMain")
                .args(["--autostart"])
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            get_state,
            pair,
            unpair,
            open_browser,
            set_status,
            set_autostart,
            card_open,
            card_done,
            cards_more,
            cards::cards_current,
            cards::cards_fit,
            update::update_now,
            update::update_later,
            update::set_auto_update,
            update::check_updates
        ])
        .setup(|app| {
            let config = server::load(app.handle());
            let ui = UiState {
                server: config.origin().map(|u| u.origin().ascii_serialization()),
                paired: config.paired(),
                token_in_file: config.token.is_some() && !config.token_in_store,
                status: "offline".into(),
                autostart: app.autolaunch().is_enabled().unwrap_or(false),
                version: env!("CARGO_PKG_VERSION").into(),
                auto_update: update::load_prefs(app.handle()).auto,
                can_update: update::pubkey().is_some(),
                ..UiState::default()
            };
            app.manage(Shared {
                config: Mutex::new(config),
                ui: Mutex::new(ui),
                tray: Mutex::new(None),
                http: reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(Duration::from_secs(20))
                    .build()
                    .map_err(|e| e.to_string())?,
            });

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("SupportMain")
                .additional_browser_args(cards::BROWSER_ARGS)
                .inner_size(440.0, 560.0)
                .min_inner_size(380.0, 480.0)
                // Started by the computer, or restarted by an update, and already paired: stay in
                // the tray.
                .visible(
                    !((std::env::args().any(|a| a == "--autostart")
                        || update::restarted_by_update(app.handle()))
                        && app.state::<Shared>().ui.lock().unwrap().paired),
                )
                .build()?;

            let open = MenuItem::with_id(
                app,
                "open",
                "Open SupportMain in browser",
                true,
                None::<&str>,
            )?;
            let window = MenuItem::with_id(app, "window", "Show this window", true, None::<&str>)?;
            let mut items = Vec::new();
            for (id, label) in STATUSES {
                items.push((
                    id.to_string(),
                    CheckMenuItem::with_id(
                        app,
                        format!("status:{id}"),
                        label,
                        false,
                        id == "online",
                        None::<&str>,
                    )?,
                ));
            }
            let status_refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = items
                .iter()
                .map(|(_, i)| i as &dyn tauri::menu::IsMenuItem<tauri::Wry>)
                .collect();
            let reset = MenuItem::with_id(app, "reset", "Reset status", true, None::<&str>)?;
            let mut status_refs = status_refs;
            status_refs.push(&reset);
            let status = Submenu::with_items(app, "Status", true, &status_refs)?;
            let autostart_item = CheckMenuItem::with_id(
                app,
                "autostart",
                "Start when I sign in",
                true,
                app.state::<Shared>().ui.lock().unwrap().autostart,
                None::<&str>,
            )?;
            let check_item = MenuItem::with_id(
                app,
                "check_updates",
                "Check for updates",
                true,
                None::<&str>,
            )?;
            let auto_update_item = CheckMenuItem::with_id(
                app,
                "auto_update",
                "Update automatically",
                true,
                app.state::<Shared>().ui.lock().unwrap().auto_update,
                None::<&str>,
            )?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &open,
                    &status,
                    &window,
                    &autostart_item,
                    &auto_update_item,
                    &check_item,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?;
            *app.state::<Shared>().tray.lock().unwrap() = Some(Tray {
                items,
                autostart: autostart_item.clone(),
                auto_update: auto_update_item.clone(),
                drawn: None,
            });

            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().cloned().ok_or("missing icon")?)
                .tooltip("SupportMain")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    let id = event.id.as_ref();
                    if let Some(status) = id.strip_prefix("status:") {
                        let (app, status) = (app.clone(), status.to_string());
                        tauri::async_runtime::spawn(async move {
                            if let Err(message) = set_status(app.clone(), status).await {
                                publish(&app, |ui| ui.error = Some(message));
                            }
                        });
                        return;
                    }
                    match id {
                        "reset" => {
                            let app = app.clone();
                            tauri::async_runtime::spawn(async move {
                                if let Err(message) = set_status(app.clone(), "online".into()).await
                                {
                                    publish(&app, |ui| ui.error = Some(message));
                                }
                            });
                        }
                        "autostart" => {
                            let on = app.state::<Shared>().ui.lock().unwrap().autostart;
                            if let Err(message) = set_autostart(app.clone(), !on) {
                                publish(app, |ui| ui.error = Some(message));
                            }
                        }
                        "auto_update" => {
                            let on = app.state::<Shared>().ui.lock().unwrap().auto_update;
                            let app = app.clone();
                            tauri::async_runtime::spawn(update::set_auto_update(app, !on));
                        }
                        "check_updates" => {
                            let app = app.clone();
                            tauri::async_runtime::spawn(async move {
                                show_window(&app);
                                update::check(&app, true).await;
                            });
                        }
                        "open" => open_web(app),
                        "window" => show_window(app),
                        "quit" => app.exit(0),
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_window(tray.app_handle());
                    }
                })
                .build(app)?;

            let snapshot = app.state::<Shared>().ui.lock().unwrap().clone();
            refresh_tray(app.handle(), &snapshot);
            // Without the card window the system's own pop-ups are used.
            if let Err(error) = cards::setup(app.handle()) {
                eprintln!("No notification cards: {error}");
            }
            update::setup(app.handle());
            tauri::async_runtime::spawn(poll_forever(app.handle().clone()));
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps the app (and its notifications) running in the tray.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if window.label() == "main" {
                    // Closing an open update question counts as "Not now".
                    update::snooze_if_asking(window.app_handle());
                }
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running SupportMain");
}
