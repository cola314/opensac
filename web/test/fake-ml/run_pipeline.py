"""테스트용 가짜 파이프라인: LLM 없이 CSV → concerts.json/composers.json."""
import argparse, json, os, sys, time
from pathlib import Path

p = argparse.ArgumentParser()
p.add_argument("--month", required=True)
p.add_argument("--force", action="store_true")
a = p.parse_args()
d = Path(os.environ["DATA_DIR"])
print("Authorization: Bearer sk-or-v1-deadbeefsecret")  # redaction 확인용
if os.environ.get("FAKE_PIPE_FAIL"):
    print("pipe boom", file=sys.stderr); sys.exit(3)
rows = json.loads((d / f"sac_{a.month.replace('-', '_')}.csv").read_text())
cj = d / "concerts.json"
concerts = json.loads(cj.read_text()) if cj.exists() else []
have = {c.get("sn") for c in concerts}
for i, r in enumerate(rows):
    print(f"[{i+1}/{len(rows)}] LLM 추출(mock): {r['name']}")
    time.sleep(float(os.environ.get("FAKE_SLEEP", "0")))
    if r["SN"] in have:
        continue
    concerts.append({"name": r["name"], "date": r["date"], "sn": r["SN"], "place": "콘서트홀",
                     "pieces": [{"composers": ["Ludwig van Beethoven"], "title": f"교향곡 {i+1}번"},
                                {"composers": ["W. A. Mozart"], "title": "세레나데"}]})
concerts.sort(key=lambda c: c["date"])
counts = {}
for c in concerts:
    for n in {x for p in c["pieces"] for x in p["composers"]}:
        counts[n] = counts.get(n, 0) + 1
cj.write_text(json.dumps(concerts, ensure_ascii=False))
(d / "composers.json").write_text(json.dumps([{"name": k, "count": v} for k, v in counts.items()], ensure_ascii=False))
print(f"JSON export: {len(concerts)} 공연")
