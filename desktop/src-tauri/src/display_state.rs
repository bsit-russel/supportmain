//! Windows only: knows whether the screen is switched off (screen timeout, or a laptop lid
//! closed with the screen set to turn off), so the app can report Away. Windows tells a
//! window about this through a power setting notification, so a small hidden window runs on
//! its own thread just to receive it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::{ptr, thread};

use windows_sys::core::GUID;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Power::{RegisterPowerSettingNotification, POWERBROADCAST_SETTING};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, RegisterClassW,
    DEVICE_NOTIFY_WINDOW_HANDLE, HWND_MESSAGE, MSG, PBT_POWERSETTINGCHANGE, WM_POWERBROADCAST,
    WNDCLASSW,
};

/// GUID_CONSOLE_DISPLAY_STATE: data is 0 (off), 1 (on) or 2 (dimmed).
const DISPLAY_STATE: GUID = GUID {
    data1: 0x6FE69556,
    data2: 0x704A,
    data3: 0x47A0,
    data4: [0x8F, 0x24, 0xC2, 0x8D, 0x93, 0x6F, 0xDA, 0x47],
};

static DISPLAY_OFF: AtomicBool = AtomicBool::new(false);

pub fn display_is_off() -> bool {
    DISPLAY_OFF.load(Ordering::Relaxed)
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_POWERBROADCAST && wparam == PBT_POWERSETTINGCHANGE as WPARAM && lparam != 0 {
        // SAFETY: for this message Windows passes a POWERBROADCAST_SETTING in lparam.
        let setting = &*(lparam as *const POWERBROADCAST_SETTING);
        let same = setting.PowerSetting.data1 == DISPLAY_STATE.data1
            && setting.PowerSetting.data2 == DISPLAY_STATE.data2
            && setting.PowerSetting.data3 == DISPLAY_STATE.data3
            && setting.PowerSetting.data4 == DISPLAY_STATE.data4;
        if same && setting.DataLength >= 1 {
            DISPLAY_OFF.store(setting.Data[0] == 0, Ordering::Relaxed);
        }
        return 0;
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

/// Starts the watcher. If anything fails the screen is simply never reported as off.
pub fn watch() {
    thread::spawn(|| unsafe {
        let name: Vec<u16> = "SupportMainDisplayWatcher\0".encode_utf16().collect();
        let instance = GetModuleHandleW(ptr::null());
        let class = WNDCLASSW {
            style: 0,
            lpfnWndProc: Some(window_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: instance,
            hIcon: ptr::null_mut(),
            hCursor: ptr::null_mut(),
            hbrBackground: ptr::null_mut(),
            lpszMenuName: ptr::null(),
            lpszClassName: name.as_ptr(),
        };
        if RegisterClassW(&class) == 0 {
            return;
        }
        let hwnd = CreateWindowExW(
            0,
            name.as_ptr(),
            name.as_ptr(),
            0,
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            ptr::null_mut(),
            instance,
            ptr::null(),
        );
        if hwnd.is_null() {
            return;
        }
        RegisterPowerSettingNotification(hwnd, &DISPLAY_STATE, DEVICE_NOTIFY_WINDOW_HANDLE);
        let mut message: MSG = std::mem::zeroed();
        while GetMessageW(&mut message, ptr::null_mut(), 0, 0) > 0 {
            DispatchMessageW(&message);
        }
    });
}
