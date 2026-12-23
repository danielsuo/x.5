#!/usr/bin/env bash
# Deterministic static bundle builder for the x.5 WebUSB + WebAssembly PWA (SPEC.md §8.5).
#
# Builds `crates/x5-wasm` for `wasm32-unknown-unknown --release`, generates the ES-module JS/WASM
# glue via the exact `wasm-bindgen` version locked in `Cargo.lock`, copies all strictly self-hosted
# assets into `web/dist/` (or `$1`), stamps the commit hash and a content-addressed Service Worker
# cache name, and audits the output for relative-path and zero-third-party-origin cleanliness.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${1:-${SCRIPT_DIR}/dist}"

LOCKED_WB_VER="$(
  awk '
    $0 == "name = \"wasm-bindgen\"" { found = 1; next }
    found && /^version = / { gsub(/"/, "", $3); print $3; exit }
  ' "${REPO_ROOT}/Cargo.lock"
)"

if ! command -v wasm-bindgen >/dev/null 2>&1; then
  echo "error: wasm-bindgen CLI not found; install with: cargo install --locked wasm-bindgen-cli --version ${LOCKED_WB_VER}" >&2
  exit 1
fi

INSTALLED_WB_VER="$(wasm-bindgen --version | awk '{ print $2 }')"
if [[ "${INSTALLED_WB_VER}" != "${LOCKED_WB_VER}" ]]; then
  echo "error: wasm-bindgen CLI (${INSTALLED_WB_VER}) does not match Cargo.lock (${LOCKED_WB_VER})" >&2
  exit 1
fi

echo "==> Building x5-wasm (wasm32-unknown-unknown, release)…"
CARGO_HOME_DIR="$(cd "${CARGO_HOME:-${HOME}/.cargo}" 2>/dev/null && pwd -P || printf '%s' "${CARGO_HOME:-${HOME}/.cargo}")"
REPO_ROOT_REAL="$(cd "${REPO_ROOT}" && pwd -P)"
REMAP_FLAGS="--remap-path-prefix=${CARGO_HOME_DIR}=/cargo --remap-path-prefix=${REPO_ROOT_REAL}=/src --remap-path-prefix=${HOME}=/home"
RUSTFLAGS="${RUSTFLAGS:+${RUSTFLAGS} }${REMAP_FLAGS}" \
  cargo build \
  --manifest-path "${REPO_ROOT}/Cargo.toml" \
  --locked \
  --release \
  -p x5-wasm \
  --target wasm32-unknown-unknown

WASM_INPUT="${REPO_ROOT}/target/wasm32-unknown-unknown/release/x5_wasm.wasm"

rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}/pkg" "${OUT_DIR}/icons"

echo "==> Running wasm-bindgen (${INSTALLED_WB_VER})…"
wasm-bindgen \
  --target web \
  --no-typescript \
  --out-dir "${OUT_DIR}/pkg" \
  "${WASM_INPUT}"

# Optional deterministic size optimization if Binaryen `wasm-opt` is present on PATH.
if command -v wasm-opt >/dev/null 2>&1; then
  echo "==> Running wasm-opt -Oz…"
  wasm-opt -Oz --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext \
    "${OUT_DIR}/pkg/x5_wasm_bg.wasm" \
    -o "${OUT_DIR}/pkg/x5_wasm_bg.wasm"
fi

STATIC_FILES=(
  index.html
  styles.css
  config.js
  app.js
  worker.js
  usb.js
  sd.js
  idb.js
  sw.js
  manifest.webmanifest
)
for f in "${STATIC_FILES[@]}"; do
  cp "${SCRIPT_DIR}/${f}" "${OUT_DIR}/${f}"
done

ICON_FILES=(
  icon.svg
  icon-maskable.svg
  icon-180.png
  icon-192.png
  icon-512.png
  icon-maskable-512.png
)
for icon in "${ICON_FILES[@]}"; do
  cp "${SCRIPT_DIR}/icons/${icon}" "${OUT_DIR}/icons/${icon}"
done

# Disable Jekyll processing on GitHub Pages so every asset is served verbatim.
: > "${OUT_DIR}/.nojekyll"

# Stamp short git commit into `config.js` and a deterministic content digest of all precached
# assets into `sw.js` so cache rotations are exact and reproducible.
GIT_SHA="dev"
if command -v git >/dev/null 2>&1 && git -C "${REPO_ROOT}" rev-parse --short=7 HEAD >/dev/null 2>&1; then
  GIT_SHA="$(git -C "${REPO_ROOT}" rev-parse --short=7 HEAD)"
fi

python3 - "${OUT_DIR}" "${GIT_SHA}" <<'PY'
import hashlib
import pathlib
import re
import sys

out = pathlib.Path(sys.argv[1])
git_sha = sys.argv[2]

cfg_path = out / "config.js"
cfg = cfg_path.read_text(encoding="utf-8")
cfg_new, n = re.subn(r'gitCommit:\s*"[^"]*"', f'gitCommit: "{git_sha}"', cfg, count=1)
assert n == 1, "expected gitCommit field in config.js"
cfg_path.write_text(cfg_new, encoding="utf-8")

# Compute deterministic SHA-256 across every precached file (sorted relative path + NUL + bytes).
sw_path = out / "sw.js"
sw = sw_path.read_text(encoding="utf-8")
precache = re.findall(r'"(\./[^"]+)"', sw.split("PRECACHE_ASSETS", 1)[1].split("];", 1)[0])
assert precache, "PRECACHE_ASSETS in sw.js must not be empty"

h = hashlib.sha256()
for rel in sorted(precache):
    if rel == "./":
        continue
    p = out / rel[2:]
    assert p.is_file(), f"missing precached asset in dist: {rel}"
    h.update(rel.encode("utf-8") + b"\0")
    h.update(p.read_bytes())
digest12 = h.hexdigest()[:12]

sw_new, n = re.subn(
    r'const CACHE_NAME = "x\.5-pwa-[^"]+";',
    f'const CACHE_NAME = "x.5-pwa-v2.0.0-x.5.1-{digest12}";',
    sw,
    count=1,
)
assert n == 1, "expected CACHE_NAME in sw.js"
sw_path.write_text(sw_new, encoding="utf-8")

# Audit: zero external asset loads (`src="http`, `href="http` on <link>, `@import`, or analytics).
html = (out / "index.html").read_text(encoding="utf-8")
assert 'http-equiv="Content-Security-Policy"' in html, "missing CSP meta tag"
assert "connect-src 'self'" in html, "CSP must lock connect-src to 'self'"
for bad in re.findall(r'<(?:script|link|img)[^>]+(?:src|href)="https?://[^"]+"', html, re.I):
    raise SystemExit(f"forbidden external subresource in index.html: {bad}")
for bad in re.findall(r'(?:src|href)="/[^/]', html):
    raise SystemExit(f"forbidden root-relative URL in index.html (breaks /x.5/ subpath): {bad}")

css = (out / "styles.css").read_text(encoding="utf-8")
assert "http://" not in css and "https://" not in css, "forbidden external URL in styles.css"

wasm_size = (out / "pkg" / "x5_wasm_bg.wasm").stat().st_size
print(f"==> Bundle ready at {out} (commit={git_sha}, cache=x.5-pwa-v2.0.0-x.5.1-{digest12}, wasm={wasm_size:,} B)")
PY
