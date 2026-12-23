// x.5 — Photographer-first 5-step WebUSB + WebAssembly PWA controller (SPEC.md §8).
//
// All safety gates, firmware identification/patching, USB packet framing, `g_dbg` polling state,
// backup manifest sealing, ZIP structure, FIF1 calibration decoding, DNG 1.4 encoding, and
// diagnostic bundle formatting execute inside `worker.js` via `crates/x5-wasm` (`x5-core`).

import { SITE_CONFIG } from "./config.js";
import {
  clearAllCameraProfiles,
  getCameraProfile,
  listCameraProfiles,
  saveCameraProfile,
} from "./idb.js";
import {
  collectSdBackupFiles,
  fileExistsInDirectory,
  getOrCreateFileAtRelPath,
  listRootEntryNames,
  pickSdDirectory,
  pickZipSaveHandle,
  prepareSdCard,
  removeBackupStagingFolder,
  removeRootFilesCaseInsensitive,
  safeEjectInstruction,
  scanPhotoDirectoryReadOnly,
  stemOf,
  supportsDirectoryPicker,
  supportsSaveFilePicker,
  triggerBlobDownload,
  writeDngToDirectory,
} from "./sd.js";
import { CameraUsbController } from "./usb.js";

const STEPS = ["prepare", "trial", "backup", "install", "convert"];

const $ = (id) => document.getElementById(id);

// RPC bridge to the dedicated `x5-wasm` module worker.
class WasmWorkerClient {
  #worker;
  #nextId = 1;
  #pending = new Map();

  constructor(scriptUrl) {
    this.#worker = new Worker(scriptUrl, { type: "module" });
    this.#worker.addEventListener("message", (event) => {
      const msg = event.data || {};
      const slot = this.#pending.get(msg.id);
      if (!slot) return;
      if (msg.type === "progress") {
        if (slot.onProgress) {
          slot.onProgress(msg.fraction, msg.label);
        }
        return;
      }
      if (msg.type === "result") {
        this.#pending.delete(msg.id);
        if (msg.ok) {
          slot.resolve(msg.result);
        } else {
          const err = new Error(msg.error?.message || "Operation failed.");
          err.code = msg.error?.code || "E_IO";
          slot.reject(err);
        }
      }
    });
    this.#worker.addEventListener("error", (event) => {
      const err = new Error(event.message || "Background worker stopped unexpectedly.");
      err.code = "E_IO";
      for (const slot of this.#pending.values()) {
        slot.reject(err);
      }
      this.#pending.clear();
    });
  }

  call(action, payload = {}, onProgress = null) {
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, onProgress });
      this.#worker.postMessage({ id, action, payload });
    });
  }
}

// Application state — strictly in-memory for firmware & backup secrets; only per-camera calibration
// bytes are persisted in origin-scoped IndexedDB (`idb.js`).
const state = {
  worker: null,
  usb: null,
  constants: null,
  registry: null,
  env: {
    is_windows: false,
    os_family: "unknown",
    os_major: null,
    arch: "unknown",
    browser_family: "unknown",
    browser_major: null,
  },
  isWindows: false,
  webusbAvailable: false,
  fsAccessAvailable: false,

  currentStep: "prepare",
  installMode: "install", // "install" | "restore"
  selectedMode: "none",
  lastGate: null,
  lastGateOutcome: null,
  lastErrorCode: "NONE",
  criticalOpActive: false,
  waitingSw: null,

  // Step 1
  fwFile: null,
  fwWitness: null,
  fwReport: null,
  fwEntry: null,
  fwStatus: "not_loaded", // FirmwareDiagStatus key
  unsupportedReport: null,
  unsupportedIssueTitle: null,
  unsupportedDiag: null,
  sdPrepared: false,
  pendingDirtySdHandle: null,

  // Step 2
  trialCompleted: false,
  tier0Receipt: null,

  // Step 3
  backupSummary: null,
  backupZipName: null,
  backupAcked: false,
  recoveryCardVerified: false,

  // Step 4
  stagedInstallBuild: null,
  stagedInstallReadback: null,
  pendingEmergencyBuild: null,
  installCompleted: false,

  // Step 5
  calibration: null, // { cameraFingerprint, hasCalibratedLsc, lsciqBytes, leniqBytes, ... }
  dngQueue: [], // Array<{ key, stem, dngName, rawFile, jpgFile, dakFile, status, note, dngBlob }>
  dngOutDirHandle: null,
  dngRunning: false,
  dngCancelRequested: false,

  // PWA install prompt
  deferredInstallPrompt: null,
};

function formatMegabytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function setProgress(prefix, visible, fraction = 0, label = "") {
  const wrap = $(`${prefix}-progress`);
  if (!wrap) return;
  wrap.hidden = !visible;
  if (!visible) return;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  const bar = $(`${prefix}-progress-bar`);
  const pct = $(`${prefix}-progress-pct`);
  const lbl = $(`${prefix}-progress-label`);
  if (bar) bar.value = Math.round(clamped * 1000);
  if (pct) pct.textContent = `${Math.round(clamped * 100)}%`;
  if (lbl && label) lbl.textContent = label;
}

function showCallout(baseId, variant, title, body, { showActions = false } = {}) {
  const box = $(baseId);
  if (!box) return;
  box.className = `callout${variant ? ` callout-${variant}` : ""}`;
  box.setAttribute("role", variant === "err" ? "alert" : "status");
  box.hidden = false;
  const titleEl = $(`${baseId}-title`);
  const bodyEl = $(`${baseId}-body`);
  const actionsEl = $(`${baseId}-actions`);
  if (titleEl) titleEl.textContent = title;
  if (bodyEl) bodyEl.textContent = body;
  if (actionsEl) actionsEl.hidden = !showActions;
}

function friendlyMessageForError(err) {
  const code = (err && typeof err.code === "string" && err.code) || "E_IO";
  switch (code) {
    case "E_FW_NOT_XHALF":
      return {
        code,
        title: "That file doesn't look like Fujifilm X half firmware",
        body: "Please choose the official X half (X-HF1) FPUPDATE.DAT file (~166 MB) downloaded directly from Fujifilm's support page — not a .zip wrapper, photo, or firmware for a different Fujifilm model.",
      };
    case "E_FW_SIZE_MISMATCH":
    case "E_FW_HEADER_INVALID":
    case "E_FW_SHA256_MISMATCH":
    case "E_FW_ISP_MODIFIED":
    case "E_FW_PATCH_WORD_MISMATCH":
    case "E_FW_PATCH_FORBIDDEN":
    case "E_FW_DIFF_VIOLATION":
    case "E_FW_CHECKSUM_NONZERO":
      return {
        code,
        title: "This firmware file looks incomplete or modified",
        body: "Its contents do not match the official, unmodified Fujifilm X half Ver. 2.00 release. Download a fresh copy of FPUPDATE.DAT from Fujifilm's official support page and drop it here again.",
      };
    case "E_SD_DIRTY_ROOT":
      return {
        code,
        title: "An old firmware update file is already on this SD card",
        body: "This SD card still has a firmware.brn or FPUPDATE.DAT file at its top level from an earlier update or recovery. Remove it first so your camera starts up cleanly.",
      };
    case "E_SD_READBACK_MISMATCH":
    case "E_SD_LOW_SPACE":
    case "E_SD_SENTINEL_INVALID":
      return {
        code,
        title: "SD card verification did not pass",
        body: "The file read back from the SD card did not match what was written, or the card ran out of space. Make sure the SD card is unlocked with at least 2 GB free, or try a different SD card.",
      };
    case "E_USB_NO_DEVICE":
      return {
        code,
        title: "Camera not connected yet",
        body: "Insert the prepared SD card from Step 1 into your X half, turn the camera on, connect it with a USB-C data cable (not a charge-only cable), and click Connect Camera.",
      };
    case "E_USB_WRONG_DEVICE":
      return {
        code,
        title: "Connected device is not in X half service mode",
        body: "Make sure the SD card prepared in Step 1 is inside your X half before powering it on, and check that the camera's USB setting is not locked to webcam mode.",
      };
    case "E_USB_SECURITY_ERROR":
      if (state.isWindows) {
        return {
          code,
          title: "Windows is not supported yet — request Windows support",
          body: "Camera setup over USB currently works in Google Chrome or Microsoft Edge on a Mac, Chromebook, Android device, or Linux computer. Click 'Request Windows support' above to let us know you use Windows.",
        };
      }
      if (state.env.os_family === "linux") {
        return {
          code,
          title: "Linux blocked browser access to the USB camera",
          body: 'Add a one-time udev rule (/etc/udev/rules.d/70-x5-xhalf.rules: SUBSYSTEM=="usb", ATTR{idVendor}=="2aad", ATTR{idProduct}=="6500", MODE="0660", TAG+="uaccess"), run sudo udevadm control --reload-rules && sudo udevadm trigger, then reconnect USB-C.',
        };
      }
      return {
        code,
        title: "Another app is holding the camera's USB connection",
        body: "Close Photos, Image Capture, Lightroom, or Fujifilm X Acquire, unplug and reconnect the USB-C cable, and try Connect Camera again.",
      };
    case "E_USB_TIMEOUT":
      return {
        code,
        title: "The camera took longer than expected to respond",
        body: "Keep the camera powered on for another 30 seconds if a backup or update was running, then check the cable and reconnect.",
      };
    case "E_USB_IO":
      return {
        code,
        title: "USB connection was interrupted",
        body: "Try connecting directly to your computer (without an unpowered hub) using a reliable USB-C data cable, then reconnect your X half.",
      };
    case "E_BACKUP_FW1_MISMATCH":
      return {
        code,
        title: "Your camera isn't running Fujifilm Ver. 2.00 yet",
        body: "Update your X half to official Fujifilm Ver. 2.00 using Fujifilm's standard firmware update first, then repeat this safety backup.",
      };
    case "E_BACKUP_MISSING_FILE":
    case "E_BACKUP_EMPTY_FILE":
      return {
        code,
        title: "Some camera backup files are missing from this card",
        body: "Make sure you selected the top level of the SD card you just used in Step 3, that it has at least 2 GB of free space, and that the camera backup finished before you removed the card.",
      };
    case "E_BACKUP_TWO_PASS_MISMATCH":
    case "E_BACKUP_HASH_MISMATCH":
      return {
        code,
        title: "A backup file failed its verification check",
        body: "Two copies of a camera file did not match, which usually points to an interrupted copy or a worn SD card. Try running Step 3 again with a fresh SD card.",
      };
    case "E_BACKUP_LSCIQ_INVALID":
    case "E_BACKUP_COLD_INVALID":
      return {
        code,
        title: "That calibration file wasn't recognized",
        body: "Choose the complete x.5-backup-xhalf .zip from Step 3 (or an unmodified LSCIQ.BIN file from your camera's backup).",
      };
    case "E_BACKUP_MTD_MISMATCH":
      return {
        code,
        title: "The camera's internal memory snapshot didn't complete cleanly",
        body: "Check that your SD card has at least 2 GB of free space, reconnect your camera, and run Step 3 again (or click 'Retry with alternate snapshot route' below).",
      };
    case "E_BACKUP_MANIFEST_INVALID":
      return {
        code,
        title: "This archive is not a valid x.5 safety backup",
        body: "Choose the original, unmodified x.5-backup-xhalf .zip file downloaded at the end of Step 3.",
      };
    case "E_BACKUP_RECOVERY_MISSING":
      return {
        code,
        title: "Emergency recovery file missing from backup",
        body: "Verify your official Fujifilm Ver. 2.00 FPUPDATE.DAT in Step 1 and rebuild your safety backup .zip in Step 3.",
      };
    case "E_TIER0_NOT_VERIFIED":
      return {
        code,
        title: "Verify one test RAW photo in Step 2 first",
        body: "Before making a permanent firmware change, take one temporary RAW test shot in Step 2 and check that DSCFxxxx.RAW file to confirm your camera captures RAW cleanly.",
      };
    case "E_BATTERY_LOW":
      return {
        code,
        title: "Charge your camera battery to at least 80% first",
        body: "Please use a freshly charged battery (80% or higher) before installing firmware.",
      };
    case "E_BOOT_NOT_FRESH":
      return {
        code,
        title: "Turn your camera off and back on before installing",
        body: "Switch your X half off, turn it back on without taking a photo first, reconnect USB-C, and try again.",
      };
    case "E_GATE_BLOCKED":
      return {
        code,
        title: "Safety checklist isn't complete yet",
        body: "Please finish verifying official Ver. 2.00 firmware (Step 1), saving your verified camera backup (Step 3), and verifying the SD card before installing.",
      };
    case "E_RAW_TRAILER_INVALID":
    case "E_RAW_SIZE_MISMATCH":
    case "E_DAK_MISMATCH":
      return {
        code,
        title: "This file is not a valid X half RAW capture",
        body: "Choose an unmodified DSCFxxxx.RAW file recorded on your Fujifilm X half (~38 MB).",
      };
    case "E_DNG_SELF_CHECK":
    case "E_LSC_INVALID":
    case "E_LENIQ_INVALID":
    case "E_FIF1_INVALID":
    case "E_EXIF_INVALID":
      return {
        code,
        title: "Could not verify the converted DNG file",
        body: "x.5 checked the generated DNG and refused to save an unverified output. Try converting without optional lens distortion or re-adding your camera backup.",
      };
    default:
      return {
        code,
        title: "Action could not be completed",
        body:
          (err && err.message) ||
          "Please check your SD card and cable connection and try again.",
      };
  }
}

function isUserPickerCancel(err) {
  return Boolean(err && (err.name === "AbortError" || err.name === "NotAllowedError") && !err.code);
}

function recordError(err) {
  const friendly = friendlyMessageForError(err);
  state.lastErrorCode = friendly.code;
  return friendly;
}

async function withCriticalOp(fn) {
  state.criticalOpActive = true;
  try {
    return await fn();
  } finally {
    state.criticalOpActive = false;
  }
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    await navigator.clipboard.writeText(text);
    return true;
  }
  return false;
}

// Navigation & Safety Gate UI synchronization
function isInstallPrereqsMet() {
  return Boolean(
    state.fwWitness && state.tier0Receipt && state.backupSummary && state.backupAcked,
  );
}

function isInstallReadyToCommit() {
  return Boolean(
    isInstallPrereqsMet() &&
      state.stagedInstallBuild &&
      state.stagedInstallReadback &&
      $("chk-battery-ready").checked,
  );
}

function updateWizardChrome() {
  // Step 1 badge
  const prepDone = Boolean(state.fwWitness);
  $("tab-prepare").classList.toggle("is-done", prepDone);
  $("badge-prepare").textContent = prepDone
    ? state.sdPrepared
      ? "Ready"
      : "Verified"
    : "Start";

  // Step 2 badge
  $("tab-trial").classList.toggle("is-done", Boolean(state.tier0Receipt));
  $("badge-trial").textContent = state.tier0Receipt
    ? "Verified"
    : state.trialCompleted
      ? "Check .RAW"
      : "Try first";

  // Step 3 badge
  const backupDone = Boolean(state.backupSummary && state.backupAcked);
  $("tab-backup").classList.toggle("is-done", backupDone);
  $("badge-backup").textContent = backupDone
    ? "Saved"
    : state.backupSummary
      ? "Confirm"
      : "Required";

  // Step 4 badge & hard safety checklist
  const prereqs = isInstallPrereqsMet();
  const staged = Boolean(state.stagedInstallBuild && state.stagedInstallReadback);
  $("tab-install").classList.toggle("is-locked", !prereqs && !state.fwWitness);
  $("tab-install").classList.toggle("is-done", state.installCompleted);
  $("badge-install").textContent = state.installCompleted
    ? "Installed"
    : prereqs
      ? "Unlocked"
      : state.fwWitness
        ? "Restore ready"
        : "Locked";

  const setGate = (id, met, index) => {
    const el = $(id);
    el.classList.toggle("is-met", met);
    el.querySelector(".prereq-mark").textContent = met ? "✓" : String(index);
  };
  setGate("gate-fw", Boolean(state.fwWitness), 1);
  setGate("gate-trial", Boolean(state.tier0Receipt), 2);
  setGate("gate-backup", backupDone, 3);
  setGate("gate-sd", staged, 4);

  const sdNote = $("gate-sd-note");
  if (staged) {
    sdNote.className = "tag tag-ok";
    sdNote.textContent = "Verified";
  } else if (state.stagedInstallBuild) {
    sdNote.className = "tag tag-warn";
    sdNote.textContent = "Re-read needed";
  } else {
    sdNote.className = "tag";
    sdNote.textContent = "Waiting";
  }

  $("btn-stage-install").disabled = !prereqs;
  $("btn-verify-staged-brn").hidden = !state.stagedInstallBuild || staged;
  $("install-commit-box").hidden = !(prereqs && staged);
  $("btn-run-install").disabled = state.isWindows || !isInstallReadyToCommit();
  if (state.isWindows) {
    for (const usbBtnId of [
      "btn-trial-connect",
      "btn-trial-snap",
      "btn-trial-enable",
      "btn-trial-disable",
      "btn-backup-connect",
      "btn-backup-run",
      "btn-install-connect",
    ]) {
      const el = $(usbBtnId);
      if (el) el.disabled = true;
    }
  }

  // Step 5 badge
  $("tab-convert").classList.toggle("is-done", Boolean(state.calibration?.hasCalibratedLsc));
  $("badge-convert").textContent = state.calibration?.hasCalibratedLsc ? "Calibrated" : "Anytime";

  // Restore button availability (needs only Step 1 official FPUPDATE.DAT; verify-on-SD always works)
  $("btn-stage-restore").disabled = !state.fwWitness;
  $("btn-stage-emergency").disabled = !state.fwWitness;
  $("btn-restore-calibration").disabled = !state.backupSummary;

  // Windows v1 banner takes priority on Windows; Safari/Firefox banner handles non-Windows browsers without WebUSB.
  $("windows-banner").hidden = !state.isWindows;
  $("browser-banner").hidden =
    state.isWindows || state.webusbAvailable || state.currentStep === "convert";
}

function setInstallMode(mode) {
  state.installMode = mode === "restore" ? "restore" : "install";
  const isInstall = state.installMode === "install";
  $("mode-btn-install").setAttribute("aria-selected", String(isInstall));
  $("mode-btn-restore").setAttribute("aria-selected", String(!isInstall));
  $("subpanel-install").hidden = !isInstall;
  $("subpanel-restore").hidden = isInstall;
}

function selectStep(step, { updateHash = true } = {}) {
  let target = step;
  if (step === "restore") {
    target = "install";
    setInstallMode("restore");
  }
  if (!STEPS.includes(target)) {
    target = "prepare";
  }
  state.currentStep = target;
  for (const s of STEPS) {
    const tab = $(`tab-${s}`);
    const panel = $(`panel-${s}`);
    if (s === target) {
      tab.setAttribute("aria-current", "step");
      panel.hidden = false;
    } else {
      tab.removeAttribute("aria-current");
      panel.hidden = true;
    }
  }
  if (updateHash) {
    const hashValue =
      target === "install" && state.installMode === "restore" ? "#restore" : `#${target}`;
    if (window.location.hash !== hashValue) {
      history.replaceState(null, "", hashValue);
    }
  }
  updateWizardChrome();
}

function updateUsbPill(connected, info) {
  const pill = $("usb-pill");
  const text = $("usb-pill-text");
  if (!state.webusbAvailable) {
    pill.className = "status-pill";
    text.textContent = "USB needs Chrome/Edge";
    return;
  }
  if (connected) {
    pill.className = "status-pill is-ok";
    text.textContent = `${info?.productName || "X half"} connected`;
  } else {
    pill.className = "status-pill";
    text.textContent = "Camera not connected";
  }
}

function updateOfflinePill(ready) {
  const pill = $("offline-pill");
  const text = $("offline-pill-text");
  const offlineNow = typeof navigator !== "undefined" && navigator.onLine === false;
  if (offlineNow) {
    pill.className = "status-pill is-ok";
    text.textContent = "Working offline";
  } else if (ready) {
    pill.className = "status-pill is-ok";
    text.textContent = "Offline ready";
  } else {
    pill.className = "status-pill";
    text.textContent = "100% local";
  }
}

// =============================================================================
// Environment detection (SPEC.md §8.6.2)
// =============================================================================
async function detectEnvironment() {
  let uaChPlatform = null;
  let uaChPlatformVersion = null;
  let uaChArch = null;
  let uaChBitness = null;
  let uaChBrands = null;

  const uaData = typeof navigator !== "undefined" ? navigator.userAgentData : null;
  if (uaData) {
    uaChPlatform = uaData.platform || null;
    if (Array.isArray(uaData.brands)) {
      uaChBrands = uaData.brands.map((b) => ({
        brand: String(b.brand || ""),
        version: String(b.version || ""),
      }));
    }
    if (typeof uaData.getHighEntropyValues === "function") {
      try {
        const hi = await uaData.getHighEntropyValues([
          "platformVersion",
          "architecture",
          "bitness",
        ]);
        uaChPlatformVersion = hi.platformVersion || null;
        uaChArch = hi.architecture || null;
        uaChBitness = hi.bitness || null;
      } catch {
        // High-entropy hints are optional; `x5-core` falls back cleanly.
      }
    }
  }
  // Optional read-only OS override (`?simulate_os=windows`) for deterministic UI verification;
  // default production execution uses real `navigator.userAgentData` / `navigator.userAgent`.
  const simOs =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("simulate_os")
      : null;
  if (simOs && simOs.toLowerCase() === "windows") {
    uaChPlatform = "Windows";
    uaChPlatformVersion = "15.0.0";
  }
  const userAgent =
    simOs && simOs.toLowerCase() === "windows"
      ? "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
      : typeof navigator !== "undefined"
        ? navigator.userAgent
        : "";
  const [env, win] = await Promise.all([
    state.worker.call("detect_environment", {
      uaChPlatform,
      uaChPlatformVersion,
      uaChArch,
      uaChBitness,
      uaChBrands,
      userAgent,
    }),
    state.worker.call("detect_windows", { uaChPlatform, userAgent }),
  ]);

  state.env = env;
  state.isWindows = Boolean(win.is_windows);
  state.webusbAvailable = CameraUsbController.isSupported() && !state.isWindows;
  state.fsAccessAvailable = supportsDirectoryPicker();

  const usbTile = $("compat-usb");
  if (state.isWindows) {
    usbTile.textContent = "Not supported on Windows yet";
    usbTile.className = "compat-value is-warn";
    await configureWindowsBanner();
  } else if (state.webusbAvailable) {
    usbTile.textContent = "Ready in this browser";
    usbTile.className = "compat-value is-ok";
    $("windows-banner").hidden = true;
  } else {
    usbTile.textContent = "Open in Chrome or Edge";
    usbTile.className = "compat-value is-warn";
    $("windows-banner").hidden = true;
  }

  const fsTile = $("compat-fs");
  if (state.fsAccessAvailable) {
    fsTile.textContent = "Direct folder writing ready";
    fsTile.className = "compat-value is-ok";
  } else {
    fsTile.textContent = "Manual save & verify mode";
    fsTile.className = "compat-value";
  }

  const dngTile = $("compat-dng");
  dngTile.textContent = "Ready in this browser";
  dngTile.className = "compat-value is-ok";

  // Show extra folder-output controls in Step 5 when File System Access API exists.
  $("btn-pick-dng-outdir").hidden = !state.fsAccessAvailable;
  $("btn-pick-raw-sd").hidden = !state.fsAccessAvailable;
  updateUsbPill(false, null);
}

// =============================================================================
// Step 1: Firmware Verification + Unsupported-Firmware Flow + SD Card Prep
// =============================================================================
function currentActiveView() {
  switch (state.currentStep) {
    case "prepare":
      return "wizard_step_1";
    case "trial":
      return "wizard_step_2";
    case "backup":
      return "wizard_step_3";
    case "install":
      return state.installMode === "restore" ? "restore" : "wizard_step_4";
    case "convert":
      return "converter";
    default:
      return "wizard_step_1";
  }
}

function currentCapabilities() {
  const standalone =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  return {
    secure_context: typeof window !== "undefined" && window.isSecureContext === true,
    webusb: CameraUsbController.isSupported(),
    fsaa_dir_picker: state.fsAccessAvailable,
    service_worker: typeof navigator !== "undefined" && "serviceWorker" in navigator,
    indexeddb: typeof indexedDB !== "undefined" && indexedDB !== null,
    wasm: typeof WebAssembly !== "undefined",
    pwa_standalone: Boolean(standalone),
  };
}

function buildDiagInput(overrides = {}) {
  const category = overrides.category || "bug-report";
  const firmwareReport =
    category === "firmware-support" && state.unsupportedReport
      ? {
          detected_version: state.unsupportedReport.detected_version ?? null,
          detected_internal_version: state.unsupportedReport.detected_internal_version ?? null,
          sha256: state.unsupportedReport.sha256,
          size_bytes: state.unsupportedReport.size_bytes,
        }
      : null;
  const hasGate = Boolean(state.lastGate && state.lastGateOutcome);
  return {
    app_version: SITE_CONFIG.appVersion || null,
    category,
    include_diagnostics: true,
    os_family: state.env.os_family || "unknown",
    os_major: state.env.os_major ?? null,
    arch: state.env.arch || "unknown",
    browser_family: state.env.browser_family || "unknown",
    browser_major: state.env.browser_major ?? null,
    capabilities: currentCapabilities(),
    fw_status: state.fwStatus || "not_loaded",
    active_view: currentActiveView(),
    selected_mode: state.selectedMode || "none",
    last_gate: hasGate ? state.lastGate : null,
    last_gate_outcome: hasGate ? state.lastGateOutcome : null,
    last_error_code: state.lastErrorCode || "NONE",
    lsc_cached: Boolean(state.calibration?.hasCalibratedLsc),
    firmware_report: firmwareReport,
    fallback_url: SITE_CONFIG.feedback?.fallbackUrl || null,
    ...overrides,
  };
}

async function handleFirmwareFileSelected(file) {
  if (!file) return;

  // Reset any prior firmware witness and dependent staged SD state before checking the new file.
  state.fwFile = null;
  state.fwWitness = null;
  state.fwReport = null;
  state.fwEntry = null;
  state.fwStatus = "not_loaded";
  state.unsupportedReport = null;
  state.unsupportedIssueTitle = null;
  state.unsupportedDiag = null;
  state.stagedInstallBuild = null;
  state.stagedInstallReadback = null;
  state.pendingEmergencyBuild = null;

  $("fw-result-ok").hidden = true;
  $("fw-result-unsupported").hidden = true;
  $("fw-result-err").hidden = true;
  updateWizardChrome();

  try {
    const res = await state.worker.call(
      "identify_and_verify_firmware",
      { file },
      (fraction, label) => setProgress("fw", true, fraction, label),
    );
    setProgress("fw", false);

    if (res.outcome === "supported") {
      state.fwFile = file;
      state.fwWitness = res.witness;
      state.fwReport = res.report;
      state.fwEntry = res.entry;
      state.fwStatus = "verified_ver200";
      state.lastGate = "G1";
      state.lastGateOutcome = "pass";
      state.lastErrorCode = "NONE";

      const releaseTag = res.entry.x5_release_tag || SITE_CONFIG.appVersion;
      $("fw-ok-title").textContent =
        `Official Fujifilm X half Ver. ${res.entry.fuji_display_version} firmware verified`;
      $("fw-match-badge").textContent =
        `Ver. ${res.entry.fuji_display_version} → ${releaseTag}`;
      $("fw-match-release").textContent = releaseTag;
      $("fw-ok-tech").textContent = [
        `Model:            ${state.constants.target_make} ${state.constants.target_model}`,
        `Release match:    Ver. ${res.entry.fuji_display_version} (internal ${res.entry.fuji_internal_version}) → ${releaseTag}`,
        `File size:        ${res.report.fpupdate_size.toLocaleString("en-US")} bytes`,
        `File SHA-256:     ${res.report.fpupdate_sha256}`,
        `Main SHA-256:     ${res.report.dram_code_sha256}`,
      ].join("\n");
      $("fw-result-ok").hidden = false;
      updateWizardChrome();
      return;
    }

    if (res.outcome === "unsupported_version") {
      state.fwStatus = "unsupported_version";
      state.lastGate = "G1";
      state.lastGateOutcome = "fail";
      state.lastErrorCode = "E_FW_UNSUPPORTED_VERSION";
      state.unsupportedReport = res.support_report;
      state.unsupportedIssueTitle = res.support_issue_title;

      const supportedList = (state.registry || [])
        .map((r) => `Ver. ${r.fuji_display_version}`)
        .join(", ") || "Ver. 2.00";
      const verLabel = res.detected_display_version
        ? `Ver. ${res.detected_display_version}`
        : null;

      $("fw-unsupported-title").textContent = verLabel
        ? `This file is Fujifilm X half firmware ${verLabel}, which x.5 doesn't support yet`
        : "This Fujifilm X half firmware version isn't supported yet";
      $("fw-unsupported-body").textContent = verLabel
        ? `Currently supported: ${supportedList}. If you still have the official ${supportedList} file (and your camera runs ${supportedList}), drop that file instead.`
        : `This is a genuine Fujifilm X half firmware package, though its version isn't supported yet. Currently supported: ${supportedList}.`;

      const diag = await state.worker.call(
        "build_diagnostics",
        buildDiagInput({
          category: "firmware-support",
          include_diagnostics: true,
          fw_status: "unsupported_version",
          last_error_code: "E_FW_UNSUPPORTED_VERSION",
        }),
      );
      state.unsupportedDiag = diag;

      const ghBtn = $("btn-request-fw-github");
      ghBtn.textContent = verLabel
        ? `Request support for ${verLabel}`
        : "Request support for this version";
      ghBtn.href = diag.github_issue_url;

      const emailBtn = $("btn-request-fw-email");
      if (diag.fallback_url) {
        emailBtn.textContent =
          diag.fallback_kind === "mailto" ? "Email report" : "Request without GitHub";
        emailBtn.href = diag.fallback_url;
        emailBtn.hidden = false;
      } else {
        emailBtn.hidden = true;
      }
      $("fw-unsupported-preview").textContent = diag.preview_text;
      $("fw-result-unsupported").hidden = false;
      updateWizardChrome();
      return;
    }

    // `not_xhalf` or `corrupt_known`
    state.fwStatus = res.diag_status || "mismatch";
    const friendly = recordError({ code: res.error_code, message: res.reason });
    $("fw-err-title").textContent = friendly.title;
    $("fw-err-body").textContent = friendly.body;
    $("fw-result-err").hidden = false;
    updateWizardChrome();
  } catch (err) {
    setProgress("fw", false);
    state.fwStatus = "mismatch";
    const friendly = recordError(err);
    $("fw-err-title").textContent = friendly.title;
    $("fw-err-body").textContent = friendly.body;
    $("fw-result-err").hidden = false;
    updateWizardChrome();
  }
}

async function handlePrepareSdClick({ cleanExisting = false } = {}) {
  if (!state.fsAccessAvailable) {
    await handleManualDownloadPrep();
    return;
  }
  try {
    const dirHandle =
      cleanExisting && state.pendingDirtySdHandle
        ? state.pendingDirtySdHandle
        : await pickSdDirectory("readwrite");

    await withCriticalOp(async () => {
      await prepareSdCard(dirHandle, (a, p) => state.worker.call(a, p), {
        removeStaleUpdateFiles: cleanExisting,
      });
    });

    state.pendingDirtySdHandle = null;
    state.sdPrepared = true;
    state.lastErrorCode = "NONE";
    $("btn-prep-sd-clean").hidden = true;
    showCallout(
      "sd-prep-status",
      "ok",
      "SD card prepared and verified",
      `Both helper files were written and re-read cleanly. ${safeEjectInstruction(state.env.os_family)}`,
      { showActions: false },
    );
    updateWizardChrome();
  } catch (err) {
    if (isUserPickerCancel(err)) return;
    const friendly = recordError(err);
    const isDirty = friendly.code === "E_SD_DIRTY_ROOT";
    $("btn-prep-sd-clean").hidden = !isDirty;
    showCallout("sd-prep-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

async function handlePrepareSdWithDirtyCapture() {
  if (!state.fsAccessAvailable) {
    await handleManualDownloadPrep();
    return;
  }
  let dirHandle = null;
  try {
    dirHandle = await pickSdDirectory("readwrite");
    await withCriticalOp(async () => {
      await prepareSdCard(dirHandle, (a, p) => state.worker.call(a, p), {
        removeStaleUpdateFiles: false,
      });
    });
    state.pendingDirtySdHandle = null;
    state.sdPrepared = true;
    state.lastErrorCode = "NONE";
    $("btn-prep-sd-clean").hidden = true;
    showCallout(
      "sd-prep-status",
      "ok",
      "SD card prepared and verified",
      `Both helper files were written and re-read cleanly. ${safeEjectInstruction(state.env.os_family)}`,
      { showActions: false },
    );
    updateWizardChrome();
  } catch (err) {
    if (isUserPickerCancel(err)) return;
    const friendly = recordError(err);
    const isDirty = friendly.code === "E_SD_DIRTY_ROOT";
    state.pendingDirtySdHandle = isDirty ? dirHandle : null;
    $("btn-prep-sd-clean").hidden = !isDirty;
    showCallout("sd-prep-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

async function handleManualDownloadPrep() {
  try {
    const assets = await state.worker.call("get_sd_prep_assets");
    triggerBlobDownload(
      new Blob([assets.enableTestBytes], { type: "text/plain" }),
      assets.enableTestFilename,
    );
    setTimeout(() => {
      triggerBlobDownload(
        new Blob([assets.dumpMtdBytes], { type: "text/x-shellscript" }),
        "dump_mtd.sh",
      );
    }, 250);
    showCallout(
      "sd-prep-status",
      "warn",
      "Helper files downloaded — copy them onto your SD card",
      `Place ${assets.enableTestFilename} at the top level of your SD card and dump_mtd.sh inside a folder named X5_BACKUP (so its path is ${assets.dumpMtdRelPath}). Remove any old firmware.brn or FPUPDATE.DAT from the card, then ${safeEjectInstruction(state.env.os_family).toLowerCase()}`,
      { showActions: false },
    );
  } catch (err) {
    const friendly = recordError(err);
    $("btn-prep-sd-clean").hidden = true;
    showCallout("sd-prep-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

// =============================================================================
// Shared USB Connect helper
// =============================================================================
async function connectCameraFor(statusBaseId) {
  try {
    const info = await state.usb.connect();
    state.lastErrorCode = "NONE";
    showCallout(
      statusBaseId,
      "ok",
      `${info.productName} connected over USB-C`,
      "Connection verified and ready for your next click.",
      { showActions: false },
    );
    return true;
  } catch (err) {
    const friendly = recordError(err);
    showCallout(statusBaseId, "err", friendly.title, friendly.body, { showActions: true });
    return false;
  }
}

// =============================================================================
// Step 2: Zero-Install Temporary RAW Trial
// =============================================================================
async function runTrial({ enable, triggerCapture }) {
  try {
    if (!state.usb.isConnected()) {
      const ok = await connectCameraFor("trial-status");
      if (!ok) return;
    }
    const plan = await state.worker.call("plan_tier0_usb", { enable, triggerCapture });
    await withCriticalOp(async () => {
      await state.usb.executePlan(plan, ({ fraction, stage }) =>
        setProgress("trial", true, fraction, stage),
      );
    });
    setProgress("trial", false);
    state.lastErrorCode = "NONE";

    if (enable) {
      state.trialCompleted = true;
      showCallout(
        "trial-status",
        "ok",
        triggerCapture
          ? "Temporary RAW is on and a test photo was triggered"
          : "Temporary RAW + JPEG is now on for this session",
        "Press your camera's shutter to capture paired .JPG and .RAW photos (allow ~2–3 seconds per shot). Zero permanent changes were made — turning your camera off returns it completely to normal.",
        { showActions: false },
      );
    } else {
      showCallout(
        "trial-status",
        "ok",
        "Temporary RAW turned off",
        "Your X half is back to normal JPEG-only shooting.",
        { showActions: false },
      );
    }
    updateWizardChrome();
  } catch (err) {
    setProgress("trial", false);
    const friendly = recordError(err);
    showCallout("trial-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

async function handleVerifyTrialRaw(file) {
  if (!file) return;
  try {
    const res = await state.worker.call("verify_tier0_raw", { file });
    state.trialCompleted = true;
    state.tier0Receipt = res;
    state.selectedMode = "tier0_a";
    state.lastGate = "G3";
    state.lastGateOutcome = "pass";
    state.lastErrorCode = "NONE";
    showCallout(
      "trial-raw-result",
      "ok",
      "Authentic X half RAW photo confirmed",
      `Verified ${res.active_w.toLocaleString("en-US")} × ${res.active_h.toLocaleString("en-US")} uncompressed 12-bit sensor capture (${formatMegabytes(res.raw_size)}). Head to Step 5 anytime to convert it to Adobe DNG.`,
      { showActions: false },
    );
    updateWizardChrome();
  } catch (err) {
    const friendly = recordError(err);
    showCallout("trial-raw-result", "err", friendly.title, friendly.body, { showActions: false });
  }
}

// =============================================================================
// Step 3: Mandatory Camera Safety Backup + Emergency Recovery Card Helper
// =============================================================================
async function persistAndApplyCalibration(calibration) {
  if (!calibration || !calibration.lsciqBytes) return;
  state.calibration = calibration;
  try {
    await saveCameraProfile(calibration);
  } catch {
    // IndexedDB may be disabled in private browsing; keep calibration active for this session.
  }
  renderCalibrationCard();
  updateWizardChrome();
}

function presentVerifiedBackup(summary, zipLabel, savedCopyHint) {
  state.backupSummary = summary;
  state.backupZipName = zipLabel;
  state.backupAcked = false;
  state.stagedInstallBuild = null;
  state.stagedInstallReadback = null;
  state.lastErrorCode = "NONE";

  $("chk-backup-saved").checked = false;
  $("backup-ack-row").hidden = false;
  $("btn-backup-retry-alt").hidden = true;
  $("btn-backup-prepare-recovery").hidden = !state.fwWitness;

  showCallout(
    "backup-status",
    "ok",
    `Complete camera safety backup verified (${zipLabel})`,
    `${savedCopyHint} Your camera's factory lens calibration is also saved in this browser for automatic DNG conversion. Check the confirmation box below once your .zip is stored safely to unlock Step 4.`,
    { showActions: Boolean(state.fwWitness) },
  );

  state.selectedMode = "tier1";
  state.lastGate = "G4";
  state.lastGateOutcome = "pass";
  const mtdAlgo = String(
    summary.manifest.mtd_partitions?.[0]?.device_receipt_algo || "md5",
  ).toUpperCase();
  $("backup-tech").textContent = [
    `Backup archive:       ${zipLabel}`,
    `Created (UTC):        ${summary.manifest.created_at_utc}`,
    `Calibration files:    ${summary.present_hdr3_count} of 21 verified (2-pass matched)`,
    `Per-camera lens LSC:  ${summary.has_calibrated_lsciq ? "Calibrated tables present" : "Generic table"}`,
    `Flash partitions:     ${summary.mtd_partition_count} verified (${mtdAlgo} + SHA-256)`,
    `Firmware snapshot:    Official Ver. 2.00 matched`,
    `Emergency recovery:   recovery/firmware.brn included & verified`,
    `Manifest SHA-256:     ${summary.manifest.manifest_sha256}`,
  ].join("\n");
  $("backup-tech-wrap").hidden = false;
  updateWizardChrome();
}

async function runCameraBackupDump({ useLinux5Fallback = false } = {}) {
  try {
    if (!state.usb.isConnected()) {
      const ok = await connectCameraFor("backup-status");
      if (!ok) return;
    }
    $("backup-tech-wrap").hidden = true;
    const plan = await state.worker.call("plan_tier1_dump_usb", { useLinux5Fallback });
    await withCriticalOp(async () => {
      await state.usb.executePlan(plan, ({ fraction, stage }) =>
        setProgress("backup", true, fraction, stage),
      );
    });
    setProgress("backup", false);
    state.lastErrorCode = "NONE";
    $("btn-backup-retry-alt").hidden = true;
    $("btn-backup-prepare-recovery").hidden = true;
    showCallout(
      "backup-status",
      "ok",
      "Step 1 of 2 finished — backup files written to your camera's SD card",
      "Wait about 30 seconds so the camera finishes saving all backup files to the card, then turn your X half off, unplug USB-C, move the SD card to your computer, and click '2. Verify SD Card & Save Backup .zip…' to verify and download your complete backup.",
      { showActions: false },
    );
  } catch (err) {
    setProgress("backup", false);
    const friendly = recordError(err);
    $("btn-backup-retry-alt").hidden = useLinux5Fallback;
    $("btn-backup-prepare-recovery").hidden = true;
    showCallout("backup-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

async function handleVerifyAndSaveBackupFromSd() {
  if (!state.fwFile || !state.fwWitness) {
    showCallout(
      "backup-status",
      "warn",
      "Verify official Fujifilm Ver. 2.00 FPUPDATE.DAT in Step 1 first",
      "Your safety backup .zip includes a verified emergency recovery file generated from your official Ver. 2.00 FPUPDATE.DAT. Add FPUPDATE.DAT in Step 1, then come right back here.",
      { showActions: false },
    );
    return;
  }
  if (!state.fsAccessAvailable) {
    showCallout(
      "backup-status",
      "warn",
      "Open in Google Chrome or Microsoft Edge to read the backup folder from your SD card",
      "Or if you already saved an x.5 backup .zip, load it using 'Verify existing backup .zip…' below.",
      { showActions: false },
    );
    return;
  }

  try {
    const dirHandle = await pickSdDirectory("read");
    setProgress("backup", true, 0.01, "Scanning backup files on SD card…");
    const sdFiles = await collectSdBackupFiles(dirHandle, state.constants, (a, p) =>
      state.worker.call(a, p),
    );

    let zipSaveHandle = null;
    if (supportsSaveFilePicker()) {
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      try {
        zipSaveHandle = await pickZipSaveHandle(`x.5-backup-xhalf-${today}.zip`);
      } catch (saveErr) {
        if (isUserPickerCancel(saveErr)) {
          setProgress("backup", false);
          return;
        }
      }
    }

    const packed = await withCriticalOp(() =>
      state.worker.call(
        "verify_and_pack_backup",
        {
          ...sdFiles,
          fwFile: state.fwFile,
          zipSaveHandle,
        },
        (fraction, label) => setProgress("backup", true, fraction, label),
      ),
    );
    setProgress("backup", false);

    if (!packed.savedViaHandle && packed.zipBlob) {
      triggerBlobDownload(packed.zipBlob, packed.zipFilename);
    }

    await persistAndApplyCalibration(packed.calibration);
    const savedName = zipSaveHandle?.name || packed.zipFilename;
    presentVerifiedBackup(
      packed.manifestSummary,
      savedName,
      packed.savedViaHandle
        ? `Saved directly as ${savedName} (${formatMegabytes(packed.zipSize)}).`
        : `Your browser is downloading ${savedName} (${formatMegabytes(packed.zipSize)}).`,
    );
  } catch (err) {
    setProgress("backup", false);
    if (isUserPickerCancel(err)) return;
    const friendly = recordError(err);
    $("btn-backup-retry-alt").hidden = friendly.code !== "E_BACKUP_MTD_MISMATCH";
    $("btn-backup-prepare-recovery").hidden = true;
    showCallout("backup-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

async function handleImportExistingBackupZip(file) {
  if (!file) return;
  try {
    $("backup-tech-wrap").hidden = true;
    const imported = await state.worker.call(
      "import_backup_zip",
      { file, calibrationOnly: false },
      (fraction, label) => setProgress("backup", true, fraction, label),
    );
    setProgress("backup", false);
    await persistAndApplyCalibration(imported.calibration);
    presentVerifiedBackup(
      imported.manifestSummary,
      "existing safety backup .zip",
      "Every calibration file, flash partition, firmware snapshot, and emergency recovery file inside your .zip passed full verification.",
    );
  } catch (err) {
    setProgress("backup", false);
    const friendly = recordError(err);
    $("btn-backup-retry-alt").hidden = true;
    $("btn-backup-prepare-recovery").hidden = true;
    showCallout("backup-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

// =============================================================================
// Step 4A: Install RAW + JPEG (Hard-Gated Path 2B + G6 Read-Back)
// =============================================================================
function requireExactSdFilename(file, expectedName) {
  const actual = typeof file?.name === "string" ? file.name.trim() : "";
  if (actual.toLowerCase() !== expectedName.toLowerCase()) {
    const err = new Error(
      `Selected file is named "${actual || "(unknown)"}", but the camera requires it to be named exactly "${expectedName}" at the top level of the SD card.`,
    );
    err.code = "E_SD_READBACK_MISMATCH";
    err.customFriendly = {
      code: "E_SD_READBACK_MISMATCH",
      title: `Rename the file on your SD card to ${expectedName}`,
      body: `The file you picked is not named ${expectedName} (browsers sometimes add "(1)" to repeated downloads). Rename it to exactly ${expectedName} at the top level of your SD card, then re-select it from the card to verify.`,
    };
    throw err;
  }
}

async function handleStageInstallToSd() {
  if (!isInstallPrereqsMet() || !state.fwFile) return;
  state.stagedInstallBuild = null;
  state.stagedInstallReadback = null;
  $("install-final-status").hidden = true;
  $("install-tech-wrap").hidden = true;
  updateWizardChrome();

  const stagedFilename = state.constants.fpupdate_filename;
  try {
    let targetFileHandle = null;
    if (state.fsAccessAvailable) {
      const dirHandle = await pickSdDirectory("readwrite");
      // Remove any old firmware.brn / FPUPDATE.DAT cleanly, assert clean root (zero recovery
      // `firmware.brn` present), refresh `EnableTest.txt` for `[14] USB MODE` service access, and
      // stage the Path 2B image as `D:\FPUPDATE.DAT` (consumed by `SET UP -> USER SETTING -> FIRMWARE`).
      await removeRootFilesCaseInsensitive(dirHandle, ["firmware.brn", "FPUPDATE.DAT"]);
      const entryNames = await listRootEntryNames(dirHandle);
      await state.worker.call("check_sd_root_clean", { entryNames });
      await prepareSdCard(dirHandle, (a, p) => state.worker.call(a, p));
      targetFileHandle = await getOrCreateFileAtRelPath(dirHandle, stagedFilename);
    }

    const res = await withCriticalOp(() =>
      state.worker.call(
        "stage_patched_brn",
        { file: state.fwFile, targetFileHandle },
        (fraction, label) => setProgress("install", true, fraction, label),
      ),
    );
    setProgress("install", false);

    state.stagedInstallBuild = res.build;
    state.stagedInstallReadback = res.readback;
    state.lastErrorCode = "NONE";

    if (res.mode === "direct_sd" && res.readback) {
      state.selectedMode = "tier2_2b";
      state.lastGate = "G6";
      state.lastGateOutcome = "pass";
      $("install-tech").textContent = [
        `Staged file:        ${stagedFilename} (${res.build.output_size.toLocaleString("en-US")} bytes)`,
        `Read-back SHA-256:  ${res.readback.sha256_hex}`,
        `Modified bytes:     ${res.build.modified_byte_count} bytes vs. official Ver. 2.00 (all checksums verified)`,
      ].join("\n");
      $("install-tech-wrap").hidden = false;
      showCallout(
        "install-stage-status",
        "ok",
        "Updated FPUPDATE.DAT written to SD card and verified byte-for-byte",
        `${safeEjectInstruction(state.env.os_family)} Then follow the checklist below: insert the card (with at least 1 GB free), make sure Service Mode option 14 (USB MODE) is enabled, freshly turn your X half on normally without opening the FIRMWARE menu yet, and connect USB-C.`,
        { showActions: false },
      );
    } else if (res.downloadBlob) {
      triggerBlobDownload(res.downloadBlob, stagedFilename);
      showCallout(
        "install-stage-status",
        "warn",
        `Copy ${stagedFilename} to your SD card, then re-read it to verify`,
        `Place the downloaded ${stagedFilename} at the top level of your prepared SD card (named exactly ${stagedFilename}, with no firmware.brn on the card), then click 'Re-read ${stagedFilename} from SD card…' above so x.5 can verify every byte before unlocking Step 2.`,
        { showActions: false },
      );
    }
    updateWizardChrome();
  } catch (err) {
    setProgress("install", false);
    if (isUserPickerCancel(err)) return;
    const friendly = recordError(err);
    showCallout("install-stage-status", "err", friendly.title, friendly.body, {
      showActions: false,
    });
    updateWizardChrome();
  }
}

async function handleManualInstallReadback(file) {
  if (!file || !state.stagedInstallBuild) return;
  state.stagedInstallReadback = null;
  try {
    requireExactSdFilename(file, state.constants.fpupdate_filename);
    const res = await state.worker.call(
      "verify_brn_readback",
      {
        file,
        expectedSha256Hex: state.stagedInstallBuild.output_brn_sha256_hex,
      },
      (fraction, label) => setProgress("install", true, fraction, label),
    );
    setProgress("install", false);
    state.stagedInstallReadback = res.readback;
    state.lastGate = "G6";
    state.lastGateOutcome = "pass";
    state.lastErrorCode = "NONE";
    showCallout(
      "install-stage-status",
      "ok",
      "SD card FPUPDATE.DAT verified byte-for-byte",
      `${safeEjectInstruction(state.env.os_family)} Confirm no firmware.brn is on the card, then follow the checklist below: insert the card (with at least 1 GB free), ensure Service Mode option 14 (USB MODE) is enabled, freshly turn your X half on normally without opening the FIRMWARE menu yet, and connect USB-C.`,
      { showActions: false },
    );
    updateWizardChrome();
  } catch (err) {
    setProgress("install", false);
    const friendly = err?.customFriendly
      ? ((state.lastErrorCode = err.customFriendly.code), err.customFriendly)
      : recordError(err);
    showCallout("install-stage-status", "err", friendly.title, friendly.body, {
      showActions: false,
    });
    updateWizardChrome();
  }
}

async function handleCommitInstallOnCamera() {
  if (!isInstallReadyToCommit()) return;
  try {
    if (!state.usb.isConnected()) {
      const ok = await connectCameraFor("install-final-status");
      if (!ok) return;
    }

    // `x5-core::evaluate_install_gates` re-verifies every safety gate (G1..G7) and the sealed
    // `manifest_sha256` before emitting the Path 2B USB command sequence.
    state.selectedMode = "tier2_2b";
    const decision = await state.worker.call("evaluate_and_plan_path_2b", {
      stock_witness: state.fwWitness,
      backup_manifest_json: state.backupSummary.manifest_json,
      tier0_receipt: state.tier0Receipt || null,
      bump_subversion: false,
      patched_build: state.stagedInstallBuild.receipt,
      sd_readback: state.stagedInstallReadback.receipt,
      battery_percent: state.constants.min_install_battery_percent,
      sd_free_headroom_bytes: state.constants.min_install_sd_headroom_bytes,
      fresh_boot_confirmed: true,
    });
    if (!decision.approved || !decision.poll_request) {
      state.lastGate = decision.failed_gate || "G6";
      state.lastGateOutcome = "fail";
      const gateErr = new Error(
        decision.error_message || "Installation was blocked by a safety check.",
      );
      gateErr.code = decision.error_code || "E_SD_READBACK_MISMATCH";
      throw gateErr;
    }
    state.lastGate = "G8";
    state.lastGateOutcome = "pass";
    const plan = {
      poll_request: decision.poll_request,
      steps: decision.steps,
    };

    await withCriticalOp(async () => {
      await state.usb.executePlan(plan, ({ fraction, stage }) =>
        setProgress("install", true, fraction, stage),
      );
    });
    setProgress("install", false);
    state.installCompleted = true;
    state.lastErrorCode = "NONE";
    $("btn-cleanup-sd").hidden = !state.fsAccessAvailable;
    $("btn-install-help").hidden = true;
    showCallout(
      "install-final-status",
      "ok",
      "Camera unlocked for this power-on — now run the update in your camera menu",
      "1) Unplug the USB-C cable while keeping your X half turned ON (do not power off and do not hold PLAY while powering on — turning it off clears this one-time unlock safely without changing anything). 2) On your camera, open MENU → SET UP → USER SETTING → FIRMWARE and confirm the update. 3) Leave the camera completely untouched (~90 seconds to 2 minutes) — do not touch the power switch, battery, or SD card until it finishes. 4) After it finishes, switch Service Mode option 14 (USB MODE) back to its factory default, power the camera off, remove FPUPDATE.DAT, EnableTest.txt, and X5_BACKUP from your SD card using the button below, then turn your X half on normally and take a test photo — every shot now saves your JPEG plus a matching .RAW file ready for Step 5.",
      { showActions: true },
    );
    updateWizardChrome();
  } catch (err) {
    setProgress("install", false);
    const friendly = recordError(err);
    $("btn-cleanup-sd").hidden = true;
    $("btn-install-help").hidden = false;
    showCallout("install-final-status", "err", friendly.title, friendly.body, {
      showActions: true,
    });
  }
}

async function handleCleanupSdAfterInstall() {
  if (!state.fsAccessAvailable) return;
  try {
    const dirHandle = await pickSdDirectory("readwrite");
    await withCriticalOp(async () => {
      await removeRootFilesCaseInsensitive(dirHandle, [
        "firmware.brn",
        "EnableTest.txt",
        "FPUPDATE.DAT",
      ]);
      await removeBackupStagingFolder(dirHandle);
    });
    showCallout(
      "install-final-status",
      "ok",
      "SD card cleaned up and ready for everyday shooting",
      `Temporary setup files were removed (your photos were untouched). ${safeEjectInstruction(state.env.os_family)}`,
      { showActions: false },
    );
  } catch (err) {
    if (isUserPickerCancel(err)) return;
    const friendly = recordError(err);
    $("btn-install-help").hidden = false;
    showCallout("install-final-status", "err", friendly.title, friendly.body, {
      showActions: true,
    });
  }
}

// =============================================================================
// Step 4B: Restore Original Fujifilm Firmware & Emergency Recovery SD Card
// =============================================================================
async function handleStageFactoryRestore() {
  if (!state.fwFile || !state.fwWitness) {
    showCallout(
      "restore-status",
      "warn",
      "Add official Fujifilm Ver. 2.00 FPUPDATE.DAT in Step 1 first",
      "Drop your official FPUPDATE.DAT in Step 1 so x.5 can verify it is authentic before placing it on your SD card.",
      { showActions: false },
    );
    return;
  }
  if (!state.fsAccessAvailable) {
    showCallout(
      "restore-status",
      "warn",
      "Copy your verified FPUPDATE.DAT to the top level of your SD card",
      "Remove any firmware.brn or EnableTest.txt from the card, copy your official FPUPDATE.DAT onto it, and click 'Verify FPUPDATE.DAT already on SD card…' to confirm every byte before running Fujifilm's PLAY update.",
      { showActions: false },
    );
    return;
  }

  try {
    const dirHandle = await pickSdDirectory("readwrite");
    await withCriticalOp(async () => {
      await removeRootFilesCaseInsensitive(dirHandle, [
        "firmware.brn",
        "FPUPDATE.DAT",
        "EnableTest.txt",
      ]);
      const entryNames = await listRootEntryNames(dirHandle);
      await state.worker.call("check_sd_root_clean", { entryNames });
      const targetFileHandle = await getOrCreateFileAtRelPath(
        dirHandle,
        state.constants.fpupdate_filename,
      );
      await state.worker.call(
        "stage_factory_restore",
        { file: state.fwFile, targetFileHandle },
        (fraction, label) => setProgress("restore", true, fraction, label),
      );
    });
    setProgress("restore", false);
    state.lastErrorCode = "NONE";
    showCallout(
      "restore-status",
      "ok",
      "Original Fujifilm Ver. 2.00 FPUPDATE.DAT verified on SD card",
      `${safeEjectInstruction(state.env.os_family)} Then hold PLAY while turning your X half on and select BODY → OK to return completely to original Fujifilm firmware.`,
      { showActions: false },
    );
  } catch (err) {
    setProgress("restore", false);
    if (isUserPickerCancel(err)) return;
    const friendly = recordError(err);
    showCallout("restore-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

async function handleVerifyRestoreFileOnSd(file) {
  if (!file) return;
  try {
    requireExactSdFilename(file, state.constants.fpupdate_filename);
    await state.worker.call(
      "verify_exact_readback",
      {
        file,
        expectedSize: state.constants.fpupdate_size,
        expectedSha256Hex: state.constants.stock_fpupdate_sha256,
      },
      (fraction, label) => setProgress("restore", true, fraction, label),
    );
    setProgress("restore", false);
    state.lastErrorCode = "NONE";
    showCallout(
      "restore-status",
      "ok",
      "Original Fujifilm Ver. 2.00 FPUPDATE.DAT verified on SD card",
      `Every single byte matches Fujifilm's official Ver. 2.00 release. Make sure no firmware.brn or EnableTest.txt is on the card, ${safeEjectInstruction(state.env.os_family).toLowerCase()} Then hold PLAY while powering on.`,
      { showActions: false },
    );
  } catch (err) {
    setProgress("restore", false);
    const friendly = err?.customFriendly
      ? ((state.lastErrorCode = err.customFriendly.code), err.customFriendly)
      : recordError(err);
    showCallout("restore-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

async function handleStageEmergencyRecovery(progressPrefix, statusBaseId) {
  if (!state.fwFile || !state.fwWitness) {
    showCallout(
      statusBaseId,
      "warn",
      "Add official Fujifilm Ver. 2.00 FPUPDATE.DAT in Step 1 first",
      "x.5 builds the emergency recovery file locally from your verified official Ver. 2.00 FPUPDATE.DAT.",
      { showActions: false },
    );
    return;
  }

  try {
    let targetFileHandle = null;
    if (state.fsAccessAvailable) {
      const dirHandle = await pickSdDirectory("readwrite");
      await removeRootFilesCaseInsensitive(dirHandle, [
        "firmware.brn",
        "FPUPDATE.DAT",
        "EnableTest.txt",
      ]);
      const entryNames = await listRootEntryNames(dirHandle);
      await state.worker.call("check_sd_root_clean", { entryNames });
      targetFileHandle = await getOrCreateFileAtRelPath(
        dirHandle,
        state.constants.recovery_brn_filename,
      );
    }

    const res = await withCriticalOp(() =>
      state.worker.call(
        "stage_recovery_brn",
        { file: state.fwFile, targetFileHandle },
        (fraction, label) => setProgress(progressPrefix, true, fraction, label),
      ),
    );
    setProgress(progressPrefix, false);
    state.lastErrorCode = "NONE";

    if (res.mode === "direct_sd" && res.readback) {
      state.recoveryCardVerified = true;
      $("btn-verify-emergency-file").hidden = true;
      showCallout(
        statusBaseId,
        "ok",
        "Emergency recovery SD card written and verified byte-for-byte",
        `Confirm this card is formatted as FAT32 (32 GB or smaller SDHC — not exFAT). ${safeEjectInstruction(state.env.os_family)} Store it separately from your everyday shooting card, and delete firmware.brn immediately after any recovery run.`,
        { showActions: false },
      );
    } else if (res.downloadBlob) {
      state.pendingEmergencyBuild = res.build;
      $("btn-verify-emergency-file").hidden = false;
      triggerBlobDownload(res.downloadBlob, state.constants.recovery_brn_filename);
      showCallout(
        statusBaseId,
        "warn",
        "Copy firmware.brn to a clean FAT32 SD card, then re-read to verify",
        "Place firmware.brn at the top level of a FAT32 SD card (32 GB or smaller), then click 'Re-read recovery firmware.brn from SD card…' to confirm every byte.",
        { showActions: false },
      );
    }
    updateWizardChrome();
  } catch (err) {
    setProgress(progressPrefix, false);
    if (isUserPickerCancel(err)) return;
    const friendly = recordError(err);
    showCallout(statusBaseId, "err", friendly.title, friendly.body, { showActions: true });
  }
}

async function handleVerifyEmergencyFile(file) {
  if (!file || !state.pendingEmergencyBuild) return;
  try {
    requireExactSdFilename(file, state.constants.recovery_brn_filename);
    await state.worker.call(
      "verify_brn_readback",
      {
        file,
        expectedSha256Hex: state.pendingEmergencyBuild.output_brn_sha256_hex,
      },
      (fraction, label) => setProgress("restore", true, fraction, label),
    );
    setProgress("restore", false);
    state.recoveryCardVerified = true;
    state.pendingEmergencyBuild = null;
    $("btn-verify-emergency-file").hidden = true;
    state.lastErrorCode = "NONE";
    showCallout(
      "restore-status",
      "ok",
      "Emergency recovery SD card verified byte-for-byte",
      `${safeEjectInstruction(state.env.os_family)} Insert into the camera with a fresh battery and turn it on; leave it untouched for 3–5 minutes, then remove firmware.brn from the card afterwards.`,
      { showActions: false },
    );
    updateWizardChrome();
  } catch (err) {
    setProgress("restore", false);
    const friendly = err?.customFriendly
      ? ((state.lastErrorCode = err.customFriendly.code), err.customFriendly)
      : recordError(err);
    showCallout("restore-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

async function handleRestoreCalibration() {
  if (!state.backupSummary?.manifest_json) {
    showCallout(
      "restore-status",
      "warn",
      "Load your saved Step 3 safety backup .zip first",
      "Open Step 3 and choose 'Verify existing backup .zip…', then return here.",
      { showActions: false },
    );
    return;
  }
  try {
    if (!state.usb.isConnected()) {
      const ok = await connectCameraFor("restore-status");
      if (!ok) return;
    }
    const plan = await state.worker.call("plan_hdr3_restore_usb", {
      manifestJson: state.backupSummary.manifest_json,
    });
    await withCriticalOp(async () => {
      await state.usb.executePlan(plan, ({ fraction, stage }) =>
        setProgress("restore", true, fraction, stage),
      );
    });
    setProgress("restore", false);
    state.lastErrorCode = "NONE";
    showCallout(
      "restore-status",
      "ok",
      "Camera factory calibration files restored",
      "Turn your camera off and back on, then take a test photo to confirm everything looks normal.",
      { showActions: false },
    );
  } catch (err) {
    setProgress("restore", false);
    const friendly = recordError(err);
    showCallout("restore-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

// =============================================================================
// Step 5: Offline Calibrated RAW -> Adobe DNG 1.4 Converter
// =============================================================================
function renderCalibrationCard() {
  const cal = state.calibration;
  const heading = $("cal-heading");
  const badge = $("cal-badge");
  const body = $("cal-body");
  const forgetBtn = $("btn-forget-cal");
  const loadBtn = $("btn-load-cal");
  const warpChk = $("chk-dng-warp");

  if (cal && cal.lsciqBytes) {
    const hasWarp = Boolean(cal.leniqBytes);
    heading.textContent = cal.hasCalibratedLsc
      ? "Your camera's factory lens calibration is loaded"
      : "Camera calibration file loaded";
    badge.className = cal.hasCalibratedLsc ? "tag tag-ok" : "tag";
    badge.textContent = cal.hasCalibratedLsc
      ? hasWarp
        ? "Lens shading + distortion ready"
        : "Per-camera lens shading ready"
      : "Generic lens table";
    body.textContent = cal.hasCalibratedLsc
      ? "Every converted DNG automatically receives your X half's own factory corner-shading profile alongside calibrated color and highlight accuracy. Remembered locally in this browser — even offline."
      : "Calibration archive loaded locally in this browser. Standard X half color profile is active.";
    loadBtn.textContent = "Switch camera backup…";
    forgetBtn.hidden = false;
    warpChk.disabled = !hasWarp;
    if (!hasWarp) warpChk.checked = false;
  } else {
    heading.textContent = "Standard X half color profile ready";
    badge.className = "tag";
    badge.textContent = "Neutral lens profile";
    body.textContent =
      "You can convert RAW photos right away. If you add your Step 3 safety backup .zip (or LSCIQ.BIN) once, x.5 remembers your camera's exact factory lens-shading calibration in this browser for accurate corner brightness on every photo.";
    loadBtn.textContent = "Add camera backup .zip or calibration…";
    forgetBtn.hidden = true;
    warpChk.checked = false;
    warpChk.disabled = true;
  }
}

async function handleCalibrationFileSelected(file) {
  if (!file) return;
  try {
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".zip")) {
      const res = await state.worker.call(
        "import_backup_zip",
        { file, calibrationOnly: true },
        (fraction, label) => setProgress("dng", true, fraction, label),
      );
      setProgress("dng", false);
      await persistAndApplyCalibration(res.calibration);
      showCallout(
        "dng-status",
        "ok",
        "Camera lens calibration loaded and remembered",
        "Your X half's per-camera lens calibration is now saved locally in this browser and will be applied automatically whenever you convert RAW photos.",
        { showActions: false },
      );
      return;
    }

    const parsed = await state.worker.call("inspect_calibration_file", { file });
    if (parsed.kind === "lsciq") {
      const merged = {
        cameraFingerprint: state.calibration?.cameraFingerprint || parsed.summary.sha256,
        hasCalibratedLsc: parsed.summary.has_calibrated_per_unit,
        lsciqBytes: parsed.bytes,
        leniqBytes: state.calibration?.leniqBytes || null,
        deftpxl0Bytes: state.calibration?.deftpxl0Bytes || null,
        deftpxl1Bytes: state.calibration?.deftpxl1Bytes || null,
        bpcapBytes: state.calibration?.bpcapBytes || null,
        manifestJson: state.calibration?.manifestJson || null,
      };
      await persistAndApplyCalibration(merged);
      showCallout(
        "dng-status",
        "ok",
        "Lens-shading calibration loaded and remembered",
        "Your camera's lens-shading tables were verified and saved in this browser.",
        { showActions: false },
      );
    } else if (parsed.kind === "leniq") {
      if (!state.calibration?.lsciqBytes) {
        showCallout(
          "dng-status",
          "warn",
          "Add your backup .zip or LSCIQ.BIN first",
          "Lens distortion calibration was verified — add your backup .zip or LSCIQ.BIN as well to save the complete lens profile.",
          { showActions: false },
        );
        return;
      }
      await persistAndApplyCalibration({
        ...state.calibration,
        leniqBytes: parsed.bytes,
      });
      showCallout(
        "dng-status",
        "ok",
        "Lens distortion profile added",
        "You can now enable optional lens distortion correction whenever converting photos.",
        { showActions: false },
      );
    }
  } catch (err) {
    setProgress("dng", false);
    const friendly = recordError(err);
    showCallout("dng-status", "err", friendly.title, friendly.body, { showActions: true });
  }
}

async function handleForgetCalibration() {
  state.calibration = null;
  try {
    await clearAllCameraProfiles();
  } catch {
    // Ignore cleanup errors when storage is disabled.
  }
  renderCalibrationCard();
  updateWizardChrome();
  showCallout(
    "dng-status",
    "ok",
    "Saved camera calibration removed from this browser",
    "You can still convert RAW photos with the standard profile or add a backup .zip again anytime.",
    { showActions: false },
  );
}

function ingestPhotoEntries(entries) {
  // Pair `.RAW` captures with same-stem `.JPG`/`.JPEG` (EXIF) and `.DAK` (dark frame).
  const byKey = new Map();
  for (const existing of state.dngQueue) {
    byKey.set(existing.key, existing);
  }
  const pendingSidecars = new Map();

  for (const item of entries) {
    const file = item.file;
    const baseName = String(item.name || file.name || "")
      .split(/[\\/]/)
      .pop();
    const dot = baseName.lastIndexOf(".");
    if (dot <= 0) continue;
    const ext = baseName.slice(dot + 1).toLowerCase();
    const stem = stemOf(baseName);
    const key = item.groupKey || stem.toUpperCase();

    let bucket = pendingSidecars.get(key);
    if (!bucket) {
      bucket = { rawFile: null, rawName: null, jpgFile: null, dakFile: null, stem };
      pendingSidecars.set(key, bucket);
    }
    if (ext === "raw") {
      bucket.rawFile = file;
      bucket.rawName = baseName;
      bucket.stem = stem;
    } else if (ext === "jpg" || ext === "jpeg") {
      bucket.jpgFile = file;
    } else if (ext === "dak") {
      bucket.dakFile = file;
    }
  }

  let addedOrUpdated = 0;
  for (const [key, bucket] of pendingSidecars.entries()) {
    const existing = byKey.get(key);
    if (existing) {
      if (bucket.rawFile) {
        existing.rawFile = bucket.rawFile;
        existing.rawName = bucket.rawName;
        existing.status = "queued";
        existing.note = "";
        existing.dngBlob = null;
      }
      if (bucket.jpgFile) existing.jpgFile = bucket.jpgFile;
      if (bucket.dakFile) existing.dakFile = bucket.dakFile;
      addedOrUpdated += 1;
    } else if (bucket.rawFile) {
      byKey.set(key, {
        key,
        stem: bucket.stem,
        rawName: bucket.rawName,
        dngName: `${bucket.stem}.DNG`,
        rawFile: bucket.rawFile,
        jpgFile: bucket.jpgFile,
        dakFile: bucket.dakFile,
        status: "queued",
        note: "",
        dngBlob: null,
      });
      addedOrUpdated += 1;
    }
  }

  state.dngQueue = Array.from(byKey.values()).sort((a, b) =>
    a.rawName.localeCompare(b.rawName, "en", { numeric: true }),
  );
  renderDngQueue();

  if (addedOrUpdated === 0) {
    showCallout(
      "dng-status",
      "warn",
      "No .RAW photos found in that selection",
      "Select one or more DSCFxxxx.RAW files (and optionally their matching .JPG files) from your X half's SD card.",
      { showActions: false },
    );
  } else {
    $("dng-status").hidden = true;
  }
}

function renderDngQueue() {
  const wrap = $("dng-queue-wrap");
  const list = $("dng-queue-list");
  const count = state.dngQueue.length;
  wrap.hidden = count === 0;
  $("btn-clear-dng").hidden = count === 0 || state.dngRunning;
  $("btn-convert-all").disabled = count === 0 || state.dngRunning;
  $("btn-convert-all").textContent =
    count <= 1 ? "Convert to DNG" : `Convert ${count} photos to DNG`;

  if (count === 0) {
    list.replaceChildren();
    return;
  }

  const doneCount = state.dngQueue.filter((q) => q.status === "done").length;
  const skippedCount = state.dngQueue.filter((q) => q.status === "skipped").length;
  $("dng-queue-summary").textContent =
    doneCount > 0 || skippedCount > 0
      ? `${doneCount} converted${skippedCount ? ` · ${skippedCount} skipped` : ""} of ${count}`
      : `${count} ${count === 1 ? "photo" : "photos"} ready`;

  const fragment = document.createDocumentFragment();
  for (const item of state.dngQueue) {
    const li = document.createElement("li");
    li.className = "queue-row";

    const main = document.createElement("div");
    main.className = "queue-main";

    const name = document.createElement("span");
    name.className = "queue-name";
    name.textContent = `${item.rawName} → ${item.dngName}`;
    main.appendChild(name);

    const sub = document.createElement("span");
    sub.className = "queue-sub";
    const extras = [formatMegabytes(item.rawFile.size)];
    if (item.jpgFile) extras.push("camera settings from .JPG");
    if (item.dakFile) extras.push("dark frame paired");
    if (item.note) extras.push(item.note);
    sub.textContent = extras.join(" · ");
    main.appendChild(sub);

    const right = document.createElement("div");
    right.className = "queue-right";

    const tag = document.createElement("span");
    if (item.status === "done") {
      tag.className = "tag tag-ok";
      tag.textContent = "Verified DNG";
    } else if (item.status === "working") {
      tag.className = "tag tag-warn";
      tag.textContent = "Converting…";
    } else if (item.status === "skipped") {
      tag.className = "tag";
      tag.textContent = "Already converted";
    } else if (item.status === "error") {
      tag.className = "tag tag-err";
      tag.textContent = "Check file";
    } else {
      tag.className = "tag";
      tag.textContent = "Ready";
    }
    right.appendChild(tag);

    if (item.dngBlob) {
      const dl = document.createElement("button");
      dl.type = "button";
      dl.className = "btn btn-sm";
      dl.textContent = "Save .DNG";
      dl.addEventListener("click", () => triggerBlobDownload(item.dngBlob, item.dngName));
      right.appendChild(dl);
    }

    li.append(main, right);
    fragment.appendChild(li);
  }
  list.replaceChildren(fragment);
}

async function handlePickDngOutDir() {
  if (!state.fsAccessAvailable) return;
  try {
    const dir = await pickSdDirectory("readwrite");
    state.dngOutDirHandle = dir;
    const lbl = $("dng-outdir-label");
    lbl.textContent = "Saving directly to chosen folder";
    lbl.hidden = false;
  } catch (err) {
    if (!isUserPickerCancel(err)) {
      const friendly = recordError(err);
      showCallout("dng-status", "err", friendly.title, friendly.body, { showActions: true });
    }
  }
}

async function runDngBatchConversion() {
  if (state.dngRunning || state.dngQueue.length === 0) return;

  state.dngRunning = true;
  state.dngCancelRequested = false;
  $("btn-cancel-dng").hidden = state.dngQueue.length <= 1;
  $("dng-status").hidden = true;
  renderDngQueue();

  const skipExisting = $("chk-dng-skip-existing").checked;
  const subtractDak = $("chk-dng-dak").checked;
  const embedWarp = $("chk-dng-warp").checked && Boolean(state.calibration?.leniqBytes);
  const total = state.dngQueue.length;
  let converted = 0;
  let skipped = 0;
  let failed = 0;

  try {
    for (let i = 0; i < total; i += 1) {
      if (state.dngCancelRequested) break;
      const item = state.dngQueue[i];

      if (
        state.dngOutDirHandle &&
        skipExisting &&
        (await fileExistsInDirectory(state.dngOutDirHandle, item.dngName))
      ) {
        item.status = "skipped";
        item.note = "kept existing .DNG";
        skipped += 1;
        setProgress("dng", true, (i + 1) / total, `Skipped ${item.dngName} (already exists)`);
        renderDngQueue();
        continue;
      }

      item.status = "working";
      item.note = "";
      item.dngBlob = null;
      renderDngQueue();

      try {
        const res = await state.worker.call(
          "convert_raw_to_dng",
          {
            rawFile: item.rawFile,
            rawName: item.rawName,
            dakFile: subtractDak ? item.dakFile : null,
            jpgFile: item.jpgFile,
            lsciqBytes: state.calibration?.lsciqBytes || null,
            leniqBytes: embedWarp ? state.calibration?.leniqBytes : null,
            subtractDak,
            embedWarp,
          },
          (subFrac) =>
            setProgress(
              "dng",
              true,
              (i + subFrac) / total,
              `Converting photo ${i + 1} of ${total} (${item.rawName})…`,
            ),
        );

        const s = res.summary;
        const profileNote = s.lsc_table_applied
          ? `per-camera lens shading (${s.lsc_table_applied})`
          : "neutral lens profile";

        if (state.dngOutDirHandle) {
          await writeDngToDirectory(state.dngOutDirHandle, item.dngName, res.dngBytes);
          item.dngBlob = null; // Release immediately so 500-photo batches stay bounded in memory.
          item.note = `${s.active_width}×${s.active_height} · ${profileNote} · saved to folder`;
        } else {
          const blob = new Blob([res.dngBytes], { type: "image/x-adobe-dng" });
          triggerBlobDownload(blob, item.dngName);
          // Retain individual re-save button only for small selections so large batches stay lean.
          item.dngBlob = total <= 8 ? blob : null;
          item.note = `${s.active_width}×${s.active_height} · ${profileNote}`;
        }
        item.status = "done";
        converted += 1;
      } catch (err) {
        const friendly = recordError(err);
        item.status = "error";
        item.note = friendly.title;
        failed += 1;
      }
      renderDngQueue();
    }
  } finally {
    state.dngRunning = false;
    $("btn-cancel-dng").hidden = true;
    setProgress("dng", false);
    renderDngQueue();
  }

  if (failed === 0 && !state.dngCancelRequested) {
    state.lastErrorCode = "NONE";
    const calTip = state.calibration?.hasCalibratedLsc
      ? "Each file was verified losslessly with your camera's factory lens profile applied."
      : "Each file was verified losslessly and is ready to open in Lightroom, Capture One, or Apple Photos. (Tip: add your Step 3 backup .zip above anytime for per-camera corner-brightness calibration.)";
    showCallout(
      "dng-status",
      "ok",
      converted === 1
        ? "1 photo converted to Adobe DNG"
        : `${converted} photos converted to Adobe DNG${skipped ? ` (${skipped} already existed)` : ""}`,
      calTip,
      { showActions: false },
    );
  } else if (state.dngCancelRequested) {
    showCallout(
      "dng-status",
      "warn",
      "Batch stopped",
      `Converted ${converted} of ${total} photos before stopping. Your original files were untouched.`,
      { showActions: false },
    );
  } else {
    showCallout(
      "dng-status",
      "err",
      `Converted ${converted} of ${total} photos (${failed} could not be converted)`,
      "Check the highlighted rows below, or click 'Get help with this issue' to copy a diagnostic summary.",
      { showActions: true },
    );
  }
}

// =============================================================================
// Privacy-First Help & Diagnostics Modal (SPEC.md §8.6)
// =============================================================================
let currentDiagBundle = null;

async function refreshHelpDialogPreview() {
  if (!state.worker) return;
  const category = $("help-category-select").value || "bug-report";
  const includeDiag = $("chk-include-diag").checked;
  currentDiagBundle = await state.worker.call(
    "build_diagnostics",
    buildDiagInput({
      category,
      include_diagnostics: includeDiag,
    }),
  );

  const hasPreview =
    includeDiag || (category === "firmware-support" && Boolean(state.unsupportedReport));
  $("help-preview").textContent = hasPreview
    ? currentDiagBundle.preview_text
    : "No technical summary will be attached — clicking Open GitHub report opens a blank issue template.";
  $("btn-copy-diag").disabled = !hasPreview;
  $("btn-github-diag").href = currentDiagBundle.github_issue_url;

  const fallbackBtn = $("btn-fallback-diag");
  if (currentDiagBundle.fallback_url) {
    fallbackBtn.textContent =
      currentDiagBundle.fallback_kind === "mailto" ? "Send by email" : "Send without GitHub";
    fallbackBtn.href = currentDiagBundle.fallback_url;
    fallbackBtn.hidden = false;
  } else {
    fallbackBtn.hidden = true;
  }
}

let windowsDiagBundle = null;

async function configureWindowsBanner() {
  const banner = $("windows-banner");
  if (!banner) return;
  try {
    windowsDiagBundle = await state.worker.call(
      "build_diagnostics",
      buildDiagInput({ category: "windows-support", include_diagnostics: true }),
    );
    $("btn-windows-request-github").href = windowsDiagBundle.github_issue_url;
    const fb = $("btn-windows-fallback");
    if (windowsDiagBundle.fallback_url) {
      fb.textContent =
        windowsDiagBundle.fallback_kind === "mailto"
          ? "Request by email (no account)"
          : "Request without GitHub";
      fb.href = windowsDiagBundle.fallback_url;
      fb.hidden = false;
    } else {
      fb.hidden = true;
    }
  } catch {
    // Keep static pre-filled windows-support.yml href if worker call ever fails.
  }
  banner.hidden = false;
}

async function openHelpDialog(preferredCategory = null) {
  $("help-copy-feedback").textContent = "";
  const offlineNote = $("help-offline-note");
  if (offlineNote) {
    offlineNote.hidden = typeof navigator === "undefined" || navigator.onLine !== false;
  }
  const defaultCategory =
    preferredCategory ||
    (state.lastErrorCode === "E_FW_UNSUPPORTED_VERSION"
      ? "firmware-support"
      : state.isWindows
        ? "windows-support"
        : "bug-report");
  $("help-category-select").value = defaultCategory;
  await refreshHelpDialogPreview();
  const dialog = $("help-dialog");
  if (typeof dialog.showModal === "function") {
    if (!dialog.open) dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
}

function closeHelpDialog() {
  const dialog = $("help-dialog");
  if (typeof dialog.close === "function" && dialog.open) {
    dialog.close();
  } else {
    dialog.removeAttribute("open");
  }
}

// =============================================================================
// Drag-and-drop wiring & event bindings
// =============================================================================
function bindDropzone(el, onFiles) {
  el.addEventListener("dragenter", (e) => {
    e.preventDefault();
    el.classList.add("is-dragover");
  });
  el.addEventListener("dragover", (e) => {
    e.preventDefault();
    el.classList.add("is-dragover");
  });
  el.addEventListener("dragleave", (e) => {
    if (!el.contains(e.relatedTarget)) {
      el.classList.remove("is-dragover");
    }
  });
  el.addEventListener("drop", (e) => {
    e.preventDefault();
    el.classList.remove("is-dragover");
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0) onFiles(files);
  });
}

function bindUiEvents() {
  // Step tabs + Left/Right arrow navigation
  for (const s of STEPS) {
    const tab = $(`tab-${s}`);
    tab.addEventListener("click", () => selectStep(s));
    tab.addEventListener("keydown", (e) => {
      const idx = STEPS.indexOf(s);
      if (e.key === "ArrowRight") {
        e.preventDefault();
        const next = STEPS[(idx + 1) % STEPS.length];
        $(`tab-${next}`).focus();
        selectStep(next);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        const prev = STEPS[(idx - 1 + STEPS.length) % STEPS.length];
        $(`tab-${prev}`).focus();
        selectStep(prev);
      }
    });
  }

  for (const btn of document.querySelectorAll("[data-goto]")) {
    btn.addEventListener("click", () => selectStep(btn.getAttribute("data-goto")));
  }

  $("btn-banner-dng").addEventListener("click", () => selectStep("convert"));

  // Step 1
  $("btn-pick-fw").addEventListener("click", () => $("input-fw-file").click());
  $("input-fw-file").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) handleFirmwareFileSelected(file);
  });
  bindDropzone($("fw-dropzone"), (files) => handleFirmwareFileSelected(files[0]));

  $("btn-copy-fw-report").addEventListener("click", async () => {
    const text = state.unsupportedDiag?.preview_text || "";
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    $("btn-copy-fw-report").textContent = ok ? "Copied report" : "Select preview below to copy";
    setTimeout(() => {
      $("btn-copy-fw-report").textContent = "Copy version report";
    }, 2500);
  });

  $("btn-prep-sd").addEventListener("click", () => handlePrepareSdWithDirtyCapture());
  $("btn-prep-sd-clean").addEventListener("click", () =>
    handlePrepareSdClick({ cleanExisting: true }),
  );
  $("btn-download-prep").addEventListener("click", () => handleManualDownloadPrep());

  // Step 2
  $("btn-trial-connect").addEventListener("click", () => connectCameraFor("trial-status"));
  $("btn-trial-enable").addEventListener("click", () =>
    runTrial({ enable: true, triggerCapture: false }),
  );
  $("btn-trial-snap").addEventListener("click", () =>
    runTrial({ enable: true, triggerCapture: true }),
  );
  $("btn-trial-disable").addEventListener("click", () =>
    runTrial({ enable: false, triggerCapture: false }),
  );
  $("btn-pick-trial-raw").addEventListener("click", () => $("input-trial-raw").click());
  $("input-trial-raw").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) handleVerifyTrialRaw(file);
  });

  // Step 3
  $("btn-backup-connect").addEventListener("click", () => connectCameraFor("backup-status"));
  $("btn-backup-dump").addEventListener("click", () =>
    runCameraBackupDump({ useLinux5Fallback: false }),
  );
  $("btn-backup-retry-alt").addEventListener("click", () =>
    runCameraBackupDump({ useLinux5Fallback: true }),
  );
  $("btn-backup-pack").addEventListener("click", () => handleVerifyAndSaveBackupFromSd());
  $("btn-backup-prepare-recovery").addEventListener("click", () =>
    handleStageEmergencyRecovery("backup", "backup-status"),
  );
  $("chk-backup-saved").addEventListener("change", (e) => {
    state.backupAcked = Boolean(e.target.checked && state.backupSummary);
    updateWizardChrome();
  });
  $("btn-import-backup-zip").addEventListener("click", () => $("input-backup-zip").click());
  $("input-backup-zip").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) handleImportExistingBackupZip(file);
  });

  // Step 4 mode switch, Install, and Restore
  $("mode-btn-install").addEventListener("click", () => {
    setInstallMode("install");
    selectStep("install");
  });
  $("mode-btn-restore").addEventListener("click", () => {
    setInstallMode("restore");
    selectStep("install");
  });

  $("btn-stage-install").addEventListener("click", () => handleStageInstallToSd());
  $("btn-verify-staged-brn").addEventListener("click", () => $("input-readback-brn").click());
  $("input-readback-brn").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) handleManualInstallReadback(file);
  });
  $("chk-battery-ready").addEventListener("change", () => updateWizardChrome());
  $("btn-install-connect").addEventListener("click", () =>
    connectCameraFor("install-final-status"),
  );
  $("btn-run-install").addEventListener("click", () => handleCommitInstallOnCamera());
  $("btn-cleanup-sd").addEventListener("click", () => handleCleanupSdAfterInstall());

  $("btn-stage-restore").addEventListener("click", () => handleStageFactoryRestore());
  $("btn-verify-restore-file").addEventListener("click", () => $("input-restore-readback").click());
  $("input-restore-readback").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) handleVerifyRestoreFileOnSd(file);
  });
  $("btn-stage-emergency").addEventListener("click", () =>
    handleStageEmergencyRecovery("restore", "restore-status"),
  );
  $("btn-verify-emergency-file").addEventListener("click", () =>
    $("input-emergency-readback").click(),
  );
  $("input-emergency-readback").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) handleVerifyEmergencyFile(file);
  });
  $("btn-restore-connect").addEventListener("click", () => connectCameraFor("restore-status"));
  $("btn-restore-calibration").addEventListener("click", () => handleRestoreCalibration());

  // Step 5
  $("btn-load-cal").addEventListener("click", () => $("input-cal-file").click());
  $("input-cal-file").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) handleCalibrationFileSelected(file);
  });
  $("btn-forget-cal").addEventListener("click", () => handleForgetCalibration());

  $("btn-pick-raw-files").addEventListener("click", () => $("input-raw-files").click());
  $("input-raw-files").addEventListener("change", (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (files.length > 0) {
      ingestPhotoEntries(files.map((file) => ({ file, name: file.name })));
    }
  });
  bindDropzone($("dng-dropzone"), (files) =>
    ingestPhotoEntries(files.map((file) => ({ file, name: file.name }))),
  );
  $("btn-pick-raw-sd").addEventListener("click", async () => {
    try {
      const dir = await pickSdDirectory("read");
      const found = await scanPhotoDirectoryReadOnly(dir);
      ingestPhotoEntries(found);
    } catch (err) {
      if (!isUserPickerCancel(err)) {
        const friendly = recordError(err);
        showCallout("dng-status", "err", friendly.title, friendly.body, { showActions: true });
      }
    }
  });
  $("btn-pick-dng-outdir").addEventListener("click", () => handlePickDngOutDir());
  $("btn-convert-all").addEventListener("click", () => runDngBatchConversion());
  $("btn-cancel-dng").addEventListener("click", () => {
    state.dngCancelRequested = true;
  });
  $("btn-clear-dng").addEventListener("click", () => {
    if (state.dngRunning) return;
    state.dngQueue = [];
    $("dng-status").hidden = true;
    renderDngQueue();
  });

  // Help & Diagnostics modal triggers (header, footer, and every inline error callout)
  for (const id of [
    "btn-open-help",
    "btn-footer-help",
    "btn-global-error-help",
    "btn-fw-err-help",
    "btn-sd-prep-help",
    "btn-trial-help",
    "btn-backup-help",
    "btn-install-help",
    "btn-restore-help",
    "btn-dng-help",
  ]) {
    $(id)?.addEventListener("click", () => openHelpDialog());
  }
  $("btn-windows-dng")?.addEventListener("click", () => selectStep("convert"));
  $("btn-windows-copy-diag")?.addEventListener("click", async () => {
    const bundle =
      windowsDiagBundle ||
      (await state.worker.call(
        "build_diagnostics",
        buildDiagInput({ category: "windows-support", include_diagnostics: true }),
      ));
    const ok = await copyTextToClipboard(bundle.preview_text || "");
    const note = $("windows-banner-note");
    if (note) {
      note.textContent = ok
        ? "Copied non-personal Windows setup summary to your clipboard — paste it into any message, or open GitHub above (free account required)."
        : "Could not access clipboard automatically — click Feedback at top right to view and select the summary.";
    }
  });
  $("btn-banner-copy-link")?.addEventListener("click", async () => {
    const cleanUrl = `${window.location.origin}${window.location.pathname}`;
    const ok = await copyTextToClipboard(cleanUrl);
    const btn = $("btn-banner-copy-link");
    if (btn && ok) {
      btn.textContent = "Link copied";
      setTimeout(() => {
        btn.textContent = "Copy page link";
      }, 2200);
    }
  });
  $("btn-close-help").addEventListener("click", () => closeHelpDialog());
  $("help-dialog").addEventListener("click", (e) => {
    if (e.target === $("help-dialog")) closeHelpDialog();
  });
  $("help-category-select").addEventListener("change", () => refreshHelpDialogPreview());
  $("chk-include-diag").addEventListener("change", () => refreshHelpDialogPreview());
  $("btn-copy-diag").addEventListener("click", async () => {
    if (!currentDiagBundle?.preview_text) return;
    const ok = await copyTextToClipboard(currentDiagBundle.preview_text);
    $("help-copy-feedback").textContent = ok
      ? "Copied to clipboard. You can paste it into a GitHub issue or email."
      : "Could not access the clipboard automatically — select and copy the text box above.";
  });

  // Safe, user-initiated Service Worker upgrade (never reloads mid-USB/SD/DNG operation)
  $("btn-sw-update").addEventListener("click", () => {
    if (state.criticalOpActive || state.dngRunning || !state.waitingSw) return;
    navigator.serviceWorker.addEventListener(
      "controllerchange",
      () => window.location.reload(),
      { once: true },
    );
    state.waitingSw.postMessage({ type: "SKIP_WAITING" });
  });

  // PWA installability & connectivity badges
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    state.deferredInstallPrompt = event;
    $("btn-install-pwa").hidden = false;
  });
  $("btn-install-pwa").addEventListener("click", async () => {
    const promptEvent = state.deferredInstallPrompt;
    if (!promptEvent) return;
    state.deferredInstallPrompt = null;
    $("btn-install-pwa").hidden = true;
    await promptEvent.prompt();
  });
  window.addEventListener("appinstalled", () => {
    state.deferredInstallPrompt = null;
    $("btn-install-pwa").hidden = true;
  });
  window.addEventListener("online", () =>
    updateOfflinePill(Boolean(navigator.serviceWorker?.controller)),
  );
  window.addEventListener("offline", () => updateOfflinePill(true));

  // Protect in-flight USB / SD writes from accidental tab close
  window.addEventListener("beforeunload", (event) => {
    if (state.criticalOpActive) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  window.addEventListener("hashchange", () => {
    const h = window.location.hash.replace(/^#/, "");
    if (h) selectStep(h, { updateHash: false });
  });
}

async function registerServiceWorker() {
  if (
    typeof window === "undefined" ||
    !window.isSecureContext ||
    !("serviceWorker" in navigator)
  ) {
    return;
  }
  try {
    const reg = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    const surfaceWaiting = (sw) => {
      if (!sw) return;
      state.waitingSw = sw;
      $("btn-sw-update").hidden = false;
    };
    if (reg.waiting && navigator.serviceWorker.controller) {
      surfaceWaiting(reg.waiting);
    }
    reg.addEventListener("updatefound", () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          surfaceWaiting(installing);
        }
      });
    });
    if (reg.active || navigator.serviceWorker.controller) {
      updateOfflinePill(true);
    }
    navigator.serviceWorker.ready.then(() => updateOfflinePill(true));
  } catch {
    // App continues to work fully online even if a browser blocks Service Worker registration.
  }
}

async function boot() {
  // Stamp static links & release metadata from `config.js`.
  $("link-footer-repo").href = SITE_CONFIG.repoUrl;
  $("link-banner-cli").href = SITE_CONFIG.repoUrl;
  if ($("link-windows-issues")) {
    $("link-windows-issues").href = SITE_CONFIG.windowsTrackingUrl;
  }
  const commitSuffix =
    SITE_CONFIG.gitCommit && SITE_CONFIG.gitCommit !== "dev" ? ` (${SITE_CONFIG.gitCommit})` : "";
  const displayVer = SITE_CONFIG.appVersion.startsWith("v")
    ? SITE_CONFIG.appVersion
    : `v${SITE_CONFIG.appVersion}`;
  $("footer-version").textContent = `x.5 ${displayVer}${commitSuffix} · MIT License`;

  bindUiEvents();
  registerServiceWorker();

  try {
    state.worker = new WasmWorkerClient(new URL("./worker.js", import.meta.url));
    const init = await state.worker.call("init");
    state.constants = init.constants;
    state.registry = init.registry;

    if (Array.isArray(init.registry) && init.registry.length > 0) {
      const supported = init.registry.map((r) => `Ver. ${r.fuji_display_version}`).join(", ");
      $("hero-supported-fw").textContent = `Supports X half ${supported}`;
    }

    state.usb = new CameraUsbController({
      usbSpec: init.constants.usb,
      parseGDbg: (bytes) => state.worker.call("parse_g_dbg", { bytes }),
      onStateChange: (connected, info) => updateUsbPill(connected, info),
    });

    await detectEnvironment();

    // Restore most-recent saved per-camera calibration from IndexedDB for instant offline DNG use.
    try {
      const profiles = await listCameraProfiles();
      if (profiles.length > 0) {
        const saved = await getCameraProfile(profiles[0].cameraFingerprint);
        if (saved && saved.lsciqBytes) {
          state.calibration = saved;
        }
      }
    } catch {
      // IndexedDB unavailable (e.g. strict private mode); continue cleanly.
    }
    renderCalibrationCard();

    const initialHash = window.location.hash.replace(/^#/, "");
    selectStep(initialHash || "prepare", { updateHash: false });
    document.documentElement.dataset.x5Ready = "1";
  } catch (err) {
    const friendly = recordError(err);
    $("global-error-title").textContent = "This browser could not start the x.5 engine";
    $("global-error-body").textContent = `${friendly.body} Make sure you're using a current version of Google Chrome, Microsoft Edge, Safari, or Firefox with WebAssembly enabled.`;
    $("global-error").hidden = false;
  }
}

boot();
