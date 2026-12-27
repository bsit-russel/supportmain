mod cards;
mod companion;
#[cfg(windows)]
mod display_state;
mod icon;
#[cfg(target_os = "linux")]
mod idle_linux;
mod quiet;
mod server;
mod update;

pub fn run() {
    companion::run();
}
