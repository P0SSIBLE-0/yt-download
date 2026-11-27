# YouTube Downloader - Chrome extension

A Chrome extension that adds a download button directly to the YouTube player controls and YouTube Shorts. Click it to pick a resolution, audio track, clip range, or video asset (thumbnail / subtitles), then download with one click.

The extension is the UI. Chrome launches a local Node.js + [yt-dlp](https://github.com/yt-dlp/yt-dlp) helper automatically over **Chrome Native Messaging** whenever needed — no manual server window, port configuration, or background daemon required.

![Download panel open in the YouTube player](docs/preview.jpg)

## Features

- **Zero-server Native Messaging** — Chrome starts `host\run-host.bat` on demand and closes it automatically when idle or when YouTube tabs are closed.
- **Watch & Shorts support** — appears in the YouTube player control bar next to Settings on `/watch` pages and in the action bar on `/shorts/` pages.
- **Video, Audio & Assets tabs** — download merged video + audio by resolution (up to 4K/8K), standalone audio tracks, max-resolution JPG thumbnails, or `.srt` subtitles (manual and auto-generated).
- **Best vs H.264 (Edit) mode** — choose **Best** for native VP9/AV1/H.264 streams, or **H.264 (Edit)** for editor-ready MP4s (automatically transcodes VP9/AV1 or >1080p using `h264_nvenc` GPU acceleration with automatic `libx264` CPU fallback).
- **Clip / Trim with timeline handles** — enable **Clip / Trim** to set Start/End timestamps, snap to the current playback time, or drag the white trim handles directly on the YouTube progress bar, with **Exact cuts (re-encode)** and proportional clip size estimates.
- **Real-time streaming progress** — speed (`kbps` / `Mbps` / `Gbps`), ETA, and percentage stream directly from `yt-dlp` and `ffmpeg` into the panel.
- **Cancel anytime** — stop a running job from the panel; the helper terminates the `yt-dlp`/`ffmpeg` process tree and cleans up temp files.
- **Chrome Downloads & Open folder** — finished files are handed off to Chrome Downloads and can be revealed directly in Windows Explorer with **Open folder**.
- **Built-in popup tools** — check native host health, copy the install command, toggle YouTube cookies, and check/update `yt-dlp` directly from the extension popup.
- **SPA-aware** — keeps working as you navigate between videos and Shorts without a page reload.

## Requirements (Windows)

| Tool | Why | Install (PowerShell) |
| --- | --- | --- |
| Node.js 18+ | runs the Native Messaging host | `winget install OpenJS.NodeJS.LTS` |
| yt-dlp | extracts and downloads streams | `winget install yt-dlp.yt-dlp` |
| ffmpeg | merges HD video + audio, clips, and transcodes | `winget install Gyan.FFmpeg` |

## Install (2 Steps)

### 1. Load the unpacked extension

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this `yt-download` folder.
3. Copy the 32-character **Extension ID** shown on the extension card (or click the extension toolbar icon to copy the ready-to-run command).

### 2. Register the Native Messaging host

Open PowerShell in this repository folder and run:

```powershell
powershell -ExecutionPolicy Bypass -File .\host\install-host.ps1 <EXTENSION_ID>
```

(You can also omit `<EXTENSION_ID>` and the script will prompt for it.)

This writes `host\com.ytdownload.host.json` with absolute paths and registers it per-user under `HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.ytdownload.host` (no administrator privileges required). It also checks that `node`, `yt-dlp`, and `ffmpeg` are available on `PATH`.

To uninstall the Native Messaging registration later:

```powershell
powershell -ExecutionPolicy Bypass -File .\host\uninstall-host.ps1
```

## Use it

1. Open or reload any YouTube video (`/watch`) or Short (`/shorts/`).
2. Click the download icon in the player controls (next to Settings) or in the Shorts action bar.
3. Switch between **Video**, **Audio**, and **Assets** tabs, optionally toggle **H.264 (Edit)** or **Clip / Trim**, and click a format to download.
4. Track real-time progress in the footer bar, click **Cancel** to abort, or click **Open folder** once saved.

## Smoke Test

Verify the Native Messaging framing, `yt-dlp`/`ffmpeg` detection, URL validation, clip/transcode progress parsing, and clean exit directly from PowerShell:

```powershell
node .\host\test-host.js
```

## How it works

```
YouTube page
  └─ src/content/    (modular UI: state, animations, formats, trimmer, panel, youtube, index)
       │ chrome.runtime.connect ("ytdl-content")
       ▼
  src/background.js  (MV3 service worker, bridges content ports ↔ native host)
       │ chrome.runtime.connectNative("com.ytdownload.host")
       ▼
  host/run-host.bat → host/native-host.js  (4-byte UInt32LE length-prefixed JSON stdio)
       └─ host/downloader.js  (facade over host/lib/: process-manager, ytdlp, transcoder, fs-utils)
            ├─ formats       → yt-dlp -J (stripped to UI fields, < 1 MB)
            ├─ download      → yt-dlp -f … (streams progress, merges/transcodes with ffmpeg, hands off to Chrome)
            ├─ downloadAsset → yt-dlp --skip-download (JPG thumbnail or .srt subtitles)
            ├─ cancel        → terminates yt-dlp/ffmpeg process tree & cleans temp dir
            └─ openFolder    → reveals file in Windows Explorer
```

The extension never implements YouTube's signature handling itself. `yt-dlp` is the maintained component, so when YouTube changes something you can update `yt-dlp` from the extension popup or by running `yt-dlp -U`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| "Native host not registered" | Run `.\host\install-host.ps1 <EXTENSION_ID>` and verify the ID matches `chrome://extensions`. |
| "Extension ID is not allowed" | Re-run `.\host\install-host.ps1 <EXTENSION_ID>` after reloading from a new folder path. |
| Button missing | Reload the YouTube tab. The button appears on `/watch` and `/shorts/` pages. |
| `yt-dlp` error on a specific video | Click **Update yt-dlp** in the extension popup (or run `yt-dlp -U`), then retry. Age-restricted or members-only videos can still fail. |
| Merge / Clip / H.264 transcode disabled | Install `ffmpeg`, ensure it is on `PATH`, and restart Chrome. |
| Host debugging | Inspect `host\native-host.log` for timestamped host diagnostics. |

## Privacy and security

- Communication happens strictly over Chrome's local `stdio` Native Messaging pipe — no external servers or persistent local TCP ports are opened.
- `host/lib/fs-utils.js` accepts only `youtube.com` / `youtu.be` HTTPS URLs.
- Only the registered `chrome-extension://<EXTENSION_ID>/` origin can launch the host.
- No analytics, accounts, or telemetry.

## Legal

Downloading content may violate YouTube's Terms of Service and copyright law. Use this only for content you own or have explicit permission to download. The authors are not responsible for misuse.

## Project layout

```
yt-download/
├─ manifest.json                MV3 manifest (nativeMessaging permission)
├─ icons/                       extension icons
├─ docs/
│  └─ screenshot.jpg            README preview screenshot
├─ vendor/
│  └─ motion-mini.js            lightweight animation helper
├─ src/
│  ├─ content/                  modular content scripts (zero-build IIFE namespace)
│  │  ├─ state.js               shared state store & chrome.storage.local persistence
│  │  ├─ animations.js          Motion wrappers, reduced-motion guard & cancellation
│  │  ├─ formats.js             format deduplication, codec filtering & clip size scaling
│  │  ├─ trimmer.js             clip/trim validation & YouTube scrubber handles
│  │  ├─ panel.js               panel DOM, tabs, GPU progress footer & completion state
│  │  ├─ youtube.js             watch/shorts button injection & SPA navigation lifecycle
│  │  └─ index.js               entry point & background port bridge
│  ├─ styles.css                panel + button styling (YouTube dark theme)
│  ├─ background.js             MV3 service worker bridging content ports ↔ native host
│  ├─ popup.html/js             native host status, yt-dlp updater, cookies toggle, install command
│  └─ setup.html                built-in setup guide
└─ host/
   ├─ lib/
   │  ├─ process-manager.js     active child process tracking & process-tree termination
   │  ├─ ytdlp.js               metadata extraction, download/asset args & updater
   │  ├─ transcoder.js          FFmpeg NVENC/CPU H.264 transcoding & progress parsing
   │  └─ fs-utils.js            path sanitization, Downloads dir & Explorer reveal
   ├─ downloader.js             thin orchestrator/facade over host/lib/
   ├─ native-host.js            Chrome Native Messaging stdio host (UInt32LE framing)
   ├─ run-host.bat              Windows launcher (@echo off)
   ├─ com.ytdownload.host.json  Native Messaging host manifest template
   ├─ install-host.ps1          idempotent per-user HKCU registry installer
   ├─ uninstall-host.ps1        registry uninstaller
   └─ test-host.js              Native Messaging stdio smoke test
```
