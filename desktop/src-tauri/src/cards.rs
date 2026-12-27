//! The slide-in notification cards: a small borderless
//! window at the top centre that never takes the keyboard. This file holds which cards are
//! waiting and where the window goes; `src/cards.html` draws them and times them out.

use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

/// Cards on screen at once; the rest show as "+N more".
const SHOWN: usize = 3;
/// Cards kept while waiting (for example during a long presentation).
const KEPT: usize = 50;
const LABEL: &str = "cards";
/// Lets the chime play without a click. Every window must pass the same browser arguments;
/// the first part is what Tauri passes by itself.
pub const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
                                --autoplay-policy=no-user-gesture-required";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Card {
    pub id: String,
    pub title: String,
    pub body: String,
    /// Where it opens, relative to the server address.
    pub url: String,
}

#[derive(Serialize, Clone)]
pub struct Stack {
    cards: Vec<Card>,
    more: usize,
    /// Ring for these: there is news that hasn't been heard yet.
    chime: bool,
    /// A bad moment: the window is hidden and the countdowns stand still.
    paused: bool,
}

#[derive(Default)]
pub struct Queue {
    waiting: VecDeque<Card>,
    /// Some card has arrived since the last chime.
    unheard: bool,
    quiet: bool,
}

impl Queue {
    pub fn add(&mut self, card: Card) {
        if self.waiting.iter().any(|c| c.id == card.id) {
            return;
        }
        self.waiting.push_back(card);
        self.unheard = true;
        while self.waiting.len() > KEPT {
            self.waiting.pop_front();
        }
    }

    pub fn take(&mut self, id: &str) -> Option<Card> {
        let at = self.waiting.iter().position(|c| c.id == id)?;
        self.waiting.remove(at)
    }

    pub fn clear(&mut self) {
        self.waiting.clear();
        self.unheard = false;
    }

    pub fn is_empty(&self) -> bool {
        self.waiting.is_empty()
    }

    /// Whether the window may be on screen now.
    pub fn may_show(&self) -> bool {
        !self.quiet && !self.is_empty()
    }

    pub fn stack(&self) -> Stack {
        Stack {
            cards: self.waiting.iter().take(SHOWN).cloned().collect(),
            more: self.waiting.len().saturating_sub(SHOWN),
            chime: false,
            paused: self.quiet,
        }
    }

    /// The stack to send after a check for news; it rings once for what is new.
    pub fn announce(&mut self, quiet: bool) -> Stack {
        self.quiet = quiet;
        let mut stack = self.stack();
        if !quiet {
            stack.chime = std::mem::take(&mut self.unheard);
        }
        stack
    }
}

#[derive(Default)]
pub struct Cards {
    queue: Mutex<Queue>,
    /// Only touched on the main thread.
    visible: AtomicBool,
}

/// False where the system won't let a window choose its place (Linux with Wayland); the
/// ordinary system pop-up is used there instead.
pub fn supported() -> bool {
    if cfg!(windows) {
        return true;
    }
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some()
        || std::env::var("XDG_SESSION_TYPE").is_ok_and(|v| v == "wayland");
    !wayland
}

/// Makes the (hidden) card window. It is made once and kept.
pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    app.manage(Cards::default());
    if !supported() {
        return Ok(());
    }
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("cards.html".into()))
        .title("SupportMain notifications")
        // Close to the real width, so the first card is measured as it will be shown.
        .inner_size(365.0, 200.0)
        .additional_browser_args(BROWSER_ARGS)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        // GTK ignores set_size on a window that can't be resized.
        .resizable(cfg!(not(windows)))
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .visible(false)
        .build()?;
    Ok(())
}

pub fn add(app: &AppHandle, card: Card) {
    app.state::<Cards>().queue.lock().unwrap().add(card);
}

/// Sends the waiting cards to the window. Called after every check for news. At a bad moment
/// (`quiet`: the screen is locked, or something is full screen) the window is hidden and the
/// cards wait; they come up by themselves afterwards.
pub fn present(app: &AppHandle, quiet: bool) {
    let stack = app.state::<Cards>().queue.lock().unwrap().announce(quiet);
    if stack.cards.is_empty() {
        return;
    }
    let _ = app.emit_to(LABEL, "cards", stack);
    if quiet {
        set_shown(app, false);
    }
}

/// Sends the current cards after one was closed, hiding the window when none are left.
fn refresh(app: &AppHandle) {
    let stack = app.state::<Cards>().queue.lock().unwrap().stack();
    let empty = stack.cards.is_empty();
    let _ = app.emit_to(LABEL, "cards", stack);
    if empty {
        set_shown(app, false);
    }
}

pub fn clear(app: &AppHandle) {
    app.state::<Cards>().queue.lock().unwrap().clear();
    refresh(app);
}

pub fn remove(app: &AppHandle, id: &str) -> Option<Card> {
    let card = app.state::<Cards>().queue.lock().unwrap().take(id);
    refresh(app);
    card
}

/// What to draw when the page has just loaded.
#[tauri::command]
pub fn cards_current(app: AppHandle) -> Stack {
    app.state::<Cards>().queue.lock().unwrap().stack()
}

/// The page has drawn the cards and says how tall they are: put the window top centre,
/// about 19% of the screen wide and 14% down, and show it without taking the keyboard.
#[tauri::command]
pub fn cards_fit(app: AppHandle, height: f64) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    if !app.state::<Cards>().queue.lock().unwrap().may_show() {
        return;
    }
    let Ok(Some(screen)) = app.primary_monitor() else {
        return;
    };
    let (x, y, width, height) = place(
        (screen.position().x, screen.position().y),
        (screen.size().width, screen.size().height),
        screen.scale_factor(),
        height,
    );
    let _ = window.set_size(PhysicalSize::new(width, height));
    let _ = window.set_position(PhysicalPosition::new(x, y));
    set_shown(&app, true);
}

/// Position and size in real pixels, from the screen's place, size and scaling and the
/// cards' height in page pixels.
fn place(origin: (i32, i32), size: (u32, u32), scale: f64, height: f64) -> (i32, i32, u32, u32) {
    // Never narrower than a readable card on small or heavily scaled screens.
    let width = (f64::from(size.0) * 0.19)
        .max(340.0 * scale)
        .min(f64::from(size.0));
    let top = f64::from(size.1) * 0.14;
    let height = (height.clamp(1.0, 2000.0) * scale).min(f64::from(size.1) - top);
    (
        origin.0 + ((f64::from(size.0) - width) / 2.0).round() as i32,
        origin.1 + top.round() as i32,
        width.round() as u32,
        height.ceil() as u32,
    )
}

/// Shows or hides the card window. Everything happens on the main thread, so no lock is ever
/// held while waiting for it.
fn set_shown(app: &AppHandle, shown: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let state = handle.state::<Cards>();
        // The last card may have gone since this was asked for.
        let shown = shown && state.queue.lock().unwrap().may_show();
        if state.visible.swap(shown, Ordering::SeqCst) == shown {
            return;
        }
        if let Some(window) = handle.get_webview_window(LABEL) {
            apply(&window, shown);
        }
    });
}

/// Windows is told directly: the toolkit's own "show" would take the keyboard from whatever
/// the person is typing in.
#[cfg(windows)]
fn apply(window: &WebviewWindow, shown: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE, SW_SHOWNOACTIVATE};
    let Ok(handle) = window.hwnd() else {
        return;
    };
    // SAFETY: the handle belongs to our own window, which lives as long as the app.
    unsafe {
        ShowWindow(
            handle.0 as _,
            if shown { SW_SHOWNOACTIVATE } else { SW_HIDE },
        );
    }
}

#[cfg(not(windows))]
fn apply(window: &WebviewWindow, shown: bool) {
    let _ = if shown { window.show() } else { window.hide() };
}

#[cfg(test)]
mod tests {
    use super::{place, Card, Queue};

    fn card(n: usize) -> Card {
        Card {
            id: n.to_string(),
            title: "t".into(),
            body: "b".into(),
            url: "/".into(),
        }
    }

    #[test]
    fn shows_three_and_counts_the_rest() {
        let mut queue = Queue::default();
        for n in 0..5 {
            queue.add(card(n));
        }
        queue.add(card(0));
        let stack = queue.stack();
        assert_eq!(stack.cards, vec![card(0), card(1), card(2)]);
        assert_eq!(stack.more, 2);
        assert_eq!(queue.take("1"), Some(card(1)));
        assert_eq!(queue.take("1"), None);
        assert_eq!(queue.stack().cards, vec![card(0), card(2), card(3)]);
    }

    #[test]
    fn rings_once_and_waits_at_a_bad_moment() {
        let mut queue = Queue::default();
        queue.add(card(1));
        let held = queue.announce(true);
        assert!(held.paused && !held.chime && !queue.may_show());
        let out = queue.announce(false);
        assert!(!out.paused && out.chime && queue.may_show());
        assert!(!queue.announce(false).chime);
        assert!(!queue.stack().chime);
    }

    #[test]
    fn keeps_only_the_newest_fifty() {
        let mut queue = Queue::default();
        for n in 0..60 {
            queue.add(card(n));
        }
        assert_eq!(queue.stack().cards[0], card(10));
        assert_eq!(queue.stack().more, 47);
    }

    #[test]
    fn sits_top_centre() {
        assert_eq!(
            place((0, 0), (1920, 1080), 1.0, 100.0),
            (778, 151, 365, 100)
        );
        // A scaled screen keeps the card readable and centred.
        let (x, _, width, height) = place((0, 0), (1920, 1080), 1.5, 100.0);
        assert_eq!((x, width, height), (705, 510, 150));
        // A second screen to the left.
        assert_eq!(place((-1920, 0), (1920, 1080), 1.0, 100.0).0, -1142);
    }
}
