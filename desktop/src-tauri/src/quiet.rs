//! When a card should wait: a full-screen app or a presentation (Windows).

/// True while Windows says it is a bad moment for pop-ups. On Linux there is no common way
/// to ask, so only the idle check holds cards back there.
#[cfg(windows)]
pub fn full_screen() -> bool {
    use windows_sys::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_APP, QUNS_BUSY, QUNS_NOT_PRESENT,
        QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    let mut state = 0;
    // SAFETY: a plain Win32 call that fills the number it is given.
    if unsafe { SHQueryUserNotificationState(&mut state) } < 0 {
        return false;
    }
    [
        QUNS_APP,
        QUNS_BUSY,
        QUNS_NOT_PRESENT,
        QUNS_PRESENTATION_MODE,
        QUNS_RUNNING_D3D_FULL_SCREEN,
    ]
    .contains(&state)
}

#[cfg(not(windows))]
pub fn full_screen() -> bool {
    false
}
