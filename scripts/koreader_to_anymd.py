#!/usr/bin/env python3
"""KOReader `.sdr` Sidecar -> AnyMD / Vaultr Extension (`koreader_to_anymd.py`).

Parses KOReader Lua sidecars (`*.sdr/metadata.*.lua`) cleanly without `eval()`:
1. Extracts `percent_finished`, `summary.status` (`reading` / `complete` / `abandoned`),
   `summary.rating`, `doc_props`, and `annotations` (plus legacy `bookmarks` / `highlight`).
2. Resolves binary MD5 identity (matching sibling ebook file, `partial_md5_checksum`,
   or existing `manifest/object_db.json` entry).
3. Atomically updates `sidecars/<md5>.yaml` inside `.vaultr/zettel_sidecars.zip` and
   `manifest/object_db.json` (`reading_status`, `percent_finished`, `rating`, single-line
   comma-separated `tags`, and `VaultrDAV` `virtual_folders`: `By Status/Reading` /
   `By Status/Finished`).
4. Idempotently appends new highlights/notes to today's Pacific Time (`-08:00` PST)
   `YYYY-MM-DD.md` in AnyMD format:
   `- **HH:mm** — 🙂📚 **KOReader Highlight** (*[Book Title]*): "> [Highlight text]" — *[User Note]* <!-- id:kr_<hash> -->`
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

try:
    from bridge_common import (
        PST,
        SUPPORTED_EBOOK_EXTS,
        AtomicZettelStore,
        BridgeConfig,
        atomic_write_json,
        atomic_write_text,
        compute_binary_md5,
        compute_koreader_partial_md5,
        ensure_utf8_stdio,
        format_pacific_date,
        format_pacific_hhmm,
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
        atomic_write_json,
        atomic_write_text,
        compute_binary_md5,
        compute_koreader_partial_md5,
        ensure_utf8_stdio,
        format_pacific_date,
        format_pacific_hhmm,
        format_pacific_iso,
        format_zettel_timestamp,
        load_bridge_config,
        normalize_tags_csv,
        render_sidecar_yaml,
        update_status_virtual_folders,
    )


@dataclass
class KoReaderSyncStats:
    sdr_files_found: int = 0
    sidecars_updated: int = 0
    highlights_appended: int = 0
    highlights_skipped_duplicate: int = 0
    errors: int = 0


# ---------------------------------------------------------------------------
# Pure-Python Safe Lua Table Parser (for KOReader metadata.*.lua)
# ---------------------------------------------------------------------------


class LuaSyntaxError(ValueError):
    pass


class LuaTableParser:
    """Recursive-descent parser for KOReader `return { ... }` Lua metadata tables."""

    def __init__(self, source: str) -> None:
        self.src = source
        self.n = len(source)
        self.pos = 0

    def parse(self) -> Any:
        self._skip_ws_and_comments()
        if self._consume_keyword("return"):
            self._skip_ws_and_comments()
        val = self._parse_value()
        return val

    def _peek(self) -> str:
        return self.src[self.pos] if self.pos < self.n else ""

    def _startswith(self, token: str) -> bool:
        return self.src.startswith(token, self.pos)

    def _skip_ws_and_comments(self) -> None:
        while self.pos < self.n:
            ch = self.src[self.pos]
            if ch in " \t\r\n":
                self.pos += 1
            elif self._startswith("--[["):
                end = self.src.find("]]", self.pos + 4)
                self.pos = self.n if end == -1 else end + 2
            elif self._startswith("--"):
                nl = self.src.find("\n", self.pos + 2)
                self.pos = self.n if nl == -1 else nl + 1
            else:
                break

    def _consume_keyword(self, word: str) -> bool:
        if self._startswith(word):
            end = self.pos + len(word)
            if end >= self.n or not (self.src[end].isalnum() or self.src[end] == "_"):
                self.pos = end
                return True
        return False

    def _parse_value(self) -> Any:
        self._skip_ws_and_comments()
        if self.pos >= self.n:
            return None
        ch = self._peek()
        if ch == "{":
            return self._parse_table()
        if ch in ('"', "'"):
            return self._parse_quoted_string()
        if self._startswith("[["):
            return self._parse_long_string()
        if self._consume_keyword("true"):
            return True
        if self._consume_keyword("false"):
            return False
        if self._consume_keyword("nil"):
            return None
        if ch in "-0123456789.":
            return self._parse_number()
        # Bare identifier fallback
        return self._parse_identifier()

    def _parse_table(self) -> Any:
        if self._peek() != "{":
            raise LuaSyntaxError(f"Expected '{{' at {self.pos}")
        self.pos += 1
        entries: list[tuple[Any, Any]] = []
        auto_index = 1
        has_explicit_non_seq = False

        while True:
            self._skip_ws_and_comments()
            if self.pos >= self.n:
                raise LuaSyntaxError("Unterminated Lua table")
            if self._peek() == "}":
                self.pos += 1
                break

            key: Any = None
            if self._peek() == "[":
                self.pos += 1
                self._skip_ws_and_comments()
                key = self._parse_value()
                self._skip_ws_and_comments()
                if self._peek() != "]":
                    raise LuaSyntaxError(f"Expected ']' at {self.pos}")
                self.pos += 1
                self._skip_ws_and_comments()
                if self._peek() != "=":
                    raise LuaSyntaxError(f"Expected '=' after key at {self.pos}")
                self.pos += 1
                val = self._parse_value()
                if not isinstance(key, int):
                    has_explicit_non_seq = True
                entries.append((key, val))
            else:
                saved = self.pos
                ident = self._try_parse_ident_key()
                if ident is not None:
                    has_explicit_non_seq = True
                    val = self._parse_value()
                    entries.append((ident, val))
                else:
                    self.pos = saved
                    val = self._parse_value()
                    entries.append((auto_index, val))
                    auto_index += 1

            self._skip_ws_and_comments()
            if self._peek() in (",", ";"):
                self.pos += 1

        if not entries:
            return {}
        if not has_explicit_non_seq:
            keys = [k for k, _ in entries]
            if all(isinstance(k, int) for k in keys) and sorted(keys) == list(
                range(1, len(keys) + 1)
            ):
                ordered = sorted(entries, key=lambda kv: kv[0])
                return [v for _, v in ordered]
        return {k: v for k, v in entries}

    def _try_parse_ident_key(self) -> str | None:
        m = re.match(r"[A-Za-z_][A-Za-z0-9_]*", self.src[self.pos :])
        if not m:
            return None
        end = self.pos + m.end()
        cursor = end
        while cursor < self.n and self.src[cursor] in " \t\r\n":
            cursor += 1
        if cursor < self.n and self.src[cursor] == "=" and not self.src.startswith("==", cursor):
            self.pos = cursor + 1
            return m.group(0)
        return None

    def _parse_quoted_string(self) -> str:
        quote = self.src[self.pos]
        self.pos += 1
        out: list[str] = []
        while self.pos < self.n:
            ch = self.src[self.pos]
            self.pos += 1
            if ch == quote:
                return "".join(out)
            if ch == "\\" and self.pos < self.n:
                esc = self.src[self.pos]
                self.pos += 1
                if esc == "n":
                    out.append("\n")
                elif esc == "r":
                    out.append("\r")
                elif esc == "t":
                    out.append("\t")
                elif esc == "\\":
                    out.append("\\")
                elif esc in ('"', "'"):
                    out.append(esc)
                elif esc == "\n":
                    out.append("\n")
                elif esc.isdigit():
                    digits = esc
                    for _ in range(2):
                        if self.pos < self.n and self.src[self.pos].isdigit():
                            digits += self.src[self.pos]
                            self.pos += 1
                        else:
                            break
                    out.append(chr(int(digits)))
                else:
                    out.append(esc)
            else:
                out.append(ch)
        raise LuaSyntaxError("Unterminated quoted string")

    def _parse_long_string(self) -> str:
        self.pos += 2
        if self.pos < self.n and self.src[self.pos] == "\n":
            self.pos += 1
        end = self.src.find("]]", self.pos)
        if end == -1:
            raise LuaSyntaxError("Unterminated long string")
        val = self.src[self.pos : end]
        self.pos = end + 2
        return val

    def _parse_number(self) -> int | float:
        m = re.match(r"-?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)", self.src[self.pos :])
        if not m:
            raise LuaSyntaxError(f"Invalid number at {self.pos}")
        token = m.group(0)
        self.pos += len(token)
        if token.startswith(("0x", "-0x")):
            return int(token, 16)
        if "." in token or "e" in token or "E" in token:
            return float(token)
        return int(token)

    def _parse_identifier(self) -> str:
        m = re.match(r"[A-Za-z_][A-Za-z0-9_]*", self.src[self.pos :])
        if not m:
            raise LuaSyntaxError(f"Unexpected token at {self.pos}: {self.src[self.pos : self.pos + 20]!r}")
        self.pos += m.end()
        return m.group(0)


def parse_koreader_lua(raw_text: str) -> dict[str, Any]:
    parsed = LuaTableParser(raw_text).parse()
    return parsed if isinstance(parsed, dict) else {}


# ---------------------------------------------------------------------------
# Annotation & Metadata Extraction
# ---------------------------------------------------------------------------


def extract_annotations(lua_data: dict[str, Any]) -> list[dict[str, Any]]:
    """Extract highlights & notes from KOReader `annotations`, `bookmarks`, or `highlight` tables."""
    results: list[dict[str, Any]] = []

    raw_annotations = lua_data.get("annotations")
    if isinstance(raw_annotations, list):
        iter_items = raw_annotations
    elif isinstance(raw_annotations, dict):
        iter_items = list(raw_annotations.values())
    else:
        iter_items = []

    for item in iter_items:
        if not isinstance(item, dict):
            continue
        text = str(item.get("text") or "").strip()
        note = str(item.get("note") or "").strip()
        if not text and not note:
            continue
        results.append(
            {
                "text": text,
                "note": note,
                "chapter": str(item.get("chapter") or "").strip(),
                "page": item.get("pageno") or item.get("page") or "",
                "datetime": str(item.get("datetime") or item.get("datetime_updated") or "").strip(),
            }
        )

    # Legacy KOReader `bookmarks` / `highlight` fallback if `annotations` absent
    if not results:
        raw_bookmarks = lua_data.get("bookmarks")
        bm_items = (
            raw_bookmarks
            if isinstance(raw_bookmarks, list)
            else list(raw_bookmarks.values())
            if isinstance(raw_bookmarks, dict)
            else []
        )
        for item in bm_items:
            if not isinstance(item, dict):
                continue
            text = str(item.get("notes") or item.get("text") or "").strip()
            note = str(item.get("text") or "").strip() if item.get("notes") else ""
            if not text:
                continue
            results.append(
                {
                    "text": text,
                    "note": note if note != text else "",
                    "chapter": str(item.get("chapter") or "").strip(),
                    "page": item.get("page") or "",
                    "datetime": str(item.get("datetime") or "").strip(),
                }
            )

    return results


def resolve_sibling_ebook(sdr_dir: Path) -> Path | None:
    """Given `/path/MyBook.sdr`, locate sibling `/path/MyBook.epub` (or other supported ebook)."""
    if not sdr_dir.name.lower().endswith(".sdr"):
        return None
    stem = sdr_dir.name[:-4]
    parent = sdr_dir.parent
    for ext in SUPPORTED_EBOOK_EXTS:
        candidate = parent / f"{stem}{ext}"
        if candidate.is_file():
            return candidate
    # Also check if `metadata.<ext>.lua` hints at the extension
    for meta_file in sdr_dir.glob("metadata.*.lua"):
        parts = meta_file.name.split(".")
        if len(parts) >= 3:
            ext = f".{parts[1].lower()}"
            candidate = parent / f"{stem}{ext}"
            if candidate.is_file():
                return candidate
    return None


def resolve_book_md5(
    sdr_dir: Path,
    lua_data: dict[str, Any],
    object_db: dict[str, dict[str, Any]],
) -> tuple[str, Path | None, str | None]:
    """Resolve canonical binary MD5 for a KOReader `.sdr` folder.

    Returns `(binary_md5, sibling_ebook_path_or_none, partial_md5_or_none)`.
    """
    partial_md5 = str(lua_data.get("partial_md5_checksum") or "").strip().lower() or None
    sibling = resolve_sibling_ebook(sdr_dir)
    if sibling is not None:
        full_md5 = compute_binary_md5(sibling)
        if not partial_md5:
            partial_md5 = compute_koreader_partial_md5(sibling)
        return full_md5, sibling, partial_md5

    # Lookup in object_db by partial_md5
    if partial_md5:
        for md5_hex, rec in object_db.items():
            if str(rec.get("partial_md5") or "").lower() == partial_md5:
                return md5_hex.lower(), None, partial_md5

    # Lookup in object_db by doc_path / filename stem
    sdr_stem = sdr_dir.name[:-4].lower()
    doc_path_str = str(lua_data.get("doc_path") or "").lower()
    for md5_hex, rec in object_db.items():
        for rp in rec.get("rel_paths") or []:
            rp_path = Path(str(rp))
            if rp_path.stem.lower() == sdr_stem or (doc_path_str and rp_path.name.lower() in doc_path_str):
                return md5_hex.lower(), None, partial_md5

    # Fallback deterministic MD5 from partial_md5 or doc identity
    seed = partial_md5 or f"koreader:{sdr_dir.name}"
    if re.fullmatch(r"[a-f0-9]{32}", seed):
        return seed, None, partial_md5
    return hashlib.md5(seed.encode("utf-8")).hexdigest().lower(), None, partial_md5


def normalize_reading_status(raw_status: Any, percent_finished: float) -> str:
    val = str(raw_status or "").strip().lower()
    if val in {"complete", "completed", "finished", "read"}:
        return "complete"
    if val in {"reading", "in_progress", "currently-reading"}:
        return "reading"
    if val in {"abandoned", "dnf"}:
        return "abandoned"
    if percent_finished >= 0.99:
        return "complete"
    if percent_finished > 0.0:
        return "reading"
    return "unread"


def compute_highlight_hash(md5_hex: str, highlight_text: str, note: str, chapter: str, page: Any) -> str:
    """Deterministic 8-hex hash so highlight re-imports are 100% idempotent."""
    canonical = "|".join(
        [
            md5_hex.lower(),
            re.sub(r"\s+", " ", highlight_text.strip()),
            re.sub(r"\s+", " ", note.strip()),
            chapter.strip(),
            str(page).strip(),
        ]
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:8]


def parse_koreader_datetime(dt_str: str) -> datetime | None:
    if not dt_str:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
        try:
            return datetime.strptime(dt_str[:19], fmt).replace(tzinfo=PST)
        except ValueError:
            continue
    return None


def format_anymd_highlight_line(
    book_title: str,
    highlight_text: str,
    user_note: str,
    highlight_hash: str,
    when: datetime | None = None,
    chapter: str = "",
    page: Any = "",
) -> str:
    """Format highlight into canonical AnyMD Pacific Time Markdown bullet."""
    hhmm = format_pacific_hhmm(when)
    zettel_ts = format_zettel_timestamp(when)
    clean_text = re.sub(r"\s+", " ", highlight_text.strip())
    clean_note = re.sub(r"\s+", " ", user_note.strip())

    loc_parts: list[str] = []
    if chapter:
        loc_parts.append(chapter)
    if str(page).strip():
        loc_parts.append(f"p.{page}")
    loc_suffix = f" ({', '.join(loc_parts)})" if loc_parts else ""

    note_part = f" — *{clean_note}*" if clean_note else ""
    return (
        f'- **{hhmm}** `[{zettel_ts}]` — 🙂📚 **KOReader Highlight** '
        f'(*{book_title}*{loc_suffix}): "> {clean_text}"{note_part} '
        f"<!-- id:kr_{highlight_hash} -->"
    )


def discover_sdr_metadata_files(search_root: Path) -> list[Path]:
    found: list[Path] = []
    skip_dirs = {".vaultr", ".git", "node_modules", "__pycache__"}
    for root, dirs, files in os.walk(search_root):
        dirs[:] = [d for d in sorted(dirs) if d not in skip_dirs]
        root_path = Path(root)
        if root_path.name.lower().endswith(".sdr"):
            for fname in sorted(files):
                if fname.startswith("metadata.") and fname.endswith(".lua"):
                    found.append(root_path / fname)
    return found


def load_synced_highlight_hashes(path: Path) -> set[str]:
    if not path.is_file():
        return set()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return {str(x) for x in data}
        if isinstance(data, dict) and isinstance(data.get("hashes"), list):
            return {str(x) for x in data["hashes"]}
    except Exception:
        pass
    return set()


def save_synced_highlight_hashes(path: Path, hashes: set[str]) -> None:
    payload = {
        "updated_at": format_pacific_iso(),
        "hashes": sorted(hashes),
    }
    atomic_write_json(path, payload)


def sync_koreader_sdrs(
    config: BridgeConfig,
    sdr_scan_root: Path | None = None,
    log_date_override: str | None = None,
) -> KoReaderSyncStats:
    """Ingest all `.sdr/metadata.*.lua` sidecars into `.vaultr/zettel_sidecars.zip`,
    `manifest/object_db.json`, and today's `YYYY-MM-DD.md`."""
    stats = KoReaderSyncStats()
    scan_root = (sdr_scan_root or config.vault_dir).resolve()
    if not scan_root.exists():
        raise FileNotFoundError(f"SDR scan root does not exist: {scan_root}")

    store = AtomicZettelStore(config.vault_dir)
    object_db = store.load_object_db()
    synced_hashes = load_synced_highlight_hashes(config.synced_highlights_path)

    sdr_files = discover_sdr_metadata_files(scan_root)
    stats.sdr_files_found = len(sdr_files)
    if not sdr_files:
        return stats

    today_str = log_date_override or format_pacific_date()
    daily_md_path = config.daily_logs_dir / f"{today_str}.md"
    existing_md_text = (
        daily_md_path.read_text(encoding="utf-8", errors="replace")
        if daily_md_path.is_file()
        else ""
    )

    # Also harvest any existing `<!-- id:kr_<hash> -->` markers already inside today's log
    for match in re.finditer(r"<!--\s*id:kr_([a-f0-9]{8})\s*-->", existing_md_text):
        synced_hashes.add(match.group(1))

    sidecar_updates: dict[str, str] = {}
    new_md_lines: list[str] = []

    for meta_lua_path in sdr_files:
        try:
            raw_lua = meta_lua_path.read_text(encoding="utf-8", errors="replace")
            lua_data = parse_koreader_lua(raw_lua)
        except Exception:
            stats.errors += 1
            continue

        sdr_dir = meta_lua_path.parent
        md5_hex, sibling_ebook, partial_md5 = resolve_book_md5(sdr_dir, lua_data, object_db)

        doc_props = lua_data.get("doc_props") if isinstance(lua_data.get("doc_props"), dict) else {}
        summary = lua_data.get("summary") if isinstance(lua_data.get("summary"), dict) else {}

        percent_raw = lua_data.get("percent_finished")
        try:
            percent_finished = round(float(percent_raw), 4) if percent_raw is not None else 0.0
        except (TypeError, ValueError):
            percent_finished = 0.0

        reading_status = normalize_reading_status(summary.get("status"), percent_finished)
        rating_raw = summary.get("rating")
        rating: int | None = None
        if rating_raw is not None:
            try:
                r_int = int(rating_raw)
                if r_int > 0:
                    rating = r_int
            except (TypeError, ValueError):
                pass

        existing_sidecar, existing_body = store.read_sidecar(md5_hex)
        existing_db_rec = object_db.get(md5_hex, {})

        book_title = str(
            doc_props.get("display_title")
            or doc_props.get("title")
            or existing_sidecar.get("title")
            or existing_db_rec.get("title")
            or sdr_dir.name[:-4]
        ).strip()
        book_author = str(
            doc_props.get("authors")
            or existing_sidecar.get("author")
            or existing_db_rec.get("author")
            or "Unknown"
        ).strip()

        status_tag = "finished" if reading_status == "complete" else reading_status
        merged_tags = normalize_tags_csv(
            existing_sidecar.get("tags") or existing_db_rec.get("tags"),
            extra=["koreader", "ebook", status_tag],
        )
        virtual_folders = update_status_virtual_folders(
            existing_sidecar.get("virtual_folders") or existing_db_rec.get("virtual_folders"),
            reading_status,
        )

        rel_paths = list(existing_db_rec.get("rel_paths") or existing_sidecar.get("rel_paths") or [])
        if sibling_ebook is not None:
            try:
                rel_p = sibling_ebook.relative_to(config.vault_dir).as_posix()
                if rel_p not in rel_paths:
                    rel_paths.append(rel_p)
            except ValueError:
                pass

        now_iso = format_pacific_iso()
        updated_record: dict[str, Any] = {
            **existing_db_rec,
            **existing_sidecar,
            "md5": md5_hex,
            "title": book_title,
            "author": book_author,
            "creator_display": book_author,
            "reading_status": reading_status,
            "percent_finished": percent_finished,
            "tags": merged_tags,
            "virtual_folders": virtual_folders,
            "rel_paths": rel_paths,
            "added_at": existing_db_rec.get("added_at") or now_iso,
            "updated_at": now_iso,
            "source": "koreader_to_anymd",
        }
        if partial_md5:
            updated_record["partial_md5"] = partial_md5
        if rating is not None:
            updated_record["rating"] = rating
        if sibling_ebook is not None and sibling_ebook.is_file():
            st = sibling_ebook.stat()
            updated_record.setdefault("size", st.st_size)
            updated_record.setdefault("mtime", int(st.st_mtime))
            updated_record.setdefault("mime_or_ext", sibling_ebook.suffix.lstrip(".").lower())

        object_db[md5_hex] = updated_record
        sidecar_updates[md5_hex] = render_sidecar_yaml(updated_record, body=existing_body)
        stats.sidecars_updated += 1

        # Extract & format highlights idempotently
        annotations = extract_annotations(lua_data)
        for ann in annotations:
            hl_hash = compute_highlight_hash(
                md5_hex=md5_hex,
                highlight_text=ann["text"],
                note=ann["note"],
                chapter=ann["chapter"],
                page=ann["page"],
            )
            if hl_hash in synced_hashes:
                stats.highlights_skipped_duplicate += 1
                continue

            when_dt = parse_koreader_datetime(ann["datetime"])
            line = format_anymd_highlight_line(
                book_title=book_title,
                highlight_text=ann["text"],
                user_note=ann["note"],
                highlight_hash=hl_hash,
                when=when_dt,
                chapter=ann["chapter"],
                page=ann["page"],
            )
            new_md_lines.append(line)
            synced_hashes.add(hl_hash)
            stats.highlights_appended += 1

    if sidecar_updates:
        store.commit_updates(sidecar_updates=sidecar_updates, object_db=object_db)

    if new_md_lines:
        prefix = existing_md_text
        if prefix and not prefix.endswith("\n"):
            prefix += "\n"
        updated_md = prefix + "\n".join(new_md_lines) + "\n"
        atomic_write_text(daily_md_path, updated_md)
        save_synced_highlight_hashes(config.synced_highlights_path, synced_hashes)

    return stats


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="KOReader `.sdr` Sidecar -> AnyMD / Vaultr Atomic Sync Extension."
    )
    parser.add_argument("--vault", help="Vault directory (default: ./vault or local bridge_config.yaml)")
    parser.add_argument("--sdr-root", help="Optional separate folder to scan for *.sdr directories")
    parser.add_argument("--config", help="Optional path to bridge_config.yaml")
    parser.add_argument("--daily-logs-subdir", help="Optional relative subfolder for YYYY-MM-DD.md logs")
    parser.add_argument("--date", help="Optional YYYY-MM-DD override for target daily log file")
    return parser


def main(argv: list[str] | None = None) -> int:
    ensure_utf8_stdio()
    args = build_arg_parser().parse_args(argv)
    cfg = load_bridge_config(
        vault_override=args.vault,
        config_file=args.config,
        daily_logs_subdir=args.daily_logs_subdir,
    )
    stats = sync_koreader_sdrs(
        config=cfg,
        sdr_scan_root=Path(args.sdr_root) if args.sdr_root else None,
        log_date_override=args.date,
    )
    print(
        f"[koreader_to_anymd] SDRs={stats.sdr_files_found} SidecarsUpdated={stats.sidecars_updated} "
        f"HighlightsAppended={stats.highlights_appended} "
        f"DuplicatesSkipped={stats.highlights_skipped_duplicate} Errors={stats.errors}"
    )
    return 0 if stats.errors == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
