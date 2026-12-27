# SupportMain desktop companion

A small [Tauri](https://tauri.app) tray app (Rust) that pairs with your SupportMain login. It shows your notifications as slide-in cards and keeps your status up to date (Online, Away when the computer is locked or switched off (Windows) or idle (Linux), Offline when it is closed). **You do your work in your browser**; the app has no work screens.

- Pair it once: in SupportMain open Settings, Desktop app and get a pairing code, then type your server address and the code into the app. You can unpair from either side, and whoever can lock your account can unpair it in Admin, People.
- The token is kept in Windows Credential Manager or the Linux keyring. **On Linux we recommend having a keyring** (GNOME Keyring or KWallet, through the Secret Service). Without one the token is kept in a file only you can read, which works but is less secure; the app says so.
- The pairing gives the app a narrow, cancellable token. It can read only your own notifications and set your own status.
- Cards slide in at the top centre without taking the keyboard: up to three, then "+N more", for 8 seconds each (hovering keeps them), with the bell's chime. Clicking one opens it in your browser and marks it read; closing it leaves it unread. They wait while the screen is locked or, on Windows, something is full screen. Linux with Wayland uses the system's own pop-up, because apps there can't choose where their windows sit.
- Tray icon: your unread count (top right, up to "9+") and your status dot (bottom right).
- While the app is checked in from a computer that is in use, SupportMain sends you no browser push and open tabs don't chime or pop up (the bell still counts), so nothing rings twice.
- Tray menu: Open SupportMain in browser, Status (Online, Away, Lunch, Do not disturb), Show window, Start when I sign in, Update automatically, Check for updates, Quit. Closing the window keeps the app running in the tray.
- Start with the computer: the installer asks, and the window and tray menu have the same switch.
- Do not disturb mutes pop-ups (and browser push); email is unaffected.
- Windows installer: per user, no admin rights, installs under `%LOCALAPPDATA%` with a Start menu entry. Linux: AppImage.

## Updates

The app updates itself. When it starts, and then every 6 hours while it runs, it looks for a newer version. If auto-update is off it opens its window with **Update now**, **Turn on auto-update** and **Not now**. Not now asks again in 2 days; a version is never skipped, so a fix always gets to everyone. With auto-update on (the window's tick box or the tray menu), new versions download, install silently and the app restarts by itself. The pairing (credential store) and the settings (config folder) are never touched, and the Windows installer's start-with-Windows choice is kept.

- Updates come from GitHub: the app reads `latest.json` from the `desktop-latest` release, which lists the newest version, where to download it and its signature. Only builds signed with our update key are accepted. That key is separate from code signing, so unsigned installers still update safely.
- Windows installs per user without a prompt. On Linux the AppImage replaces itself, which needs its folder to be writable; if it isn't, the app says so and points to the releases page.
- Developer builds (made without the key) can't update themselves and say so.
- Desktop versions are separate from the server's: the app's own tags are `desktop-vX.Y.Z`, and the server's updater only looks at `vX.Y.Z`.

### Releasing a new desktop version

1. Raise the version in `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml` (they must match) and merge it.
2. On GitHub, draft a release with tag `desktop-vX.Y.Z` (the same number), target `main` (the tag must be on a commit that is on main), write what is new in the description (the app shows it) and publish it. A release marked "pre-release" is ignored by the workflow, so it is safe for trying things.
3. The workflow `Desktop release` builds the Windows installer and the AppImage on GitHub's machines, then waits for your approval (Actions tab, the waiting run, **Review deployments**). Once approved it signs them, attaches them to that release and updates `desktop-latest`. Apps pick it up within 6 hours (or at once with Check for updates).

To try a build without releasing, use **Run workflow** on `Desktop release` in the Actions tab. It makes an unsigned test build, without the update key, offers it as a download on the run, and tries the signing step with a throwaway key.

### The update key (once per repository)

The app only installs updates signed with this key. Keep the master copy (both files and the passphrase) in your password manager. **If it is lost, installed apps can no longer be updated and must be reinstalled by hand.** Never commit the private key.

1. On your own computer, with [Node.js](https://nodejs.org) installed, make a long random passphrase in your password manager, then run `npx @tauri-apps/cli signer generate -w supportmain-updater.key` in an empty folder and enter it when asked. This writes `supportmain-updater.key` (private) and `supportmain-updater.key.pub` (public).
2. On GitHub: Settings, Environments, **New environment** named `desktop-release`. Tick **Required reviewers** and add yourself (leave **Prevent self-review** off, or you can't approve your own release). Under **Deployment branches and tags** choose **Selected branches and tags** and add the tag rule `desktop-v*`. Also under Settings, Rules, add a tag ruleset for `desktop-v*` so only you can create those tags.
3. In that environment add the secret `UPDATER_KEY` (the whole contents of `supportmain-updater.key`) and the secret `UPDATER_KEY_PASSWORD` (the passphrase). Then under Settings, Secrets and variables, Actions, **Variables**, add the repository variable `UPDATER_PUBKEY` (the contents of `supportmain-updater.key.pub`).
4. Put both files and the passphrase in your password manager, then delete the two files.

Updates also refuse an installer whose signature doesn't name the version the update list announces (`requireSignedVersion`), so an old signed installer can't be passed off as a new one. `scripts/build.sh linux|windows` needs only `SUPPORTMAIN_UPDATER_PUBKEY` (without it the build can't update itself); `scripts/sign.sh` signs the finished installers and checks them against that public key, in a job that runs no third-party build code.

## Build (on any Ubuntu machine)

One-time setup (install Rust with [rustup](https://rustup.rs) first; the Windows build needs `clang` for `clang-cl`, and several GB of free disk):

```sh
sudo apt-get install -y build-essential pkg-config curl clang libdbus-1-dev libxss-dev libx11-dev libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev patchelf nsis lld llvm
rustup target add x86_64-pc-windows-msvc
cargo install --locked cargo-xwin
cd desktop && npm ci
```

Then:

```sh
scripts/build.sh linux     # src-tauri/target/release/bundle/appimage/SupportMain_<version>_amd64.AppImage
scripts/build.sh windows   # src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/SupportMain_<version>_x64-setup.exe
```

`npm test` checks the script that writes `latest.json`.

The Windows build is a cross-build from Linux (`cargo-xwin` downloads Microsoft's C runtime on first use, so the machine needs normal internet access). Only the NSIS `.exe` can be built this way. Checks: `cargo test`, `cargo clippy -- -D warnings` and `cargo fmt --check` in `src-tauri`.

## Unsigned builds

Until the builds are signed, Windows SmartScreen shows "Windows protected your PC" after a browser download: choose More info, then Run anyway. Windows 11 with Smart App Control switched on blocks unsigned apps outright.

## Trying it

Start the app, type your server address (for example `desk.example.test`) and the pairing code. Your own certificate authority must be trusted by the computer, as for the browser. Idle detection (Away after 5 minutes without keyboard or mouse use) is exact on Windows. On Linux it asks GNOME's own idle monitor first (exact on X11 and Wayland), then XScreenSaver on an X11 session, then the screensaver services as before. It has been checked only on a virtual X screen, not on a real GNOME or KDE desktop, so the first real Linux test matters.
