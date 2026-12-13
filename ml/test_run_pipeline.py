"""run_pipeline 오케스트레이션 테스트 — LLM(OpenRouter) 호출은 mock."""
import importlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import pandas as pd

HERE = Path(__file__).parent


class RunPipelineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["DATA_DIR"] = self.tmp.name
        sys.path.insert(0, str(HERE))
        import db
        import run_pipeline
        self.db = importlib.reload(db)
        self.rp = importlib.reload(run_pipeline)
        self.csv = Path(self.tmp.name) / "sac_2026_06.csv"
        pd.DataFrame([
            {"PROGRAM_CODE": "P1", "SN": 101, "PROGRAM_SUBJECT": "베토벤 밤", "BEGIN_DATE": "2026.06.01",
             "PLACE_NAME": "콘서트홀", "detail_text": "프로그램\nL. v. Beethoven 교향곡 5번\nW. A. Mozart 세레나데"},
            {"PROGRAM_CODE": "P2", "SN": 102, "PROGRAM_SUBJECT": "미정 공연", "BEGIN_DATE": "2026.06.02",
             "detail_text": "추후 공지"},
        ]).to_csv(self.csv, index=False)

    def tearDown(self):
        sys.path.remove(str(HERE))
        self.tmp.cleanup()

    def run_once(self, extract):
        norm = lambda key, names: {n: {"L. v. Beethoven": "Ludwig van Beethoven", "W. A. Mozart": "Wolfgang Amadeus Mozart"}.get(n, n) for n in names}
        with mock.patch.object(self.rp, "call_gemini", side_effect=extract) as ce, \
             mock.patch.object(self.rp, "_llm_normalize", side_effect=norm), \
             mock.patch.object(self.rp, "sleep"), \
             mock.patch.object(self.rp, "gate_reason", side_effect=lambda t: "곡목 없음" if "추후" in t else None):
            rc = self.rp.run("2026-06", self.csv, False, "dummy")
        return rc, ce

    def test_extract_export_and_idempotent(self):
        pieces = [{"composers": ["L. v. Beethoven"], "title": "교향곡 5번"},
                  {"composers": ["W. A. Mozart & L. v. Beethoven"], "title": "합작"}]
        rc, ce = self.run_once(lambda key, text: pieces)
        self.assertEqual(rc, 0)
        self.assertEqual(ce.call_count, 1)  # 곡목 없는 공연은 LLM 호출 안 함
        concerts = json.loads((Path(self.tmp.name) / "concerts.json").read_text())
        self.assertEqual(len(concerts), 2)
        c = next(c for c in concerts if c["name"] == "베토벤 밤")
        self.assertEqual(c["pieces"][1]["composers"], ["Wolfgang Amadeus Mozart", "Ludwig van Beethoven"])
        self.assertEqual(c["sn"], "101")
        composers = json.loads((Path(self.tmp.name) / "composers.json").read_text())
        self.assertEqual({x["name"] for x in composers}, {"Ludwig van Beethoven", "Wolfgang Amadeus Mozart"})
        # 두 번째 실행: 이미 추출된 공연은 skip
        rc, ce = self.run_once(lambda key, text: pieces)
        self.assertEqual(ce.call_count, 0)
        conn = self.db.connect()
        runs = conn.execute("SELECT status FROM pipeline_runs").fetchall()
        self.assertEqual([r["status"] for r in runs], ["completed", "completed"])

    def test_llm_error_does_not_abort(self):
        def boom(key, text):
            raise RuntimeError("429")
        rc, _ = self.run_once(boom)
        self.assertEqual(rc, 0)
        concerts = json.loads((Path(self.tmp.name) / "concerts.json").read_text())
        self.assertEqual(len(concerts), 2)
        self.assertTrue(all(c["pieces"] == [] for c in concerts))


if __name__ == "__main__":
    unittest.main()
