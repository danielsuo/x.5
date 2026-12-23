# x.5

Uncompressed 12-bit RAW + JPEG capture and calibrated offline Adobe DNG 1.4 conversion for the **FUJIFILM X half (`X-HF1`)** — zero camera disassembly, mandatory verified camera backup, and one-step return to factory Fujifilm firmware.

**Web App (no install required):** **<https://danielsuo.com/x.5>** *(served via <https://www.danielsuo.com/x.5/>)*

> **Disclaimer:** `x.5` is an independent, unofficial open-source project and is not affiliated with, endorsed by, or sponsored by FUJIFILM Corporation. Modifying camera firmware is done at your own risk and may affect your warranty. `x.5` never hosts or redistributes Fujifilm firmware — bring your own official `FPUPDATE.DAT` from [Fujifilm's X half support page](https://www.fujifilm-x.com/global/support/download/firmware/cameras/x-hf1/).

## Supported Firmware

| Camera | Official Fujifilm Firmware | Matching `x.5` Release | Status |
|---|---|---|---|
| FUJIFILM X half (`X-HF1`) | `Ver. 2.00` (internal `2.00.06`) | `v2.0.0-x.5.1` | Supported |

Every release of `x.5` is version-matched to an exact, SHA-256-verified official Fujifilm firmware file (`v<fuji_version>-x.5.<rev>`). Dropping an unsupported X half firmware version halts safely before any camera action and offers a one-click support request.

## Quickstart (Web App & Offline PWA)

1. Open **<https://danielsuo.com/x.5>** in **Google Chrome** or **Microsoft Edge** on macOS, ChromeOS, Android (with a USB-C data cable), or Linux. *(Windows camera setup is not supported yet — click **Request Windows support** on the page. The offline **RAW → DNG** converter works in any modern browser, including Safari and Firefox, and can be installed as an offline app.)*
2. **Prepare:** Drop your official Fujifilm X half `Ver. 2.00` `FPUPDATE.DAT` to confirm the `Ver. 2.00 → v2.0.0-x.5.1` match, prepare an in-camera-formatted SD card, then boot the camera into service mode (**`STILL/MOVIE → MOVIE`**, **`FLASH → ON`**, hold **`PLAY`** while switching **`POWER` on**) and connect a USB-C data cable.
3. **Try RAW Once:** Optionally enable temporary RAW capture with zero permanent changes (resets on power-off) and inspect a real test `.RAW` shot.
4. **Safety Backup:** Connect over WebUSB and save your verified `x.5-backup-xhalf-*.zip` (all per-camera calibration files, live firmware snapshot, read-only flash partitions, and emergency recovery file). Your lens shading calibration is also cached locally in your browser for DNG conversion.
5. **Install or Restore:** Enable persistent RAW + JPEG shooting (after verified `Ver. 2.00` firmware, a verified test `.RAW`, a saved safety backup, and `>= 80%` battery), or restore 100% original Fujifilm `Ver. 2.00` firmware anytime (`PLAY` + Power On).
6. **Convert RAW → DNG:** Drop `DSCFxxxx.RAW` files (with optional paired `.JPG` and `.DAK` files) to export calibrated, losslessly compressed Adobe DNG 1.4 files — 100% locally and offline, with zero uploads or telemetry.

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
cargo run --release -p x5-cli -- raw2dng DSCF0001.RAW --compress
```

## License

[MIT](./LICENSE)
