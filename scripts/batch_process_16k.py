#!/usr/bin/env python3
"""Multi-Worker Calibre CLI & Openlib Extended Batch Processor (`batch_process_16k.py`).

Processes 16,000+ books completely headlessly with zero Calibre GUI usage:
1. Walks the target vault directory (default `./vault`, configurable via CLI/config for `M:\\meow-vault`).
2. Computes streaming binary MD5 + KOReader partial MD5 in parallel worker threads.
3. Resumes safely via `.vaultr/processed_md5s.txt` checkpoints and commits in fixed batches
   (default 250 books/batch) to avoid memory spikes.
4. Ingests any unindexed EPUB/ebook files into the headless Calibre library (default `./calibre_lib`,
   local override `Z:\\kittlib`) via `calibredb add` with serialized DB access.
5. Enriches missing metadata via headless `ebook-meta` + `OpenlibExtended` / `metadata_poller.py`
   JSON/YAML cache artifacts.
6. Atomically writes normalized `sidecars/<md5>.yaml` (single-line comma-separated `tags:`,
   Pacific Time `-08:00` timestamps) into `.vaultr/zettel_sidecars.zip` and `manifest/object_db.json`.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

import yaml

try:
    from bridge_common import (
        PST,
        SUPPORTED_EBOOK_EXTS,
        AtomicZettelStore,
        BridgeConfig,
        compute_binary_md5,
        compute_koreader_partial_md5,
        ensure_utf8_stdio,
        format_pacific_iso,
        format_zettel_timestamp,
        load_bridge_config,
        normalize_tags_csv,
        render_sidecar_yaml,
        update_status_virtual_folders,
    )
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from bridge_common import (
        PST,
        SUPPORTED_EBOOK_EXTS,
        AtomicZettelStore,
        BridgeConfig,
        compute_binary_md5,
        compute_koreader_partial_md5,
        ensure_utf8_stdio,
        format_pacific_iso,
        format_zettel_timestamp,
        load_bridge_config,
        normalize_tags_csv,
        render_sidecar_yaml,
        update_status_virtual_folders,
    )


@dataclass
class BatchStats:
    scanned_files: int = 0
    skipped_checkpoint: int = 0
    processed_books: int = 0
    calibre_added: int = 0
    calibre_existing: int = 0
    openlib_enriched: int = 0
    errors: int = 0


class OpenlibMetadataIndex:
    """Reads cached enrichment data from `OpenlibExtended` / `metadata_poller.py` outputs."""

    def __init__(self, vault_dir: Path, explicit_cache: Path | None = None) -> None:
        self.by_md5: dict[str, dict[str, Any]] = {}
        self.by_isbn: dict[str, dict[str, Any]] = {}
        self.by_title: dict[str, dict[str, Any]] = {}
        self._load_sources(vault_dir, explicit_cache)

    def _load_sources(self, vault_dir: Path, explicit_cache: Path | None) -> None:
        candidates: list[Path] = []
        if explicit_cache:
            candidates.append(explicit_cache)
        candidates.extend(
            [
                vault_dir / ".vaultr" / "openlib_metadata.json",
                vault_dir / ".vaultr" / "metadata_poller_cache.json",
                vault_dir / ".vaultr" / "openlib_metadata.yaml",
                vault_dir / "manifest" / "openlib_metadata.json",
            ]
        )

        for path in candidates:
            if not path.is_file():
                continue
            try:
                raw_text = path.read_text(encoding="utf-8")
                data = (
                    yaml.safe_load(raw_text)
                    if path.suffix.lower() in {".yaml", ".yml"}
                    else json.loads(raw_text)
                )
                self._ingest_payload(data)
            except Exception:
                continue

    def _ingest_payload(self, data: Any) -> None:
        records: list[dict[str, Any]] = []
        if isinstance(data, dict):
            if isinstance(data.get("books"), list):
                records.extend(r for r in data["books"] if isinstance(r, dict))
            elif isinstance(data.get("items"), list):
                records.extend(r for r in data["items"] if isinstance(r, dict))
            else:
                for key, val in data.items():
                    if isinstance(val, dict):
                        rec = dict(val)
                        if re.fullmatch(r"[a-fA-F0-9]{32}", str(key)):
                            rec.setdefault("md5", str(key).lower())
                        records.append(rec)
        elif isinstance(data, list):
            records.extend(r for r in data if isinstance(r, dict))

        for rec in records:
            md5 = str(rec.get("md5") or "").strip().lower()
            isbn = re.sub(r"[^0-9Xx]", "", str(rec.get("isbn") or rec.get("isbn_13") or ""))
            title = str(rec.get("title") or "").strip().lower()
            if md5:
                self.by_md5[md5] = rec
            if isbn:
                self.by_isbn[isbn] = rec
            if title:
                self.by_title[title] = rec

    def lookup(
        self,
        md5_hex: str,
        isbn: str | None = None,
        title: str | None = None,
        book_path: Path | None = None,
    ) -> dict[str, Any] | None:
        if md5_hex.lower() in self.by_md5:
            return self.by_md5[md5_hex.lower()]
        if isbn:
            clean_isbn = re.sub(r"[^0-9Xx]", "", isbn)
            if clean_isbn in self.by_isbn:
                return self.by_isbn[clean_isbn]
        if title and title.strip().lower() in self.by_title:
            return self.by_title[title.strip().lower()]

        # Per-book OpenlibExtended sidecar metadata file fallback (`<stem>.openlib.json` / `.metadata.json`)
        if book_path is not None:
            for suffix in (".openlib.json", ".metadata.json", ".openlib.yaml"):
                sibling = book_path.with_name(f"{book_path.stem}{suffix}")
                if sibling.is_file():
                    try:
                        text = sibling.read_text(encoding="utf-8")
                        parsed = (
                            yaml.safe_load(text)
                            if sibling.suffix.lower() == ".yaml"
                            else json.loads(text)
                        )
                        if isinstance(parsed, dict):
                            return parsed
                    except Exception:
                        pass
        return None


def extract_epub_opf_metadata(epub_path: Path) -> dict[str, Any]:
    """Fast, pure-Python OPF metadata reader for EPUB archives (zero subprocess overhead)."""
    meta: dict[str, Any] = {}
    if epub_path.suffix.lower() != ".epub":
        return meta
    try:
        with zipfile.ZipFile(epub_path, "r") as zf:
            opf_path: str | None = None
            if "META-INF/container.xml" in zf.namelist():
                container = ET.fromstring(zf.read("META-INF/container.xml"))
                for elem in container.iter():
                    if elem.tag.endswith("rootfile") and elem.attrib.get("full-path"):
                        opf_path = elem.attrib["full-path"]
                        break
            if not opf_path:
                opf_path = next((n for n in zf.namelist() if n.lower().endswith(".opf")), None)
            if not opf_path or opf_path not in zf.namelist():
                return meta

            root = ET.fromstring(zf.read(opf_path))
            subjects: list[str] = []
            for elem in root.iter():
                local = elem.tag.split("}")[-1].lower()
                text = (elem.text or "").strip()
                if not text:
                    continue
                if local == "title" and "title" not in meta:
                    meta["title"] = text
                elif local == "creator" and "author" not in meta:
                    meta["author"] = text
                elif local == "publisher" and "publisher" not in meta:
                    meta["publisher"] = text
                elif local == "language" and "language" not in meta:
                    meta["language"] = text
                elif local == "subject":
                    subjects.append(text)
                elif local == "identifier":
                    clean = re.sub(r"[^0-9Xx]", "", text)
                    if len(clean) in (10, 13) and "isbn" not in meta:
                        meta["isbn"] = clean
            if subjects:
                meta["tags"] = subjects
    except Exception:
        pass
    return meta


def extract_ebook_meta_cli(book_path: Path) -> dict[str, Any]:
    """Fallback metadata reader via headless `ebook-meta` CLI (zero GUI)."""
    exe = shutil.which("ebook-meta") or shutil.which("ebook-meta.exe")
    if not exe:
        return {}
    try:
        proc = subprocess.run(
            [exe, str(book_path)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        if proc.returncode != 0:
            return {}
        parsed: dict[str, Any] = {}
        for line in proc.stdout.splitlines():
            if ":" not in line:
                continue
            k, v = line.split(":", 1)
            key = k.strip().lower()
            val = v.strip()
            if not val:
                continue
            if key == "title":
                parsed["title"] = val
            elif key in {"author(s)", "authors"}:
                # Strip Calibre sort brackets like `Author [Author]`
                parsed["author"] = re.sub(r"\s*\[[^\]]+\]\s*", "", val).strip()
            elif key == "publisher":
                parsed["publisher"] = val
            elif key == "languages":
                parsed["language"] = val
            elif key == "tags":
                parsed["tags"] = [t.strip() for t in val.split(",") if t.strip()]
            elif key == "series":
                m = re.match(r"^(.*?)\s*#([0-9.]+)$", val)
                if m:
                    parsed["series"] = m.group(1).strip()
                    parsed["series_index"] = m.group(2).strip()
                else:
                    parsed["series"] = val
            elif key == "identifiers":
                m = re.search(r"isbn:([0-9Xx-]+)", val, flags=re.IGNORECASE)
                if m:
                    parsed["isbn"] = re.sub(r"[^0-9Xx]", "", m.group(1))
        return parsed
    except Exception:
        return {}


class HeadlessCalibreClient:
    """Thread-safe headless wrapper around `calibredb` CLI (zero Calibre GUI usage)."""

    def __init__(self, library_path: Path, enabled: bool = True) -> None:
        self.library_path = library_path
        self.exe = shutil.which("calibredb") or shutil.which("calibredb.exe")
        self.enabled = enabled and (self.exe is not None)
        self._lock = threading.Lock()
        self._indexed_md5_to_id: dict[str, int] = {}
        if self.enabled:
            self.library_path.mkdir(parents=True, exist_ok=True)
            self._preload_existing_md5s()

    def _preload_existing_md5s(self) -> None:
        if not self.enabled or not self.exe:
            return
        if not (self.library_path / "metadata.db").is_file():
            return
        try:
            proc = subprocess.run(
                [
                    self.exe,
                    "list",
                    "--with-library",
                    str(self.library_path),
                    "--fields",
                    "id,identifiers",
                    "--for-machine",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                rows = json.loads(proc.stdout)
                for row in rows:
                    book_id = row.get("id")
                    idents = row.get("identifiers") or {}
                    md5_val = None
                    if isinstance(idents, dict):
                        md5_val = idents.get("md5") or idents.get("anymd_md5")
                    elif isinstance(idents, str):
                        m = re.search(r"md5:([a-fA-F0-9]{32})", idents)
                        if m:
                            md5_val = m.group(1)
                    if md5_val and book_id is not None:
                        self._indexed_md5_to_id[str(md5_val).lower()] = int(book_id)
        except Exception:
            pass

    def ensure_indexed(
        self,
        book_path: Path,
        md5_hex: str,
        title: str | None = None,
        author: str | None = None,
        isbn: str | None = None,
        tags_csv: str | None = None,
    ) -> tuple[int | None, bool]:
        """Ensure book exists in headless Calibre library via `calibredb add`.

        Returns `(calibre_id, was_added)`.
        """
        if not self.enabled or not self.exe:
            return None, False

        md5_lower = md5_hex.lower()
        with self._lock:
            if md5_lower in self._indexed_md5_to_id:
                return self._indexed_md5_to_id[md5_lower], False

            cmd = [
                self.exe,
                "add",
                "--with-library",
                str(self.library_path),
                "--duplicates",
                "--identifier",
                f"md5:{md5_lower}",
            ]
            if title:
                cmd.extend(["--title", title])
            if author and author.lower() != "unknown":
                cmd.extend(["--authors", author])
            if isbn:
                cmd.extend(["--isbn", isbn])
            if tags_csv:
                cmd.extend(["--tags", tags_csv])
            cmd.append(str(book_path))

            try:
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=90,
                )
                combined = f"{proc.stdout}\n{proc.stderr}"
                match = re.search(r"Added book ids:\s*([0-9]+)", combined, flags=re.IGNORECASE)
                if proc.returncode == 0 and match:
                    cid = int(match.group(1))
                    self._indexed_md5_to_id[md5_lower] = cid
                    return cid, True
            except Exception:
                pass
            return None, False


def load_checkpoint(checkpoint_path: Path) -> set[str]:
    if not checkpoint_path.is_file():
        return set()
    md5s: set[str] = set()
    for line in checkpoint_path.read_text(encoding="utf-8", errors="replace").splitlines():
        token = line.strip().lower()
        if re.fullmatch(r"[a-f0-9]{32}", token):
            md5s.add(token)
    return md5s


def append_checkpoint(checkpoint_path: Path, new_md5s: list[str]) -> None:
    if not new_md5s:
        return
    checkpoint_path.parent.mkdir(parents=True, exist_ok=True)
    with checkpoint_path.open("a", encoding="utf-8") as fh:
        for md5_hex in new_md5s:
            fh.write(f"{md5_hex.lower()}\n")


def discover_ebooks(vault_dir: Path, extensions: set[str] = SUPPORTED_EBOOK_EXTS) -> list[Path]:
    """Walk target library skipping hidden `.vaultr`, `.git`, `.sdr`, and temp directories."""
    found: list[Path] = []
    skip_dirs = {".vaultr", ".git", "node_modules", "__pycache__", ".tmp"}
    for root, dirs, files in os.walk(vault_dir):
        dirs[:] = [
            d for d in sorted(dirs) if d not in skip_dirs and not d.lower().endswith(".sdr")
        ]
        root_path = Path(root)
        for fname in sorted(files):
            fpath = root_path / fname
            if fpath.suffix.lower() in extensions:
                found.append(fpath)
    return found


def _analyze_single_book(
    book_path: Path,
    vault_dir: Path,
    openlib_index: OpenlibMetadataIndex,
    use_ebook_meta_cli: bool,
) -> dict[str, Any]:
    """Worker function: computes binary MD5 + KOReader partial MD5 + extracts metadata."""
    stat = book_path.stat()
    md5_hex = compute_binary_md5(book_path)
    partial_md5 = compute_koreader_partial_md5(book_path)
    rel_path = book_path.relative_to(vault_dir).as_posix()
    ext = book_path.suffix.lstrip(".").lower()

    meta: dict[str, Any] = extract_epub_opf_metadata(book_path)
    if use_ebook_meta_cli and (not meta.get("title") or not meta.get("author")):
        cli_meta = extract_ebook_meta_cli(book_path)
        for k, v in cli_meta.items():
            if v and not meta.get(k):
                meta[k] = v

    enriched = openlib_index.lookup(
        md5_hex=md5_hex,
        isbn=meta.get("isbn"),
        title=meta.get("title") or book_path.stem,
        book_path=book_path,
    )
    was_enriched = False
    if enriched:
        was_enriched = True
        for field in ("title", "author", "isbn", "publisher", "series", "series_index", "language"):
            if enriched.get(field) and (
                not meta.get(field) or str(meta.get(field)).lower() == "unknown"
            ):
                meta[field] = enriched[field]
        if enriched.get("tags") or enriched.get("subjects"):
            merged = normalize_tags_csv(
                meta.get("tags"),
                extra=[
                    *([str(x) for x in enriched.get("tags", [])] if isinstance(enriched.get("tags"), list) else [str(enriched.get("tags") or "")]),
                    *([str(x) for x in enriched.get("subjects", [])] if isinstance(enriched.get("subjects"), list) else [str(enriched.get("subjects") or "")]),
                ],
            )
            meta["tags"] = merged

    title = str(meta.get("title") or book_path.stem).strip()
    author = str(meta.get("author") or "Unknown").strip()
    tags_csv = normalize_tags_csv(meta.get("tags"), extra=[ext, "ebook", "vault-import"])
    mtime_dt = datetime.fromtimestamp(stat.st_mtime, tz=PST)

    return {
        "book_path": book_path,
        "md5": md5_hex,
        "partial_md5": partial_md5,
        "rel_path": rel_path,
        "ext": ext,
        "size": stat.st_size,
        "mtime": int(stat.st_mtime),
        "title": title,
        "author": author,
        "isbn": meta.get("isbn"),
        "publisher": meta.get("publisher"),
        "series": meta.get("series"),
        "series_index": meta.get("series_index"),
        "language": meta.get("language"),
        "tags_csv": tags_csv,
        "temporal_sort": format_zettel_timestamp(mtime_dt),
        "was_enriched": was_enriched,
    }


def run_batch_process(
    config: BridgeConfig,
    skip_calibre: bool = False,
    use_ebook_meta_cli: bool = True,
    ignore_checkpoint: bool = False,
    limit: int | None = None,
) -> BatchStats:
    """Run multi-worker batch processing in memory-safe batches with resume checkpoints."""
    stats = BatchStats()
    if not config.vault_dir.exists():
        raise FileNotFoundError(f"Vault directory not found: {config.vault_dir}")

    store = AtomicZettelStore(config.vault_dir)
    object_db = store.load_object_db()
    processed_checkpoint = set() if ignore_checkpoint else load_checkpoint(config.checkpoint_path)
    openlib_index = OpenlibMetadataIndex(config.vault_dir, config.openlib_cache_path)
    calibre = HeadlessCalibreClient(config.calibre_library, enabled=not skip_calibre)

    ebook_files = discover_ebooks(config.vault_dir)
    if limit is not None and limit > 0:
        ebook_files = ebook_files[:limit]
    stats.scanned_files = len(ebook_files)

    if not ebook_files:
        return stats

    batch_size = config.batch_size
    for start in range(0, len(ebook_files), batch_size):
        chunk = ebook_files[start : start + batch_size]
        sidecar_updates: dict[str, str] = {}
        new_checkpoint_md5s: list[str] = []

        with ThreadPoolExecutor(max_workers=config.workers) as pool:
            futures = {
                pool.submit(
                    _analyze_single_book,
                    book_path,
                    config.vault_dir,
                    openlib_index,
                    use_ebook_meta_cli,
                ): book_path
                for book_path in chunk
            }
            for fut in as_completed(futures):
                try:
                    info = fut.result()
                except Exception:
                    stats.errors += 1
                    continue

                md5_hex = info["md5"]
                if md5_hex in processed_checkpoint and md5_hex in object_db:
                    stats.skipped_checkpoint += 1
                    continue

                if info["was_enriched"]:
                    stats.openlib_enriched += 1

                calibre_id, added = calibre.ensure_indexed(
                    book_path=info["book_path"],
                    md5_hex=md5_hex,
                    title=info["title"],
                    author=info["author"],
                    isbn=info.get("isbn"),
                    tags_csv=info["tags_csv"],
                )
                if added:
                    stats.calibre_added += 1
                elif calibre_id is not None:
                    stats.calibre_existing += 1

                existing_sidecar, existing_body = store.read_sidecar(md5_hex)
                existing_db_rec = object_db.get(md5_hex, {})
                now_iso = format_pacific_iso()

                rel_paths = list(existing_db_rec.get("rel_paths") or existing_sidecar.get("rel_paths") or [])
                if info["rel_path"] not in rel_paths:
                    rel_paths.append(info["rel_path"])

                reading_status = (
                    existing_sidecar.get("reading_status")
                    or existing_db_rec.get("reading_status")
                    or "unread"
                )
                merged_tags = normalize_tags_csv(
                    existing_sidecar.get("tags") or existing_db_rec.get("tags"),
                    extra=[info["tags_csv"]],
                )
                virtual_folders = update_status_virtual_folders(
                    existing_sidecar.get("virtual_folders") or existing_db_rec.get("virtual_folders"),
                    reading_status,
                )

                record: dict[str, Any] = {
                    **existing_db_rec,
                    **existing_sidecar,
                    "md5": md5_hex,
                    "partial_md5": info["partial_md5"],
                    "title": info["title"],
                    "author": info["author"],
                    "creator_display": info["author"],
                    "size": info["size"],
                    "mtime": info["mtime"],
                    "mime_or_ext": info["ext"],
                    "rel_paths": rel_paths,
                    "tags": merged_tags,
                    "reading_status": reading_status,
                    "percent_finished": existing_sidecar.get(
                        "percent_finished", existing_db_rec.get("percent_finished", 0.0)
                    ),
                    "virtual_folders": virtual_folders,
                    "zettel_sort": {
                        "similarity": f"04b.{md5_hex[:4]}",
                        "temporal": info["temporal_sort"],
                        "catalog": "Books",
                    },
                    "added_at": existing_db_rec.get("added_at") or now_iso,
                    "updated_at": now_iso,
                    "source": "batch_process_16k",
                }
                if calibre_id is not None:
                    record["calibre_id"] = calibre_id
                for opt_key in ("isbn", "publisher", "series", "series_index", "language"):
                    if info.get(opt_key):
                        record[opt_key] = info[opt_key]

                object_db[md5_hex] = record
                sidecar_updates[md5_hex] = render_sidecar_yaml(record, body=existing_body)
                processed_checkpoint.add(md5_hex)
                new_checkpoint_md5s.append(md5_hex)
                stats.processed_books += 1

        if sidecar_updates:
            store.commit_updates(sidecar_updates=sidecar_updates, object_db=object_db)
            append_checkpoint(config.checkpoint_path, new_checkpoint_md5s)

    return stats


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Multi-Worker Headless Calibre CLI + Openlib Extended Batch Processor (16k+ books)."
    )
    parser.add_argument("--vault", help="Vault directory (default: ./vault or local bridge_config.yaml)")
    parser.add_argument(
        "--calibre-lib",
        help="Headless Calibre library directory (default: ./calibre_lib or local bridge_config.yaml)",
    )
    parser.add_argument("--config", help="Optional path to bridge_config.yaml")
    parser.add_argument("--openlib-cache", help="Path to OpenlibExtended / metadata_poller JSON/YAML cache")
    parser.add_argument("--workers", type=int, help="Parallel worker thread count (default: 4)")
    parser.add_argument("--batch-size", type=int, help="Books per atomic zip commit batch (default: 250)")
    parser.add_argument("--skip-calibre", action="store_true", help="Skip `calibredb add` ingestion")
    parser.add_argument(
        "--no-ebook-meta",
        action="store_true",
        help="Skip fallback `ebook-meta` CLI calls (use fast pure-Python EPUB OPF parser only)",
    )
    parser.add_argument(
        "--ignore-checkpoint",
        action="store_true",
        help="Re-index books even if already listed in .vaultr/processed_md5s.txt",
    )
    parser.add_argument("--limit", type=int, help="Optional cap on number of ebooks to process")
    return parser


def main(argv: list[str] | None = None) -> int:
    ensure_utf8_stdio()
    args = build_arg_parser().parse_args(argv)
    cfg = load_bridge_config(
        vault_override=args.vault,
        calibre_override=args.calibre_lib,
        config_file=args.config,
        openlib_cache=args.openlib_cache,
        workers=args.workers,
        batch_size=args.batch_size,
    )
    stats = run_batch_process(
        config=cfg,
        skip_calibre=args.skip_calibre,
        use_ebook_meta_cli=not args.no_ebook_meta,
        ignore_checkpoint=args.ignore_checkpoint,
        limit=args.limit,
    )
    print(
        f"[batch_process_16k] Scanned={stats.scanned_files} Processed={stats.processed_books} "
        f"SkippedCheckpoint={stats.skipped_checkpoint} CalibreAdded={stats.calibre_added} "
        f"CalibreExisting={stats.calibre_existing} OpenlibEnriched={stats.openlib_enriched} "
        f"Errors={stats.errors}"
    )
    return 0 if stats.errors == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
