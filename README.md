> **Moved to [`libimg/camera`](https://github.com/libimg/camera):** This repository is archived and kept read-only for reference. All active development, updates, and issues now live in `libimg/camera`:
>
> - **Repository:** <https://github.com/libimg/camera>
> - **Web installer & DNG converter:** <https://libimg.github.io/camera/x.5/>
> - **Locations:** [`fw/src/targets/fujifilm_xhalf/`](https://github.com/libimg/camera/tree/main/fw/src/targets/fujifilm_xhalf) · [`cli/x5/`](https://github.com/libimg/camera/tree/main/cli/x5) · [`wasm/x5/`](https://github.com/libimg/camera/tree/main/wasm/x5) · [`web/x.5/`](https://github.com/libimg/camera/tree/main/web/x.5) · [`docs/fujifilm_xhalf.md`](https://github.com/libimg/camera/blob/main/docs/fujifilm_xhalf.md)

# x.5

Native in-camera uncompressed Adobe DNG 1.4 + JPEG capture (`IMAGE SIZE → L / M / S / L+RAW`) for the **FUJIFILM X half (`X-HF1`)** — with non-destructive factory lens corrections, calibrated dual-illuminant color, active Film Simulation profile tags, zero camera disassembly, mandatory verified camera backup, and one-step return to factory firmware.

**Web App (no install required):** **<https://danielsuo.com/x.5>** *(served via <https://www.danielsuo.com/x.5/>)*

> **Notice:** `x.5` is an independent, unofficial open-source project and is not affiliated with, endorsed by, or sponsored by FUJIFILM Corporation or Adobe Inc. No proprietary firmware or copyrighted assets are distributed here — you supply your own official `FPUPDATE.DAT`, verified and patched 100% locally. Provided **"as is"** without warranty; modifying firmware is at your own risk and may void your manufacturer warranty. See [Disclaimers, Safety & Privacy](#disclaimers-safety--privacy).

## Supported Firmware

| Camera | Official Fujifilm Firmware | Matching `x.5` Release | Status |
|---|---|---|---|
| FUJIFILM X half (`X-HF1`) | `Ver. 2.00` (internal `2.00.06`) | `v2.0.0-x.5.1` | Supported |

Every `x.5` release is locked to an exact, SHA-256-verified official Fujifilm firmware file (`v<fuji_version>-x.5.<rev>`). Unrecognized or newer X half firmware versions fail closed before any camera action and offer a one-click support request.

## Three-Step Setup (Web App & Offline PWA)

Open **<https://danielsuo.com/x.5>** in **Google Chrome** or **Microsoft Edge** on macOS, Linux, ChromeOS, or Android (with a USB-C data cable).

1. **Prepare:** Drop your official X half `Ver. 2.00` `FPUPDATE.DAT` from [Fujifilm Support](https://www.fujifilm-x.com/global/support/download/firmware/cameras/x-hf1/) to confirm the `Ver. 2.00 → v2.0.0-x.5.1` match, then select an in-camera-formatted SD card (`>= 2 GB` free) to stage and read-back-verify `EnableTest.txt`, `X5_BACKUP/dump_mtd.sh`, and patched `FPUPDATE.DAT`.
2. **Back Up & Install:** Boot the camera into Service Mode (`STILL/MOVIE → MOVIE`, `FLASH → ON`, hold `PLAY` + `POWER ON`), connect USB-C, save your verified `x.5-backup-xhalf-*.zip` (per-camera calibration, firmware snapshot, flash partitions, and emergency recovery `firmware.brn`, with `LSCIQ.BIN` cached locally), confirm `>= 80%` battery and the pre-install risk acknowledgement, unlock over USB-C, then unplug USB-C while ON and run `MENU → SET UP → USER SETTING → FIRMWARE` (~90 s–2 min) and clean temporary files off the SD card.
3. **You're Ready:** Select `IMAGE SIZE → L+RAW` in the shooting menu (or switch back to `L`, `M`, or `S` anytime for JPEG-only; RAW stays automatically off in Film Camera Mode and 2-in-1). Confirm the live-view `RAW` badge beneath `[L]` and shoot normally — each photo writes your Fujifilm `DSCFxxxx.JPG` plus a native uncompressed 16-bit `DSCFxxxx.DNG` directly to the SD card with untouched linear Bayer pixels (`4864×3648`), reversible aperture-scaled factory lens-shading `GainMap` (`OpcodeList2`), reversible rectilinear distortion and lateral chromatic aberration (`OpcodeList3`), dual-illuminant `ColorMatrix1/2` and D50 `ForwardMatrix1/2`, live exposure/white-balance EXIF, and your active Film Simulation in `AsShotProfileName`. Lightroom, Adobe Camera Raw, Darktable, and RawTherapee apply both `OpcodeList2` lens shading and `OpcodeList3` distortion/CA corrections automatically; Apple Preview and Apple Photos apply shading only.

**Optional tools** on the page: temporary RAM-only RAW trial (no install, resets on power-off), offline `RAW → DNG` converter for Tier-0 `.RAW` frames (works in any modern browser, including Safari, Firefox, and Windows), one-step factory firmware restore (`PLAY` + Power On, no USB cable), and emergency SD recovery (`firmware.brn`). Windows USB setup is not yet supported — use **Request Windows support** on the page.

## Developer & CLI Build

| Path | Description |
|---|---|
| `crates/x5-core` | `#![forbid(unsafe_code)]`, `wasm32`-clean core library: firmware registry & streaming verifier/patcher, bounded WebUSB/EP0 framing, two-pass backup manifest verification, Store-mode ZIP streaming, Adobe DNG 1.4 encoder, and non-PII diagnostic URL builders. |
| `crates/x5-wasm` | `#![forbid(unsafe_code)]` `wasm-bindgen` wrapper executed inside the browser Web Worker (zero duplicated safety or protocol logic in JavaScript). |
| `crates/x5-cli` | Native macOS/Linux developer CLI (`x.5`: `probe`, `identify-fw`, `verify-fw`, `trial`, `backup`, `stage`, `install`, `revert-stage`, `raw2dng`). |
| `web/` | Zero-dependency, strict-CSP static consumer web app & offline Service Worker PWA (`./web/build.sh` outputs `web/dist/`). |
| [`SPEC.md`](./SPEC.md) | Full clean-room reverse-engineering specification, safety & reversibility proof (`I1`–`I6`, `G1`–`G8`), DNG 1.4 color/calibration pipeline, and reproducible verification script. |

```sh
# Format, lint, and run the full workspace test suite
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Build the static WebAssembly PWA bundle into web/dist/
./web/build.sh

# Run the native CLI
cargo run --release -p x5-cli -- identify-fw --list-supported
cargo run --release -p x5-cli -- raw2dng DSCF0001.RAW
```

## Disclaimers, Safety & Privacy

- **Independent project & trademarks:** `x.5` is an independent, unofficial open-source project and is **not** affiliated with, endorsed by, or sponsored by FUJIFILM Corporation or Adobe Inc. FUJIFILM and X half are trademarks of FUJIFILM Corporation. Adobe, DNG, Lightroom, and Camera Raw are registered trademarks or trademarks of Adobe Inc. All other trademarks belong to their respective owners.
- **No proprietary firmware or copyrighted assets:** Neither this repository nor the hosted web app contains, hosts, or redistributes any Fujifilm firmware, calibration data, or proprietary assets. Users obtain official `FPUPDATE.DAT` directly from [Fujifilm Support](https://www.fujifilm-x.com/global/support/download/firmware/cameras/x-hf1/), and all verification, patching, backup verification, and DNG conversion execute 100% locally on the user's own device.
- **No warranty & assumption of risk:** `x.5` is provided **"AS IS"**, without warranty of any kind, express or implied (see [`LICENSE`](./LICENSE)). Modifying camera firmware is done entirely at your own risk, may void your manufacturer warranty, and carries risk of camera malfunction, permanent damage, or data loss. Always use a battery charged to at least 80% and keep your verified `x.5-backup-xhalf-*.zip` archive. In no event shall the authors or copyright holders be liable for any claim, damages, or other liability arising from the software or its use.
- **Local-only privacy:** The web app performs zero uploads, uses zero cookies, analytics, or telemetry, and sends nothing over the network after loading. Firmware files, camera backups, and photos never leave your device. Optional feedback and issue links open only when explicitly clicked and include only coarse, PII-stripped diagnostics (never firmware bytes, photos, file paths, or camera serial numbers).

## License

MIT License — Copyright (c) 2026 Daniel Suo. See [`LICENSE`](./LICENSE).
