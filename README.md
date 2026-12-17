# Vaultr ⚡
> Sidecar-first file and remote vault manager extension for AnyMD (`t3hkitty/anymd` and `t3hkitty/anymd-pluginbundles`).

Vaultr indexes, browses, and deduplicates files across local drives (`local`, `Z:\`, `T:\`), Android SAF storage, and remote cloud mounts (`davjump:`, `koofr:`, `tbox:`, `meow-vault`) using `.anymd` YAML sidecars as the primary index layer and targeted `rclone` commands (`lsf`, `copyto`, `cat`, `--files-from`), eliminating folder-listing bottlenecks and live directory crawl overhead.

---

## Architecture & Integration

```
anymd-pluginbundles/
└── bundles/
    └── vaultr.bundle.json          <-- Pointer bundle manifest

vaultr/
├── bundles/
│   └── vaultr.bundle.json          <-- Canonical bundle manifest
├── extensions/vaultr/
│   ├── types.ts                    <-- AnyMD host contract, sidecar YAML, and dedupe types
│   ├── sidecar.ts                  <-- .anymd YAML frontmatter parser, serializer & memory index
│   ├── dedupe.ts                   <-- MD5 grouping, deterministic keeper selection, quarantine preview
│   ├── rclone.ts                   <-- Surgical rclone command builder (lsf, copyto, cat, files-from, rcd)
│   ├── ui.ts                       <-- Koofr-inspired browser with breadcrumbs, shelves, and dedupe view
│   └── index.ts                    <-- Extension lifecycle (enable/disable toggle, host.log emitter)
└── tests/
    ├── sidecar.test.mjs            <-- Frontmatter parsing & index tests
    ├── dedupe.test.mjs             <-- MD5 grouping & quarantine safety tests
    ├── rclone.test.mjs             <-- Targeted rclone command builder tests
    └── extension.test.mjs          <-- AnyMD host contract & toggle tests
```

### 1. Pointer Bundle Manifest
- Registered in `t3hkitty/anymd-pluginbundles` under `bundles/vaultr.bundle.json` pointing directly to `t3hkitty/vaultr`.
- Declares supported remotes (`local`, `Z:`, `T:`, `davjump:`, `koofr:`, `tbox:`, `meow-vault`), UI slot placements (`sidebar-tool`, `view-tab`), and capabilities.

### 2. Sidecar-First Index (`.anymd` & YAML Frontmatter)
Large remote mounts and directory trees are never crawled live during normal browsing. Vaultr reads `.anymd` sidecar files containing:
```yaml
---
path: books/scifi/dune.epub
remote: koofr:
remotePath: Calibre/dune.epub
md5: e99a18c428cb38d5f260853678922e03
size: 1542010
mtime: "2026-05-10T12:00:00Z"
mimeOrExt: application/epub+zip
tags:
  - scifi
  - classics
sidecarPath: books/scifi/dune.epub.anymd
---
# Notes on Dune
Optional user notes and annotations...
```

### 3. Safe MD5 Duplicate Resolver
- Groups matching `md5` hashes across local, mounted, and remote storage.
- Deterministic keeper selection based on remote priority (`local` > `Z:` > `T:` > `meow-vault` > `koofr:` > `davjump:` > `tbox:`), timestamp, or path clarity.
- **Never silently deletes files**: Generates dry-run quarantine plans (`.vaultr_quarantine/<md5_prefix>_<filename>`) with explicit preview and reclaimable byte calculations.

### 4. Targeted `rclone` Command Builder
Surgical commands constructed on demand:
- **Fast Path/Metadata Discovery**: `rclone lsf <remote> --format=pstm --hash=md5 --recursive --files-only`
- **Single-File Fetch**: `rclone copyto <srcRemote:path> <dstRemote:path> [--dry-run]`
- **Single-File Stream**: `rclone cat <remote:path> [--offset=...] [--count=...]`
- **Batch Pull**: `rclone copy <src> <dst> --files-from=<list> --no-traverse [--dry-run]`
- **Rclone RCD Client**: HTTP JSON-RPC client targeting `http://127.0.0.1:5572` with fallback diagnostics when offline.

### 5. AnyMD Host Contract & UI Mount Slots
- Integrates with `host.log({ timestamp, level, source: 'vaultr', stage, message, meta })`.
- Implements `enable(targetSlot)` and `disable()` for clean activation/unmounting without leaving leftover DOM nodes or altering core Markdown rendering.

### 6. Headless KOReader + Calibre CLI + Openlib Extended -> AnyMD/Vaultr Bridge
Zero-GUI pipeline designed to index and sync 16,000+ books safely with binary MD5 identity, single-line comma-separated `tags:`, Pacific Standard Time (`-08:00` PST) `[YYYYMMDD-HHMM]` logs, and atomic `.tmp` -> rename updates to `.vaultr/zettel_sidecars.zip` and `manifest/object_db.json`:

- **`scripts/batch_process_16k.py`**: Multi-worker ebook indexer computing streaming binary MD5 + KOReader partial MD5, ingesting unindexed EPUBs into a headless Calibre library via `calibredb add`, enriching missing metadata via `ebook-meta` and `OpenlibExtended` / `metadata_poller.py` cache files, and committing atomic batches with resume checkpoints (`.vaultr/processed_md5s.txt`).
- **`scripts/koreader_to_anymd.py`**: Pure-Python Lua parser for `*.sdr/metadata.*.lua` sidecars extracting `percent_finished`, `summary.status` (`reading` / `complete`), `summary.rating`, and `annotations`. Atomically updates `sidecars/<md5>.yaml` and `manifest/object_db.json` (projecting `By Status/Reading` and `By Status/Finished` for `VaultrDAV`) and idempotently appends new highlights (`<!-- id:kr_<hash> -->`) to today's Pacific Time `YYYY-MM-DD.md`.
- **`scripts/koreader_calibre_anymd_bridge.py`**: Unified CLI entrypoint (`batch`, `koreader`, `sync-all`, `serve`, `init-config`, `status`) with relative `./vault` defaults and optional `.vaultr/bridge_config.yaml` local overrides (e.g., `M:\meow-vault` and `Z:\kittlib`).
- **`scripts/start_calibre_headless_server.ps1`**: Launches headless `calibre-server.exe` + the unified LAN gateway on port `8080` exposing both `/opds` (browse all 16k+ books in KOReader without local copies) and `/kosync` (binary-MD5 reading progress sync), plus `-RegisterLogonTask` for Windows startup automation.
- **`koreader/patches/2-anymd-quick-send.lua`**: KOReader User Patch hooking into both the Highlight Popup Menu and Top Tools Menu to push highlights or reading progress straight into `YYYY-MM-DD.md` over WebDAV.

---

## Development & Testing

```bash
# Install dependencies
npm install

# Compile TypeScript
npm run build

# Run unit and smoke tests
npm test

# Run headless KOReader + Calibre CLI + AnyMD bridge tests
python -m unittest discover -s tests -p "test_koreader_calibre_bridge.py" -v
```

---

## Mandatory FOSS Attribution & License Compliance

In accordance with open-source licensing terms, the Vaultr headless bridge incorporates or invokes the following open-source projects:

- **[PyYAML](https://pyyaml.org/) (MIT)**: Safe YAML serialization and parsing for `<md5>.yaml` sidecars and `.vaultr/bridge_config.yaml`.
- **[Calibre CLI (`calibredb`, `calibre-server`, `ebook-meta`)](https://calibre-ebook.com/) (GPL-3.0)**: Invoked strictly as external headless CLI subprocesses for library ingestion, metadata extraction, and OPDS serving.
- **[KOReader](https://github.com/koreader/koreader) (AGPL-3.0)**: Interoperates with KOReader `.sdr/metadata.*.lua` sidecars, `/kosync` progress sync, and the KOReader User Patch API (`koreader/patches/2-anymd-quick-send.lua`).
- **[OpenlibExtended (`izoreal/OpenlibExtended`)](https://github.com/izoreal/OpenlibExtended) (AGPL-3.0)**: Metadata enrichment cache schema interoperability (`OpenlibExtended` / `metadata_poller.py` outputs).
