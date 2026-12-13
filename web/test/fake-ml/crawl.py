"""테스트용 가짜 크롤러: 네트워크 없이 sac_YYYY_MM.csv(JSON 내용) 생성."""
import argparse, json, os, sys, time
from pathlib import Path

p = argparse.ArgumentParser()
p.add_argument("--year", type=int, required=True)
p.add_argument("--month", type=int, required=True)
a = p.parse_args()
n = int(os.environ.get("FAKE_CONCERTS", "3"))
if os.environ.get("FAKE_CRAWL_FAIL"):
    print("crawl boom", file=sys.stderr); sys.exit(2)
rows = [{"SN": f"{a.year}{a.month:02d}{i}", "name": f"테스트 공연 {a.month}-{i}", "date": f"{a.year}.{a.month:02d}.{i+1:02d}"} for i in range(n)]
for i in range(n):
    print(f"  진행: {i+1}/{n}")
    time.sleep(float(os.environ.get("FAKE_SLEEP", "0")))
d = Path(os.environ["DATA_DIR"]); (d / f"sac_{a.year}_{a.month:02d}.csv").write_text(json.dumps(rows, ensure_ascii=False))
print(f"저장 ({n}건)")
