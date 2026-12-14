const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { start, seedConcerts, AUTH } = require("./helpers");

const previewUrl = "/api/admin/manual-import/preview";
const publishUrl = "/api/admin/manual-import/publish";
const sample = () => ({ month: "2027-01", concerts: [
  { sn: "87120", name: "신규 공연", date: "2027-01-06", place: "리사이틀홀", runtime: "19:30",
    pieces: [{ title: "Intermezzo", composers: ["johannes brahms"] }] },
  { sn: "87121", name: "미공개 프로그램", date: "2027-01-07", place: "콘서트홀", pieces: [] },
] });

test("일괄 등록: 인증, CSRF, 정확한 미리보기 후 공개 및 기존 공연 보존", async () => {
  const t = await start();
  try {
    assert.equal((await fetch(t.base + previewUrl, { method: "POST" })).status, 401);
    assert.equal((await fetch(t.base + publishUrl, { method: "POST", headers: { authorization: AUTH } })).status, 403);
    const before = await (await fetch(t.base + "/api/concerts")).json();
    const data = sample();
    const p = await t.api("POST", previewUrl, data);
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.equal(p.body.added.length, 2);
    assert.deepEqual(p.body.added[0].pieces[0].composers, ["Johannes Brahms"]);
    assert.equal(p.body.added[1].pieces.length, 0);
    assert.equal(fs.existsSync(t.store.importsFile()), false);
    assert.deepEqual(await (await fetch(t.base + "/api/concerts")).json(), before);
    const changed = structuredClone(data);
    changed.concerts[0].name = "미리보기와 다른 제목";
    assert.equal((await t.api("POST", publishUrl, { ...changed, token: p.body.token })).status, 409);
    const result = await t.api("POST", publishUrl, { ...data, token: p.body.token });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const visible = await (await fetch(t.base + "/api/concerts")).json();
    assert.deepEqual(visible.slice(0, 4), before);
    assert.equal(visible[4].sn, "87120");
    assert.deepEqual((await t.api("GET", "/api/admin/audit")).body[0].after.sn, ["87120", "87121"]);
    assert.equal((await t.api("POST", publishUrl, { ...data, token: p.body.token })).status, 409);
    const repeat = await t.api("POST", previewUrl, data);
    assert.equal(repeat.body.skipped.length, 2);
    assert.equal(repeat.body.added.length, 0);
    const edit = await t.api("POST", "/api/admin/concert", { key: "sn:87120", fields: { name: "수정된 공연" } });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
  } finally { await t.close(); }
});

test("입력 보호: 다른 월, 잘못된 날짜, 중복 ID, 우연히 새 작곡가가 생기는 경우", async () => {
  const t = await start();
  try {
    for (const patch of [{ date: "2027-01-32" }, { date: "2027-02-01" }, { sn: "https://example.org" }, { runtime: "24:00" }, { source: "not allowed" }]) {
      const input = sample();
      Object.assign(input.concerts[0], patch);
      assert.equal((await t.api("POST", previewUrl, input)).status, 400, JSON.stringify(patch));
    }
    const repeated = sample();
    repeated.concerts[1].sn = repeated.concerts[0].sn;
    assert.equal((await t.api("POST", previewUrl, repeated)).status, 400);
    const unknown = sample();
    unknown.concerts[0].pieces[0].composers = ["Joseph Jongen"];
    assert.equal((await t.api("POST", previewUrl, unknown)).status, 422);
    const p = await t.api("POST", previewUrl, { ...unknown, newComposers: ["Joseph Jongen"] });
    assert.equal(p.status, 200);
    assert.deepEqual(p.body.newNames, ["Joseph Jongen"]);
    assert.equal((await t.api("POST", previewUrl, { ...unknown, newComposers: ["Johánnes Brahms"] })).status, 400);
  } finally { await t.close(); }
});

test("미리보기 이후 다른 수정 또는 월 작업이 시작되면 반영하지 않음", async () => {
  const t = await start();
  try {
    const data = sample();
    const p = await t.api("POST", previewUrl, data);
    await t.api("POST", "/api/admin/concert", { key: "sn:old0", fields: { name: "다른 수정" } });
    assert.equal((await t.api("POST", publishUrl, { ...data, token: p.body.token })).status, 409);
    t.jobs.state.status = "preview_ready";
    assert.equal((await t.api("POST", previewUrl, data)).status, 409);
    assert.equal((await t.api("POST", publishUrl, { ...data, token: p.body.token })).status, 409);
  } finally { await t.close(); }
});

test("월 업데이트와 롤백에서 별도 공연이 살아 있고 같은 SN이 중복되지 않음", async () => {
  const t = await start();
  try {
    const version = t.store.snapshot("테스트");
    const data = sample();
    const p = await t.api("POST", previewUrl, data);
    assert.equal((await t.api("POST", publishUrl, { ...data, token: p.body.token })).status, 200);
    const base = seedConcerts(4);
    base.push({ sn: "87120", name: "자동 추출된 버전", date: "2027.01.06", pieces: [] });
    base.push({ name: data.concerts[1].name, date: "2027.01.07", pieces: [] });
    fs.writeFileSync(t.store.p("concerts.raw.json"), JSON.stringify(base));
    assert.equal(t.store.rebuild().concerts.length, 6);
    assert.equal(t.store.raw().find((c) => c.sn === "87120").pieces.length, 1);
    t.store.rollback(version);
    assert.equal(t.store.raw().length, 6);
    assert.equal(t.store.raw().find((c) => c.sn === "87121").pieces.length, 0);
  } finally { await t.close(); }
});
