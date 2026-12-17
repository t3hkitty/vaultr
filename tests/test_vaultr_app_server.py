import json
import sys
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vaultr_stream_bridge import create_server


class TestVaultrAppServer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.kittlib = self.root / "kittlib"
        self.placeholders = self.root / "placeholders"
        self.kittlib.mkdir()
        self.placeholders.mkdir()

        # Sample book + sidecars
        (self.kittlib / "dune.epub").write_bytes(b"EPUB_HEADER_BYTES_1234567890")
        (self.placeholders / "dune.epub.vaultr.md").write_text(
            "---\n"
            'path: "dune.epub"\n'
            'remote: "local"\n'
            'md5: "abc123"\n'
            "size: 28\n"
            'added_at: "2026-12-02T10:00:00Z"\n'
            "tags:\n"
            "  - scifi\n"
            "virtual_folders: []\n"
            "---\n"
            "Spice must flow.\n",
            encoding="utf-8",
        )
        (self.placeholders / "dune_dup.epub.vaultr.md").write_text(
            "---\n"
            'path: "backup/dune.epub"\n'
            'remote: "koofr:"\n'
            'md5: "abc123"\n'
            "size: 28\n"
            'added_at: "2026-12-01T10:00:00Z"\n'
            "tags: []\n"
            "virtual_folders: []\n"
            "---\n",
            encoding="utf-8",
        )

        self.server = create_server(
            host="127.0.0.1",
            port=0,
            kittlib_root=self.kittlib,
            placeholders_root=self.placeholders,
            zip_store_path=self.root / "missing.zip",
            config_path=self.root / "vaultr_config.json",
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def _req(self, path: str, method: str = "GET", body: dict | None = None, headers: dict | None = None):
        url = f"http://127.0.0.1:{self.port}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        if body is not None:
            req.add_header("Content-Type", "application/json")
        for k, v in (headers or {}).items():
            req.add_header(k, v)
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, resp.read().decode("utf-8")

    def test_root_and_health(self):
        status, html = self._req("/")
        self.assertEqual(status, 200)
        self.assertIn("Vaultr", html)

        status, raw = self._req("/health")
        self.assertEqual(status, 200)
        data = json.loads(raw)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["item_count"], 2)

    def test_index_and_dedupe_plan(self):
        status, raw = self._req("/api/index")
        self.assertEqual(status, 200)
        idx = json.loads(raw)
        self.assertEqual(idx["total"], 2)

        status, raw = self._req("/api/dedupe/plan", method="POST", body={})
        self.assertEqual(status, 200)
        plan = json.loads(raw)
        self.assertTrue(plan["dryRun"])
        self.assertEqual(plan["totalClusters"], 1)
        self.assertEqual(plan["clusters"][0]["keeper"]["remote"], "local")

    def test_sidecar_update_and_rclone_command(self):
        status, raw = self._req(
            "/api/sidecar/update",
            method="POST",
            body={"sidecarPath": "dune.epub.vaultr.md", "tags": ["scifi", "classic"], "virtual_folders": ["Favorites"]},
        )
        self.assertEqual(status, 200)
        updated = json.loads(raw)["item"]
        self.assertIn("classic", updated["tags"])
        self.assertIn("Favorites", updated["virtual_folders"])

        status, raw = self._req(
            "/api/rclone/command",
            method="POST",
            body={"action": "lsf", "remote": "koofr:", "path": "Calibre"},
        )
        self.assertEqual(status, 200)
        self.assertIn("rclone lsf koofr:Calibre", json.loads(raw)["command"])

    def test_stream_range_request(self):
        status, body = self._req("/stream/dune.epub", headers={"Range": "bytes=0-10"})
        self.assertEqual(status, 206)
        self.assertEqual(body, "EPUB_HEADER")

    def test_zip_store_index_and_update(self):
        from vaultr_zip_store import VaultrZipStore

        zip_path = self.root / "vaultr-sidecars.zip"
        store = VaultrZipStore(zip_path)
        store.upsert_sidecars(
            {
                "epub/hyperion.vaultr.md": "---\npath: \"epub/hyperion.epub\"\nremote: \"Z:\"\nmd5: \"def456\"\nsize: 42\ntags: [scifi]\nvirtual_folders: []\n---\n"
            },
            purge_loose_dir=None,
        )
        z_server = create_server(host="127.0.0.1", port=0, kittlib_root=self.kittlib, placeholders_root=self.root / "missing", zip_store_path=zip_path)
        z_port = z_server.server_address[1]
        z_thread = threading.Thread(target=z_server.serve_forever, daemon=True)
        z_thread.start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{z_port}/api/index", timeout=5) as resp:
                idx = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(idx["source"], "zip_store")
                self.assertEqual(idx["total"], 1)
            req = urllib.request.Request(
                f"http://127.0.0.1:{z_port}/api/sidecar/update",
                data=json.dumps({"sidecarPath": "epub/hyperion.vaultr.md", "tags": ["scifi", "hugo"]}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                updated = json.loads(resp.read().decode("utf-8"))["item"]
                self.assertIn("hugo", updated["tags"])
        finally:
            z_server.shutdown()
            z_server.server_close()

    def test_config_get_post_and_reset(self):
        status, raw = self._req("/api/config")
        self.assertEqual(status, 200)
        cfg = json.loads(raw)["config"]
        self.assertFalse(cfg["overwrite_existing_yaml"])
        self.assertTrue(cfg["preserve_alternate_formats"])

        status, raw = self._req(
            "/api/config",
            method="POST",
            body={"config": {"overwrite_existing_yaml": True, "staging_dir": str(self.root)}},
        )
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(raw)["config"]["overwrite_existing_yaml"])

        status, raw = self._req("/api/config", method="POST", body={"reset": True})
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(raw)["config"]["overwrite_existing_yaml"])

    def test_sidecar_scan_and_live_generate(self):
        gen_kitt = self.root / "gen_kitt"
        (gen_kitt / "epub").mkdir(parents=True)
        (gen_kitt / "md").mkdir(parents=True)
        (gen_kitt / "epub" / "foundation.epub").write_bytes(b"EPUB_DATA")
        (gen_kitt / "md" / "notes.md").write_text("# Notes", encoding="utf-8")
        gen_zip = self.root / "gen_sidecars.zip"

        g_server = create_server(
            host="127.0.0.1",
            port=0,
            kittlib_root=gen_kitt,
            placeholders_root=self.root / "missing_loose",
            zip_store_path=gen_zip,
            config_path=self.root / "gen_config.json",
        )
        g_port = g_server.server_address[1]
        g_thread = threading.Thread(target=g_server.serve_forever, daemon=True)
        g_thread.start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{g_port}/api/sidecar/scan", timeout=5) as resp:
                scan = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(scan["missing_count"], 2)

            req = urllib.request.Request(
                f"http://127.0.0.1:{g_port}/api/sidecar/generate",
                data=b"{}",
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                gen = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(gen["created"], 2)

            with urllib.request.urlopen(req, timeout=5) as resp:
                gen2 = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(gen2["created"], 0)
                self.assertEqual(gen2["skipped"], 2)
        finally:
            g_server.shutdown()
            g_server.server_close()

    def test_zip_store_programmatic_diff_failsafe(self):
        from vaultr_zip_store import VaultrZipStore

        zip_path = self.root / "failsafe.zip"
        store = VaultrZipStore(zip_path)
        store.upsert_sidecars({"epub/a.vaultr.md": "---\npath: a.epub\n---\n"}, purge_loose_dir=None)
        self.assertIsNotNone(store.last_commit_diff)
        self.assertEqual(store.last_commit_diff["added"], 1)
        self.assertEqual(store.last_commit_diff["removed"], 0)
        self.assertTrue((self.root / "vaultr-commit-diff.csv").exists())

        with self.assertRaises(RuntimeError):
            store.upsert_sidecars({}, replace_all=True, purge_loose_dir=None, allow_removals=False)
        self.assertEqual(len(store.list_sidecars()), 1)


if __name__ == "__main__":
    unittest.main()
