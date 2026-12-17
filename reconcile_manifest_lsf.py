#!/usr/bin/env python3
"""
Minimal-edit row mover for Vaultr CSV manifest/snapshots, using the latest `rclone lsf`
output as the Source of Truth (SoT) for file presence/paths, with post-move manifest
verification and discrepancy merging.
"""
from __future__ import annotations

import argparse
import csv
import json
import re
import shutil
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Tuple


DEFAULT_ZIP = Path(r"M:\meow-vault\library\vaultr-sidecars.zip")
DEFAULT_DIFF_DIR = Path(r"C:\Scripts\vaultr\diffs")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Move manifest rows with minimal path edits + verify against lsf SoT.")
    p.add_argument("--manifest-csv", required=True, type=Path, help="Input CSV manifest/snapshot.")
    p.add_argument("--lsf-file", required=True, type=Path, help="Latest `rclone lsf` output file (SoT).")
    p.add_argument("--out-csv", type=Path, help="Output updated CSV path.")
    p.add_argument("--zip-store", type=Path, default=DEFAULT_ZIP, help="Optional Vaultr sidecars zip to sync/verify.")
    p.add_argument("--diff-dir", type=Path, default=DEFAULT_DIFF_DIR, help="Directory for programmatic CSV diffs.")
    p.add_argument("--old-prefix", default="", help="Old path prefix to replace minimally.")
    p.add_argument("--new-prefix", default="", help="New path prefix to substitute minimally.")
    p.add_argument("--lsf-prefix", default="", help="Prefix prepended to relative `lsf` entries if needed.")
    p.add_argument("--in-place", action="store_true", help="Write back to --manifest-csv after creating backup.")
    return p.parse_args()


def norm_path(p: str) -> str:
    return re.sub(r"[/\\]+", "/", (p or "").strip())


def load_lsf_entries(lsf_path: Path, prefix: str = "") -> Dict[str, str]:
    """Return map of normalized_key -> canonical_path from latest rclone lsf output."""
    sot: Dict[str, str] = {}
    pfx = norm_path(prefix).rstrip("/")
    for raw_line in lsf_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line or line.endswith("/"):
            continue
        rel = norm_path(line.split("\t")[0]).lstrip("/")
        full = f"{pfx}/{rel}" if pfx else rel
        sot[full.lower()] = full
    return sot


def detect_columns(fieldnames: List[str]) -> Tuple[str, Optional[str]]:
    lower_map = {f.lower(): f for f in fieldnames}
    path_col = None
    for cand in ("real_path", "path", "file_path", "filepath", "source_path", "remote_path"):
        if cand in lower_map:
            path_col = lower_map[cand]
            break
    if not path_col:
        for f in fieldnames:
            if "path" in f.lower():
                path_col = f
                break
    if not path_col:
        raise ValueError(f"Could not find a path column in CSV headers: {fieldnames}")

    id_col = None
    for cand in ("id", "key", "stem", "sha256", "hash"):
        if cand in lower_map:
            id_col = lower_map[cand]
            break
    return path_col, id_col


def splice_path_segment(original: str, old_prefix: str, new_prefix: str, sot_lookup: Dict[str, str]) -> Tuple[str, str]:
    """
    Edit only the changed path segment rather than rewriting the whole row/string.
    Returns (updated_path, status_note).
    """
    orig_norm = norm_path(original)
    if not orig_norm:
        return original, "empty_path"

    candidate = orig_norm
    edited = False

    if old_prefix and new_prefix is not None:
        old_n = norm_path(old_prefix).rstrip("/")
        new_n = norm_path(new_prefix).rstrip("/")
        if old_n and orig_norm.lower().startswith(old_n.lower()):
            suffix = orig_norm[len(old_n):]
            candidate = (new_n + suffix) if new_n else suffix.lstrip("/")
            edited = candidate != orig_norm

    if candidate.lower() in sot_lookup:
        canonical = sot_lookup[candidate.lower()]
        return canonical, ("moved_min_edit" if edited else "verified_in_sot")

    base_name = candidate.rsplit("/", 1)[-1].lower()
    suffix_matches = [v for k, v in sot_lookup.items() if k.endswith("/" + base_name) or k == base_name]
    if len(suffix_matches) == 1:
        return suffix_matches[0], "merged_from_sot_basename"
    if len(suffix_matches) > 1:
        parent_tok = candidate.rsplit("/", 2)[-2].lower() if "/" in candidate else ""
        scored = [m for m in suffix_matches if parent_tok and f"/{parent_tok}/" in m.lower()]
        if len(scored) == 1:
            return scored[0], "merged_from_sot_parent"
        return candidate, f"discrepancy_ambiguous_sot({len(suffix_matches)})"

    return (candidate if edited else original), ("moved_not_in_sot" if edited else "missing_in_sot")


def sync_zip_manifest_if_present(zip_path: Path, updated_rows: List[Dict[str, str]], path_col: str) -> Optional[str]:
    """If VaultrZipStore zip exists, update manifest.json entries' real_path atomically."""
    if not zip_path.exists():
        return None
    tmp_zip = zip_path.with_suffix(zip_path.suffix + ".tmp")
    path_by_stem: Dict[str, str] = {}
    for r in updated_rows:
        p = r.get(path_col, "")
        if p:
            stem = Path(norm_path(p)).stem.lower()
            path_by_stem[stem] = p

    changed_manifest = False
    with zipfile.ZipFile(zip_path, "r") as zin, zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "manifest.json":
                try:
                    manifest = json.loads(data.decode("utf-8"))
                    entries = manifest.get("entries")
                    if isinstance(entries, list):
                        for ent in entries:
                            if isinstance(ent, dict):
                                ep = norm_path(str(ent.get("real_path") or ent.get("path") or ""))
                                st = Path(ep).stem.lower() if ep else ""
                                if st in path_by_stem and ent.get("real_path") != path_by_stem[st]:
                                    ent["real_path"] = path_by_stem[st]
                                    changed_manifest = True
                    manifest["reconciled_at"] = datetime.now().isoformat()
                    data = json.dumps(manifest, indent=2, ensure_ascii=False).encode("utf-8")
                except Exception:
                    pass
            zout.writestr(item, data)

    shutil.move(str(tmp_zip), str(zip_path))
    return f"manifest_updated={changed_manifest}"


def main() -> None:
    args = parse_args()
    if not args.manifest_csv.exists():
        raise FileNotFoundError(f"Manifest CSV not found: {args.manifest_csv}")
    if not args.lsf_file.exists():
        raise FileNotFoundError(f"lsf SoT file not found: {args.lsf_file}")

    sot_lookup = load_lsf_entries(args.lsf_file, args.lsf_prefix)

    with args.manifest_csv.open("r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        fieldnames = list(reader.fieldnames or [])
        rows = list(reader)

    path_col, id_col = detect_columns(fieldnames)
    status_col = "_sot_status" if "_sot_status" not in fieldnames else "_sot_status_new"
    out_fields = fieldnames if status_col in fieldnames else fieldnames + [status_col]

    updated_rows: List[Dict[str, str]] = []
    diff_records: List[Dict[str, str]] = []
    seen_sot_keys: set[str] = set()

    for idx, row in enumerate(rows, start=1):
        old_val = row.get(path_col, "")
        new_val, note = splice_path_segment(old_val, args.old_prefix, args.new_prefix, sot_lookup)
        row_copy = dict(row)
        if new_val != old_val:
            row_copy[path_col] = new_val
        row_copy[status_col] = note
        updated_rows.append(row_copy)

        if new_val:
            seen_sot_keys.add(norm_path(new_val).lower())

        if old_val != new_val or "discrepancy" in note or "missing" in note:
            diff_records.append({
                "row_index": str(idx),
                "id": row.get(id_col, "") if id_col else "",
                "change_type": note,
                "old_path": old_val,
                "new_path": new_val,
            })

    for sot_key, canon_path in sot_lookup.items():
        if sot_key not in seen_sot_keys:
            merged_row = {col: "" for col in out_fields}
            merged_row[path_col] = canon_path
            merged_row[status_col] = "merged_new_from_lsf"
            updated_rows.append(merged_row)
            diff_records.append({
                "row_index": str(len(updated_rows)),
                "id": Path(canon_path).stem,
                "change_type": "merged_new_from_lsf",
                "old_path": "",
                "new_path": canon_path,
            })

    if args.out_csv:
        target_csv = args.out_csv
    elif args.in_place:
        bak_path = args.manifest_csv.with_suffix(args.manifest_csv.suffix + ".bak")
        shutil.copy2(args.manifest_csv, bak_path)
        target_csv = args.manifest_csv
    else:
        target_csv = args.manifest_csv.with_name(f"{args.manifest_csv.stem}_reconciled.csv")

    tmp_csv = target_csv.with_suffix(target_csv.suffix + ".tmp")
    with tmp_csv.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=out_fields)
        writer.writeheader()
        writer.writerows(updated_rows)
    shutil.move(str(tmp_csv), str(target_csv))

    verified_count = 0
    missing_count = 0
    with target_csv.open("r", encoding="utf-8", newline="") as f:
        check_rows = list(csv.DictReader(f))
    for r in check_rows:
        p_norm = norm_path(r.get(path_col, "")).lower()
        if p_norm and p_norm in sot_lookup:
            verified_count += 1
        else:
            missing_count += 1

    zip_note = sync_zip_manifest_if_present(args.zip_store, check_rows, path_col)

    args.diff_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    diff_csv = args.diff_dir / f"manifest_move_diff_{stamp}.csv"
    with diff_csv.open("w", encoding="utf-8", newline="") as f:
        dw = csv.DictWriter(f, fieldnames=["row_index", "id", "change_type", "old_path", "new_path"])
        dw.writeheader()
        dw.writerows(diff_records)

    print(
        json.dumps(
            {
                "updated_manifest": str(target_csv),
                "diff_csv": str(diff_csv),
                "total_rows": len(check_rows),
                "verified_in_lsf_sot": verified_count,
                "not_in_lsf_sot": missing_count,
                "diff_entries": len(diff_records),
                "zip_store_sync": zip_note,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
