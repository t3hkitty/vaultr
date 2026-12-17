#!/usr/bin/env python3
"""
Enriches missing ISBN / ISBN13 values in goodreads_library_export.csv
using Open Library Search API (title+author primary, title-only fallback),
with local caching and rate-limit pacing.
"""
import csv
import json
import re
import time
import urllib.parse
import urllib.request
from pathlib import Path

INPUT_CSV = Path(r"C:\Users\lorik\Downloads\goodreads_library_export.csv")
OUTPUT_CSV = Path(r"C:\Users\lorik\Downloads\goodreads_library_export_enriched.csv")
UNMATCHED_CSV = Path(r"C:\Users\lorik\Downloads\goodreads_still_missing_isbn.csv")
CACHE_FILE = Path(r"C:\Scripts\vaultr\ol_isbn_cache.json")

USER_AGENT = "MeowVault-Vaultr/1.0 (lori.kitty@gmail.com)"
REQUEST_DELAY_SEC = 0.35


def unwrap_gr_cell(val: str) -> str:
    s = (val or "").strip()
    if s.startswith('="') and s.endswith('"'):
        s = s[2:-1]
    return s.strip('"').strip()


def clean_isbn(val: str) -> str:
    s = unwrap_gr_cell(val)
    if s.lower() in ("", "nan", "none"):
        return ""
    return re.sub(r"[^0-9Xx]", "", s).upper()


def strip_series_from_title(title: str) -> str:
    return re.sub(r"\s*\([^)]*#\d+[^)]*\)\s*$", "", title).strip()


def compute_isbn13_check(twelve_digits: str) -> str:
    total = sum((1 if i % 2 == 0 else 3) * int(ch) for i, ch in enumerate(twelve_digits))
    return str((10 - (total % 10)) % 10)


def isbn10_to_13(isbn10: str) -> str:
    if len(isbn10) != 10:
        return ""
    core = "978" + isbn10[:9]
    if not core.isdigit():
        return ""
    return core + compute_isbn13_check(core)


def isbn13_to_10(isbn13: str) -> str:
    if len(isbn13) != 13 or not isbn13.startswith("978") or not isbn13.isdigit():
        return ""
    core = isbn13[3:12]
    rem = sum((10 - i) * int(ch) for i, ch in enumerate(core)) % 11
    check = "X" if rem == 10 else str(rem)
    return core + check


def load_cache() -> dict:
    if CACHE_FILE.exists():
        return json.loads(CACHE_FILE.read_text(encoding="utf-8"))
    return {}


def save_cache(cache: dict) -> None:
    CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
    CACHE_FILE.write_text(json.dumps(cache, indent=2, ensure_ascii=False), encoding="utf-8")


def extract_isbn_pair(doc: dict) -> tuple[str, str]:
    isbns = [re.sub(r"[^0-9Xx]", "", x).upper() for x in (doc.get("isbn") or [])]
    i13 = next((x for x in isbns if len(x) == 13 and x.startswith("978")), "")
    i10 = next((x for x in isbns if len(x) == 10), "")
    if not i13 and i10:
        i13 = isbn10_to_13(i10)
    if not i10 and i13:
        i10 = isbn13_to_10(i13)
    return i10, i13


def fetch_search_docs(params: dict) -> list[dict]:
    url = f"https://openlibrary.org/search.json?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    time.sleep(REQUEST_DELAY_SEC)
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data.get("docs", [])


def author_matches_doc(author: str, doc: dict) -> bool:
    tokens = [t for t in re.findall(r"[a-z]{3,}", author.lower())]
    if not tokens:
        return True
    doc_authors = " ".join(doc.get("author_name") or []).lower()
    return any(tok in doc_authors for tok in tokens)


def query_openlibrary_isbn(title: str, author: str, cache: dict) -> dict:
    clean_t = strip_series_from_title(title)
    clean_a = re.sub(r"\s+", " ", author).strip()

    # 1. Primary lookup: title + author
    ta_key = f"ta||{clean_t.lower()}||{clean_a.lower()}"
    if ta_key in cache and (cache[ta_key].get("isbn10") or cache[ta_key].get("isbn13")):
        return cache[ta_key]

    found = {"isbn10": "", "isbn13": "", "work_key": "", "match_mode": ""}

    if clean_t and clean_a:
        try:
            docs = fetch_search_docs({
                "title": clean_t,
                "author": clean_a,
                "fields": "title,author_name,isbn,key",
                "limit": 5,
            })
            for doc in docs:
                i10, i13 = extract_isbn_pair(doc)
                if i10 or i13:
                    found = {
                        "isbn10": i10,
                        "isbn13": i13,
                        "work_key": doc.get("key", ""),
                        "match_mode": "title+author",
                    }
                    break
        except Exception:
            pass
    cache[ta_key] = found

    if found["isbn10"] or found["isbn13"]:
        return found

    # 2. Fallback lookup: title-only when title + author finds no ISBN
    t_key = f"t||{clean_t.lower()}"
    if t_key in cache:
        return cache[t_key]

    fallback = {"isbn10": "", "isbn13": "", "work_key": "", "match_mode": ""}
    if clean_t:
        try:
            docs = fetch_search_docs({
                "title": clean_t,
                "fields": "title,author_name,isbn,key",
                "limit": 8,
            })
            ordered_docs = sorted(docs, key=lambda d: 0 if author_matches_doc(clean_a, d) else 1)
            for doc in ordered_docs:
                i10, i13 = extract_isbn_pair(doc)
                if i10 or i13:
                    fallback = {
                        "isbn10": i10,
                        "isbn13": i13,
                        "work_key": doc.get("key", ""),
                        "match_mode": "title-fallback",
                    }
                    break
        except Exception:
            pass

    cache[t_key] = fallback
    return fallback


def main():
    if not INPUT_CSV.exists():
        raise FileNotFoundError(f"Missing input CSV: {INPUT_CSV}")

    cache = load_cache()
    with INPUT_CSV.open("r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        fieldnames = list(reader.fieldnames or [])
        rows = list(reader)

    for col in ("OL Work Key", "ISBN Match Mode"):
        if col not in fieldnames:
            fieldnames.append(col)

    matched_count = 0
    fallback_count = 0
    processed_since_save = 0

    for row in rows:
        i10 = clean_isbn(row.get("ISBN", ""))
        i13 = clean_isbn(row.get("ISBN13", ""))

        if not i13 and len(i10) == 10:
            i13 = isbn10_to_13(i10)
        if not i10 and len(i13) == 13:
            i10 = isbn13_to_10(i13)

        if not i10 and not i13:
            res = query_openlibrary_isbn(row.get("Title", ""), row.get("Author", ""), cache)
            i10 = res.get("isbn10", "")
            i13 = res.get("isbn13", "")
            mode = res.get("match_mode", "")
            if res.get("work_key"):
                row["OL Work Key"] = res["work_key"]
            if mode:
                row["ISBN Match Mode"] = mode
            if i10 or i13:
                matched_count += 1
                if mode == "title-fallback":
                    fallback_count += 1
            processed_since_save += 1
            if processed_since_save % 100 == 0:
                save_cache(cache)
                print(
                    f"[Progress] Checked {processed_since_save} missing rows | "
                    f"New ISBN matches: {matched_count} (title-fallback: {fallback_count})"
                )

        row["ISBN"] = i10
        row["ISBN13"] = i13

    save_cache(cache)

    with OUTPUT_CSV.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)

    still_missing = [
        r for r in rows
        if not clean_isbn(r.get("ISBN", "")) and not clean_isbn(r.get("ISBN13", ""))
    ]
    with UNMATCHED_CSV.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(still_missing)

    print(f"[Done] Added ISBNs for {matched_count} rows (title-fallback: {fallback_count}).")
    print(f"[Out] Enriched CSV -> {OUTPUT_CSV}")
    print(f"[Out] Remaining missing -> {UNMATCHED_CSV} ({len(still_missing)} rows)")


if __name__ == "__main__":
    main()

