//! Exact idle time on Linux.
//!
//! The `user-idle` crate with its D-Bus feature only asks the screensaver services, which
//! answer 0 until the screensaver itself has started. This asks, in order:
//!
//! 1. GNOME's own idle monitor (Mutter), which is exact on X11 and on Wayland.
//! 2. XScreenSaver, on a real X11 session (on Wayland it only sees X programs, so it is skipped).
//! 3. The screensaver services, as before.
//!
//! Nothing here can be tried on a real GNOME desktop from the build machine; the order is
//! tested, the answers are checked against a virtual X screen.

use std::{os::raw::c_char, time::Duration};

/// What each source said, in seconds of idle time. `None` means it could not answer.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Answers {
    pub mutter: Option<u64>,
    pub xscreensaver: Option<u64>,
    pub screensaver: Option<u64>,
}

/// The best answer: the first source that could answer wins, even with 0 (that means
/// "busy right now", which is the point of asking an exact source).
pub fn pick(answers: Answers) -> u64 {
    answers
        .mutter
        .or(answers.xscreensaver)
        .or(answers.screensaver)
        .unwrap_or(0)
}

pub fn idle_seconds() -> u64 {
    let wayland = std::env::var("XDG_SESSION_TYPE")
        .map(|t| t.eq_ignore_ascii_case("wayland"))
        .unwrap_or(false)
        || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
    let mutter = mutter_idle();
    // XScreenSaver on Wayland only sees X programs, so it would say "idle" while the person
    // types in a native window: ask it only when Mutter did not answer and this is X11.
    let xscreensaver = if mutter.is_none() && !wayland {
        x11_idle()
    } else {
        None
    };
    let screensaver = if mutter.is_none() && xscreensaver.is_none() {
        user_idle::UserIdle::get_time().ok().map(|t| t.as_seconds())
    } else {
        None
    };
    pick(Answers {
        mutter,
        xscreensaver,
        screensaver,
    })
}

fn mutter_idle() -> Option<u64> {
    let connection = dbus::blocking::Connection::new_session().ok()?;
    let proxy = connection.with_proxy(
        "org.gnome.Mutter.IdleMonitor",
        "/org/gnome/Mutter/IdleMonitor/Core",
        Duration::from_secs(2),
    );
    let (milliseconds,): (u64,) = proxy
        .method_call("org.gnome.Mutter.IdleMonitor", "GetIdletime", ())
        .ok()?;
    Some(milliseconds / 1000)
}

fn x11_idle() -> Option<u64> {
    use x11::{xlib, xss};
    // SAFETY: plain Xlib calls on a display opened and closed here; every pointer is checked.
    unsafe {
        let display = xlib::XOpenDisplay(std::ptr::null::<c_char>());
        if display.is_null() {
            return None;
        }
        let mut events = 0;
        let mut errors = 0;
        let have = xss::XScreenSaverQueryExtension(display, &mut events, &mut errors) != 0;
        let info = if have {
            xss::XScreenSaverAllocInfo()
        } else {
            std::ptr::null_mut()
        };
        let mut answer = None;
        if !info.is_null() {
            let root = xlib::XDefaultRootWindow(display);
            if xss::XScreenSaverQueryInfo(display, root, info) != 0 {
                answer = Some((*info).idle as u64 / 1000);
            }
            xlib::XFree(info.cast());
        }
        xlib::XCloseDisplay(display);
        answer
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_exact_source_wins_even_when_it_says_zero() {
        let all = Answers {
            mutter: Some(0),
            xscreensaver: Some(900),
            screensaver: Some(900),
        };
        assert_eq!(pick(all), 0);
    }

    /// Needs an X screen: `xvfb-run cargo test --lib -- --ignored x11`.
    #[test]
    #[ignore]
    fn x11_answers_on_a_virtual_screen() {
        let first = x11_idle().expect("XScreenSaver should answer on an X screen");
        assert!(
            first < 5,
            "a fresh screen has just been used, not {first}s ago"
        );
        std::thread::sleep(std::time::Duration::from_millis(2200));
        assert!(x11_idle().unwrap() >= 2, "idle time should have grown");
    }

    #[test]
    fn falls_back_in_order() {
        assert_eq!(
            pick(Answers {
                mutter: None,
                xscreensaver: Some(400),
                screensaver: Some(0)
            }),
            400
        );
        assert_eq!(
            pick(Answers {
                mutter: None,
                xscreensaver: None,
                screensaver: Some(30)
            }),
            30
        );
        assert_eq!(pick(Answers::default()), 0);
    }
}
