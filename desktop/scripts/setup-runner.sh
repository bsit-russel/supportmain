#!/usr/bin/env bash
# Puts what a desktop build needs (see "Build" in the README) on a fresh GitHub-hosted Ubuntu
# runner. Used by the "Desktop release" workflow only.
set -euo pipefail

sudo apt-get update
sudo apt-get install -y build-essential pkg-config curl clang libdbus-1-dev libxss-dev libx11-dev \
  libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev \
  patchelf nsis lld llvm
rustup target add x86_64-pc-windows-msvc
cargo install --locked cargo-xwin --version 0.25.0
