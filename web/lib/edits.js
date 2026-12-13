"use strict";
// 수동 수정(override) + 감사 로그 + 되돌리기.
const fs = require("fs");
const path = require("path");
const { concertKey, FIELD_KEYS, derive } = require("./store");

const LIMITS = { name: 200, date: 40, place: 100, runtime: 60, price: 500, performers: 1000, detail: 5000 };
const MAX_PIECES = 60;

function bad(msg) {
  return Object.assign(new Error(msg), { status: 400 });
}

function cleanStr(v, max, field) {
  if (typeof v !== "string") throw bad(`${field}: 문자열이어야 함`);
  // 제어문자 제거(줄바꿈·탭 제외)
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (s.length > max) throw bad(`${field}: ${max}자 이하`);
  return s;
}

function validateFields(fields) {
  if (fields == null) return undefined;
  if (typeof fields !== "object" || Array.isArray(fields)) throw bad("fields 형식 오류");
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!FIELD_KEYS.includes(k)) throw bad(`알 수 없는 필드: ${k}`);
    out[k] = cleanStr(v, LIMITS[k], k);
  }
  if (out.name === "") throw bad("name 은 비울 수 없음");
  if (out.date !== undefined && !/^\d{4}[.-]\d{2}[.-]\d{2}( \d{2}:\d{2})?$/.test(out.date)) throw bad("date: YYYY.MM.DD 또는 YYYY.MM.DD HH:MM");
  return out;
}

function validatePieces(pieces) {
  if (pieces == null) return undefined;
  if (!Array.isArray(pieces) || pieces.length > MAX_PIECES) throw bad(`pieces: 배열, ${MAX_PIECES}개 이하`);
  return pieces.map((p, i) => {
    if (!p || typeof p !== "object") throw bad(`pieces[${i}] 형식 오류`);
    const title = cleanStr(p.title, 300, `pieces[${i}].title`);
    if (!title) throw bad(`pieces[${i}].title 비어 있음`);
    if (!Array.isArray(p.composers) || p.composers.length > 10) throw bad(`pieces[${i}].composers 배열(10개 이하)`);
    const composers = p.composers.map((c, j) => cleanStr(c, 120, `pieces[${i}].composers[${j}]`)).filter(Boolean);
    return { title, composers };
  });
}

class Edits {
  constructor(store) {
    this.store = store;
    this.auditFile = path.join(store.adminDir, "audit.jsonl");
  }
  audit(entry) {
    const e = { id: `a${Date.now()}${Math.floor(Math.random() * 1000)}`, at: new Date().toISOString(), ...entry };
    fs.appendFileSync(this.auditFile, JSON.stringify(e) + "\n");
    return e;
  }
  auditLog(limit = 100) {
    if (!fs.existsSync(this.auditFile)) return [];
    return fs.readFileSync(this.auditFile, "utf-8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse().slice(0, limit);
  }
  // 관리자 목록: raw 기준 + 적용된 수정 상태
  list({ month = "", q = "", composer = "" } = {}) {
    const ov = this.store.overrides();
    const d = derive(this.store.raw(), { ...ov, concerts: {} });
    const derivedAll = derive(this.store.raw(), { ...ov, concerts: Object.fromEntries(Object.entries(ov.concerts).map(([k, v]) => [k, { ...v, hidden: false }])) });
    const qq = q.toLowerCase();
    const cc = composer.toLowerCase();
    return derivedAll.concerts.map((c, i) => {
      const key = concertKey(d.concerts[i]);
      const o = ov.concerts[key];
      return { key, name: c.name, date: c.date, place: c.place || "", pieces: c.pieces.length, composers: [...new Set(c.pieces.flatMap((p) => p.composers))], hidden: !!(o && o.hidden), edited: !!o };
    }).filter((c) =>
      (!month || c.date.replace(".", "-").startsWith(month)) &&
      (!qq || c.name.toLowerCase().includes(qq) || c.place.toLowerCase().includes(qq)) &&
      (!cc || c.composers.some((n) => n.toLowerCase().includes(cc))));
  }
  get(key) {
    const raw = this.store.raw().find((c) => concertKey(c) === key);
    if (!raw) throw Object.assign(new Error("공연 없음"), { status: 404 });
    const o = this.store.overrides().concerts[key] || null;
    return { key, raw, override: o };
  }
  setOverride(key, patch, user) {
    if (typeof key !== "string" || key.length > 400) throw bad("key 오류");
    const { raw } = this.get(key);
    const ov = this.store.overrides();
    const before = ov.concerts[key] || null;
    const next = { ...(before || {}) };
    if ("fields" in patch) { const f = validateFields(patch.fields); if (f && Object.keys(f).length) next.fields = f; else delete next.fields; }
    if ("pieces" in patch) {
      const p = validatePieces(patch.pieces);
      if (p) { next.pieces = p; next.basePieces = raw.pieces || []; } else { delete next.pieces; delete next.basePieces; }
    }
    if ("hidden" in patch) { if (typeof patch.hidden !== "boolean") throw bad("hidden: boolean"); if (patch.hidden) next.hidden = true; else delete next.hidden; }
    const empty = !next.fields && !next.pieces && !next.hidden;
    if (empty) delete ov.concerts[key]; else ov.concerts[key] = next;
    this.store.saveOverrides(ov);
    this.store.rebuild();
    return this.audit({ user, action: "concert", key, name: raw.name, before, after: empty ? null : next });
  }
  renameComposer(from, to, user) {
    from = cleanStr(from, 120, "from");
    to = cleanStr(to, 120, "to");
    if (!from || !to || from === to) throw bad("from/to 오류");
    const ov = this.store.overrides();
    // 순환 방지
    let cur = to;
    for (let i = 0; i < 20 && ov.composerRenames[cur]; i++) { cur = ov.composerRenames[cur]; if (cur === from) throw bad("순환 이름 변경"); }
    const before = ov.composerRenames[from] ?? null;
    ov.composerRenames[from] = to;
    this.store.saveOverrides(ov);
    this.store.rebuild();
    return this.audit({ user, action: "composer", key: from, before, after: to });
  }
  undo(auditId, user) {
    const e = this.auditLog(100000).find((x) => x.id === auditId);
    if (!e) throw Object.assign(new Error("감사 기록 없음"), { status: 404 });
    const ov = this.store.overrides();
    if (e.action === "concert") {
      const cur = ov.concerts[e.key] || null;
      if (e.before) ov.concerts[e.key] = e.before; else delete ov.concerts[e.key];
      this.store.saveOverrides(ov);
      this.store.rebuild();
      return this.audit({ user, action: "concert", key: e.key, name: e.name, before: cur, after: e.before, undoOf: e.id });
    }
    if (e.action === "composer") {
      const cur = ov.composerRenames[e.key] ?? null;
      if (e.before == null) delete ov.composerRenames[e.key]; else ov.composerRenames[e.key] = e.before;
      this.store.saveOverrides(ov);
      this.store.rebuild();
      return this.audit({ user, action: "composer", key: e.key, before: cur, after: e.before, undoOf: e.id });
    }
    throw bad("되돌릴 수 없는 기록");
  }
}

module.exports = { Edits, validateFields, validatePieces };
