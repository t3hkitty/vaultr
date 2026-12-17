#!/usr/bin/env python3
"""End-to-end verification suite for the Headless KOReader + Calibre CLI + Openlib Extended Bridge."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from batch_process_16k import run_batch_process  # noqa: E402
from bridge_common import (  # noqa: E402
    AtomicZettelStore,
    compute_binary_md5,
    compute_koreader_partial_md5,
    load_bridge_config,
)
from koreader_calibre_anymd_bridge import KosyncStateStore, main as bridge_main  # noqa: E402
from koreader_to_anymd import parse_koreader_lua, sync_koreader_sdrs  # noqa: E402


def create_minimal_epub(target_path: Path, title: str, author: str, isbn: str) -> None:
    """Create a valid minimal EPUB archive so `calibredb add` and OPF parsing work cleanly."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    container_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n'
        '  <rootfiles>\n'
        '    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>\n'
        '  </rootfiles>\n'
        '</container>\n'
    )
    content_opf = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="BookId">\n'
        '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n'
        f'    <dc:title>{title}</dc:title>\n'
        f'    <dc:creator>{author}</dc:creator>\n'
        '    <dc:language>en</dc:language>\n'
        f'    <dc:identifier id="BookId">urn:isbn:{isbn}</dc:identifier>\n'
        '    <dc:subject>Cozy Sci-Fi</dc:subject>\n'
        '  </metadata>\n'
        '  <manifest>\n'
        '    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>\n'
        '    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>\n'
        '  </manifest>\n'
        '  <spine toc="ncx">\n'
        '    <itemref idref="ch1"/>\n'
        '  </spine>\n'
        '</package>\n'
    )
    toc_ncx = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">\n'
        '  <head><meta name="dtb:uid" content="uid-1"/></head>\n'
        f'  <docTitle><text>{title}</text></docTitle>\n'
        '  <navMap><navPoint id="np1" playOrder="1"><navLabel><text>Chapter 1</text></navLabel>'
        '<content src="ch1.xhtml"/></navPoint></navMap>\n'
        '</ncx>\n'
    )
    ch1_xhtml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter 1</title></head>'
        f'<body><h1>{title}</h1><p>Stardust drifted softly across the lavender nebula.</p></body></html>\n'
    )

    with zipfile.ZipFile(target_path, "w") as zf:
        zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr("META-INF/container.xml", container_xml, compress_type=zipfile.ZIP_DEFLATED)
        zf.writestr("OEBPS/content.opf", content_opf, compress_type=zipfile.ZIP_DEFLATED)
        zf.writestr("OEBPS/toc.ncx", toc_ncx, compress_type=zipfile.ZIP_DEFLATED)
        zf.writestr("OEBPS/ch1.xhtml", ch1_xhtml, compress_type=zipfile.ZIP_DEFLATED)


class KoreaderCalibreBridgeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="vaultr_bridge_test_"))
        self.vault_dir = self.tmp_dir / "vault"
        self.calibre_lib = self.tmp_dir / "calibre_lib"
        self.vault_dir.mkdir(parents=True, exist_ok=True)
        self.calibre_lib.mkdir(parents=True, exist_ok=True)

        self.epub1 = self.vault_dir / "books" / "Kawaiian_Starlight.epub"
        self.epub2 = self.vault_dir / "books" / "Finished_Chronicles.epub"
        create_minimal_epub(self.epub1, "Kawaiian Starlight", "ArtKitty", "9780123456789")
        create_minimal_epub(self.epub2, "Finished Chronicles", "Lori K", "9780987654321")

        self.md5_1 = compute_binary_md5(self.epub1)
        self.md5_2 = compute_binary_md5(self.epub2)
        self.partial_1 = compute_koreader_partial_md5(self.epub1)
        self.partial_2 = compute_koreader_partial_md5(self.epub2)

        # Mock OpenlibExtended / metadata_poller.py output cache
        (self.vault_dir / ".vaultr").mkdir(parents=True, exist_ok=True)
        openlib_cache = {
            self.md5_1: {
                "md5": self.md5_1,
                "publisher": "Lavender Nebula Press",
                "series": "Cat Ears in Space",
                "series_index": "1",
                "tags": ["space-opera", "cozy-fantasy"],
            }
        }
        (self.vault_dir / ".vaultr" / "openlib_metadata.json").write_text(
            json.dumps(openlib_cache, indent=2),
            encoding="utf-8",
        )

        # Mock KOReader .sdr/metadata.epub.lua sidecars
        sdr1 = self.vault_dir / "books" / "Kawaiian_Starlight.sdr"
        sdr1.mkdir(parents=True, exist_ok=True)
        (sdr1 / "metadata.epub.lua").write_text(
            f"""-- KOReader sample metadata
return {{
    ["partial_md5_checksum"] = "{self.partial_1}",
    ["percent_finished"] = 0.425,
    ["doc_props"] = {{
        ["title"] = "Kawaiian Starlight",
        ["authors"] = "ArtKitty",
    }},
    ["summary"] = {{
        ["status"] = "reading",
        ["rating"] = 4,
    }},
    ["annotations"] = {{
        [1] = {{
            ["chapter"] = "Chapter 1",
            ["datetime"] = "2026-11-30 16:15:00",
            ["pageno"] = 12,
            ["text"] = "Stardust drifted softly across the lavender nebula.",
            ["note"] = "Love this cozy opening visual!",
        }},
        [2] = {{
            ["chapter"] = "Chapter 2",
            ["datetime"] = "2026-11-30 16:30:00",
            ["pageno"] = 27,
            ["text"] = "Always carry snacks when boarding a starship.",
        }},
    }},
}}
""",
            encoding="utf-8",
        )

        sdr2 = self.vault_dir / "books" / "Finished_Chronicles.sdr"
        sdr2.mkdir(parents=True, exist_ok=True)
        (sdr2 / "metadata.epub.lua").write_text(
            f"""return {{
    ["partial_md5_checksum"] = "{self.partial_2}",
    ["percent_finished"] = 1.0,
    ["doc_props"] = {{
        ["title"] = "Finished Chronicles",
        ["authors"] = "Lori K",
    }},
    ["summary"] = {{
        ["status"] = "complete",
        ["rating"] = 5,
    }},
    ["annotations"] = {{
        [1] = {{
            ["chapter"] = "Epilogue",
            ["datetime"] = "2026-11-30 17:05:00",
            ["pageno"] = 310,
            ["text"] = "The quiet archive remembers every page.",
            ["note"] = "5-star ending.",
        }},
    }},
}}
""",
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_lua_parser_handles_nested_koreader_tables(self) -> None:
        raw = (self.vault_dir / "books" / "Kawaiian_Starlight.sdr" / "metadata.epub.lua").read_text(
            encoding="utf-8"
        )
        parsed = parse_koreader_lua(raw)
        self.assertAlmostEqual(parsed["percent_finished"], 0.425)
        self.assertEqual(parsed["summary"]["status"], "reading")
        self.assertEqual(parsed["summary"]["rating"], 4)
        self.assertEqual(len(parsed["annotations"]), 2)

    def test_full_headless_pipeline_calibre_zettel_zip_and_idempotent_highlights(self) -> None:
        cfg = load_bridge_config(
            vault_override=str(self.vault_dir),
            calibre_override=str(self.calibre_lib),
            workers=2,
            batch_size=1,
        )

        # 1. Run batch processor with real `calibredb` CLI (if available on system)
        has_calibredb = bool(shutil.which("calibredb") or shutil.which("calibredb.exe"))
        stats1 = run_batch_process(cfg, skip_calibre=not has_calibredb)
        self.assertEqual(stats1.scanned_files, 2)
        self.assertEqual(stats1.processed_books, 2)
        self.assertEqual(stats1.openlib_enriched, 1)
        self.assertEqual(stats1.errors, 0)
        if has_calibredb:
            self.assertEqual(stats1.calibre_added, 2)
            # Verify calibredb list sees both books cleanly
            calibredb_exe = shutil.which("calibredb") or shutil.which("calibredb.exe")
            proc = subprocess.run(
                [calibredb_exe, "list", "--with-library", str(self.calibre_lib), "--for-machine"],
                capture_output=True,
                text=True,
                check=True,
            )
            listed = json.loads(proc.stdout)
            self.assertEqual(len(listed), 2)

        # Verify resume checkpoint skips already processed books on second run
        stats2 = run_batch_process(cfg, skip_calibre=not has_calibredb)
        self.assertEqual(stats2.processed_books, 0)
        self.assertEqual(stats2.skipped_checkpoint, 2)

        # Verify atomic zip & manifest/object_db.json contents + single-line comma-separated tags
        store = AtomicZettelStore(self.vault_dir)
        self.assertTrue(store.zip_path.is_file())
        self.assertTrue(store.object_db_path.is_file())
        db = store.load_object_db()
        self.assertIn(self.md5_1, db)
        self.assertEqual(db[self.md5_1]["publisher"], "Lavender Nebula Press")
        self.assertEqual(db[self.md5_1]["series"], "Cat Ears in Space")
        self.assertIsInstance(db[self.md5_1]["tags"], str)
        self.assertIn("space-opera", db[self.md5_1]["tags"])
        self.assertTrue(str(db[self.md5_1]["added_at"]).endswith("-08:00"))

        with zipfile.ZipFile(store.zip_path, "r") as zf:
            names = set(zf.namelist())
            self.assertIn("manifest/object_db.json", names)
            self.assertIn(f"sidecars/{self.md5_1}.yaml", names)
            raw_yaml = zf.read(f"sidecars/{self.md5_1}.yaml").decode("utf-8")
            # Confirm single-line comma-separated `tags:` inside YAML frontmatter
            self.assertRegex(raw_yaml, r"(?m)^tags:\s+[^\n]+,[^\n]+$")

        # 2. Run KOReader `.sdr` ingestion -> atomic status + highlight injection
        kr1 = sync_koreader_sdrs(cfg, log_date_override="2026-11-30")
        self.assertEqual(kr1.sdr_files_found, 2)
        self.assertEqual(kr1.sidecars_updated, 2)
        self.assertEqual(kr1.highlights_appended, 3)
        self.assertEqual(kr1.highlights_skipped_duplicate, 0)
        self.assertEqual(kr1.errors, 0)

        # Check updated sidecars in zip for VaultrDAV virtual folders
        sc1, _ = store.read_sidecar(self.md5_1)
        sc2, _ = store.read_sidecar(self.md5_2)
        self.assertEqual(sc1["reading_status"], "reading")
        self.assertAlmostEqual(sc1["percent_finished"], 0.425)
        self.assertEqual(sc1["rating"], 4)
        self.assertIn("By Status/Reading", sc1["virtual_folders"])
        self.assertEqual(sc2["reading_status"], "complete")
        self.assertAlmostEqual(sc2["percent_finished"], 1.0)
        self.assertEqual(sc2["rating"], 5)
        self.assertIn("By Status/Finished", sc2["virtual_folders"])

        # Check AnyMD daily log markdown formatting
        md_file = self.vault_dir / "2026-11-30.md"
        self.assertTrue(md_file.is_file())
        md_lines = [ln for ln in md_file.read_text(encoding="utf-8").splitlines() if ln.strip()]
        self.assertEqual(len(md_lines), 3)
        self.assertTrue(any("🙂📚 **KOReader Highlight**" in ln and "Love this cozy opening visual!" in ln for ln in md_lines))
        for ln in md_lines:
            self.assertRegex(ln, r"<!-- id:kr_[a-f0-9]{8} -->$")

        # 3. Re-run KOReader `.sdr` ingestion -> confirm 100% idempotency (zero duplicate highlights)
        kr2 = sync_koreader_sdrs(cfg, log_date_override="2026-11-30")
        self.assertEqual(kr2.highlights_appended, 0)
        self.assertEqual(kr2.highlights_skipped_duplicate, 3)
        md_lines_after = [ln for ln in md_file.read_text(encoding="utf-8").splitlines() if ln.strip()]
        self.assertEqual(len(md_lines_after), 3)

        # 4. Verify `/kosync` progress sync updates sidecar atomically
        kosync = KosyncStateStore(self.vault_dir)
        ok, _ = kosync.create_user("kitt", "hashedpass")
        self.assertTrue(ok)
        self.assertTrue(kosync.authenticate("kitt", "hashedpass"))
        kosync.put_progress(
            "kitt",
            {
                "document": self.partial_1,
                "progress": "/body/DocFragment[1]/body/p[4]",
                "percentage": 0.995,
                "device": "OnePlus11",
            },
        )
        got = kosync.get_progress("kitt", self.partial_1)
        self.assertIsNotNone(got)
        assert got is not None
        self.assertAlmostEqual(got["percentage"], 0.995)
        sc1_after, _ = store.read_sidecar(self.md5_1)
        self.assertEqual(sc1_after["reading_status"], "complete")
        self.assertIn("By Status/Finished", sc1_after["virtual_folders"])

        # 5. Verify unified CLI `init-config` and `status` commands
        self.assertEqual(bridge_main(["--vault", str(self.vault_dir), "init-config"]), 0)
        self.assertEqual(bridge_main(["--vault", str(self.vault_dir), "status"]), 0)
        self.assertTrue((self.vault_dir / ".vaultr" / "bridge_config.yaml").is_file())


if __name__ == "__main__":
    unittest.main()
