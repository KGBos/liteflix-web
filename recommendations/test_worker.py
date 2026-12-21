import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

from worker import DIMENSIONS, bge_encoder, build, metadata, model_revision, open_regular, reject_network

A, B, C = ["%032x" % n for n in range(1, 4)]
NOW = 1_800_000_000_000


def title(ident, text):
    return {"id": ident, "title": text, "overview": "", "genres": []}


def packet(items):
    return {"version": 1, "scope": "f" * 32, "createdAt": NOW, "items": items}


class WorkerTests(unittest.TestCase):
    def test_embed_changed_only_and_delete_removed(self):
        calls = []

        def embed(texts):
            calls.extend(texts)
            return [[1, *([0] * (DIMENSIONS - 1))] if "space" in text
                    else [0, 1, *([0] * (DIMENSIONS - 2))] for text in texts]

        original = packet([title(A, "space movie"), title(B, "space show"), title(C, "cake contest")])
        first, state, count = build(original, None, "model", embed, NOW)
        self.assertEqual(first["neighbours"][A], [[B, 1000]])
        self.assertEqual(count, 3)
        calls.clear()
        edited = packet([title(A, "space movie"), title(B, "space rescue")])
        second, new_state, count = build(edited, state, "model", embed, NOW)
        self.assertEqual(count, 1)
        self.assertEqual(calls, ["space rescue\n\n"])
        self.assertNotIn(C, new_state["vectors"])
        self.assertNotIn(C, second["neighbours"])
        _, _, count = build(edited, new_state, "model", embed, NOW)
        self.assertEqual(count, 0)
        _, _, count = build(edited, new_state, "new-model", embed, NOW)
        self.assertEqual(count, 2)

    def test_untrusted_metadata_fields_and_expired_exports(self):
        bad = [title(A, "Synthetic")]
        bad[0]["Path"] = "/media/private.mkv"
        with self.assertRaises(ValueError):
            metadata(packet(bad), NOW)
        with self.assertRaises(ValueError):
            metadata(packet([{**title(A, "Synthetic"), "overview": "Watch /media/fake.mkv"}]), NOW)
        with self.assertRaises(ValueError):
            metadata(packet([title(A, "Synthetic")]), NOW + 8 * 86400 * 1000)

    def test_regular_file_reader_rejects_fake_media_symlink(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            media = root / "fake-media.mkv"
            media.write_bytes(b"synthetic")
            supplied = root / "recommendation-metadata.json"
            supplied.symlink_to(media)
            with self.assertRaises(OSError):
                open_regular(supplied, 1024)
            supplied.unlink()
            supplied.write_text(json.dumps(packet([title(A, "Synthetic")])))
            self.assertEqual(open_regular(supplied, 1024)["items"][0]["id"], A)

    def test_shared_location_cases(self):
        cases = json.loads(Path(__file__).with_name("location-cases.json").read_text())
        for overview in cases["blocked"]:
            with self.subTest(overview=overview), self.assertRaises(ValueError):
                metadata(packet([{**title(A, "Synthetic"), "overview": overview}]), NOW)
        for overview in cases["allowed"]:
            with self.subTest(overview=overview):
                self.assertIn(overview, metadata(packet([{**title(A, "Synthetic"), "overview": overview}]), NOW)[A])

    @unittest.skipUnless(os.environ.get("LITEFLIX_BGE_MODEL_DIR"), "requires separately staged BGE-M3")
    def test_real_model_ranking_and_incremental_update(self):
        model = Path(os.environ["LITEFLIX_BGE_MODEL_DIR"])
        revision = model_revision(model)
        sys.addaudithook(reject_network)
        embed = bge_encoder(model, allow_cuda=False)
        first = packet([
            {**title(A, "Moon Rescue"), "overview": "Astronauts repair a damaged lunar spacecraft and rescue their crew"},
            {**title(B, "Orbit Rescue"), "overview": "Astronauts rescue a crew after a spacecraft breaks down in lunar orbit"},
            {**title(C, "The Cake Contest"), "overview": "Bakers compete to decorate a wedding cake and make desserts"},
        ])
        index, state, changed = build(first, None, revision, embed, NOW)
        self.assertEqual(changed, 3)
        self.assertEqual(index["neighbours"][A][0][0], B)
        _, _, changed = build(first, state, revision, embed, NOW)
        self.assertEqual(changed, 0)
        first["items"][2]["overview"] += " in a timed competition"
        _, _, changed = build(first, state, revision, embed, NOW)
        self.assertEqual(changed, 1)

    def test_network_guard_rejects_fake_media_request_before_sending(self):
        # Run the audit hook in a fresh process so it cannot affect other tests.
        import subprocess
        command = """
import socket, sys
from worker import reject_network
sys.addaudithook(reject_network)
with socket.socket() as connection:
    try:
        connection.connect(("192.0.2.1", 80))
    except PermissionError as exc:
        assert str(exc) == "Offline worker rejected socket.connect"
    else:
        raise AssertionError("fake media connection was not blocked")
"""
        subprocess.run([sys.executable, "-B", "-c", command],
                       cwd=Path(__file__).parent, check=True, timeout=5)


if __name__ == "__main__":
    unittest.main()
