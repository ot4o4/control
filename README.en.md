<p align="center">
  <img src="favicon.png" width="96" alt="Control logo">
</p>

<h1 align="center">Control</h1>

<p align="center">
  <b>Drive your AI agents and your PC from your phone.</b><br>
  Touchpad, keyboard, live screen, remote and AI agents. No account, no cloud server.
</p>

<p align="center">
  <a href="https://github.com/ot4o4/control/releases/latest"><img alt="Version" src="https://img.shields.io/github/v/release/ot4o4/control?label=version&color=1f6feb"></a>
  <img alt="PC" src="https://img.shields.io/badge/PC-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-0b1220">
  <img alt="Phone" src="https://img.shields.io/badge/phone-Android%20%C2%B7%20iPhone%20%C2%B7%20iPad-8b5cf6">
  <img alt="Price" src="https://img.shields.io/badge/price-free-2ea043">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-proprietary-lightgrey"></a>
  <a href="https://github.com/ot4o4/control/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/ot4o4/control?style=social"></a>
</p>

<p align="center">
  <a href="https://control.ot404.com/"><b>Download</b></a> ·
  <a href="#install">Install</a> ·
  <a href="#features">Features</a> ·
  <a href="README.md">Français</a>
</p>

<p align="center">⭐ <b>Find Control useful? A star helps the project a lot.</b></p>

<p align="center">
  <img src="media/affiches/agents-et-pc.jpg" alt="Your AI agents and your PC, remotely" width="720">
</p>

## Why Control

Control turns your phone into a full remote for your computer. From the couch, from bed or from another country you can:

- **hand a task to an AI agent** (Claude Code, Codex, Hermes) running on your PC and watch every command live;
- **see your PC screen live** and drive it with your fingers;
- **type, click, launch and pause** without getting up.

Everything stays between your devices: no account, no subscription, no server to rent.

## Features

- **Remote AI agents**: type or dictate a request; Claude Code, Codex, Hermes or any CLI agent works on the PC while you follow each command. See running sessions and usage limits.
- **Live screen**: up to 60 fps, tap to click, pinch to zoom, Smooth or Sharp mode, switch to the PC webcam.
- **Touchpad and keyboard**: precise trackpad with scroll strip, full keyboard with accents, Arabic and emoji, shortcuts, game mode and a virtual Xbox controller (Windows, Linux).
- **Remote and shortcuts**: media controls, one-tap favorites, shared clipboard with history, file transfer both ways, multiple PCs.
- **TVs and speakers**: Samsung, LG, Roku, Fire TV, Android TV and Sonos (Linux server).

## Compatibility

| Side | Systems | Notes |
|---|---|---|
| Computer | Windows 10 and 11 | Python 3.10+ |
| Computer | macOS 12+ | Python 3.10+ |
| Computer | Linux: Omarchy, Arch and derivatives, Hyprland | Most complete version |
| Phone | Android 7+ | Native app (APK, 0.8 MB) |
| Phone | iPhone and iPad | From Safari, nothing to install |

**Connections**: Wi‑Fi, USB cable, Bluetooth, and 4G/5G through Tailscale.

## Install

1. **Server on the computer** (from the [download page](https://control.ot404.com/)):
   - Windows: install Python 3.10+ (tick "Add python.exe to PATH"), unzip, double-click `Lancer Control (Windows).bat`.
   - macOS: install Python 3.10+, unzip, right-click `Lancer Control (macOS).command` › Open, then allow Accessibility and Screen Recording.
   - Linux: unzip and run `./install.sh`. Show the QR again with `phone-remote qr`.
2. **App on the phone**: install `Control.apk` on Android, or on iPhone open `your-pc.local:8765` in Safari and add it to the Home Screen.
3. **Pair**: same Wi‑Fi, then scan the QR or enter the 6-digit code.

Away from home, install [Tailscale](https://tailscale.com/) on both devices with the same account.

## Security and privacy

- Direct connection: the phone talks straight to the computer. Nothing goes through an outside server.
- One random access key per computer. No account, no email.

> [!WARNING]
> The QR code and pairing link contain the computer's access key. Only show them to your own devices.

## Source code and contributing

The server code lives in [`src/`](src): [`serveur-windows-macos`](src/serveur-windows-macos) (Python server and phone web UI) and [`serveur-linux`](src/serveur-linux) (full Linux server with AI agents, screen, devices, Bluetooth). Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

**Proprietary** software: © 2026 Pape Ounthe Thiam (OTlabs), all rights reserved — see [LICENSE](LICENSE). The code may not be copied, cloned, modified or redistributed without written permission. Versions released up to and including 10.177 remain under the [GNU AGPL v3](LICENSE-AGPL-3.0.txt). Permissions: [COMMERCIAL.md](COMMERCIAL.md).

---

<p align="center">
  <b>Control</b> by <a href="https://ot404.com">OTlabs</a> · Made in Dakar 🇸🇳
</p>
