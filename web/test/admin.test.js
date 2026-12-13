const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { start, seedConcerts, AUTH } = require("./helpers");

const readServed = (t, f = "concerts.json") => JSON.parse(fs.readFileSync(path.join(t.dataDir, f), "utf-8"));

test("인증·CSRF·입력 검증", async () => {
  const t = await start();
  try {
    assert.equal((await fetch(t.base + "/api/admin/job")).status, 401);
    assert.equal((await fetch(t.base + "/admin/")).status, 401);
    const bad = await fetch(t.base + "/api/admin/job", { method: "POST", headers: { authorization: AUTH, "content-type": "application/json" }, body: "{}" });
    assert.equal(bad.status, 403);
    const cross = await t.api("POST", "/api/admin/job", { month: "2026-06" }, { origin: "https://evil.example" });
    assert.equal(cross.status, 403);
    for (const m of ["2026-13", "1999-01", "2026-6", "2026-06; rm -rf /", 202606])
      assert.equal((await t.api("POST", "/api/admin/job", { month: m })).status, 400, String(m));
    assert.equal((await fetch(t.base + "/api/concerts")).status, 200);
  } finally { await t.close(); }
});

test("크롤→파이프라인→미리보기→반영→롤백", async () => {
  const t = await start();
  try {
    const before = readServed(t);
    const r = await t.api("POST", "/api/admin/job", { month: "2026-06" });
    assert.equal(r.status, 200);
    assert.equal((await t.api("POST", "/api/admin/job", { month: "2026-06" })).status, 409, "lock");
    const s = await t.waitStatus((s) => s.status !== "running");
    assert.equal(s.status, "preview_ready", JSON.stringify(s.log));
    assert.equal(s.preview.counts.concerts.before, 4);
    assert.equal(s.preview.counts.concerts.after, 7);
    assert.equal(s.preview.addedCount, 3);
    assert.ok(s.preview.newComposers.includes("W. A. Mozart"));
    assert.equal(s.preview.warnings.length, 0);
    assert.ok(!JSON.stringify(s.log).includes("deadbeef"), "secret redacted");
    assert.deepEqual(readServed(t), before, "미리보기 단계에서 서비스 데이터 불변");
    const p = await t.api("POST", "/api/admin/job/publish", {});
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.equal(readServed(t).length, 7);
    assert.ok(fs.existsSync(path.join(t.dataDir, "sac_2026_06.csv")));
    const versions = (await t.api("GET", "/api/admin/versions")).body;
    assert.equal(versions.length, 1);
    const rb = await t.api("POST", `/api/admin/versions/${versions[0].id}/rollback`, {});
    assert.equal(rb.status, 200);
    assert.deepEqual(readServed(t).map((c) => c.name), before.map((c) => c.name));
    assert.equal((await t.api("POST", "/api/admin/versions/../x/rollback", {})).status, 404);
    assert.equal((await t.api("POST", "/api/admin/versions/vabc/rollback", {})).status, 400);
  } finally { await t.close(); }
});

test("버전은 최대 3개", async () => {
  const t = await start();
  try {
    for (let i = 0; i < 5; i++) { t.store.snapshot("x"); await new Promise((r) => setTimeout(r, 3)); }
    assert.equal(t.store.listVersions().length, 3);
  } finally { await t.close(); }
});

test("급감 경고는 confirm 필요, 0건은 반영 불가", async () => {
  const t = await start({ seed: seedConcerts(10, "2026-06"), env: { FAKE_CONCERTS: "2" } });
  try {
    // 기존 6월 데이터 10건을 지우는 파이프라인을 흉내: staging concerts.json 을 비움
    await t.api("POST", "/api/admin/job", { month: "2026-07" });
    let s = await t.waitStatus((s) => s.status !== "running");
    fs.writeFileSync(path.join(s.staging, "concerts.json"), JSON.stringify(seedConcerts(2, "2026-07")));
    const w = await t.api("POST", "/api/admin/job/publish", {});
    assert.equal(w.status, 428);
    s = (await t.api("GET", "/api/admin/job")).body;
    assert.ok(s.preview.warnings.length >= 1);
    fs.writeFileSync(path.join(s.staging, "concerts.json"), "[]");
    assert.equal((await t.api("POST", "/api/admin/job/publish", { confirm: true })).status, 422);
    assert.equal(readServed(t).length, 10);
    assert.equal((await t.api("POST", "/api/admin/job/discard", {})).status, 200);
  } finally { await t.close(); }
});

test("실패·취소·타임아웃", async () => {
  let t = await start({ env: { FAKE_PIPE_FAIL: "1" } });
  try {
    await t.api("POST", "/api/admin/job", { month: "2026-06" });
    const s = await t.waitStatus((s) => s.status !== "running");
    assert.equal(s.status, "failed");
    assert.match(s.error, /파이프라인 실패/);
  } finally { await t.close(); }
  t = await start({ env: { FAKE_SLEEP: "1", FAKE_CONCERTS: "20" } });
  try {
    await t.api("POST", "/api/admin/job", { month: "2026-06" });
    await new Promise((r) => setTimeout(r, 300));
    const c = await t.api("POST", "/api/admin/job/cancel", {});
    assert.equal(c.body.status, "cancelled");
    assert.equal((await t.api("POST", "/api/admin/job/cancel", {})).status, 409);
  } finally { await t.close(); }
  t = await start({ env: { FAKE_SLEEP: "1", FAKE_CONCERTS: "20" }, timeoutMs: 300 });
  try {
    await t.api("POST", "/api/admin/job", { month: "2026-06" });
    const s = await t.waitStatus((s) => s.status !== "running");
    assert.equal(s.error, "시간 초과");
  } finally { await t.close(); }
});

test("재시작 시 실행중 상태는 실패로 복구, 미리보기는 유지", async () => {
  const t = await start();
  try {
    fs.writeFileSync(path.join(t.dataDir, "admin", "job.json"), JSON.stringify({ status: "running", log: [] }));
    const { JobManager } = require("../lib/jobs");
    const j = new JobManager(t.store, {});
    assert.equal(j.state.status, "failed");
  } finally { await t.close(); }
});

test("SSE 스트림", async () => {
  const t = await start();
  try {
    const ctrl = new AbortController();
    const r = await fetch(t.base + "/api/admin/job/stream", { headers: { authorization: AUTH }, signal: ctrl.signal });
    const reader = r.body.getReader();
    const { value } = await reader.read();
    assert.match(Buffer.from(value).toString(), /event: state/);
    ctrl.abort();
  } finally { await t.close(); }
});

test("수동 수정: 곡목·숨김·필드·작곡가 병합·되돌리기, 다음 파이프라인 후에도 유지", async () => {
  const t = await start();
  try {
    const list = (await t.api("GET", "/api/admin/concerts?q=" + encodeURIComponent("기존 공연 1"))).body;
    assert.equal(list.length, 1);
    const key = list[0].key;
    let r = await t.api("POST", "/api/admin/concert", { key, pieces: [{ title: "<script>x</script>", composers: ["베토벤"] }, { title: "B", composers: [] }] });
    assert.equal(r.status, 200);
    let c = readServed(t).find((x) => x.sn === "old1");
    assert.equal(c.pieces[0].title, "<script>x</script>", "저장은 원문, 렌더링은 text");
    assert.equal((await t.api("POST", "/api/admin/concert", { key, fields: { date: "어제" } })).status, 400);
    assert.equal((await t.api("POST", "/api/admin/concert", { key, fields: { evil: "x" } })).status, 400);
    assert.equal((await t.api("POST", "/api/admin/concert", { key, fields: { name: "x".repeat(201) } })).status, 400);
    r = await t.api("POST", "/api/admin/concert", { key, fields: { place: "콘서트홀", performers: "홍길동" } });
    assert.equal(r.status, 200);
    assert.equal(readServed(t).find((x) => x.sn === "old1").place, "콘서트홀");
    r = await t.api("POST", "/api/admin/concert", { key: "sn:old2", hidden: true });
    assert.equal(readServed(t).length, 3);
    const undoHide = r.body.id;
    r = await t.api("POST", "/api/admin/composers/rename", { from: "베토벤", to: "Ludwig van Beethoven" });
    assert.equal(r.status, 200);
    assert.ok(readServed(t, "composers.json").some((x) => x.name === "Ludwig van Beethoven"));
    assert.equal((await t.api("POST", "/api/admin/composers/rename", { from: "Ludwig van Beethoven", to: "베토벤" })).status, 400, "순환");
    // 월 업데이트 후에도 유지
    await t.api("POST", "/api/admin/job", { month: "2026-06" });
    const s = await t.waitStatus((s) => s.status !== "running");
    assert.equal(s.preview.overrides.applied, 2);
    assert.equal((await t.api("POST", "/api/admin/job/publish", {})).status, 200);
    const served = readServed(t);
    assert.equal(served.length, 6);
    c = served.find((x) => x.sn === "old1");
    assert.deepEqual(c.pieces[0].composers, ["Ludwig van Beethoven"]);
    assert.equal(c.performers, "홍길동");
    // 되돌리기
    assert.equal((await t.api("POST", `/api/admin/audit/${undoHide}/undo`, {})).status, 200);
    assert.equal(readServed(t).length, 7);
    const audit = (await t.api("GET", "/api/admin/audit")).body;
    assert.ok(audit.length >= 5 && audit.every((a) => a.user === "admin"));
    // 충돌: 수정한 공연이 데이터에서 사라짐
    t.store.saveOverrides({ ...t.store.overrides(), concerts: { ...t.store.overrides().concerts, "sn:gone": { hidden: true } } });
    await t.api("POST", "/api/admin/job", { month: "2026-06", skipCrawl: true });
    const s2 = await t.waitStatus((s) => s.status !== "running");
    assert.ok(s2.preview.overrides.conflicts.some((x) => x.key === "sn:gone"), JSON.stringify(s2.preview.overrides));
  } finally { await t.close(); }
});

test("rate limit", async () => {
  const t = await start();
  try {
    let last;
    for (let i = 0; i < 31; i++) last = await t.api("POST", "/api/admin/job/cancel", {});
    assert.equal(last.status, 429);
  } finally { await t.close(); }
});

test("metrics", async () => {
  const t = await start();
  try {
    const { render } = require("../lib/metrics");
    let m = render(t.store, t.jobs);
    assert.match(m, /opensac_concerts_total 4/);
    assert.match(m, /opensac_last_run_status 1/);
    assert.match(m, /opensac_concerts_by_month\{month="2026-05"\} 4/);
    assert.match(m, /opensac_data_last_concert_timestamp_seconds 17\d{8}/);
    assert.equal((await fetch(t.base + "/metrics")).status === 200 && (await (await fetch(t.base + "/metrics")).text()).includes("opensac_"), false, "공개 포트에 metrics 없음");
    t.jobs.state.status = "failed";
    m = render(t.store, t.jobs);
    assert.match(m, /opensac_last_run_status 0/);
  } finally { await t.close(); }
});
