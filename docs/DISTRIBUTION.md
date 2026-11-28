# DISTRIBUTION

## 1. What each platform produces

Tauri builds the desktop app against the OS webview and linker, so each platform has its own installer set. The bundle targets the release workflow builds are fixed per platform; a plain `npm run tauri build` still builds every bundle `src-tauri/tauri.conf.json` allows for the host.

| Platform | Runner | Bundles | Files |
|---|---|---|---|
| Windows 10/11 x64 | `windows-latest` | `nsis,msi` | NSIS `*-setup.exe`, WiX `.msi` |
| macOS 13+ (arm64 + x86_64) | `macos-latest` | `app,dmg` | Universal `.app` inside a `.dmg` |
| Linux x86_64 | `ubuntu-22.04` | `deb,appimage` | Debian package, AppImage |

Artifact names follow `productName` and the version from `src-tauri/tauri.conf.json` (`0.1.0` today); the workflow uploads whatever the Tauri CLI names. Bundle directories are:

| Platform | Directory |
|---|---|
| Windows | `src-tauri/target/release/bundle/nsis/`, `.../msi/` |
| macOS | `src-tauri/target/universal-apple-darwin/release/bundle/macos/`, `.../dmg/` |
| Linux | `src-tauri/target/release/bundle/deb/`, `.../appimage/` |

The macOS path includes the target triple because the workflow passes `--target universal-apple-darwin`. A native single-architecture macOS build without `--target` lands under `src-tauri/target/release/bundle/macos/` instead. `npm run installer:macos` builds the host architecture; the universal bundle is the workflow's explicit command (section 3).

The macOS bundle declares a minimum of macOS 13.0 and enables the hardened runtime, which is the prerequisite for signing and notarization later. Neither setting changes an unsigned build. macOS 13 is the floor because pdf.js 6's legacy build supports Safari 18+ (Ventura ships it), and the PDF renderer/extractor is not optional in the reader. On Windows the PDF stack similarly needs Chromium 125+; evergreen WebView2 on Windows 10/11 is past that. Linux bundles use WebKitGTK 4.1, which is untested against the pdf.js 6 legacy build (section 4); treat PDF support there as unverified until exercised.

## 2. Why installers are built on their own OS

There is no supported cross-compilation path for these bundles. The Rust shell links against the host's webview and system libraries, and the bundlers are host tools:

- **Windows** needs the MSVC linker and the WebView2 loader; the Tauri CLI downloads WiX and NSIS on demand.
- **macOS** needs Xcode Command Line Tools, `codesign`, and `notarytool`. The universal binary is two Rust targets (`aarch64-apple-darwin`, `x86_64-apple-darwin`) merged by the Tauri CLI, which only runs on macOS.
- **Linux** needs the WebKitGTK 4.1 development headers plus the packaging tools for `.deb` and AppImage. Building on Ubuntu 22.04 pins the glibc baseline to 2.35; older distributions are not covered by these artifacts.

`.github/workflows/release.yml` therefore runs one job per platform on a tag push to `v*`. Each job builds its own bundles and uploads them to one draft GitHub release, which is published by hand after a smoke test: install the artifact, launch it, and confirm the library opens on that OS. `workflow_dispatch` builds the same bundles and keeps them as workflow artifacts on the run, without creating or touching a release. No job cross-compiles for another OS.

## 3. Building locally

Install Node 22 and a stable Rust toolchain first. Then, from the repository root:

```sh
npm ci
npm run installer:windows   # tauri build --bundles nsis,msi
npm run installer:macos     # tauri build --bundles app,dmg (host architecture)
npm run installer:linux     # tauri build --bundles deb,appimage
```

Run only the one that matches the host. `npm run tauri build` remains the general command and builds the host's default bundle set.

For the universal macOS bundle the workflow produces, add both targets first and pass the target explicitly:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run tauri build -- --target universal-apple-darwin --bundles app,dmg
```

`npm run` needs the `--` before the Tauri CLI flags.

| OS | Prerequisites |
|---|---|
| Windows | Visual Studio Build Tools with "Desktop development with C++" (MSVC linker and Windows SDK); WebView2 runtime (present on Windows 11 and current Windows 10); Rust stable with the `x86_64-pc-windows-msvc` target |
| macOS | `xcode-select --install`; `rustup target add aarch64-apple-darwin x86_64-apple-darwin` for the universal build |
| Linux | `sudo apt-get install libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf libdbus-1-dev cmake build-essential curl wget file` |

The less obvious Linux packages:

- `libdbus-1-dev` is required by `keyring`'s `sync-secret-service` backend, which talks to the desktop keyring over D-Bus.
- `cmake` and `build-essential` are required because `rustls`, pulled in by `reqwest`, compiles `aws-lc-sys`, and that build uses CMake and a C compiler.
- `libxdo-dev` and `libssl-dev` are part of the standard Tauri set, kept alongside `patchelf`; this app's rustls build does not use OpenSSL.

## 4. Signing and notarization

Release artifacts are **unsigned** today. The workflow passes the macOS signing environment variables from repository secrets, and passes nothing for Windows; with no secrets set, the macOS values are empty and the Tauri CLI produces an unsigned app. Signing never gates the build.

| Platform | Credentials the workflow reads | Result when present |
|---|---|---|
| macOS | `APPLE_CERTIFICATE` (base64 Developer ID Application `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD` (app-specific password), `APPLE_TEAM_ID` | App signed, notarized, and stapled; Gatekeeper opens it normally |
| Windows | none wired yet | Unsigned; SmartScreen warns until the installer earns reputation |

Windows code signing is tracked separately in `TASKS.md` M6-04, together with the updater. Until then, do not add Windows signing secrets to this workflow without that task.

**Gatekeeper on an unsigned DMG.** macOS marks the downloaded app with the quarantine attribute. The user can open it once with right-click > Open, which records the exception for that app, or remove the attribute:

```sh
xattr -dr com.apple.quarantine /Applications/researchSpace.app
```

Recent macOS releases also offer "Open Anyway" under System Settings > Privacy & Security after a blocked launch. Move the app to `/Applications` before either workaround.

**SmartScreen on Windows.** An unsigned MSI or NSIS installer downloaded from the browser shows "Windows protected your PC"; "More info" > "Run anyway" proceeds. Signing removes the warning only after reputation accumulates or an EV certificate is used, which is part of M6-04.

## 5. Installing the artifacts

| Platform | Install | Notes |
|---|---|---|
| Windows | Run the `.msi` or the `*-setup.exe` | Same app from two installers: MSI for managed deployment, NSIS for an interactive install |
| macOS | Open the `.dmg` and drag the app to `/Applications` | An unsigned app needs the Gatekeeper workaround in section 4 before its first launch |
| Linux | `sudo apt install ./<name>_<version>_amd64.deb` | Installs the desktop entry and icons; apt verifies the package metadata |
| Linux | `chmod +x <name>_<version>_amd64.AppImage` and run it | No install step; distributions without FUSE 2 may need `libfuse2` for the AppImage runtime |

Names follow `productName`, the version, and the architecture, so read the file name from the build output rather than assuming it. Replacing an installed Debian package with a newer `.deb` upgrades it; the AppImage is versioned by file name only.

## 6. Platform feature parity

All application code compiles for the three platforms from one configuration, but only Windows has been exercised. The differences below are real branches in the code, not packaging variants.

| Feature | Windows | macOS | Linux |
|---|---|---|---|
| Reader, PDF extraction, briefs, notes, board, search, export | Works (tested target) | Builds; untested | Builds; untested |
| Hosted LLM providers with an API key | Credential Manager | Keychain | Secret Service (daemon required) |
| Bundled local Ollama runtime | Works (about 1.6 GB download) | Works (about 180 MB download) | Works (about 1.5 GB download) |
| External Ollama on `127.0.0.1:11434` | Used when already running | Used when already running | Used when already running |

**API keys.** `keyring` is compiled with one backend per target: `windows-native` (Credential Manager), `apple-native` (macOS Keychain), and `sync-secret-service` + `crypto-rust` (freedesktop Secret Service). Keys never enter SQLite, settings, logs, or the renderer. On Linux the Secret Service needs a running daemon (GNOME Keyring or KWallet) and a session D-Bus; without one, saving or reading a key fails with `E_IO` and "The system keychain could not be accessed." Local model use needs no key.

**Local models.** Each platform downloads its own pinned Ollama v0.40.17 archive from the official GitHub release: `ollama-windows-amd64.zip` (1,618,522,644 bytes) or `ollama-windows-arm64.zip` (387,167,070 bytes) on Windows, the universal `ollama-darwin.tgz` (187,626,746 bytes) on macOS, and `ollama-linux-amd64.tar.zst` (1,545,470,208 bytes) or `ollama-linux-arm64.tar.zst` (1,601,174,092 bytes) on Linux. Every row pins an exact byte count and SHA-256 from the release's `sha256sum.txt`, and the download is rejected unless both match, before any entry is unpacked. The macOS archive is flat, with `ollama`, its `llama-*` helpers and `lib*.dylib` files beside the binary; the Windows archives carry `ollama.exe`, possibly nested one directory deep; the Linux archive keeps its `bin/` and `lib/ollama/` tree because `bin/ollama` locates its runner libraries at `<exe dir>/../lib/ollama`. Extraction rejects absolute paths, `..` and drive prefixes, skips symlinks and other non-regular entries, and on unix keeps the tar header's mode so `bin/ollama` stays executable; everything lands under `runtime/ollama/<version>/` in the app local data directory. The binaries are Ollama's own MIT-licensed release artifacts, fetched by the user's machine and not redistributed by this app, and a platform with no pinned archive reports that it has no bundled runtime and uses an external Ollama on the default port. The private loopback server, the model store, and the probe of an Ollama already running on `127.0.0.1:11434` are shared across platforms; macOS and Linux run the same code but remain unproven builds (section 7).

**Development tooling.** `scripts/dev-desktop.mjs` guards the strict port 5173 before `npm run tauri dev`; it has Windows-specific handling for `npm.cmd` and PATH casing, and otherwise uses `npm` from `PATH`. It is a developer convenience and takes no part in packaging.

## 7. Not yet tested

No macOS or Linux build has been run in this repository, including the workflow in `.github/workflows/release.yml`: it is new and has not executed on a runner. The macOS (179 MB) and Linux (1.47 GB) runtime archives were downloaded and unpacked by the app's own extraction code on the Windows host, so the archive formats and pinned hashes are exercised, but no macOS or Linux application build has been run yet. As a stronger check on the archive itself, the extracted Linux tree was started on a WSL Ubuntu host, where `bin/ollama serve` bound only `127.0.0.1` on a private port and answered `GET /api/tags` in about a second with the app's environment (`OLLAMA_MODELS`, `OLLAMA_NO_CLOUD=1`, `OLLAMA_CONTEXT_LENGTH=8192`); macOS execution and the macOS/Linux application builds remain unproven. The installs, the Keychain and Secret Service paths, and the universal binary are therefore assumptions from the configuration, not verified results. The acceptance checks for all three platforms are in `TASKS.md` M6-11.

The main risk surface is the webview itself. The app is tested in WebView2; macOS uses WKWebView and Linux uses WebKitGTK, which differ in PDF canvas rendering, text selection geometry, CSS support, and font metrics. pdf.js rendering and the anchor overlay are the areas most likely to need platform-specific fixes. Until a run exists, treat every macOS and Linux artifact as a preview build.

## 8. Release checklist

1. Bump the version in `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` in one commit.
2. Push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. Wait for the three `Release` jobs; each uploads its bundles to the same draft release.
4. Install each artifact on its own OS, launch it, and confirm a library opens and a PDF renders.
5. On macOS, confirm the app is universal with `lipo -archs <path to the app's main executable>` and check the version matches the tag.
6. On Linux, test both the `.deb` and the AppImage, and confirm that saving a key succeeds with the keyring daemon running.
7. Publish the draft release.

The workflow only builds and uploads; `npm run lint`, `npm run typecheck`, `npm test`, and the Rust tests belong to the pull request before a tag exists.

