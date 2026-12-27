//! The app's own updates.
//!
//! On start, and then every 6 hours, the app asks GitHub whether a newer version has been
//! released. Unless the person turned auto-update on, it then opens its window and asks:
//! Update now, Turn on auto-update or Not now. Not now snoozes the update for 2 days and asks
//! again; a version is never skipped, because a fix for a bug or a vulnerability must reach
//! everyone. With auto-update on, new versions download, install silently and the app
//! restarts, keeping the pairing (credential store) and settings (config folder), which an
//! update never touches.
//!
//! Updates are checked against our own update-signing key (`SUPPORTMAIN_UPDATER_PUBKEY`,
//! given when the release is built). That key is separate from code signing, so unsigned
//! installers still update safely. A build made without the key (a developer build) can't
//! update itself and says so.

use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::companion::{publish, show_window, tokio_sleep};

/// How often a running app looks for a new version.
const CHECK_EVERY_SECONDS: u64 = 6 * 60 * 60;
/// "Not now" waits this long before asking again.
pub const SNOOZE_SECONDS: u64 = 2 * 24 * 60 * 60;
/// Let the app settle (and a start with the computer finish) before the first check.
const FIRST_CHECK_SECONDS: u64 = 20;

/// The update-signing public key, set when a release is built. Empty means this build can't
/// check for updates.
pub fn pubkey() -> Option<&'static str> {
    option_env!("SUPPORTMAIN_UPDATER_PUBKEY").filter(|key| !key.is_empty())
}

/// For testing against a pretend update server: set when building. Releases use the address
/// in `tauri.conf.json`.
const ENDPOINT_OVERRIDE: Option<&str> = option_env!("SUPPORTMAIN_UPDATE_URL");

/// What the person chose about updating, kept next to the settings (not the pairing).
#[derive(Serialize, Deserialize, Default, Clone, PartialEq, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Prefs {
    /// Install new versions by themselves.
    pub auto: bool,
    /// Seconds since 1970: no question before this time ("Not now").
    pub snoozed_until: u64,
}

/// What to do about a version that is available.
#[derive(Debug, PartialEq)]
pub enum Next {
    /// Auto-update is on: install without asking.
    Install,
    /// Ask in the window.
    Ask,
    /// Snoozed: say nothing for now.
    Nothing,
}

pub fn decide(prefs: &Prefs, now: u64, manual: bool) -> Next {
    if prefs.auto {
        Next::Install
    } else if manual
        || now >= prefs.snoozed_until
        // The computer's clock was set back: a snooze never lasts longer than it was made for.
        || prefs.snoozed_until > now.saturating_add(SNOOZE_SECONDS)
    {
        Next::Ask
    } else {
        Next::Nothing
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Clears the busy flag however the work ends, even by a panic.
struct Busy<'a>(&'a AtomicBool);

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// A download that takes longer than this is given up on; the next check tries again.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// A restart this soon after an update was made by the update.
const RESTART_MARK_SECONDS: u64 = 10 * 60;

pub struct UpdateState {
    prefs: Mutex<Prefs>,
    /// The version found by the last check, ready to install.
    pending: Mutex<Option<Update>>,
    /// A check or an install is running.
    busy: AtomicBool,
}

fn prefs_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("update.json"))
}

pub fn load_prefs(app: &AppHandle) -> Prefs {
    prefs_path(app)
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save_prefs(app: &AppHandle, prefs: &Prefs) {
    let Some(path) = prefs_path(app) else { return };
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    if let Ok(text) = serde_json::to_string(prefs) {
        // Written beside the real file and moved over it, so a crash can't leave half a file.
        let temporary = path.with_extension("json.tmp");
        if fs::write(&temporary, text).is_ok() {
            let _ = fs::rename(&temporary, &path);
        }
    }
}

pub fn setup(app: &AppHandle) {
    app.manage(UpdateState {
        prefs: Mutex::new(load_prefs(app)),
        pending: Mutex::new(None),
        busy: AtomicBool::new(false),
    });
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio_sleep(FIRST_CHECK_SECONDS).await;
        loop {
            check(&handle, false).await;
            tokio_sleep(CHECK_EVERY_SECONDS).await;
        }
    });
}

/// A short line under the version in the window.
fn say(app: &AppHandle, message: impl Into<String>) {
    let message = message.into();
    publish(app, |ui| ui.update_message = Some(message));
}

/// Looks for a newer version. `manual` is a click on "Check for updates": it always answers,
/// and asks even if the question is snoozed.
pub async fn check(app: &AppHandle, manual: bool) {
    let state = app.state::<UpdateState>();
    if state.busy.swap(true, Ordering::SeqCst) {
        return;
    }
    let _busy = Busy(&state.busy);
    check_inner(app, manual).await;
}

async fn check_inner(app: &AppHandle, manual: bool) {
    let Some(key) = pubkey() else {
        if manual {
            say(
                app,
                "This test build can't update itself. Releases from GitHub can.",
            );
        }
        return;
    };
    if manual {
        say(app, "Checking for updates...");
    }
    let mut builder = app
        .updater_builder()
        .pubkey(key)
        .timeout(Duration::from_secs(30));
    if let Some(raw) = ENDPOINT_OVERRIDE {
        let Ok(url) = raw.parse::<url::Url>() else {
            return say(app, "The test update address is not valid.");
        };
        builder = match builder.endpoints(vec![url]) {
            Ok(builder) => builder,
            Err(_) => return say(app, "The test update address is not valid."),
        };
    }
    let updater = match builder.build() {
        Ok(updater) => updater,
        Err(error) => {
            if manual {
                say(app, format!("Can't check for updates: {error}"));
            }
            return;
        }
    };
    match updater.check().await {
        Ok(Some(update)) => found(app, update, manual).await,
        Ok(None) => {
            *app.state::<UpdateState>().pending.lock().unwrap() = None;
            publish(app, |ui| {
                ui.update_prompt = None;
                ui.update_notes = None;
                ui.update_message = manual.then(|| "You have the newest version.".to_string());
            });
        }
        Err(error) => {
            // Background checks fail quietly (no network, GitHub busy); the next one tries again.
            if manual {
                say(app, format!("Can't check for updates: {error}"));
            }
        }
    }
}

async fn found(app: &AppHandle, mut update: Update, manual: bool) {
    // The check has its own time limit; without this a stalled download would hold everything up.
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    let state = app.state::<UpdateState>();
    let version = update.version.clone();
    let notes: Option<String> = update
        .body
        .as_ref()
        .map(|body| body.chars().take(600).collect());
    *state.pending.lock().unwrap() = Some(update);
    let prefs = state.prefs.lock().unwrap().clone();
    match decide(&prefs, now(), manual) {
        Next::Install => install(app).await,
        Next::Ask => {
            let already = app
                .state::<crate::companion::Shared>()
                .ui
                .lock()
                .unwrap()
                .update_prompt
                .as_deref()
                == Some(version.as_str());
            publish(app, |ui| {
                ui.update_prompt = Some(version);
                ui.update_notes = notes;
                ui.update_message = None;
            });
            // Asked already and still waiting: the banner stays, but the window doesn't pop
            // up again every few hours.
            if manual || !already {
                show_window(app);
            }
        }
        Next::Nothing => publish(app, |ui| {
            ui.update_prompt = None;
            ui.update_notes = None;
        }),
    }
}

/// Downloads and installs the version found, then restarts the app.
async fn install(app: &AppHandle) {
    let Some(update) = app.state::<UpdateState>().pending.lock().unwrap().clone() else {
        return;
    };
    let version = update.version.clone();
    publish(app, |ui| {
        ui.update_prompt = None;
        ui.update_busy = true;
        ui.update_message = Some(format!(
            "Installing version {version}. The app restarts by itself."
        ));
    });
    // The app that starts after the update stays in the tray, as a silent update should.
    mark_restart(app);
    match update.download_and_install(|_, _| {}, || {}).await {
        Ok(()) => {
            // Windows' installer closes the app itself; elsewhere it restarts here.
            app.restart();
        }
        Err(error) => {
            clear_restart_mark(app);
            publish(app, |ui| {
                ui.update_busy = false;
                ui.update_prompt = Some(version);
                ui.update_message = Some(format!(
                    "The update didn't install: {error}. You can try again, or download it from \
                     the SupportMain releases page on GitHub."
                ));
            });
            // Say so where it can be seen (on Windows the tray icon may be gone by now).
            show_window(app);
        }
    }
}

/// "Update now".
#[tauri::command]
pub async fn update_now(app: AppHandle) {
    let state = app.state::<UpdateState>();
    if state.busy.swap(true, Ordering::SeqCst) {
        say(&app, "Busy for a moment. Try again in a few seconds.");
        return;
    }
    let _busy = Busy(&state.busy);
    install(&app).await;
}

/// Turns auto-update on or off. Turning it on also installs a waiting version straight away.
#[tauri::command]
pub async fn set_auto_update(app: AppHandle, enabled: bool) {
    {
        let state = app.state::<UpdateState>();
        let mut prefs = state.prefs.lock().unwrap();
        prefs.auto = enabled;
        save_prefs(&app, &prefs);
    }
    publish(&app, |ui| ui.auto_update = enabled);
    let waiting = app.state::<UpdateState>().pending.lock().unwrap().is_some();
    if enabled && waiting {
        update_now(app).await;
    }
}

/// "Not now": ask again in 2 days.
#[tauri::command]
pub fn update_later(app: AppHandle) {
    {
        let state = app.state::<UpdateState>();
        let mut prefs = state.prefs.lock().unwrap();
        prefs.snoozed_until = now() + SNOOZE_SECONDS;
        save_prefs(&app, &prefs);
    }
    publish(&app, |ui| {
        ui.update_prompt = None;
        ui.update_notes = None;
        ui.update_message = Some("Okay, I'll ask again in 2 days.".into());
    });
}

/// The person closed the window while the question was open: that counts as Not now, so the
/// question comes back in 2 days instead of never.
pub fn snooze_if_asking(app: &AppHandle) {
    let asking = app
        .try_state::<crate::companion::Shared>()
        .is_some_and(|shared| shared.ui.lock().unwrap().update_prompt.is_some());
    if asking {
        update_later(app.clone());
    }
}

fn restart_mark_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("restarted-by-update"))
}

fn mark_restart(app: &AppHandle) {
    if let Some(path) = restart_mark_path(app) {
        if let Some(dir) = path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(path, now().to_string());
    }
}

fn clear_restart_mark(app: &AppHandle) {
    if let Some(path) = restart_mark_path(app) {
        let _ = fs::remove_file(path);
    }
}

/// True once, when this start is the restart that follows an update.
pub fn restarted_by_update(app: &AppHandle) -> bool {
    let Some(path) = restart_mark_path(app) else {
        return false;
    };
    let marked = fs::read_to_string(&path)
        .ok()
        .and_then(|text| text.trim().parse::<u64>().ok());
    let _ = fs::remove_file(path);
    marked.is_some_and(|at| now().saturating_sub(at) <= RESTART_MARK_SECONDS)
}

/// "Check for updates".
#[tauri::command]
pub async fn check_updates(app: AppHandle) {
    check(&app, true).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prefs(auto: bool, snoozed_until: u64) -> Prefs {
        Prefs {
            auto,
            snoozed_until,
        }
    }

    #[test]
    fn asks_when_auto_update_is_off_and_nothing_is_snoozed() {
        assert_eq!(decide(&prefs(false, 0), 1_000, false), Next::Ask);
    }

    #[test]
    fn installs_by_itself_when_auto_update_is_on() {
        assert_eq!(decide(&prefs(true, 0), 1_000, false), Next::Install);
        // Even inside a snooze left over from before auto-update was turned on.
        assert_eq!(decide(&prefs(true, 9_999), 1_000, false), Next::Install);
    }

    #[test]
    fn a_snooze_holds_the_question_until_it_ends() {
        let snoozed = prefs(false, 5_000);
        assert_eq!(decide(&snoozed, 4_999, false), Next::Nothing);
        assert_eq!(decide(&snoozed, 5_000, false), Next::Ask);
    }

    #[test]
    fn a_click_on_check_for_updates_always_asks() {
        assert_eq!(decide(&prefs(false, 9_999), 1_000, true), Next::Ask);
    }

    #[test]
    fn a_snooze_made_before_the_clock_was_set_back_does_not_last_for_ever() {
        let snoozed = prefs(false, 1_000_000_000);
        assert_eq!(decide(&snoozed, 1_000, false), Next::Ask);
    }

    #[test]
    fn a_snooze_is_two_days() {
        assert_eq!(SNOOZE_SECONDS, 172_800);
    }

    #[test]
    fn old_or_partial_settings_files_still_load() {
        let loaded: Prefs = serde_json::from_str("{}").unwrap();
        assert_eq!(loaded, Prefs::default());
        let loaded: Prefs = serde_json::from_str(r#"{"auto":true}"#).unwrap();
        assert!(loaded.auto);
    }
}
