# Penijoy Collector

Penijoy Collector is a portable Windows x64 app that connects your local video library to [Penijoy](https://penijoy.com). It matches titles, tracks changes in folders you select, and lets you play videos and manage markers and scenes.

**Before adding a folder**, review [what gets shared](#what-gets-shared). Library matches can reveal which titles you own. Marker sync can upload still images from your videos.

## Getting started

1. Download the portable executable from the [Collector page](https://penijoy.com/index.php?link=dpage/dnCollector) or [build it yourself](#build-from-source).
2. Open the executable and sign in with your Penijoy account.
3. Add a folder containing videos you want Collector to manage. Start with a small folder so you can review the matches before adding the rest of your library.

### Why Windows may show a warning

Because Penijoy is an adult content site, obtaining a code signing certificate has been difficult for us. Our Windows build is unsigned. Microsoft Defender SmartScreen may display **Windows protected your PC** and list the publisher as **Unknown publisher**.

Windows cannot verify the publisher of an unsigned file. If you are unsure, close the prompt. You can inspect the [source code](https://github.com/penijoy/penijoyCollector), ask an AI tool to help trace file access and network requests, or build your own copy. Reviewing the source alone cannot establish that a downloaded executable was built from that source.

## What gets shared

Collector keeps a local SQLite library with file paths and metadata. The following features also exchange data with Penijoy.

| Feature | What happens |
| --- | --- |
| Sign-in | Collector uses the Penijoy login page to authenticate your account. |
| Library sync | Collector sends title identifiers to update which titles are in your library. Changes in watched folders can trigger another sync. |
| Marker sync | Collector can import bookmarks from .pbf files and automatically capture missing marker images from your videos. It sends the title ID, file size, marker time, duration when available, and a JPEG image when available. |
| Scene submission | Private scenes send the title ID, time range, file metadata and still images from the start and end of the scene. The public submission code also sends a video clip if that feature is enabled. |
| Playback on another device | While signed in, Collector periodically registers local network addresses, the streaming port and a connection key with Penijoy so a compatible device can connect to your PC. |

### Local network access

Collector starts a browser connection on 127.0.0.1:41321. It also starts an HTTPS listener on port 41322 across network interfaces for playback on devices such as a Quest headset. The LAN service uses a self-signed certificate. Remote media requests require a connection key. Keep that key private.

### File deletion

Deleting a media file through Collector removes it from disk without using the Windows Recycle Bin. If Windows keeps the file locked after retries, Collector can use PowerShell to stop Windows thumbnail host processes and retry deletion. This may interrupt thumbnail generation in File Explorer.

## Build from source

Use Windows x64 with Git, Node.js 22 LTS, npm and a trusted portable Windows x64 build of [mpv](https://mpv.io/installation/). Native dependencies may require Python and Visual Studio Build Tools with the Desktop development with C++ workload.

1. Clone the repository in PowerShell.

   ```powershell
   git clone https://github.com/penijoy/penijoyCollector.git
   cd penijoyCollector
   ```

2. Review [package.json](package.json), the lockfile and the [build scripts](scripts/). Installing dependencies runs scripts, including an Electron native module rebuild.
3. Extract the portable mpv distribution into `vendor/mpv/` so that `vendor/mpv/mpv.exe` exists. Keep its supporting files alongside it. The repository does not include mpv.
4. Install dependencies and build the portable executable.

   ```powershell
   npm ci
   npm run build
   ```

Look for `../release/<version>/PenijoyCollector-<version>.exe` in the release directory beside the repository. The build copies the version from [src/config.ts](src/config.ts) into package.json.

**Development mode:** `npm run dev` targets a private development server over HTTP. Check the development URL in [src/config.ts](src/config.ts) before using it. Use the packaged build to connect to the production site.

## Where to review the code

| Question | Source |
| --- | --- |
| How are folders scanned and monitored? | [Scanner](electron/services/scanner.ts) and [watcher](electron/services/watcher.ts) |
| How does sign-in work? | [Authentication](electron/services/auth.ts) |
| When are images captured and uploaded? | [Marker sync](electron/services/markerSync.ts) and [API requests](electron/services/api.ts) |
| How do devices connect? | [Local and LAN servers](electron/services/localServer.ts) |
| What happens when I delete a file? | [File deletion](electron/services/unlinkFile.ts) |
| What runs when Collector starts? | [Main process](electron/main.ts) and [preload bridge](electron/preload.ts) |
