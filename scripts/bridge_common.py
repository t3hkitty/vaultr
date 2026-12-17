#!/usr/bin/env python3
"""Shared utilities for the KOReader + Calibre CLI + Openlib Extended -> AnyMD/Vaultr Bridge.

Enforces:
- Binary MD5 identity (streaming chunked hash, safe for large libraries)
- Single-line comma-separated `tags:` serialization
- Locked Pacific Standard Time (`-08:00` PST) `[YYYYMMDD-HHMM]` and `YYYY-MM-DD` formatting
- Atomic `.tmp` -> rename (`os.replace`) writes for `.vaultr/zettel_sidecars.zip` and `manifest/object_db.json`
- Relative `./vault` defaults with optional local `.vaultr/bridge_config.yaml` / env overrides
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import zipfile
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import yaml

# Fixed Pacific Standard Time (-08:00 PST) per AnyMD / Jrnlr specification
PST = timezone(timedelta(hours=-8))

SUPPORTED_EBOOK_EXTS = {
    ".epub",
    ".pdf",
    ".mobi",
    ".azw3",
    ".fb2",
    ".cbz",
    ".cbr",
    ".djvu",
    ".txt",
}

DEFAULT_VAULT_DIR = "./vault"
DEFAULT_CALIBRE_LIB = "./calibre_lib"
CONFIG_REL_PATH = Path(".vaultr") / "bridge_config.yaml"
SIDECAR_ZIP_REL_PATH = Path(".vaultr") / "zettel_sidecars.zip"
OBJECT_DB_REL_PATH = Path("manifest") / "object_db.json"
CHECKPOINT_REL_PATH = Path(".vaultr") / "processed_md5s.txt"
SYNCED_HIGHLIGHTS_REL_PATH = Path(".vaultr") / "koreader_synced_highlights.json"


def ensure_utf8_stdio() -> None:
    """Guard Windows PowerShell cp1252 consoles against emoji encoding errors."""
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")


@dataclass
class BridgeConfig:
    """Runtime configuration with portable relative defaults and local override support."""

    vault_dir: Path
    calibre_library: Path
    daily_logs_subdir: str = ""
    openlib_cache_path: Path | None = None
    workers: int = 4
    batch_size: int = 250
    calibre_server_port: int = 8080
    calibre_upstream_port: int = 8081

    @property
    def vaultr_dir(self) -> Path:
        return self.vault_dir / ".vaultr"

    @property
    def sidecar_zip_path(self) -> Path:
        return self.vault_dir / SIDECAR_ZIP_REL_PATH

    @property
    def object_db_path(self) -> Path:
        return self.vault_dir / OBJECT_DB_REL_PATH

    @property
    def checkpoint_path(self) -> Path:
        return self.vault_dir / CHECKPOINT_REL_PATH

    @property
    def synced_highlights_path(self) -> Path:
        return self.vault_dir / SYNCED_HIGHLIGHTS_REL_PATH

    @property
    def daily_logs_dir(self) -> Path:
        if self.daily_logs_subdir.strip():
            return self.vault_dir / self.daily_logs_subdir.strip("/\\")
        return self.vault_dir


def load_bridge_config(
    vault_override: str | None = None,
    calibre_override: str | None = None,
    config_file: str | None = None,
    daily_logs_subdir: str | None = None,
    openlib_cache: str | None = None,
    workers: int | None = None,
    batch_size: int | None = None,
) -> BridgeConfig:
    """Resolve configuration: CLI args > env vars > local bridge_config.yaml > relative defaults."""
    raw_cfg: dict[str, Any] = {}

    candidate_configs: list[Path] = []
    if config_file:
        candidate_configs.append(Path(config_file))
    if vault_override:
        candidate_configs.append(Path(vault_override) / CONFIG_REL_PATH)
    candidate_configs.append(Path(DEFAULT_VAULT_DIR) / CONFIG_REL_PATH)
    candidate_configs.append(Path.cwd() / "bridge_config.local.yaml")

    for cfg_path in candidate_configs:
        if cfg_path.is_file():
            try:
                loaded = yaml.safe_load(cfg_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    raw_cfg = loaded
                    break
            except Exception:
                pass

    vault_str = (
        vault_override
        or os.environ.get("ANYMD_VAULT_DIR")
        or str(raw_cfg.get("vault_dir") or DEFAULT_VAULT_DIR)
    )
    calibre_str = (
        calibre_override
        or os.environ.get("ANYMD_CALIBRE_LIB")
        or str(raw_cfg.get("calibre_library") or DEFAULT_CALIBRE_LIB)
    )
    daily_sub = (
        daily_logs_subdir
        if daily_logs_subdir is not None
        else str(raw_cfg.get("daily_logs_subdir") or "")
    )
    cache_str = openlib_cache or raw_cfg.get("openlib_cache_path")
    resolved_workers = int(workers or raw_cfg.get("workers") or 4)
    resolved_batch = int(batch_size or raw_cfg.get("batch_size") or 250)

    return BridgeConfig(
        vault_dir=Path(vault_str).expanduser().resolve(),
        calibre_library=Path(calibre_str).expanduser().resolve(),
        daily_logs_subdir=daily_sub,
        openlib_cache_path=Path(str(cache_str)).expanduser().resolve() if cache_str else None,
        workers=max(1, resolved_workers),
        batch_size=max(1, resolved_batch),
        calibre_server_port=int(raw_cfg.get("calibre_server_port") or 8080),
        calibre_upstream_port=int(raw_cfg.get("calibre_upstream_port") or 8081),
    )


def pacific_now(dt: datetime | None = None) -> datetime:
    """Return current or converted datetime locked to Pacific Standard Time (-08:00)."""
    if dt is None:
        return datetime.now(PST)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=PST)
    return dt.astimezone(PST)


def format_pacific_date(dt: datetime | None = None) -> str:
    """Format `YYYY-MM-DD` in PST (-08:00)."""
    return pacific_now(dt).strftime("%Y-%m-%d")


def format_pacific_hhmm(dt: datetime | None = None) -> str:
    """Format `HH:MM` in PST (-08:00)."""
    return pacific_now(dt).strftime("%H:%M")


def format_zettel_timestamp(dt: datetime | None = None) -> str:
    """Format `YYYYMMDD-HHMM` in PST (-08:00)."""
    return pacific_now(dt).strftime("%Y%m%d-%H%M")


def format_pacific_iso(dt: datetime | None = None) -> str:
    """Format ISO-8601 string with explicit `-08:00` PST offset."""
    return pacific_now(dt).strftime("%Y-%m-%dT%H:%M:%S-08:00")


def compute_binary_md5(file_path: Path, chunk_size: int = 1024 * 1024) -> str:
    """Compute lowercase 32-hex binary MD5 via streaming chunks (low memory footprint)."""
    digest = hashlib.md5()
    with file_path.open("rb") as fh:
        while True:
            chunk = fh.read(chunk_size)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest().lower()


def compute_koreader_partial_md5(file_path: Path) -> str:
    """Compute KOReader's official `partialMD5` algorithm for matching `.sdr` sidecars.

    KOReader hashes 1024-byte slices at offsets `1024 << (2 * i)` for `i in -1..10`
    (i.e. offset 0, then 1024 * 4^i).
    """
    digest = hashlib.md5()
    step = 1024
    with file_path.open("rb") as fh:
        for i in range(-1, 11):
            offset = 0 if i == -1 else (step << (2 * i))
            fh.seek(offset)
            sample = fh.read(step)
            if not sample:
                break
            digest.update(sample)
    return digest.hexdigest().lower()


def normalize_tags_csv(tags: str | list[str] | set[str] | None, extra: list[str] | None = None) -> str:
    """Normalize any tag list/string into a deterministic single-line comma-separated string."""
    raw_items: list[str] = []
    if isinstance(tags, str):
        raw_items.extend(re.split(r"[,;\n]+", tags))
    elif isinstance(tags, (list, set, tuple)):
        for item in tags:
            if item is not None:
                raw_items.extend(re.split(r"[,;\n]+", str(item)))

    if extra:
        for item in extra:
            if item is not None:
                raw_items.extend(re.split(r"[,;\n]+", str(item)))

    seen: set[str] = set()
    cleaned: list[str] = []
    for item in raw_items:
        token = item.strip().lstrip("#").lower()
        token = re.sub(r"\s+", "-", token)
        if token and token not in seen:
            seen.add(token)
            cleaned.append(token)
    return ", ".join(cleaned)


def parse_tags_list(tags: str | list[str] | None) -> list[str]:
    """Parse normalized tags into a clean list of unique lowercase tokens."""
    csv_str = normalize_tags_csv(tags)
    return [t.strip() for t in csv_str.split(",") if t.strip()]


def parse_sidecar_yaml(raw_text: str) -> tuple[dict[str, Any], str]:
    """Parse a sidecar YAML file (either raw YAML or `---` frontmatter + Markdown body)."""
    text = raw_text.lstrip("\ufeff")
    if text.startswith("---"):
        match = re.match(r"^---\s*\r?\n(.*?)\r?\n---\s*(?:\r?\n(.*))?$", text, flags=re.DOTALL)
        if match:
            frontmatter = yaml.safe_load(match.group(1)) or {}
            body = (match.group(2) or "").strip()
            return (frontmatter if isinstance(frontmatter, dict) else {}), body

    loaded = yaml.safe_load(text)
    if isinstance(loaded, dict):
        return loaded, ""
    return {}, text.strip()


def render_sidecar_yaml(meta: dict[str, Any], body: str = "") -> str:
    """Serialize normalized sidecar with YAML frontmatter and single-line comma-separated `tags:`."""
    normalized = dict(meta)
    normalized["tags"] = normalize_tags_csv(normalized.get("tags"))

    ordered_keys = [
        "md5",
        "partial_md5",
        "title",
        "author",
        "creator_display",
        "calibre_id",
        "isbn",
        "series",
        "series_index",
        "publisher",
        "language",
        "size",
        "mtime",
        "mime_or_ext",
        "reading_status",
        "percent_finished",
        "rating",
        "tags",
        "virtual_folders",
        "rel_paths",
        "zettel_sort",
        "added_at",
        "updated_at",
        "source",
    ]
    ordered: dict[str, Any] = {}
    for key in ordered_keys:
        if key in normalized and normalized[key] is not None:
            ordered[key] = normalized[key]
    for key, val in normalized.items():
        if key not in ordered and val is not None:
            ordered[key] = val

    yaml_text = yaml.safe_dump(
        ordered,
        sort_keys=False,
        allow_unicode=True,
        default_flow_style=False,
        width=4096,
    ).strip()

    title = str(ordered.get("title") or ordered.get("md5") or "Untitled")
    footer = body.strip() if body.strip() else f"# {title}\nIndexed by AnyMD / Vaultr Headless Bridge."
    return f"---\n{yaml_text}\n---\n\n{footer}\n"


def atomic_write_bytes(target_path: Path, payload: bytes) -> None:
    """Atomically write bytes via `.tmp` sibling + `os.replace()`."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.with_name(f"{target_path.name}.{os.getpid()}.tmp")
    try:
        with tmp_path.open("wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def atomic_write_text(target_path: Path, text: str) -> None:
    """Atomically write UTF-8 text via `.tmp` sibling + `os.replace()`."""
    atomic_write_bytes(target_path, text.encode("utf-8"))


def atomic_write_json(target_path: Path, obj: Any) -> None:
    """Atomically write pretty-printed UTF-8 JSON via `.tmp` sibling + `os.replace()`."""
    payload = json.dumps(obj, indent=2, ensure_ascii=False) + "\n"
    atomic_write_text(target_path, payload)


class AtomicZettelStore:
    """Manages atomic reads and batched `.tmp` -> rename updates for `.vaultr/zettel_sidecars.zip`
    and `manifest/object_db.json`."""

    def __init__(self, vault_dir: Path) -> None:
        self.vault_dir = vault_dir
        self.zip_path = vault_dir / SIDECAR_ZIP_REL_PATH
        self.object_db_path = vault_dir / OBJECT_DB_REL_PATH

    def load_object_db(self) -> dict[str, dict[str, Any]]:
        """Load `manifest/object_db.json` (preferring flat manifest, falling back to zip copy)."""
        if self.object_db_path.is_file():
            try:
                data = json.loads(self.object_db_path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return data
            except Exception:
                pass

        if self.zip_path.is_file():
            try:
                with zipfile.ZipFile(self.zip_path, "r") as zf:
                    if "manifest/object_db.json" in zf.namelist():
                        data = json.loads(zf.read("manifest/object_db.json").decode("utf-8"))
                        if isinstance(data, dict):
                            return data
            except Exception:
                pass
        return {}

    def read_sidecar(self, md5_hex: str) -> tuple[dict[str, Any], str]:
        """Read `sidecars/<md5>.yaml` (or root `<md5>.yaml` fallback) from `.vaultr/zettel_sidecars.zip`."""
        md5_lower = md5_hex.lower()
        if not self.zip_path.is_file():
            return {}, ""
        try:
            with zipfile.ZipFile(self.zip_path, "r") as zf:
                for candidate in (f"sidecars/{md5_lower}.yaml", f"{md5_lower}.yaml"):
                    if candidate in zf.namelist():
                        raw = zf.read(candidate).decode("utf-8", errors="replace")
                        return parse_sidecar_yaml(raw)
        except Exception:
            pass
        return {}, ""

    def commit_updates(
        self,
        sidecar_updates: dict[str, str],
        object_db: dict[str, dict[str, Any]],
    ) -> None:
        """Atomically rebuild `.vaultr/zettel_sidecars.zip` and `manifest/object_db.json`.

        Preserves all untouched entries (e.g., `manifest/likr.yaml`, existing sidecars)
        and writes `sidecars/<md5>.yaml` + `manifest/object_db.json` via `.tmp` -> rename.
        """
        existing_entries: dict[str, bytes] = {}
        if self.zip_path.is_file():
            with zipfile.ZipFile(self.zip_path, "r") as zf:
                for info in zf.infolist():
                    if not info.is_dir():
                        existing_entries[info.filename] = zf.read(info.filename)

        for md5_hex, yaml_content in sidecar_updates.items():
            key = f"sidecars/{md5_hex.lower()}.yaml"
            existing_entries[key] = yaml_content.encode("utf-8")

        db_bytes = (json.dumps(object_db, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        existing_entries["manifest/object_db.json"] = db_bytes

        # 1. Atomically replace .vaultr/zettel_sidecars.zip
        self.zip_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_zip = self.zip_path.with_name(f"{self.zip_path.name}.{os.getpid()}.tmp")
        try:
            with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                for name in sorted(existing_entries.keys()):
                    zf.writestr(name, existing_entries[name])
            os.replace(tmp_zip, self.zip_path)
        finally:
            if tmp_zip.exists():
                try:
                    tmp_zip.unlink()
                except OSError:
                    pass

        # 2. Atomically replace standalone manifest/object_db.json
        atomic_write_bytes(self.object_db_path, db_bytes)


def update_status_virtual_folders(
    existing_folders: list[str] | None,
    reading_status: str | None,
) -> list[str]:
    """Maintain `VaultrDAV` virtual folder projections (`By Status/Reading`, `By Status/Finished`)."""
    folders = [f for f in (existing_folders or []) if f and not f.startswith("By Status/")]
    if "Vault" not in folders:
        folders.insert(0, "Vault")
    if "Books" not in folders:
        folders.append("Books")

    status_norm = (reading_status or "").strip().lower()
    if status_norm in {"reading", "in_progress", "currently-reading"}:
        folders.append("By Status/Reading")
    elif status_norm in {"complete", "completed", "finished", "read"}:
        folders.append("By Status/Finished")
    elif status_norm in {"abandoned", "dnf"}:
        folders.append("By Status/Abandoned")
    elif status_norm in {"unread", "to-read", "new"}:
        folders.append("By Status/Unread")

    # Deduplicate while preserving order
    seen: set[str] = set()
    result: list[str] = []
    for folder in folders:
        if folder not in seen:
            seen.add(folder)
            result.append(folder)
    return result
