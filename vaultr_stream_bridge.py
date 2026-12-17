#!/usr/bin/env python3
"""
Vaultr Full-Fledged App Server & On-Demand Stream Bridge (127.0.0.1:8766)
- Serves the Kawaiianism / Plumpitude v3.0 web app at / and /app/*
- Serves compiled TypeScript ES modules at /dist/*
- Provides JSON APIs for sidecar indexing, preview, atomic updates, dry-run MD5 dedupe,
  surgical rclone command building, KOReader .sdr sync, and vaultr-exts registry
- Streams local/mounted library files via RFC 7233 HTTP/1.1 Range requests at /stream/*
"""
from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import os
import re
import subprocess
import sys
import time
import zipfile
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from vaultr_zip_store import VaultrZipStore

try:
    import yaml  # type: ignore
except ImportError:
    yaml = None

APP_ROOT = Path(__file__).resolve().parent
DEFAULT_KITTLIB = Path(r"Z:\kittlib")
DEFAULT_PLACEHOLDERS = Path(r"M:\meow-vault\library\placeholders")
DEFAULT_ZIP_STORE = Path(r"M:\meow-vault\library\vaultr-sidecars.zip")
DEFAULT_EXTS_REGISTRY = Path(r"C:\Scripts\vaultr-exts\registry\extensions.json")
DEFAULT_BUNDLE_MANIFEST = APP_ROOT / "bundles" / "vaultr.bundle.json"
DEFAULT_CONFIG_PATH = APP_ROOT / "vaultr_config.json"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8766

DEFAULT_CONFIG: dict[str, Any] = {
    "kittlib_root": str(DEFAULT_KITTLIB),
    "sidecar_zip_path": str(DEFAULT_ZIP_STORE),
    "loose_sidecar_dir": "",
    "staging_dir": "",
    "overwrite_existing_yaml": False,
    "preserve_alternate_formats": True,
    "showAdvancedStubs": False,
}

PRIMARY_EXTS = {".epub", ".md", ".pdf", ".cbz", ".cbr", ".txt", ".mobi", ".azw3"}
ALT_FORMAT_EXTS = {".kra", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".mp3", ".m4b", ".flac"}

RANGE_RE = re.compile(r"bytes=(\d+)-(\d*)")
FRONTMATTER_RE = re.compile(r"^---\r?\n(.*?)\r?\n---\r?\n?(.*)$", re.DOTALL)

PREFERRED_REMOTES = ["local", "Z:", "T:", "meow-vault", "koofr:", "davjump:", "tbox:"]
REMOTE_PRIORITY = {name: idx for idx, name in enumerate(PREFERRED_REMOTES)}

MIME_OVERRIDES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".epub": "application/epub+zip",
    ".md": "text/markdown; charset=utf-8",
    ".yaml": "text/yaml; charset=utf-8",
    ".yml": "text/yaml; charset=utf-8",
}


def _guess_mime(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in MIME_OVERRIDES:
        return MIME_OVERRIDES[ext]
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or "application/octet-stream"


def _parse_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    match = FRONTMATTER_RE.match(text)
    if not match:
        return {}, text
    raw_yaml, body = match.group(1), match.group(2)
    if yaml is not None:
        try:
            parsed = yaml.safe_load(raw_yaml)
            if isinstance(parsed, dict):
                return parsed, body
        except Exception:
            pass

    # Fallback line-based parser when PyYAML is unavailable
    data: dict[str, Any] = {}
    current_key: str | None = None
    for line in raw_yaml.splitlines():
        if not line.strip() or line.strip().startswith("#"):
            continue
        if line.startswith("  - ") or line.startswith("- "):
            val = line.split("- ", 1)[1].strip().strip('"').strip("'")
            if current_key and isinstance(data.get(current_key), list):
                data[current_key].append(val)
            continue
        if ":" in line:
            key, val = line.split(":", 1)
            key = key.strip()
            val = val.strip()
            current_key = key
            if val == "":
                data[key] = []
            elif val.startswith("[") and val.endswith("]"):
                inner = val[1:-1].strip()
                data[key] = [v.strip().strip('"').strip("'") for v in inner.split(",") if v.strip()] if inner else []
            elif val.isdigit():
                data[key] = int(val)
            else:
                data[key] = val.strip('"').strip("'")
    return data, body


def _serialize_frontmatter(meta: dict[str, Any], body: str) -> str:
    if yaml is not None:
        dumped = yaml.safe_dump(meta, sort_keys=False, allow_unicode=True).strip()
        return f"---\n{dumped}\n---\n{body}"
    lines = ["---"]
    for k, v in meta.items():
        if isinstance(v, list):
            if not v:
                lines.append(f"{k}: []")
            else:
                lines.append(f"{k}:")
                for item in v:
                    lines.append(f"  - {item}")
        elif isinstance(v, (int, float, bool)):
            lines.append(f"{k}: {v}")
        elif v is None:
            lines.append(f"{k}: null")
        else:
            s = str(v).replace('"', '\\"')
            lines.append(f'{k}: "{s}"')
    lines.append("---")
    return "\n".join(lines) + "\n" + body


def _normalize_item(
    meta: dict[str, Any],
    sidecar_rel: str,
    fallback_mtime: str,
    body: str = "",
) -> dict[str, Any]:
    raw_path = str(meta.get("path") or sidecar_rel.removesuffix(".vaultr.md").removesuffix(".anymd"))
    tags = meta.get("tags") or []
    if isinstance(tags, str):
        tags = [t.strip() for t in tags.split(",") if t.strip()]
    vfolders = meta.get("virtual_folders") or []
    if isinstance(vfolders, str):
        vfolders = [v.strip() for v in vfolders.split(",") if v.strip()]

    return {
        "path": raw_path,
        "real_path": str(meta.get("real_path") or (DEFAULT_KITTLIB / raw_path)),
        "remote": str(meta.get("remote") or "local"),
        "remotePath": meta.get("remotePath") or meta.get("remote_uri"),
        "md5": str(meta.get("md5") or meta.get("binary_md5") or ""),
        "size": int(meta.get("size") or 0),
        "mtime": str(meta.get("mtime") or fallback_mtime),
        "added_at": str(meta.get("added_at") or meta.get("mtime") or fallback_mtime),
        "ingest_source": str(meta.get("ingest_source") or "local"),
        "mimeOrExt": str(meta.get("mimeOrExt") or Path(raw_path).suffix.lstrip(".") or "file"),
        "tags": list(tags),
        "virtual_folders": list(vfolders),
        "sidecarPath": sidecar_rel,
        "title": meta.get("title") or Path(raw_path).name,
        "author": meta.get("author") or "",
        "series": meta.get("series") or "",
        "notes": body.strip(),
    }


class VaultrAppState:
    def __init__(
        self,
        kittlib_root: Path = DEFAULT_KITTLIB,
        placeholders_root: Path = DEFAULT_PLACEHOLDERS,
        zip_store_path: Path = DEFAULT_ZIP_STORE,
        exts_registry_path: Path = DEFAULT_EXTS_REGISTRY,
        config_path: Path = DEFAULT_CONFIG_PATH,
    ) -> None:
        self.config_path = config_path
        self.exts_registry_path = exts_registry_path
        self.config: dict[str, Any] = dict(DEFAULT_CONFIG)
        if self.config_path.exists():
            try:
                loaded = json.loads(self.config_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    self.config.update(loaded)
            except Exception:
                pass
        # Explicit constructor args override config defaults when provided
        if kittlib_root != DEFAULT_KITTLIB:
            self.config["kittlib_root"] = str(kittlib_root)
        if zip_store_path != DEFAULT_ZIP_STORE:
            self.config["sidecar_zip_path"] = str(zip_store_path)
        if placeholders_root != DEFAULT_PLACEHOLDERS:
            self.config["loose_sidecar_dir"] = str(placeholders_root)

        self._sync_paths_from_config()
        self._cached_items: list[dict[str, Any]] = []
        self._last_scan_ts: float = 0.0

    def _sync_paths_from_config(self) -> None:
        self.kittlib_root = Path(self.config.get("kittlib_root") or str(DEFAULT_KITTLIB))
        zpath = str(self.config.get("sidecar_zip_path") or "").strip()
        self.zip_store_path = Path(zpath) if zpath else Path("")
        lpath = str(self.config.get("loose_sidecar_dir") or "").strip()
        self.placeholders_root = Path(lpath) if lpath else DEFAULT_PLACEHOLDERS

    def save_config(self, new_cfg: dict[str, Any] | None = None, reset: bool = False) -> dict[str, Any]:
        if reset:
            self.config = dict(DEFAULT_CONFIG)
        elif isinstance(new_cfg, dict):
            for k in DEFAULT_CONFIG:
                if k in new_cfg:
                    self.config[k] = new_cfg[k]
        self.config_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.config_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self.config, indent=2), encoding="utf-8")
        os.replace(tmp, self.config_path)
        self._sync_paths_from_config()
        self._last_scan_ts = 0.0
        return self.config

    def path_status(self) -> dict[str, dict[str, Any]]:
        def _stat(p_str: str) -> dict[str, Any]:
            if not p_str:
                return {"path": "", "configured": False, "exists": False, "is_dir": False, "is_file": False}
            p = Path(p_str)
            exists = p.exists()
            return {
                "path": str(p),
                "configured": True,
                "exists": exists,
                "is_dir": p.is_dir() if exists else False,
                "is_file": p.is_file() if exists else False,
            }

        kroot = str(self.config.get("kittlib_root") or "")
        return {
            "kittlib_root": _stat(kroot),
            "kittlib_md": _stat(str(Path(kroot) / "md")) if kroot else _stat(""),
            "kittlib_epub": _stat(str(Path(kroot) / "epub")) if kroot else _stat(""),
            "sidecar_zip_path": _stat(str(self.config.get("sidecar_zip_path") or "")),
            "loose_sidecar_dir": _stat(str(self.config.get("loose_sidecar_dir") or "")),
            "staging_dir": _stat(str(self.config.get("staging_dir") or "")),
        }

    def _source_folders(self) -> list[tuple[str, Path]]:
        folders: list[tuple[str, Path]] = []
        if self.kittlib_root.exists():
            for sub in ("epub", "md"):
                p = self.kittlib_root / sub
                if p.exists() and p.is_dir():
                    folders.append((f"kittlib/{sub}", p))
            if not folders:
                folders.append(("kittlib", self.kittlib_root))
        staging = str(self.config.get("staging_dir") or "").strip()
        if staging:
            sp = Path(staging)
            if sp.exists() and sp.is_dir():
                folders.append(("staging", sp))
        return folders

    def scan_sources(self, max_files: int = 2000) -> dict[str, Any]:
        allowed_exts = set(PRIMARY_EXTS)
        if self.config.get("preserve_alternate_formats", True):
            allowed_exts |= ALT_FORMAT_EXTS

        existing_items, _, warnings = self.load_index(force_refresh=False, max_items=5000)
        existing_paths = {str(it.get("path") or "").replace("\\", "/").lower() for it in existing_items}
        existing_arcs = {str(it.get("sidecarPath") or "").replace("\\", "/").lower() for it in existing_items}

        folders = self._source_folders()
        if not folders:
            warnings.append(f"No readable source folders found under {self.kittlib_root}")

        missing: list[dict[str, Any]] = []
        existing_count = 0
        total_sources = 0

        for label, folder in folders:
            stack = [folder]
            while stack and total_sources < max_files:
                cur = stack.pop()
                try:
                    with os.scandir(cur) as it:
                        for entry in it:
                            if entry.name.startswith("."):
                                continue
                            if entry.is_dir(follow_symlinks=False):
                                stack.append(Path(entry.path))
                            else:
                                ep = Path(entry.path)
                                if ep.suffix.lower() not in allowed_exts:
                                    continue
                                total_sources += 1
                                rel_from_kitt = (
                                    str(ep.relative_to(self.kittlib_root)).replace("\\", "/")
                                    if ep.is_relative_to(self.kittlib_root)
                                    else f"{label}/{ep.name}"
                                )
                                arcname = f"{rel_from_kitt}.vaultr.md"
                                if rel_from_kitt.lower() in existing_paths or arcname.lower() in existing_arcs:
                                    existing_count += 1
                                else:
                                    st = ep.stat()
                                    missing.append(
                                        {
                                            "relPath": rel_from_kitt,
                                            "absPath": str(ep),
                                            "arcname": arcname,
                                            "size": st.st_size,
                                            "ext": ep.suffix.lstrip(".").lower(),
                                        }
                                    )
                                if total_sources >= max_files:
                                    break
                except OSError as exc:
                    warnings.append(f"Scan error in {cur}: {exc}")

        return {
            "total_sources": total_sources,
            "existing_count": existing_count,
            "missing_count": len(missing),
            "missing": missing[:200],
            "warnings": warnings,
            "status": self.path_status(),
        }

    def generate_sidecars(self, max_files: int = 500) -> dict[str, Any]:
        scan = self.scan_sources(max_files=max_files)
        overwrite = bool(self.config.get("overwrite_existing_yaml", False))
        allowed_exts = set(PRIMARY_EXTS)
        if self.config.get("preserve_alternate_formats", True):
            allowed_exts |= ALT_FORMAT_EXTS

        targets_to_process: list[dict[str, Any]] = list(scan["missing"])
        skipped = scan["existing_count"] if not overwrite else 0
        created = 0
        updated = 0
        errors = 0
        logs: list[dict[str, str]] = []
        updates: dict[str, str] = {}
        now_iso = datetime.now(timezone.utc).isoformat()

        for entry in targets_to_process:
            ep = Path(entry["absPath"])
            try:
                h = hashlib.md5()
                with ep.open("rb") as f:
                    h.update(f.read(65536))
                md5_val = h.hexdigest()
                meta = {
                    "path": entry["relPath"],
                    "real_path": entry["absPath"],
                    "remote": "Z:" if str(self.kittlib_root).upper().startswith("Z:") else "local",
                    "md5": md5_val,
                    "size": entry["size"],
                    "added_at": now_iso,
                    "ingest_source": "vaultr-generator",
                    "mimeOrExt": entry["ext"] or "file",
                    "title": ep.stem,
                    "tags": [],
                    "virtual_folders": [],
                }
                updates[entry["arcname"]] = _serialize_frontmatter(meta, "")
                created += 1
                logs.append({"file": entry["relPath"], "status": "created", "target": entry["arcname"]})
            except Exception as exc:
                errors += 1
                logs.append({"file": entry["relPath"], "status": "error", "target": str(exc)})

        dest_desc = []
        commit_diff = None
        if updates:
            zip_str = str(self.config.get("sidecar_zip_path") or "").strip()
            if zip_str:
                store = VaultrZipStore(Path(zip_str))
                store.upsert_sidecars(updates, purge_loose_dir=None)
                commit_diff = store.last_commit_diff
                dest_desc.append(zip_str)
            loose_str = str(self.config.get("loose_sidecar_dir") or "").strip()
            if loose_str:
                ldir = Path(loose_str)
                ldir.mkdir(parents=True, exist_ok=True)
                for arcname, content in updates.items():
                    out_p = ldir / arcname
                    out_p.parent.mkdir(parents=True, exist_ok=True)
                    tmp = out_p.with_suffix(out_p.suffix + ".tmp")
                    tmp.write_text(content, encoding="utf-8")
                    os.replace(tmp, out_p)
                dest_desc.append(loose_str)

        self._last_scan_ts = 0.0
        return {
            "ok": True,
            "created": created,
            "updated": updated,
            "skipped": skipped,
            "errors": errors,
            "target": ", ".join(dest_desc) or "none",
            "commit_diff": commit_diff,
            "logs": logs[:100],
        }

    def load_index(self, force_refresh: bool = False, max_items: int = 2000) -> tuple[list[dict[str, Any]], str, list[str]]:
        warnings: list[str] = []
        if not force_refresh and self._cached_items and (time.time() - self._last_scan_ts < 15):
            return self._cached_items, "cache", warnings

        items: list[dict[str, Any]] = []
        source = "none"

        if self.zip_store_path.exists():
            source = "zip_store"
            try:
                with zipfile.ZipFile(self.zip_store_path, "r") as zf:
                    for info in zf.infolist():
                        if not info.filename.endswith((".vaultr.md", ".anymd")):
                            continue
                        try:
                            text = zf.read(info.filename).decode("utf-8", errors="replace")
                            meta, body = _parse_frontmatter(text)
                            dt = datetime(*info.date_time, tzinfo=timezone.utc).isoformat()
                            items.append(_normalize_item(meta, info.filename, dt, body))
                        except Exception as exc:
                            warnings.append(f"Failed to parse {info.filename}: {exc}")
                        if len(items) >= max_items:
                            break
            except Exception as exc:
                warnings.append(f"Failed to read zip store {self.zip_store_path}: {exc}")
        elif self.placeholders_root.exists():
            source = "placeholders"
            stack = [self.placeholders_root]
            while stack and len(items) < max_items:
                current = stack.pop()
                try:
                    with os.scandir(current) as it:
                        for entry in it:
                            if entry.name.startswith("."):
                                continue
                            if entry.is_dir(follow_symlinks=False):
                                stack.append(Path(entry.path))
                            elif entry.name.endswith((".vaultr.md", ".anymd")):
                                p = Path(entry.path)
                                try:
                                    text = p.read_text(encoding="utf-8", errors="replace")
                                    meta, body = _parse_frontmatter(text)
                                    rel = str(p.relative_to(self.placeholders_root)).replace("\\", "/")
                                    dt = datetime.fromtimestamp(p.stat().st_mtime, tz=timezone.utc).isoformat()
                                    items.append(_normalize_item(meta, rel, dt, body))
                                except Exception as exc:
                                    warnings.append(f"Failed to parse {p.name}: {exc}")
                                if len(items) >= max_items:
                                    break
                except OSError as exc:
                    warnings.append(f"Scan error in {current}: {exc}")
        else:
            warnings.append(f"Neither zip store ({self.zip_store_path}) nor placeholders ({self.placeholders_root}) found")

        if not self.kittlib_root.exists():
            warnings.append(f"Kittlib root not mounted: {self.kittlib_root}")

        self._cached_items = items
        self._last_scan_ts = time.time()
        return items, source, warnings


def build_dedupe_plan(items: list[dict[str, Any]], preferred_remotes: list[str] | None = None) -> dict[str, Any]:
    prio_map = {r: i for i, r in enumerate(preferred_remotes or PREFERRED_REMOTES)}
    groups: dict[str, list[dict[str, Any]]] = {}
    for item in items:
        md5 = str(item.get("md5") or "").strip().lower()
        if not md5:
            continue
        groups.setdefault(md5, []).append(item)

    clusters: list[dict[str, Any]] = []
    actions: list[dict[str, Any]] = []
    reclaimable = 0

    for md5, group in groups.items():
        if len(group) < 2:
            continue
        sorted_group = sorted(
            group,
            key=lambda x: (
                prio_map.get(str(x.get("remote") or "local"), 999),
                len(str(x.get("path") or "")),
                str(x.get("path") or ""),
            ),
        )
        keeper = sorted_group[0]
        dupes = sorted_group[1:]
        cluster_reclaim = sum(int(d.get("size") or 0) for d in dupes)
        reclaimable += cluster_reclaim
        clusters.append({"md5": md5, "keeper": keeper, "duplicates": dupes, "reclaimableBytes": cluster_reclaim})
        for d in dupes:
            fname = Path(str(d.get("path") or "file")).name
            actions.append(
                {
                    "type": "quarantine",
                    "dryRun": True,
                    "sourcePath": d.get("path"),
                    "remote": d.get("remote"),
                    "targetQuarantinePath": f".vaultr_quarantine/{md5[:8]}_{fname}",
                    "size": int(d.get("size") or 0),
                }
            )

    return {
        "dryRun": True,
        "totalClusters": len(clusters),
        "reclaimableBytes": reclaimable,
        "clusters": clusters,
        "actions": actions,
    }


def make_handler(state: VaultrAppState):
    class VaultrAppHandler(BaseHTTPRequestHandler):
        def _send_cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Range")

        def _send_json(self, code: int, payload: Any):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self._send_cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return {}
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8"))

        def do_OPTIONS(self):
            self.send_response(204)
            self._send_cors()
            self.end_headers()

        def do_HEAD(self):
            parsed = urlparse(self.path)
            if parsed.path.startswith("/stream/"):
                self._serve_stream(send_body=False)
            else:
                self.send_response(200)
                self._send_cors()
                self.end_headers()

        def do_GET(self):
            parsed = urlparse(self.path)
            path = unquote(parsed.path)

            if path == "/" or path == "/index.html":
                self._serve_static(APP_ROOT / "app" / "index.html", APP_ROOT / "app")
            elif path.startswith("/app/"):
                rel = path.removeprefix("/app/").lstrip("/")
                self._serve_static(APP_ROOT / "app" / rel, APP_ROOT / "app")
            elif path.startswith("/dist/"):
                rel = path.removeprefix("/dist/").lstrip("/")
                self._serve_static(APP_ROOT / "dist" / rel, APP_ROOT / "dist")
            elif path == "/health":
                items, _, _ = state.load_index(force_refresh=False)
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "kittlib_mounted": state.kittlib_root.exists(),
                        "placeholders_exists": state.placeholders_root.exists(),
                        "zip_store_exists": state.zip_store_path.exists(),
                        "item_count": len(items),
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    },
                )
            elif path == "/api/index":
                qs = parse_qs(parsed.query)
                force = qs.get("refresh", ["0"])[0] == "1"
                items, source, warnings = state.load_index(force_refresh=force)
                q = qs.get("q", [""])[0].strip().lower()
                sort_by = qs.get("sort", ["added_at_desc"])[0]
                limit = min(int(qs.get("limit", ["500"])[0]), 2000)
                offset = max(int(qs.get("offset", ["0"])[0]), 0)

                filtered = items
                if q:
                    filtered = [
                        it
                        for it in filtered
                        if q in str(it.get("path", "")).lower()
                        or q in str(it.get("title", "")).lower()
                        or q in str(it.get("author", "")).lower()
                        or any(q in str(t).lower() for t in it.get("tags", []))
                    ]

                if sort_by == "added_at_asc":
                    filtered = sorted(filtered, key=lambda x: str(x.get("added_at", "")))
                elif sort_by == "path":
                    filtered = sorted(filtered, key=lambda x: str(x.get("path", "")))
                elif sort_by == "size":
                    filtered = sorted(filtered, key=lambda x: int(x.get("size", 0)), reverse=True)
                else:
                    filtered = sorted(filtered, key=lambda x: str(x.get("added_at", "")), reverse=True)

                total = len(filtered)
                page = filtered[offset : offset + limit]
                self._send_json(200, {"total": total, "items": page, "source": source, "warnings": warnings})
            elif path == "/api/file/preview":
                qs = parse_qs(parsed.query)
                rel = qs.get("path", [""])[0].lstrip("/")
                if not rel:
                    self._send_json(400, {"error": "Missing path parameter"})
                    return
                for base in (state.kittlib_root, state.placeholders_root):
                    if not base.exists():
                        continue
                    candidate = (base / rel).resolve()
                    if candidate.is_relative_to(base.resolve()) and candidate.is_file():
                        ext = candidate.suffix.lower()
                        if ext in {".md", ".txt", ".yaml", ".yml", ".json", ".lua", ".ts", ".py", ".log"}:
                            content = candidate.read_text(encoding="utf-8", errors="replace")[:131072]
                            self._send_json(200, {"kind": "text", "path": rel, "content": content})
                            return
                        if ext in {".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"}:
                            self._send_json(200, {"kind": "image", "path": rel, "streamUrl": f"/stream/{rel}"})
                            return
                        self._send_json(200, {"kind": "media", "path": rel, "streamUrl": f"/stream/{rel}"})
                        return
                self._send_json(404, {"error": f"File not found: {rel}"})
            elif path == "/api/config":
                self._send_json(200, {"config": state.config, "status": state.path_status()})
            elif path == "/api/sidecar/scan":
                self._send_json(200, state.scan_sources())
            elif path == "/api/extensions":
                exts = []
                if state.exts_registry_path.exists():
                    try:
                        exts = json.loads(state.exts_registry_path.read_text(encoding="utf-8"))
                    except Exception:
                        exts = []
                bundle = {}
                if DEFAULT_BUNDLE_MANIFEST.exists():
                    try:
                        bundle = json.loads(DEFAULT_BUNDLE_MANIFEST.read_text(encoding="utf-8"))
                    except Exception:
                        bundle = {}
                self._send_json(200, {"extensions": exts, "bundle": bundle})
            elif path.startswith("/stream/"):
                self._serve_stream(send_body=True)
            else:
                self._send_json(404, {"error": f"Unknown route: {path}"})

        def do_POST(self):
            parsed = urlparse(self.path)
            path = unquote(parsed.path)
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": f"Invalid JSON: {exc}"})
                return

            if path == "/api/config":
                reset = bool(body.get("reset", False))
                cfg = state.save_config(body.get("config"), reset=reset)
                if not reset:
                    items, _, _ = state.load_index(force_refresh=True)
                    item_count = len(items)
                else:
                    item_count = len(state._cached_items)
                self._send_json(200, {"ok": True, "config": cfg, "status": state.path_status(), "item_count": item_count})
            elif path == "/api/sidecar/generate":
                res = state.generate_sidecars()
                self._send_json(200, res)
            elif path == "/api/dedupe/plan":
                items = body.get("items")
                if not isinstance(items, list):
                    items, _, _ = state.load_index(force_refresh=False)
                plan = build_dedupe_plan(items, body.get("preferredRemotes"))
                self._send_json(200, plan)
            elif path == "/api/sidecar/update":
                sidecar_rel = str(body.get("sidecarPath") or "").lstrip("/")
                if not sidecar_rel:
                    self._send_json(400, {"error": "Missing sidecarPath"})
                    return

                loose_target = (state.placeholders_root / sidecar_rel).resolve() if state.placeholders_root.exists() else None
                if loose_target and loose_target.is_relative_to(state.placeholders_root.resolve()) and loose_target.is_file():
                    text = loose_target.read_text(encoding="utf-8", errors="replace")
                    meta, md_body = _parse_frontmatter(text)
                    if "tags" in body and isinstance(body["tags"], list):
                        meta["tags"] = body["tags"]
                    if "virtual_folders" in body and isinstance(body["virtual_folders"], list):
                        meta["virtual_folders"] = body["virtual_folders"]
                    new_body = str(body["notes"]) if "notes" in body else md_body
                    serialized = _serialize_frontmatter(meta, new_body)
                    tmp = loose_target.with_suffix(loose_target.suffix + ".tmp")
                    tmp.write_text(serialized, encoding="utf-8")
                    os.replace(tmp, loose_target)
                    state._last_scan_ts = 0.0
                    dt = datetime.fromtimestamp(loose_target.stat().st_mtime, tz=timezone.utc).isoformat()
                    self._send_json(200, {"ok": True, "item": _normalize_item(meta, sidecar_rel, dt, new_body)})
                elif state.zip_store_path.exists():
                    store = VaultrZipStore(state.zip_store_path)
                    text = store.read_sidecar(sidecar_rel)
                    if text is None:
                        self._send_json(404, {"error": f"Sidecar not found in zip store: {sidecar_rel}"})
                        return
                    meta, md_body = _parse_frontmatter(text)
                    if "tags" in body and isinstance(body["tags"], list):
                        meta["tags"] = body["tags"]
                    if "virtual_folders" in body and isinstance(body["virtual_folders"], list):
                        meta["virtual_folders"] = body["virtual_folders"]
                    new_body = str(body["notes"]) if "notes" in body else md_body
                    serialized = _serialize_frontmatter(meta, new_body)
                    store.upsert_sidecars({sidecar_rel: serialized}, purge_loose_dir=None)
                    state._last_scan_ts = 0.0
                    dt = datetime.now(timezone.utc).isoformat()
                    self._send_json(200, {"ok": True, "item": _normalize_item(meta, sidecar_rel, dt, new_body)})
                else:
                    self._send_json(404, {"error": "Sidecar file not found"})
            elif path == "/api/rclone/command":
                action = str(body.get("action") or "lsf")
                remote = str(body.get("remote") or "koofr:")
                rpath = str(body.get("path") or "")
                dest = str(body.get("dest") or "")
                dry_run = bool(body.get("dryRun", True))
                target_spec = f"{remote}{rpath}" if remote.endswith(":") or not remote else f"{remote}/{rpath}"

                if action == "lsf":
                    cmd = ["rclone", "lsf", target_spec, "--format=pstm", "--hash=md5", "--recursive", "--files-only"]
                elif action == "copyto":
                    cmd = ["rclone", "copyto", target_spec, dest or "./downloads/"]
                    if dry_run:
                        cmd.append("--dry-run")
                elif action == "cat":
                    cmd = ["rclone", "cat", target_spec]
                else:
                    cmd = ["rclone", "copy", target_spec, dest or "./downloads/", "--no-traverse"]
                    if dry_run:
                        cmd.append("--dry-run")

                result: dict[str, Any] = {"command": " ".join(cmd), "args": cmd, "executed": False}
                if body.get("execute") and action in {"lsf", "copyto", "files-from"}:
                    try:
                        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
                        result.update({"executed": True, "exitCode": proc.returncode, "stdout": proc.stdout[:8192], "stderr": proc.stderr[:4096]})
                    except Exception as exc:
                        result.update({"executed": True, "exitCode": -1, "stderr": str(exc)})
                self._send_json(200, result)
            elif path == "/api/sync/sdr":
                sdr_script = APP_ROOT / "vaultr_sdr_sync.py"
                if not sdr_script.exists():
                    self._send_json(404, {"error": "vaultr_sdr_sync.py not found"})
                    return
                dry_run = bool(body.get("dryRun", True))
                cmd = [
                    sys.executable,
                    str(sdr_script),
                    "--sdr-root",
                    str(state.placeholders_root),
                    "--placeholders",
                    str(state.placeholders_root),
                ]
                if dry_run:
                    cmd.append("--dry-run")
                try:
                    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
                    self._send_json(200, {"command": " ".join(cmd), "exitCode": proc.returncode, "stdout": proc.stdout[:8192], "stderr": proc.stderr[:4096]})
                except Exception as exc:
                    self._send_json(500, {"error": str(exc)})
            else:
                self._send_json(404, {"error": f"Unknown route: {path}"})

        def _serve_static(self, target: Path, allowed_root: Path):
            resolved = target.resolve()
            if not resolved.is_relative_to(allowed_root.resolve()) or not resolved.is_file():
                self.send_error(404, f"Not found: {target.name}")
                return
            data = resolved.read_bytes()
            self.send_response(200)
            self._send_cors()
            self.send_header("Content-Type", _guess_mime(resolved))
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _serve_stream(self, send_body: bool):
            raw_path = unquote(self.path.split("?", 1)[0])
            if not raw_path.startswith("/stream/"):
                self.send_error(400, "Invalid stream path")
                return
            rel = raw_path.removeprefix("/stream/").lstrip("/")
            candidate = (state.kittlib_root / rel).resolve()
            if not candidate.is_relative_to(state.kittlib_root.resolve()):
                self.send_error(400, "Invalid stream path")
                return
            if not candidate.exists():
                self.send_error(404, f"Book not found: {candidate.name}")
                return

            file_size = candidate.stat().st_size
            ctype = _guess_mime(candidate)
            range_header = self.headers.get("Range")

            if range_header:
                m = RANGE_RE.match(range_header.strip())
                if not m:
                    self.send_error(416, "Malformed Range header")
                    return
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else file_size - 1
                end = min(end, file_size - 1)
                if start > end or start >= file_size:
                    self.send_error(416, "Requested Range Not Satisfiable")
                    return
                length = end - start + 1
                self.send_response(206)
                self._send_cors()
                self.send_header("Content-Type", ctype)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                self.send_header("Content-Length", str(length))
                self.end_headers()
                if send_body:
                    with candidate.open("rb") as f:
                        f.seek(start)
                        remaining = length
                        while remaining > 0:
                            chunk = f.read(min(65536, remaining))
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                            remaining -= len(chunk)
            else:
                self.send_response(200)
                self._send_cors()
                self.send_header("Content-Type", ctype)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(file_size))
                self.end_headers()
                if send_body:
                    with candidate.open("rb") as f:
                        while chunk := f.read(65536):
                            self.wfile.write(chunk)

        def log_message(self, fmt, *args):
            return

    return VaultrAppHandler


def create_server(
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    kittlib_root: Path = DEFAULT_KITTLIB,
    placeholders_root: Path = DEFAULT_PLACEHOLDERS,
    zip_store_path: Path = DEFAULT_ZIP_STORE,
    exts_registry_path: Path = DEFAULT_EXTS_REGISTRY,
    config_path: Path = DEFAULT_CONFIG_PATH,
) -> ThreadingHTTPServer:
    state = VaultrAppState(
        kittlib_root=kittlib_root,
        placeholders_root=placeholders_root,
        zip_store_path=zip_store_path,
        exts_registry_path=exts_registry_path,
        config_path=config_path,
    )
    return ThreadingHTTPServer((host, port), make_handler(state))


def main():
    parser = argparse.ArgumentParser(description="Vaultr App Server & Byte-Range Stream Bridge")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--kittlib", type=Path, default=DEFAULT_KITTLIB)
    parser.add_argument("--placeholders", type=Path, default=DEFAULT_PLACEHOLDERS)
    parser.add_argument("--zip-store", type=Path, default=DEFAULT_ZIP_STORE)
    parser.add_argument("--exts-registry", type=Path, default=DEFAULT_EXTS_REGISTRY)
    args = parser.parse_args()

    server = create_server(
        host=args.host,
        port=args.port,
        kittlib_root=args.kittlib,
        placeholders_root=args.placeholders,
        zip_store_path=args.zip_store,
        exts_registry_path=args.exts_registry,
    )
    print(f"[Vaultr] App & Byte-Range Stream Bridge listening on http://{args.host}:{args.port}/")
    server.serve_forever()


if __name__ == "__main__":
    main()
