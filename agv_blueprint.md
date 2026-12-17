# Vaultr Low-Latency Sidecar Placeholder Engine — AGV Autonomous Builder Spec (`agv_blueprint.md`)

**Timestamp:** `2026-12-01T09:42:00-08:00`  
**Target Repositories:** `C:\Scripts\vaultr` (desktop engine) + `C:\Scripts\anymd` / `C:\Scripts\koreader-kitt-plugins` (reader & vault companions)

---

## 1. Architecture Overview

Eliminates full-library binary syncing and WebDAV cache bloat across 16,300+ ebooks (`Z:\kittlib\epub` and `Z:\kittlib\md`) by splitting the library into three decoupled layers:

| Layer | Component | Size Footprint | Latency |
|---|---|---|---|
| **1. Browse Mirror** | `vaultr_sidecar_gen.py` -> `M:\meow-vault\library\placeholders\{epub,md}\*.vaultr.md` | `< 2 KB` per book (~30 MB total for 16.3k books) | Instant local `scandir` |
| **2. On-Demand Byte Stream** | `vaultr_stream_bridge.py` (`127.0.0.1:8766`, HTTP/1.1 `Range` + WebDAV) | `0 B` persistent local book cache (transient handles evicted on close) | Sub-100 ms ZIP central directory / chapter seeks |
| **3. Sub-Second Progress Sync** | `vaultr_sdr_sync.py` (`*.sdr/metadata.*.lua` + `*.vaultr.yaml`) | `< 5 KB` per active book (`rclone copy --include "*.sdr/**"`) | Sub-second |

---

## 2. Module Specifications

### A. `vaultr_sidecar_gen.py`
- **Curated Subfolder Guard:** Strictly scans `Z:\kittlib\epub` and `Z:\kittlib\md` via `os.scandir` + `ThreadPoolExecutor(max_workers=8)`, explicitly ignoring unprocessed files in the `Z:\kittlib` root.
- **Metadata Enrichment:** Reads `Z:\kittlib\metadata.db` (supporting both flat Vaultr `books` tables and standard Calibre `metadata.db` relational schemas).
- **KOReader Compatibility:** Computes KOReader's official `partialMD5` (`1024 << (2 * i)` for `i in -1..10`) as `binary_md5`, and preserves clean `title`, `author`, `series`, and `tags` fields for native `likr` and `discvr` plugins.
- **Concurrency Safety:** Acquires `<placeholder_out>/.vaultr.lock` with stale-PID detection and writes stubs atomically (`.tmp` -> `os.replace`) while preserving existing `reading_state`.

### B. `vaultr_stream_bridge.py`
- **Transport:** Threaded `HTTP/1.1` server on `127.0.0.1:8766` (or `0.0.0.0:8766` for LAN/Tailscale; forward to Android OnePlus 11 over USB via `adb -s a6768371 reverse tcp:8766 tcp:8766`).
- **Endpoints:**
  - `GET /health` — Bridge diagnostics.
  - `GET /placeholders` & `GET /placeholders/{epub|md}` — Fast JSON index for AnyMD & mobile shelves.
  - `HEAD` / `GET` / `PROPFIND` `/stream/<rel_path>` — Full RFC 7233 `Range: bytes=start-end` (`206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`, `ETag`).
- **Resolution Order:**
  1. Direct seekable local/mount range read (`Z:\kittlib\<rel_path>`).
  2. Remote HTTP/TorBox/FileJump `Range` proxy from `.vaultr.md` `remote_uri`.
  3. Surgical `rclone cat <remote>/<rel_path> --offset <start> --count <len>`.

### C. `vaultr_sdr_sync.py`
- Parses KOReader `.sdr/metadata.epub.lua` / `metadata.md.lua` (via pure-Python recursive-descent Lua parser — zero `eval()`) and `.vaultr.yaml` progress sidecars.
- Atomically updates `reading_state` (`percent`, `last_xpointer`, `status`, `rating`, `bookmarks_count`, `highlights_count`, `updated_at` in `-08:00` PST) inside matching `.vaultr.md` placeholders without disturbing `likr`/`discvr` metadata.
- Idempotently appends new highlights (`<!-- id:vsdr_<8hex> -->`) into today's Pacific Time `YYYY-MM-DD.md` AnyMD daily log.
- Runs surgical `rclone copy <src> <dst> --include "*.sdr/**" --include "*.vaultr.yaml" --exclude "*" --fast-list` when `--push-rclone` is enabled.

---

## 3. Launch & Verification Commands

```powershell
# 1. Generate <2 KB placeholders for Z:\kittlib\{epub,md}
python C:\Scripts\vaultr\vaultr_sidecar_gen.py --kittlib "Z:\kittlib" --out "M:\meow-vault\library\placeholders"

# 2. Start byte-range stream bridge & forward to OnePlus 11 (a6768371)
C:\Android\Sdk\platform-tools\adb.exe -s a6768371 reverse tcp:8766 tcp:8766
python C:\Scripts\vaultr\vaultr_stream_bridge.py --host 127.0.0.1 --port 8766

# 3. Sync KOReader .sdr progress & highlights back to placeholders + AnyMD
python C:\Scripts\vaultr\vaultr_sdr_sync.py --sdr-root "M:\meow-vault\library\placeholders" --placeholders "M:\meow-vault\library\placeholders" --daily-dir "M:\meow-vault" --push-rclone --dry-run
```


## Zip Sidecar Storage Contract (VaultrZipStore)
- Primary sidecar archive: `M:\meow-vault\library\vaultr-sidecars.zip` (`manifest.json` + `<fmt>/<stem>.vaultr.md`).
- Stage writes in `%TEMP%` and atomically replace target zip; purge any loose `.vaultr.md` fragments.
- `vaultr_sidecar_gen.py`, `vaultr_stream_bridge.py`, and `vaultr_sdr_sync.py` read/write through `VaultrZipStore`.
