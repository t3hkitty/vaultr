#!/usr/bin/env python3
"""Unified Headless KOReader + Calibre CLI + Openlib Extended -> AnyMD/Vaultr Bridge.

Subcommands:
  batch        Run multi-worker 16k+ book batch processor (`batch_process_16k.py`)
  koreader     Parse KOReader `.sdr/metadata.*.lua` sidecars -> atomic zip & AnyMD highlights
  sync-all     Run `batch` followed by `koreader` in one pass
  serve        Start LAN HTTP gateway exposing `/opds` (proxied to headless `calibre-server`)
               and `/kosync` (native binary-MD5 KOReader progress sync backed by atomic sidecars)
  init-config  Generate portable `.vaultr/bridge_config.yaml` with commented local overrides
  status       Display vault index, zip sidecar, checkpoint, and highlight counts
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import threading
import urllib.error
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

try:
    from batch_process_16k import run_batch_process
    from bridge_common import (
        AtomicZettelStore,
        BridgeConfig,
        atomic_write_json,
        atomic_write_text,
        ensure_utf8_stdio,
        format_pacific_iso,
        load_bridge_config,
        normalize_tags_csv,
        render_sidecar_yaml,
        update_status_virtual_folders,
    )
    from koreader_to_anymd import load_synced_highlight_hashes, sync_koreader_sdrs
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from batch_process_16k import run_batch_process
    from bridge_common import (
        AtomicZettelStore,
        BridgeConfig,
        atomic_write_json,
        atomic_write_text,
        ensure_utf8_stdio,
        format_pacific_iso,
        load_bridge_config,
        normalize_tags_csv,
        render_sidecar_yaml,
        update_status_virtual_folders,
    )
    from koreader_to_anymd import load_synced_highlight_hashes, sync_koreader_sdrs


CONFIG_TEMPLATE = """# AnyMD / Vaultr Headless Bridge Configuration
# Relative defaults keep the repo portable. Uncomment local overrides on your Windows worker.

vault_dir: "./vault"
calibre_library: "./calibre_lib"
daily_logs_subdir: ""
workers: 4
batch_size: 250
calibre_server_port: 8080
calibre_upstream_port: 8081

# Example local Windows overrides (win-worker-roomba):
# vault_dir: "M:/meow-vault"
# calibre_library: "Z:/kittlib"
# openlib_cache_path: "M:/meow-vault/.vaultr/openlib_metadata.json"
"""


class KosyncStateStore:
    """Thread-safe local KOReader Sync (`/kosync`) state backed by `.vaultr/kosync_state.json`
    and atomic updates to `.vaultr/zettel_sidecars.zip`."""

    def __init__(self, vault_dir: Path) -> None:
        self.vault_dir = vault_dir
        self.state_path = vault_dir / ".vaultr" / "kosync_state.json"
        self.zettel_store = AtomicZettelStore(vault_dir)
        self._lock = threading.Lock()
        self._state = self._load()

    def _load(self) -> dict[str, Any]:
        if self.state_path.is_file():
            try:
                loaded = json.loads(self.state_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    loaded.setdefault("users", {})
                    loaded.setdefault("progress", {})
                    return loaded
            except Exception:
                pass
        return {"users": {}, "progress": {}}

    def _save(self) -> None:
        atomic_write_json(self.state_path, self._state)

    def create_user(self, username: str, password_hash: str) -> tuple[bool, str]:
        with self._lock:
            if not username or not password_hash:
                return False, "Missing username or password"
            if username in self._state["users"]:
                return False, "User already exists"
            self._state["users"][username] = {
                "password": hashlib.sha256(password_hash.encode("utf-8")).hexdigest(),
                "created_at": format_pacific_iso(),
            }
            self._save()
            return True, "Created"

    def authenticate(self, username: str, password_hash: str) -> bool:
        with self._lock:
            user = self._state["users"].get(username)
            if not user:
                return False
            expected = user.get("password")
            actual = hashlib.sha256(password_hash.encode("utf-8")).hexdigest()
            return expected == actual

    def put_progress(self, username: str, payload: dict[str, Any]) -> dict[str, Any]:
        doc_key = str(payload.get("document") or "").strip().lower()
        pct = float(payload.get("percentage") or 0.0)
        progress_str = str(payload.get("progress") or "")
        device = str(payload.get("device") or "KOReader")
        device_id = str(payload.get("device_id") or "")
        now_iso = format_pacific_iso()

        record = {
            "document": doc_key,
            "progress": progress_str,
            "percentage": round(pct, 4),
            "device": device,
            "device_id": device_id,
            "timestamp": int(payload.get("timestamp") or 0) or int(__import__("time").time()),
            "updated_at": now_iso,
        }

        with self._lock:
            user_map = self._state["progress"].setdefault(username, {})
            user_map[doc_key] = record
            self._save()
            self._sync_to_zettel_sidecar(doc_key, pct, now_iso)
        return record

    def get_progress(self, username: str, document: str) -> dict[str, Any] | None:
        with self._lock:
            return self._state["progress"].get(username, {}).get(document.strip().lower())

    def _sync_to_zettel_sidecar(self, doc_key: str, pct: float, now_iso: str) -> None:
        if not doc_key:
            return
        object_db = self.zettel_store.load_object_db()
        target_md5: str | None = None
        if doc_key in object_db:
            target_md5 = doc_key
        else:
            for md5_hex, rec in object_db.items():
                if str(rec.get("partial_md5") or "").lower() == doc_key:
                    target_md5 = md5_hex
                    break
        if not target_md5:
            return

        existing_sidecar, existing_body = self.zettel_store.read_sidecar(target_md5)
        existing_rec = object_db.get(target_md5, {})
        reading_status = "complete" if pct >= 0.99 else ("reading" if pct > 0.0 else "unread")
        status_tag = "finished" if reading_status == "complete" else reading_status

        updated = {
            **existing_rec,
            **existing_sidecar,
            "md5": target_md5,
            "reading_status": reading_status,
            "percent_finished": round(pct, 4),
            "tags": normalize_tags_csv(
                existing_sidecar.get("tags") or existing_rec.get("tags"),
                extra=["koreader", "kosync", status_tag],
            ),
            "virtual_folders": update_status_virtual_folders(
                existing_sidecar.get("virtual_folders") or existing_rec.get("virtual_folders"),
                reading_status,
            ),
            "updated_at": now_iso,
        }
        object_db[target_md5] = updated
        self.zettel_store.commit_updates(
            sidecar_updates={target_md5: render_sidecar_yaml(updated, body=existing_body)},
            object_db=object_db,
        )


def make_gateway_handler(kosync_store: KosyncStateStore, calibre_upstream: str) -> type[BaseHTTPRequestHandler]:
    upstream_base = calibre_upstream.rstrip("/")

    class UnifiedOpdsKosyncHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            print(f"[gateway] {self.address_string()} - {format % args}")

        def _send_json(self, code: int, payload: Any) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return {}
            body = self.rfile.read(length)
            try:
                parsed = json.loads(body.decode("utf-8"))
                return parsed if isinstance(parsed, dict) else {}
            except Exception:
                return {}

        def _proxy_to_calibre(self, method: str) -> None:
            target_url = f"{upstream_base}{self.path}"
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length > 0 else None
            headers = {
                k: v
                for k, v in self.headers.items()
                if k.lower() not in {"host", "connection", "accept-encoding"}
            }
            req = urllib.request.Request(target_url, data=body, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=60) as resp:
                    self.send_response(resp.status)
                    for hk, hv in resp.getheaders():
                        if hk.lower() not in {"transfer-encoding", "connection"}:
                            self.send_header(hk, hv)
                    self.end_headers()
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
            except urllib.error.HTTPError as err:
                err_body = err.read()
                self.send_response(err.code)
                self.send_header("Content-Type", err.headers.get("Content-Type", "text/plain"))
                self.send_header("Content-Length", str(len(err_body)))
                self.end_headers()
                self.wfile.write(err_body)
            except Exception as exc:
                self._send_json(502, {"error": f"Calibre upstream unreachable ({upstream_base}): {exc}"})

        def _handle_kosync(self, method: str) -> None:
            subpath = self.path[len("/kosync") :] or "/"
            subpath = subpath.split("?", 1)[0]

            if subpath in {"/", "/healthcheck"} and method == "GET":
                self._send_json(200, {"status": "ok", "service": "anymd-kosync"})
                return

            if subpath == "/users/create" and method == "POST":
                body = self._read_json_body()
                ok, msg = kosync_store.create_user(
                    str(body.get("username") or "").strip(),
                    str(body.get("password") or "").strip(),
                )
                if ok:
                    self._send_json(201, {"username": body.get("username")})
                else:
                    self._send_json(409, {"message": msg})
                return

            user = str(self.headers.get("x-auth-user") or "").strip()
            key = str(self.headers.get("x-auth-key") or "").strip()
            if not kosync_store.authenticate(user, key):
                self._send_json(401, {"message": "Unauthorized"})
                return

            if subpath == "/users/auth" and method == "GET":
                self._send_json(200, {"authorized": "OK"})
                return

            if subpath == "/syncs/progress" and method == "PUT":
                body = self._read_json_body()
                rec = kosync_store.put_progress(user, body)
                self._send_json(200, {"document": rec["document"], "timestamp": rec["timestamp"]})
                return

            if subpath.startswith("/syncs/progress/") and method == "GET":
                doc = subpath[len("/syncs/progress/") :].strip("/")
                rec = kosync_store.get_progress(user, doc)
                if rec:
                    self._send_json(200, rec)
                else:
                    self._send_json(200, {})
                return

            self._send_json(404, {"message": f"Unknown kosync route: {subpath}"})

        def do_GET(self) -> None:
            if self.path.startswith("/kosync"):
                self._handle_kosync("GET")
            else:
                self._proxy_to_calibre("GET")

        def do_POST(self) -> None:
            if self.path.startswith("/kosync"):
                self._handle_kosync("POST")
            else:
                self._proxy_to_calibre("POST")

        def do_PUT(self) -> None:
            if self.path.startswith("/kosync"):
                self._handle_kosync("PUT")
            else:
                self._proxy_to_calibre("PUT")

    return UnifiedOpdsKosyncHandler


def cmd_init_config(config: BridgeConfig, force: bool = False) -> int:
    cfg_path = config.vault_dir / ".vaultr" / "bridge_config.yaml"
    if cfg_path.exists() and not force:
        print(f"[bridge] Config already exists: {cfg_path} (use --force to overwrite)")
        return 0
    atomic_write_text(cfg_path, CONFIG_TEMPLATE)
    print(f"[bridge] Wrote template config: {cfg_path}")
    return 0


def cmd_status(config: BridgeConfig) -> int:
    store = AtomicZettelStore(config.vault_dir)
    db = store.load_object_db()
    zip_count = 0
    if store.zip_path.is_file():
        with zipfile.ZipFile(store.zip_path, "r") as zf:
            zip_count = len([n for n in zf.namelist() if n.startswith("sidecars/")])
    chk_count = 0
    if config.checkpoint_path.is_file():
        chk_count = len(
            [ln for ln in config.checkpoint_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
        )
    hl_count = len(load_synced_highlight_hashes(config.synced_highlights_path))
    status_counts: dict[str, int] = {}
    for rec in db.values():
        st = str(rec.get("reading_status") or "unread")
        status_counts[st] = status_counts.get(st, 0) + 1

    print(
        json.dumps(
            {
                "vault_dir": str(config.vault_dir),
                "calibre_library": str(config.calibre_library),
                "object_db_records": len(db),
                "zettel_zip_sidecars": zip_count,
                "checkpoint_md5s": chk_count,
                "synced_highlight_hashes": hl_count,
                "reading_statuses": status_counts,
            },
            indent=2,
        )
    )
    return 0


def cmd_serve(config: BridgeConfig, host: str, port: int, calibre_upstream: str) -> int:
    kosync_store = KosyncStateStore(config.vault_dir)
    handler_cls = make_gateway_handler(kosync_store, calibre_upstream)
    server = ThreadingHTTPServer((host, port), handler_cls)
    print(
        f"[bridge] Unified LAN Gateway listening on http://{host}:{port}\n"
        f"  -> /opds   -> {calibre_upstream}/opds\n"
        f"  -> /kosync -> local binary-MD5 KOReader sync ({config.vault_dir})"
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[bridge] Shutting down unified LAN gateway.")
    finally:
        server.server_close()
    return 0


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Headless KOReader + Calibre CLI + Openlib Extended -> AnyMD/Vaultr Bridge."
    )
    parser.add_argument("--vault", help="Vault directory (default: ./vault or local bridge_config.yaml)")
    parser.add_argument("--calibre-lib", help="Calibre library directory (default: ./calibre_lib)")
    parser.add_argument("--config", help="Optional path to bridge_config.yaml")

    sub = parser.add_subparsers(dest="command", required=True)

    p_batch = sub.add_parser("batch", help="Run multi-worker 16k+ batch book processor")
    p_batch.add_argument("--openlib-cache", help="Path to OpenlibExtended / metadata_poller JSON/YAML")
    p_batch.add_argument("--workers", type=int, help="Worker thread count")
    p_batch.add_argument("--batch-size", type=int, help="Books per atomic zip commit")
    p_batch.add_argument("--skip-calibre", action="store_true", help="Skip calibredb add")
    p_batch.add_argument("--ignore-checkpoint", action="store_true", help="Ignore processed_md5s.txt")
    p_batch.add_argument("--limit", type=int, help="Optional max ebooks to process")

    p_kr = sub.add_parser("koreader", help="Ingest KOReader *.sdr/metadata.*.lua sidecars")
    p_kr.add_argument("--sdr-root", help="Optional separate folder containing *.sdr directories")
    p_kr.add_argument("--date", help="Optional YYYY-MM-DD target log date override")

    p_all = sub.add_parser("sync-all", help="Run batch indexer followed by KOReader .sdr sync")
    p_all.add_argument("--openlib-cache", help="Path to OpenlibExtended / metadata_poller JSON/YAML")
    p_all.add_argument("--workers", type=int, help="Worker thread count")
    p_all.add_argument("--batch-size", type=int, help="Books per atomic zip commit")
    p_all.add_argument("--skip-calibre", action="store_true", help="Skip calibredb add")
    p_all.add_argument("--sdr-root", help="Optional separate folder containing *.sdr directories")
    p_all.add_argument("--date", help="Optional YYYY-MM-DD target log date override")

    p_serve = sub.add_parser("serve", help="Run unified LAN /opds + /kosync HTTP gateway")
    p_serve.add_argument("--host", default="0.0.0.0", help="Bind address (default: 0.0.0.0)")
    p_serve.add_argument("--port", type=int, default=8080, help="LAN port (default: 8080)")
    p_serve.add_argument(
        "--calibre-upstream",
        default="http://127.0.0.1:8081",
        help="Upstream headless calibre-server URL (default: http://127.0.0.1:8081)",
    )

    p_init = sub.add_parser("init-config", help="Create template .vaultr/bridge_config.yaml")
    p_init.add_argument("--force", action="store_true", help="Overwrite existing config")

    sub.add_parser("status", help="Show current vault index and checkpoint summary")
    return parser


def main(argv: list[str] | None = None) -> int:
    ensure_utf8_stdio()
    args = build_arg_parser().parse_args(argv)
    cfg = load_bridge_config(
        vault_override=args.vault,
        calibre_override=args.calibre_lib,
        config_file=args.config,
        openlib_cache=getattr(args, "openlib_cache", None),
        workers=getattr(args, "workers", None),
        batch_size=getattr(args, "batch_size", None),
    )

    if args.command == "init-config":
        return cmd_init_config(cfg, force=args.force)
    if args.command == "status":
        return cmd_status(cfg)
    if args.command == "serve":
        return cmd_serve(cfg, host=args.host, port=args.port, calibre_upstream=args.calibre_upstream)
    if args.command == "batch":
        st = run_batch_process(
            config=cfg,
            skip_calibre=args.skip_calibre,
            ignore_checkpoint=args.ignore_checkpoint,
            limit=args.limit,
        )
        print(
            f"[bridge:batch] Scanned={st.scanned_files} Processed={st.processed_books} "
            f"CalibreAdded={st.calibre_added} OpenlibEnriched={st.openlib_enriched} Errors={st.errors}"
        )
        return 0 if st.errors == 0 else 1
    if args.command == "koreader":
        kr = sync_koreader_sdrs(
            config=cfg,
            sdr_scan_root=Path(args.sdr_root) if args.sdr_root else None,
            log_date_override=args.date,
        )
        print(
            f"[bridge:koreader] SDRs={kr.sdr_files_found} SidecarsUpdated={kr.sidecars_updated} "
            f"HighlightsAppended={kr.highlights_appended} DuplicatesSkipped={kr.highlights_skipped_duplicate}"
        )
        return 0 if kr.errors == 0 else 1
    if args.command == "sync-all":
        st = run_batch_process(config=cfg, skip_calibre=args.skip_calibre)
        kr = sync_koreader_sdrs(
            config=cfg,
            sdr_scan_root=Path(args.sdr_root) if args.sdr_root else None,
            log_date_override=args.date,
        )
        print(
            f"[bridge:sync-all] BooksProcessed={st.processed_books} CalibreAdded={st.calibre_added} "
            f"SDRs={kr.sdr_files_found} HighlightsAppended={kr.highlights_appended}"
        )
        return 0 if (st.errors == 0 and kr.errors == 0) else 1

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
