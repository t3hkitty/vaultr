#!/usr/bin/env python3
"""
Low-latency sidecar generator for Vaultr.
Scans Z:\kittlib\epub and Z:\kittlib\md (ignoring root files), computes
KOReader partial MD5 hashes, reads optional metadata.db metadata, and commits
<2 KB .vaultr.md stubs atomically into M:\meow-vault\library\vaultr-sidecars.zip.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import sqlite3
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from html import unescape
from pathlib import Path

from vaultr_zip_store import DEFAULT_ZIP_PATH, LEGACY_LOOSE_DIR, VaultrZipStore

KITTLIB_ROOT = Path(r"Z:\kittlib")
MAX_STUB_BYTES = 2048


def sanitize_label(value: str, fallback: str) -> str:
    cleaned = unescape(value or "")
    cleaned = unicodedata.normalize("NFC", cleaned)
    cleaned = re.sub(r"[\\/:*?\"<>|]+", "-", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .-_")
    return cleaned or fallback


def koreader_partial_md5(file_path: Path) -> str:
    """Computes KOReader-style partial MD5 across stepped byte offsets."""
    h = hashlib.md5()
    try:
        size = file_path.stat().st_size
        with file_path.open("rb") as f:
            for idx in range(-1, 11):
                offset = 0 if idx == -1 else (1024 << (2 * idx))
                if offset >= size:
                    break
                f.seek(offset)
                chunk = f.read(1024)
                if not chunk:
                    break
                h.update(chunk)
    except OSError:
        return ""
    return h.hexdigest()


def load_metadata_index(kittlib_root: Path) -> dict[str, dict]:
    """Loads optional title/author/series/tags metadata from metadata.db if present."""
    db_path = kittlib_root / "metadata.db"
    index: dict[str, dict] = {}
    if not db_path.exists():
        return index

    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        cur = conn.cursor()
        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "books" in tables:
            cols = {c[1] for c in cur.execute("PRAGMA table_info(books)")}
            want = [c for c in ("title", "author", "series", "tags", "path", "filename") if c in cols]
            if want:
                for row in cur.execute(f"SELECT {', '.join(want)} FROM books"):
                    rec = dict(zip(want, row))
                    key = sanitize_label(str(rec.get("filename") or rec.get("path") or rec.get("title") or ""), "").lower()
                    if key:
                        index[key] = rec
        conn.close()
    except sqlite3.Error:
        pass
    return index


def build_stub_markdown(book_path: Path, fmt: str, meta_index: dict[str, dict]) -> tuple[str, str]:
    stem_clean = sanitize_label(book_path.stem, "untitled")
    parts = stem_clean.split(" - ", 1)
    author_guess = parts[0].strip() if len(parts) == 2 else ""
    title_guess = parts[1].strip() if len(parts) == 2 else stem_clean

    meta = meta_index.get(stem_clean.lower(), {})
    title = sanitize_label(str(meta.get("title") or title_guess), title_guess)
    author = sanitize_label(str(meta.get("author") or author_guess), author_guess)
    series = sanitize_label(str(meta.get("series") or ""), "")
    tags_raw = str(meta.get("tags") or "")
    tags = [t.strip() for t in re.split(r"[,;]+", tags_raw) if t.strip()]
    if fmt not in tags:
        tags.insert(0, fmt)

    md5_hash = koreader_partial_md5(book_path)
    arcname = f"{fmt}/{stem_clean}.vaultr.md"

    yaml_lines = [
        "---",
        f'title: "{title.replace(chr(34), chr(39))}"',
        f'author: "{author.replace(chr(34), chr(39))}"',
        f'format: "{fmt}"',
        f'partial_md5: "{md5_hash}"',
    ]
    if series:
        yaml_lines.append(f'series: "{series.replace(chr(34), chr(39))}"')
    yaml_lines.append(f"tags: [{', '.join(tags)}]")
    yaml_lines.append("reading_state:")
    yaml_lines.append("  status: unread")
    yaml_lines.append("  percent: 0.0")
    yaml_lines.append("  last_xpointer: \"\"")
    yaml_lines.append("---")
    yaml_lines.append("")
    yaml_lines.append(f"# {title}")
    if author:
        yaml_lines.append(f"- **Author:** {author}")
    if series:
        yaml_lines.append(f"- **Series:** {series}")
    yaml_lines.append(f"- **Source:** `{book_path.as_posix()}`")
    yaml_lines.append("")
    yaml_lines.append("## Highlights")
    yaml_lines.append("")

    content = "\n".join(yaml_lines)
    raw_bytes = content.encode("utf-8")
    if len(raw_bytes) > MAX_STUB_BYTES:
        content = raw_bytes[: MAX_STUB_BYTES - 16].decode("utf-8", errors="ignore") + "\n...\n"
    return arcname, content


def collect_target_files(kittlib_root: Path, limit: int | None = None) -> list[tuple[str, Path]]:
    """Scans strictly Z:\kittlib\epub and Z:\kittlib\md (never root files)."""
    targets: list[tuple[str, Path]] = []
    for fmt, ext in (("epub", ".epub"), ("md", ".md")):
        subdir = kittlib_root / fmt
        if not subdir.exists() or not subdir.is_dir():
            continue
        with os.scandir(subdir) as it:
            entries = sorted((e for e in it if e.is_file() and e.name.lower().endswith(ext)), key=lambda x: x.name.lower())
            for entry in entries:
                targets.append((fmt, Path(entry.path)))
                if limit is not None and len(targets) >= limit:
                    return targets
    return targets


def generate_sidecars_to_zip(
    kittlib_root: Path = KITTLIB_ROOT,
    zip_path: Path = DEFAULT_ZIP_PATH,
    limit: int | None = None,
    workers: int = 8,
) -> int:
    meta_index = load_metadata_index(kittlib_root)
    files = collect_target_files(kittlib_root, limit=limit)

    updates: dict[str, str] = {}
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futures = [pool.submit(build_stub_markdown, path, fmt, meta_index) for fmt, path in files]
        for fut in futures:
            arcname, md_text = fut.result()
            updates[arcname] = md_text

    store = VaultrZipStore(zip_path=zip_path)
    return store.upsert_sidecars(updates, replace_all=(limit is None), purge_loose_dir=LEGACY_LOOSE_DIR)


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate zip-backed .vaultr.md sidecars.")
    parser.add_argument("--kittlib", type=Path, default=KITTLIB_ROOT)
    parser.add_argument("--zip-path", type=Path, default=DEFAULT_ZIP_PATH)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()

    total = generate_sidecars_to_zip(
        kittlib_root=args.kittlib,
        zip_path=args.zip_path,
        limit=args.limit,
        workers=args.workers,
    )
    print(f"[OK] Committed {total} sidecars into {args.zip_path} (zero loose fragments).")


if __name__ == "__main__":
    main()
