#!/usr/bin/env python3
"""End-to-end verification tests for the Vaultr Low-Latency Sidecar Placeholder Engine."""

from __future__ import annotations

import http.client
import json
import shutil
import sqlite3
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path

VAULTR_ROOT = Path(__file__).resolve().parent.parent
if str(VAULTR_ROOT) not in sys.path:
    sys.path.insert(0, str(VAULTR_ROOT))

import vaultr_sdr_sync  # noqa: E402
import vaultr_sidecar_gen  # noqa: E402
import vaultr_stream_bridge  # noqa: E402


class VaultrPlaceholderEngineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="vaultr_ph_test_"))
        self.kittlib = self.tmp_dir / "kittlib"
        self.placeholders = self.tmp_dir / "placeholders"
        self.daily_dir = self.tmp_dir / "daily"
        (self.kittlib / "epub").mkdir(parents=True)
        (self.kittlib / "md").mkdir(parents=True)
        self.daily_dir.mkdir(parents=True)

        # Unprocessed root file (MUST be ignored by vaultr_sidecar_gen!)
        (self.kittlib / "unprocessed_root.epub").write_bytes(b"ROOT_IGNORED" * 100)

        # Valid EPUB inside epub/
        self.epub_path = self.kittlib / "epub" / "Lavender Orbit - ArtKitty.epub"
        with zipfile.ZipFile(self.epub_path, "w") as zf:
            zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
            zf.writestr("ch1.xhtml", "<html><body><p>Kawaiian telemetry range test.</p></body></html>")

        # Markdown book inside md/
        self.md_path = self.kittlib / "md" / "Zettel Field Notes - Lori.md"
        self.md_path.write_text("# Zettel Field Notes\n\nCompact markdown chapter.\n", encoding="utf-8")

        # SQLite metadata.db enriching title/author/series/tags for likr & discvr
        self.db_path = self.kittlib / "metadata.db"
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "CREATE TABLE books (rel_path TEXT, title TEXT, author TEXT, tags TEXT, series TEXT)"
        )
        conn.execute(
            "INSERT INTO books VALUES (?, ?, ?, ?, ?)",
            (
                "epub/Lavender Orbit - ArtKitty.epub",
                "Lavender Orbit",
                "ArtKitty Studio",
                "cozy-scifi, kawaiian, space",
                "Starlight Cat Chronicles",
            ),
        )
        conn.commit()
        conn.close()

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_sidecar_gen_range_streaming_and_sdr_sync(self) -> None:
        # 1. Placeholder generation under .vaultr.lock
        stats = vaultr_sidecar_gen.scan_library(
            kittlib_root=self.kittlib,
            placeholder_out=self.placeholders,
            metadata_db=self.db_path,
            workers=4,
        )
        self.assertEqual(stats.scanned, 2)
        self.assertEqual(stats.written, 2)
        self.assertEqual(stats.errors, 0)
        self.assertLess(stats.max_stub_bytes, 2048)
        self.assertFalse((self.placeholders / ".vaultr.lock").exists())
        self.assertFalse((self.placeholders / "epub" / "unprocessed_root.vaultr.md").exists())

        epub_stub = self.placeholders / "epub" / "Lavender Orbit - ArtKitty.vaultr.md"
        md_stub = self.placeholders / "md" / "Zettel Field Notes - Lori.vaultr.md"
        self.assertTrue(epub_stub.is_file())
        self.assertTrue(md_stub.is_file())

        fm, _ = vaultr_sdr_sync.parse_placeholder_md(epub_stub)
        self.assertEqual(fm["title"], "Lavender Orbit")
        self.assertEqual(fm["author"], "ArtKitty Studio")
        self.assertEqual(fm["series"], "Starlight Cat Chronicles")
        self.assertIn("cozy-scifi", fm["tags"])
        self.assertEqual(fm["binary_md5"], vaultr_sidecar_gen.koreader_partial_md5(self.epub_path))
        self.assertEqual(fm["remote_uri"], "z:kittlib/epub/Lavender Orbit - ArtKitty.epub")

        # Run #2 skips fresh stubs
        stats2 = vaultr_sidecar_gen.scan_library(
            kittlib_root=self.kittlib,
            placeholder_out=self.placeholders,
            metadata_db=self.db_path,
        )
        self.assertEqual(stats2.written, 0)
        self.assertEqual(stats2.skipped_fresh, 2)

        # 2. HTTP/1.1 Byte-Range Stream Bridge + WebDAV PROPFIND + /placeholders
        server = vaultr_stream_bridge.create_stream_server(
            host="127.0.0.1",
            port=0,
            kittlib_root=self.kittlib,
            placeholder_dir=self.placeholders,
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", "/placeholders")
            resp = conn.getresponse()
            self.assertEqual(resp.status, 200)
            ph_data = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(ph_data["count"], 2)

            # Byte-range read on EPUB (first 40 bytes)
            raw_epub = self.epub_path.read_bytes()
            encoded_url = "/stream/epub/Lavender%20Orbit%20-%20ArtKitty.epub"
            conn.request("GET", encoded_url, headers={"Range": "bytes=0-39"})
            r_part = conn.getresponse()
            self.assertEqual(r_part.status, 206)
            self.assertEqual(r_part.getheader("Accept-Ranges"), "bytes")
            self.assertEqual(r_part.getheader("Content-Range"), f"bytes 0-39/{len(raw_epub)}")
            self.assertEqual(r_part.read(), raw_epub[:40])

            # Suffix range read (last 24 bytes — ZIP EOCD seek pattern)
            conn.request("GET", encoded_url, headers={"Range": "bytes=-24"})
            r_tail = conn.getresponse()
            self.assertEqual(r_tail.status, 206)
            self.assertEqual(r_tail.read(), raw_epub[-24:])

            # WebDAV PROPFIND compatibility
            conn.request("PROPFIND", encoded_url)
            r_dav = conn.getresponse()
            self.assertEqual(r_dav.status, 207)
            self.assertIn(f"<D:getcontentlength>{len(raw_epub)}</D:getcontentlength>", r_dav.read().decode("utf-8"))
            conn.close()
        finally:
            server.shutdown()
            server.server_close()

        # 3. SDR + .vaultr.yaml Progress & Highlight Sync (idempotent)
        sdr_dir = self.placeholders / "epub" / "Lavender Orbit - ArtKitty.sdr"
        sdr_dir.mkdir(parents=True)
        (sdr_dir / "metadata.epub.lua").write_text(
            f"""return {{
    ["partial_md5_checksum"] = "{fm['binary_md5']}",
    ["percent_finished"] = 0.642,
    ["last_xpointer"] = "/body/DocFragment[2]/body/p[7]",
    ["summary"] = {{ ["status"] = "reading", ["rating"] = 5 }},
    ["bookmarks"] = {{ [1] = {{ ["page"] = 18 }} }},
    ["annotations"] = {{
        [1] = {{
            ["text"] = "Zero local binary cache keeps Android storage crisp.",
            ["note"] = "Key Vaultr principle",
            ["pageno"] = 18,
        }},
    }},
}}
""",
            encoding="utf-8",
        )

        # Also test .vaultr.yaml progress sidecar for MD book
        (self.placeholders / "md" / "Zettel Field Notes - Lori.vaultr.yaml").write_text(
            "percent_finished: 1.0\nstatus: complete\nlast_xpointer: '#sec-3'\n",
            encoding="utf-8",
        )

        sync1 = vaultr_sdr_sync.sync_sdr_once(
            sdr_root=self.placeholders,
            placeholder_dir=self.placeholders,
            daily_dir=self.daily_dir,
            date_override="2026-12-01",
        )
        self.assertEqual(sync1.sdr_scanned, 1)
        self.assertEqual(sync1.vaultr_yaml_scanned, 1)
        self.assertEqual(sync1.placeholders_updated, 2)
        self.assertEqual(sync1.highlights_logged, 1)
        self.assertEqual(sync1.errors, 0)

        # Verify updated placeholder preserved likr/discvr metadata + updated reading_state
        fm_after, _ = vaultr_sdr_sync.parse_placeholder_md(epub_stub)
        self.assertEqual(fm_after["title"], "Lavender Orbit")
        self.assertEqual(fm_after["series"], "Starlight Cat Chronicles")
        self.assertAlmostEqual(fm_after["reading_state"]["percent"], 0.642)
        self.assertEqual(fm_after["reading_state"]["last_xpointer"], "/body/DocFragment[2]/body/p[7]")
        self.assertEqual(fm_after["reading_state"]["status"], "reading")
        self.assertEqual(fm_after["reading_state"]["rating"], 5)

        md_fm_after, _ = vaultr_sdr_sync.parse_placeholder_md(md_stub)
        self.assertEqual(md_fm_after["reading_state"]["status"], "complete")
        self.assertAlmostEqual(md_fm_after["reading_state"]["percent"], 1.0)

        # Run #2 confirms idempotency (zero duplicate highlights)
        sync2 = vaultr_sdr_sync.sync_sdr_once(
            sdr_root=self.placeholders,
            placeholder_dir=self.placeholders,
            daily_dir=self.daily_dir,
            date_override="2026-12-01",
        )
        self.assertEqual(sync2.highlights_logged, 0)
        self.assertEqual(sync2.highlights_skipped_dup, 1)

        # Verify surgical rclone copy command includes ONLY *.sdr/** and *.vaultr.yaml
        cmd = vaultr_sdr_sync.build_rclone_sdr_sync_cmd(self.placeholders, "davjump:kittlib", dry_run=True)
        self.assertIn("--include", cmd)
        self.assertIn("*.sdr/**", cmd)
        self.assertIn("--dry-run", cmd)


if __name__ == "__main__":
    unittest.main()
