# Vaultr Consolidated Architecture & Implementation Blueprint
**Target Directory:** `C:\Scripts\vaultr`
**Status:** Paused for AGV token conservation — ready for direct manual/scripted continuation or single-pass AGV execution.
**Updated:** 2026-12-02

---

## 1. Core Philosophy & Invariants
1. **Single Unified Backbone (`VaultrZipStore`):**
   - Primary archive: `M:\meow-vault\library\vaultr-sidecars.zip`
   - Internal layout:
     - `manifest.json` (`generated_at`, `reconciled_at`, `count`, `entries` with `path`, `real_path`, `format`, `size`, `sha256`, `tags`, `virtual_folders`, `notes`)
     - `<fmt>/<stem>.vaultr.md` (e.g., `epub/book.vaultr.md`, `md/note.vaultr.md`, `< 2 KB` each)
   - Keep a **single storage contract** across all library sizes (150 items to 16,300+ items). Scale via internal chunking/streaming rather than switching storage formats at arbitrary file-count thresholds.
   - Sidecars are object-oriented placeholders ("stickers") pointing to real files via `real_path` (`Z:\kittlib\md\...`, `Z:\kittlib\epub\...`) so loose file counts and folder depths never strain filesystems or cloud mounts.

2. **Reversibility & Programmatic Guardrails (No Human Dry-Run Homework):**
   - **Live by default:** Sidecar generation, atomic YAML/zip edits, SDR sync, `rclone copy`, and reversible moves into `.vaultr_quarantine/` execute live without manual dry-run prompts.
   - **Programmatic diff failsafes:** Diff CSVs (`vaultr-commit-diff.csv`, `manifest_move_diff_*.csv`, `format_convert_*.csv`) are machine-checked guardrails, never human reading assignments.
   - **Configurable commit thresholds (`vaultr_config.json`):**
     - `max_count_drop` (int, default `25`): max net item count drop permitted on a commit before auto-aborting/flagging.
     - `max_percent_change` (float, default `10.0`): max percentage swing permitted before auto-aborting/flagging.
   - **Format & creator safety:**
     - `overwrite_existing_yaml`: `false` by default.
     - `preserve_alternate_formats`: `true` by default — never auto-merge or overwrite `.kra`, `.png`, `.jpg`, `.svg`, manga, light novel, or audiobook variants.
     - Quarantine ambiguous same-name creators for review rather than collapsing them.

3. **Atomic Write Contract:**
   - Every zip or CSV write stages to a `.tmp` file (in `%TEMP%` or adjacent `.tmp`), verifies integrity (`zipfile.testzip() is None` + `manifest.json` count check), and commits via `os.replace` / `shutil.move`.
   - Legacy loose fragments in `M:\meow-vault\library\placeholders` are purged after zip commit so `M:\meow-vault` stays clutter-free.

---

## 2. Current Assets in `C:\Scripts\vaultr`
| File / Path | Purpose | Status |
| :--- | :--- | :--- |
| `vaultr_stream_bridge.py` | HTTP/1.1 app server (`127.0.0.1:8766`), RFC 7233 `/stream/<rel_path>`, `/health`, `/api/index`, `/api/config`, `/api/sidecar/scan`, `/api/sidecar/generate`, `/api/sidecar/update`, `/api/file/preview` | Working (`8/8` Python unit tests passing) |
| `vaultr_zip_store.py` | Atomic `VaultrZipStore` manager + pre-commit snapshot diff + `vaultr-commit-diff.csv` logger | Working |
| `vaultr_config.json` | Persistent paths (`kittlib_root`, `sidecar_zip_path`, `loose_sidecar_dir`, `staging_dir`), safety flags, `showAdvancedStubs: false` | Working |
| `index.html`, `vaultr-app.css`, `vaultr-app.js` | Kawaiianism / Plumpitude v3.0 UI (`#090514`, `#2E1A47`/`#1E1B4B`, `#8B5CF6`/`#C4B5FD`, `2px solid #000` borders, hard offset shadows), Sidecar Generator, Browse (`real_path`), Sidecar Inspector, Settings, Guidelines & FAQ | Working (`25/25` TS/Node tests passing) |
| `reconcile_manifest_lsf.py` | Minimal-edit path-segment mover using latest `rclone lsf` as Source of Truth (SoT) + post-move verification + discrepancy merge + `manifest.json` sync | Ready in `C:\Scripts` / `C:\Scripts\vaultr` |
| `update_manifest_converted_ext.py` | Duplicates `.md` rows into `.epub` rows (swapping `/md/` -> `/epub/` and `.md` -> `.epub`) while preserving original `.md` rows + optional `lsf` verification | Ready in `C:\Scripts` / `C:\Scripts\vaultr` |
| `tests/test_vaultr_app_server.py` | Server, config persistence, zip store, range streaming, and commit diff failsafe tests | `8/8` passing |

---

## 3. Configuration Schema (`vaultr_config.json`)
```json
{
  "kittlib_root": "Z:\\kittlib",
  "sidecar_zip_path": "M:\\meow-vault\\library\\vaultr-sidecars.zip",
  "loose_sidecar_dir": "",
  "staging_dir": "",
  "lsf_sot_path": "C:\\Scripts\\vaultr\\latest_lsf.txt",
  "diff_dir": "C:\\Scripts\\vaultr\\diffs",
  "overwrite_existing_yaml": false,
  "preserve_alternate_formats": true,
  "max_count_drop": 25,
  "max_percent_change": 10.0,
  "showAdvancedStubs": false
}