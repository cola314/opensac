"use strict";
const crypto = require("crypto");
const { validateFields, validatePieces } = require("./edits");
const { concertKey, derive, renameComposer, sameLegacyConcert } = require("./store");
const { safeEqual } = require("./security");

function fail(status, message) { throw Object.assign(new Error(message), { status }); }
function object(v, keys, at) {
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some((k) => !keys.includes(k)))
    fail(400, `${at}: 지원하지 않는 데이터 형식`);
}
const fold = (v) => v.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[\p{P}\s]/gu, "");

function plan(store, input, user) {
  object(input, ["month", "concerts", "newComposers", "token"], "파일");
  const { month, concerts, newComposers = [] } = input;
  if (typeof month !== "string" || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month))
    fail(400, "month: YYYY-MM 형식");
  if (!Array.isArray(concerts) || !concerts.length || concerts.length > 150)
    fail(400, "concerts: 공연 1~150개");
  if (!Array.isArray(newComposers) || newComposers.length > 100)
    fail(400, "newComposers: 최대 100개");

  const live = store.raw();
  const ov = store.overrides();
  const exact = new Set([
    ...derive(live, { ...ov, concerts: {} }).composers.map((c) => c.name),
    ...derive(live, ov).composers.map((c) => c.name),
  ]);
  const aliases = new Map();
  for (const n of exact) {
    const key = fold(n);
    if (!aliases.has(key)) aliases.set(key, []);
    aliases.get(key).push(n);
  }
  const declared = new Map();
  for (const n of newComposers) {
    if (typeof n !== "string" || n.trim() !== n || !fold(n) || n.length > 120 ||
        validatePieces([{ title: "검증", composers: [n] }])[0].composers[0] !== n ||
        aliases.has(fold(n)) || declared.has(fold(n)) || Object.hasOwn(ov.composerRenames, n))
      fail(400, "newComposers: 기존 이름과 겹치거나 잘못된 이름");
    declared.set(fold(n), n);
  }

  const seen = new Set();
  const added = [];
  const skipped = [];
  const usedNew = new Set();
  for (const [i, record] of concerts.entries()) {
    const at = `concerts[${i}]`;
    object(record, ["sn", "name", "date", "place", "runtime", "price", "pieces"], at);
    if (typeof record.sn !== "string" || !/^[1-9]\d{3,9}$/.test(record.sn)) fail(400, `${at}: 공식 SAC 공연 ID 필요`);
    const { sn, pieces, ...fields } = record;
    if (seen.has(sn)) fail(400, `${at}: 파일 내 공연 ID 중복 (${sn})`);
    seen.add(sn);
    const value = validateFields(fields);
    if (!value.name || !value.place || typeof value.date !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(value.date) ||
        !value.date.startsWith(month + "-") || !Number.isFinite(Date.parse(value.date)) ||
        new Date(value.date).toISOString().slice(0, 10) !== value.date)
      fail(400, `${at}: 지정 월의 실제 날짜, 공연명과 장소가 필요함`);
    if (value.runtime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.runtime)) fail(400, `${at}: 시간 HH:MM`);
    if (!Array.isArray(pieces)) fail(400, `${at}: pieces 배열 필요(곡목 미공개는 [])`);
    for (const p of pieces) object(p, ["title", "composers"], at + ".pieces");
    const clean = validatePieces(pieces);
    const concert = { sn, ...value, date: value.date.replaceAll("-", "."), pieces: clean };
    if (live.some((c) => concertKey(c) === concertKey(concert) || (!c.sn && sameLegacyConcert(c, concert))) ||
        Object.hasOwn(ov.concerts, concertKey(concert))) {
      skipped.push({ sn, name: value.name, date: value.date, reason: "이미 등록됐거나 기존 수정 기록이 있음" });
      continue;
    }
    const workKeys = new Set();
    for (const p of clean) {
      p.composers = [...new Set(p.composers.map((n) => {
        const canonical = renameComposer(n, ov.composerRenames);
        if (exact.has(canonical)) return canonical;
        const matches = aliases.get(fold(canonical));
        if (matches?.length === 1) return matches[0];
        if (declared.get(fold(n)) === n) { usedNew.add(n); return n; }
        fail(422, `${at}: 작곡가 "${n}"의 기존 표기를 사용하거나 확인된 새 이름으로 명시하세요`);
      }))];
      const workKey = JSON.stringify([fold(p.title), [...p.composers].sort()]);
      if (workKeys.has(workKey)) fail(400, `${at}: 곡목 중복 (${p.title})`);
      workKeys.add(workKey);
    }
    added.push(concert);
  }
  return { month, added, skipped, newNames: [...usedNew].sort(), fingerprint: hash([user, live, ov]) };
}

function hash(value) { return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

class ManualImport {
  constructor({ store, jobs, edits }) {
    this.store = store;
    this.jobs = jobs;
    this.edits = edits;
    this.secret = crypto.randomBytes(32);
  }
  checkIdle() {
    if (["running", "preview_ready"].includes(this.jobs.state.status))
      fail(409, "월 업데이트 작업 또는 미리보기가 남아 있습니다");
  }
  sign(p, expiry) {
    return crypto.createHmac("sha256", this.secret).update(expiry + ":" + hash(p)).digest("hex");
  }
  preview(input, user) {
    this.checkIdle();
    const { month, added, skipped, newNames, fingerprint } = plan(this.store, input, user);
    const expiry = String(Date.now() + 10 * 60 * 1000);
    const token = expiry + "." + this.sign({ month, added, skipped, newNames, fingerprint }, expiry);
    return { month, added, skipped, newNames, token };
  }
  publish(input, user) {
    this.checkIdle();
    const p = plan(this.store, input, user);
    const match = typeof input.token === "string" && /^(\d{13})\.([a-f\d]{64})$/.exec(input.token);
    if (!match || Number(match[1]) < Date.now() || !safeEqual(match[2], this.sign(p, match[1])))
      fail(409, "미리보기가 바뀌었거나 만료됐습니다. 다시 미리보기를 실행하세요");
    if (!p.added.length) fail(409, "추가할 공연이 없습니다");
    this.store.addImported(p.added);
    const { month, added, skipped } = p;
    this.edits.audit({ user, action: "manual-import", key: month, after: { count: added.length, sn: added.map((c) => c.sn) } });
    return { month, added: added.length, skipped: skipped.length };
  }
}

module.exports = { ManualImport };
