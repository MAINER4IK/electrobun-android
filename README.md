<p align="center">
  <a href="https://github.com/MAINER4IK/electrobun-android"><img src="https://github.com/blackboardsh/electrobun/assets/75102186/8799b522-0507-45e9-86e3-c3cfded1aa7c" alt="Logo" height=170></a>
</p>

<h1 align="center">Electrobun — Android fork</h1>

Build fast, compact desktop apps with TypeScript, Zig, Rust, Go, or Odin — and
now **Android APKs/AABs from the same project**, without a second frontend
pipeline.

This repository tracks [blackboardsh/electrobun](https://github.com/blackboardsh/electrobun)
and adds an Android target: the existing `electrobun.config.ts`, `build.views`
and `build.copy` entries are packaged into a generated Kotlin host that loads the
frontend in the system WebView and runs the app's main process on Bun for
`arm64-v8a`.

[**Get started**](#get-started) ·
[**Android build**](#android) ·
[**Hosted docs**](https://mainer4ik.github.io/electrobun-android/electrobun/) ·
[**Installers**](https://mainer4ik.github.io/electrobun-android/installers/) ·
[**Upstream**](https://github.com/blackboardsh/electrobun)

## Get started

This fork is built from source; the published `electrobun` npm package does not
contain the Android target.

**1. Install Hutch** (the native build/workspace CLI) on macOS or Linux:

```sh
curl -fsSL https://mainer4ik.github.io/electrobun-android/install.sh | sh
```

Or on Windows PowerShell:

```powershell
& ([scriptblock]::Create((irm https://mainer4ik.github.io/electrobun-android/install.ps1)))
```

This fork's installers are mirrored on GitHub Pages (see `site/`); they fetch the
signed Hutch release artifacts from `hutch.blackboard.sh`.

Restart your terminal if `hutch` is not found.

**2. Clone and build this fork:**

```sh
git clone https://github.com/MAINER4IK/electrobun-android.git
cd electrobun-android/package
npm ci
hutch dev:clean   # first time only
hutch dev         # builds package/dist and runs Kitchen against the local devkit
```

**3. Run a template against the local build:**

```sh
hutch dev:template hello-world
```

The desktop workflow is unchanged. To build apps, point a project at this
checkout with Hutch (see [Project ownership](https://github.com/MAINER4IK/electrobun-android/blob/main/docs/src/content/docs/electrobun/guides/project-ownership.mdx)).

## Android

Android builds reuse the project's existing config. A project without
`build.android` still builds exactly as before for desktop, so the target is
opt-in.

```bash
# from the repository root; <project> is any Electrobun app directory
bun package/src/mobile/cli.ts android build --apk  --root=<project>
bun package/src/mobile/cli.ts android build --aab  --root=<project> --backend=gradle --mode=release
bun package/src/mobile/cli.ts android run        --root=<project> --device=<adb-serial>
bun package/src/mobile/cli.ts android dev        --root=<project>   # install + hot reload + logcat
bun package/src/mobile/cli.ts android doctor                        # SDK / Kotlin / NDK / adb status
```

- Artifacts: `<project>/artifacts/android/*.apk|*.aab` (debug-signed by default;
  release signing is configured through `ELECTROBUN_ANDROID_*` variables).
- Generated Gradle project and web payload: `<project>/build/mobile`.
- Defaults: `packageId` from `app.identifier`, `minSdk 24`, `targetSdk 36`,
  `arm64-v8a`, backend `auto` (bundled toolchain, Gradle when available).
- The Bun main process runs from `lib/arm64-v8a/libbun.so`; views load in the
  system WebView and talk to Bun through the injected bridge
  (`window.electrobun.mobile`). Desktop `Electroview`/RPC code keeps working on
  Android through the same API.

Android requirements:

- Android SDK + NDK (verified with NDK `28.2.13676358`), JDK 17, Kotlin
  (Android Studio's `kotlinc` is detected automatically);
- Zig 0.17.0 for `libElectrobunCore.so` — `ELECTROBUN_ZIG`,
  `package/vendors/zig`, or `%USERPROFILE%\.electrobun-tools\zig-0.17.0\zig.exe`;
- Bun's Android runtime
  [`bun-linux-aarch64-android`](https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-aarch64-android.zip)
  at `<project>/build/mobile/runtime/arm64-v8a/bun` or `ELECTROBUN_BUN_ANDROID`.

Verified locally on a Realme RMX3472 (Android 16, arm64): install/launch, WebView
UI, timer/RPC round-trip, session persistence and logcat. The `android` job in
`.github/workflows/release.yml` mirrors the same commands next to the desktop
build matrix, so the debug APK and release AAB are built for the same release ref
and published with the other release assets. Its hosted jobs have not run on
GitHub yet.

## What this fork adds

- `package/src/mobile` — Android CLI, project generator, build backends, signing,
  diagnostics, dev server with `adb reverse` and hot reload, 18 test files.
- Kotlin host — system WebView, JavaScript bridge, SAF document access, native
  plugins, lifecycle, deep links.
- SDK adaptation — `IS_ANDROID` paths, host bridge transport, notifications,
  file dialogs, `Android` plugin API, `app.getLaunchUrls()`, new load events.
- Native core — NDK libc configuration, bionic `sigaction` guard, SELinux-safe
  atomic spool writes; Android-specific updater guards.
- Docs and CI — the Mobile (Android) guide and the `Android` workflow.
- Desktop behavior is unchanged: Android code paths are selected only for
  `process.platform === "android"` (or `ELECTROBUN_HOST_BRIDGE=1`).

## Documentation

The docs are built from this repository and published to GitHub Pages:
[**mainer4ik.github.io/electrobun-android/electrobun/**](https://mainer4ik.github.io/electrobun-android/electrobun/).

Sources live under
[`docs/src/content/docs/electrobun`](https://github.com/MAINER4IK/electrobun-android/tree/main/docs/src/content/docs/electrobun):

- [Quick start](https://mainer4ik.github.io/electrobun-android/electrobun/guides/quick-start/)
- [Mobile (Android)](https://mainer4ik.github.io/electrobun-android/electrobun/guides/mobile/)
- [Hutch](https://mainer4ik.github.io/electrobun-android/electrobun/guides/hutch/)
- [Cross-platform development](https://mainer4ik.github.io/electrobun-android/electrobun/guides/cross-platform-development/)
- [API reference](https://mainer4ik.github.io/electrobun-android/electrobun/apis/)

## Tests

```bash
# from /package
hutch test:mobile    # Android pipeline unit tests
hutch test:unit      # full unit suite (includes src/mobile)
```

## Platform support

| Target | Status |
|---|---|
| macOS 14+ (Apple Silicon and Intel x64) | Official (upstream) |
| Windows 11+ x64 | Official (upstream) |
| Windows 11+ ARM64 | Beta (upstream) |
| Ubuntu 24.04+ | Official (upstream) |
| Other Linux distros (gtk3, webkit2gtk-4.1) | Community (upstream) |
| Android 7+ (API 24) arm64-v8a (`build.android`) | Fork addition, verified on Android 16 |

## Development setup

This section is for building the fork from source. All commands run from
`package/`.

```bash
cd electrobun-android/package

# Build the local devkit and launch Kitchen against it
hutch dev

# Run one repository template against the same local dist
hutch dev:template hello-world

# Fresh start
hutch dev:clean
```

The first Hutch install is global. With sibling `jsc`, `cottontail`, `dash-cloud`
and `electrobun` checkouts, `hutch dev --local` also builds and selects the local
JSC, Cottontail and Hutch layers.

Additional commands, run from `package/`:

- `hutch build:dev` — build Electrobun in development mode
- `hutch build:release` — build in release mode
- `hutch test:mobile` — Android pipeline tests
- `hutch check:release` — release validation

**Debugging on macOS:** `lldb <path-to-bundle>/Contents/MacOS/launcher`, then
`run`.

## Staying in sync with upstream

This fork is currently based on Electrobun [`2.0.9-beta.36`](https://github.com/blackboardsh/electrobun/commit/d09ac67e837d17d9536db1762b9ab3cea62814fe).
This update adds the desktop [Spark SDK and templates](templates/spark-hello-world),
per-window Thunder scenes, and fixes for native WebView layout, focus, and
notification callbacks. Spark's desktop features do not change the Android
target's Bun and system WebView runtime.

```bash
git remote add upstream https://github.com/blackboardsh/electrobun.git
git fetch upstream
git merge upstream/main
```

Issues and discussions about the Android target belong in
[this repository](https://github.com/MAINER4IK/electrobun-android/issues); the
desktop framework itself is maintained upstream by
[Blackboard](https://blackboard.sh).

## License

MIT — see [LICENSE](https://github.com/MAINER4IK/electrobun-android/blob/main/LICENSE).
Electrobun is created and maintained by Blackboard Technologies Inc.; this fork
keeps the upstream code and adds the Android target.
