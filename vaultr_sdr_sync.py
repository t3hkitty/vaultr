#!/usr/bin/env python3
"""
Vaultr Sidecar Progress Sync
Syncs KOReader .sdr reading state into .vaultr.md frontmatter and z:kittlib
without transferring book binaries.
"""
import re
from datetime import datetime, timezone
from pathlib import Path
import yaml

KITTLIB_ROOT = Path(r"Z:\kittlib")
PLACEHOLDER_OUT = Path(r"M:\meow-vault\library\placeholders")
PERCENT_RE = re.compile(r'\["percent_finished"\]\s*=\s*([0-9.]+)')
XPOINTER_RE = re.compile(r'\["last_xpointer"\]\s*=\s*"([^"]*)"')


def parse_sdr_lua(lua_file: Path) -> dict:
    raw = lua_file.read_text(encoding="utf-8", errors="ignore")
    pct_m = PERCENT_RE.search(raw)
    xp_m = XPOINTER_RE.search(raw)
    pct = round(float(pct_m.group(1)) * 100, 2) if pct_m else 0.0
    xp = xp_m.group(1) if xp_m else ""
    status = "finished" if pct >= 98.0 else ("reading" if pct > 0.0 else "unread")
    return {"percent": pct, "last_xpointer": xp, "status": status}


def update_placeholder_state(fmt: str, stem: str, state: dict) -> bool:
    stub = PLACEHOLDER_OUT / fmt / f"{stem}.vaultr.md"
    if not stub.exists():
        return False

    text = stub.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        return False

    _, fm_raw, body = text.split("---\n", 2)
    meta = yaml.safe_load(fm_raw) or {}
    meta["reading_state"] = {
        **meta.get("reading_state", {}),
        **state,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }

    updated = f"---\n{yaml.safe_dump(meta, sort_keys=False, allow_unicode=True)}---\n{body}"
    stub.write_text(updated, encoding="utf-8")
    return True


def sync_all_sidecars() -> int:
    updated_count = 0
    for fmt in ("epub", "md"):
        folder = KITTLIB_ROOT / fmt
        if not folder.exists():
            continue
        for sdr_dir in folder.glob("*.sdr"):
            stem = sdr_dir.stem
            lua_candidates = list(sdr_dir.glob("metadata.*.lua"))
            if not lua_candidates:
                continue
            state = parse_sdr_lua(lua_candidates[0])
            if update_placeholder_state(fmt, stem, state):
                updated_count += 1
    return updated_count


if __name__ == "__main__":
    n = sync_all_sidecars()
    print(f"[Vaultr] Synced reading state for {n} .vaultr.md placeholders")