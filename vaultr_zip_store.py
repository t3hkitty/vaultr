#!/usr/bin/env python3
"""
Transparent zero-fragment zip container for Vaultr .vaultr.md sidecars.
Stages writes in %TEMP% and atomically replaces the target zip so no
loose .vaultr.md or .tmp fragments ever remain in M:\meow-vault.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_ZIP_PATH = Path(r"M:\meow-vault\library\vaultr-sidecars.zip")
LEGACY_LOOSE_DIR = Path(r"M:\meow-vault\library\placeholders")


class VaultrZipStore:
    def __init__(self, zip_path: Path = DEFAULT_ZIP_PATH):
        self.zip_path = Path(zip_path)
        self.last_commit_diff: dict | None = None

    def read_manifest(self) -> dict:
        if not self.zip_path.exists():
            return {"generated_at": None, "count": 0, "entries": []}
        with zipfile.ZipFile(self.zip_path, "r") as zf:
            if "manifest.json" in zf.namelist():
                return json.loads(zf.read("manifest.json").decode("utf-8"))
            entries = [
                {"path": name, "size": zf.getinfo(name).file_size}
                for name in zf.namelist()
                if name.endswith(".vaultr.md")
            ]
            return {"generated_at": None, "count": len(entries), "entries": entries}

    def read_sidecar(self, arcname: str) -> str | None:
        norm = arcname.replace("\\", "/").lstrip("/")
        if not self.zip_path.exists():
            return None
        with zipfile.ZipFile(self.zip_path, "r") as zf:
            if norm not in zf.namelist():
                return None
            return zf.read(norm).decode("utf-8")

    def list_sidecars(self) -> list[str]:
        if not self.zip_path.exists():
            return []
        with zipfile.ZipFile(self.zip_path, "r") as zf:
            return sorted(n for n in zf.namelist() if n.endswith(".vaultr.md"))

    def upsert_sidecars(
        self,
        updates: dict[str, str],
        replace_all: bool = False,
        purge_loose_dir: Path | None = LEGACY_LOOSE_DIR,
        allow_removals: bool = False,
    ) -> int:
        before_map: dict[str, str] = {}
        existing: dict[str, bytes] = {}
        if self.zip_path.exists():
            with zipfile.ZipFile(self.zip_path, "r") as zf:
                for name in zf.namelist():
                    if name.endswith(".vaultr.md"):
                        raw = zf.read(name)
                        before_map[name] = hashlib.sha256(raw).hexdigest()
                        if not replace_all:
                            existing[name] = raw

        for arcname, text in updates.items():
            norm = arcname.replace("\\", "/").lstrip("/")
            existing[norm] = text.encode("utf-8")

        self.zip_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix="vaultr_sc_", suffix=".zip")
        os.close(fd)
        tmp_path = Path(tmp_name)

        try:
            manifest_entries = []
            after_map: dict[str, str] = {}
            with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
                for arcname in sorted(existing.keys()):
                    raw = existing[arcname]
                    sha = hashlib.sha256(raw).hexdigest()
                    after_map[arcname] = sha
                    zf.writestr(arcname, raw)
                    manifest_entries.append({
                        "path": arcname,
                        "size": len(raw),
                        "sha256": sha,
                    })

                manifest = {
                    "generated_at": datetime.now(timezone.utc).isoformat(),
                    "count": len(manifest_entries),
                    "entries": manifest_entries,
                }
                zf.writestr("manifest.json", json.dumps(manifest, indent=2, ensure_ascii=False))

            # Programmatic pre-commit diff & integrity failsafe
            added = sorted(set(after_map) - set(before_map))
            removed = sorted(set(before_map) - set(after_map))
            modified = sorted(k for k in (set(after_map) & set(before_map)) if after_map[k] != before_map[k])

            if removed and not allow_removals:
                raise RuntimeError(f"Failsafe abort: commit would remove {len(removed)} sidecars without allow_removals=True")

            with zipfile.ZipFile(tmp_path, "r") as verify_zf:
                if verify_zf.testzip() is not None:
                    raise RuntimeError("Failsafe abort: staged zip failed CRC integrity check")
                v_manifest = json.loads(verify_zf.read("manifest.json").decode("utf-8"))
                if v_manifest.get("count") != len(after_map):
                    raise RuntimeError("Failsafe abort: manifest count mismatch")

            shutil.move(str(tmp_path), str(self.zip_path))

            diff_csv = self.zip_path.parent / "vaultr-commit-diff.csv"
            write_header = not diff_csv.exists()
            with diff_csv.open("a", encoding="utf-8", newline="") as cf:
                if write_header:
                    cf.write("timestamp,before_count,after_count,added,modified,removed,status\n")
                cf.write(
                    f"{datetime.now(timezone.utc).isoformat()},{len(before_map)},{len(after_map)},"
                    f"{len(added)},{len(modified)},{len(removed)},ok\n"
                )

            self.last_commit_diff = {
                "before_count": len(before_map),
                "after_count": len(after_map),
                "added": len(added),
                "modified": len(modified),
                "removed": len(removed),
                "diff_csv": str(diff_csv),
            }
        finally:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)

        if purge_loose_dir and purge_loose_dir.exists():
            shutil.rmtree(purge_loose_dir, ignore_errors=True)

        return len(existing)