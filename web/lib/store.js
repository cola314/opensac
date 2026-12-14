"use strict";
// 데이터 디렉터리 관리: 원본(raw) + 수동 수정(overrides) → 서비스용 JSON, 버전 보관·롤백.
const fs = require("fs");
const path = require("path");

const KEEP_VERSIONS = 3;
// 버전에 담는 파일. overrides.json 은 데이터 버전과 독립(롤백해도 수동 수정은 유지).
const VERSIONED = ["sac.db", "concerts.raw.json", "composers.raw.json"];

function atomicWrite(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function atomicCopy(src, dst) {
  const tmp = `${dst}.tmp-${process.pid}-${Date.now()}`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dst);
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return fallback;
  }
}

// 공연 안정 키: SN 우선, 없으면 이름+날짜.
function concertKey(c) {
  if (c && c.sn) return `sn:${c.sn}`;
  return `nd:${(c && c.name) || ""}|${(c && c.date) || ""}`;
}

const normalizedName = (name) => String(name || "").normalize("NFKC").trim().replace(/\s+/gu, " ");
function sameLegacyConcert(a, b) {
  const day = (c) => String(c.date || "").slice(0, 10).replaceAll("-", ".");
  const time = (c) => /\b\d{2}:\d{2}\b/.exec(c.runtime || c.date || "")?.[0];
  return day(a) === day(b) && normalizedName(a.name) === normalizedName(b.name) &&
    (!time(a) || !time(b) || time(a) === time(b));
}

function validateConcerts(arr) {
  const errors = [];
  if (!Array.isArray(arr)) return ["concerts 가 배열이 아님"];
  arr.forEach((c, i) => {
    if (errors.length > 10) return;
    if (!c || typeof c !== "object") return errors.push(`#${i} 객체 아님`);
    if (typeof c.name !== "string" || !c.name) errors.push(`#${i} name 없음`);
    if (typeof c.date !== "string" || !c.date) errors.push(`#${i} date 없음`);
    if (!Array.isArray(c.pieces)) return errors.push(`#${i} pieces 배열 아님`);
    c.pieces.forEach((p, j) => {
      if (!p || typeof p.title !== "string") errors.push(`#${i}.${j} title 없음`);
      else if (!Array.isArray(p.composers) || p.composers.some((x) => typeof x !== "string"))
        errors.push(`#${i}.${j} composers 형식 오류`);
    });
  });
  return errors;
}

function validateComposers(arr) {
  if (!Array.isArray(arr)) return ["composers 가 배열이 아님"];
  const bad = arr.findIndex((c) => !c || typeof c.name !== "string" || typeof c.count !== "number");
  return bad >= 0 ? [`composers #${bad} 형식 오류`] : [];
}

function emptyOverrides() {
  return { concerts: {}, composerRenames: {} };
}

function renameComposer(name, renames) {
  let cur = name;
  for (let i = 0; i < 10 && Object.prototype.hasOwnProperty.call(renames, cur); i++) cur = renames[cur];
  return cur;
}

const FIELD_KEYS = ["name", "date", "place", "runtime", "price", "performers", "detail"];

// raw + overrides → { concerts, composers, applied, conflicts }
function derive(raw, overrides) {
  const ov = overrides || emptyOverrides();
  const renames = ov.composerRenames || {};
  const seen = new Set();
  const applied = [];
  const conflicts = [];
  const concerts = [];
  for (const c of raw) {
    const key = concertKey(c);
    seen.add(key);
    const o = (ov.concerts || {})[key];
    let out = { ...c, pieces: (c.pieces || []).map((p) => ({ ...p, composers: [...(p.composers || [])] })) };
    if (o) {
      applied.push(key);
      if (o.basePieces && o.pieces && JSON.stringify(o.basePieces) !== JSON.stringify(c.pieces || []))
        conflicts.push({ key, name: c.name, reason: "파이프라인 곡목이 수정 당시와 달라짐(수정본 우선)" });
      if (o.fields) for (const k of FIELD_KEYS) if (o.fields[k] !== undefined) {
        if (o.fields[k] === "") delete out[k]; else out[k] = o.fields[k];
      }
      if (o.pieces) out.pieces = o.pieces.map((p) => ({ title: p.title, composers: [...p.composers] }));
      if (o.hidden) continue;
    }
    for (const p of out.pieces) {
      const uniq = [];
      for (const n of p.composers.map((n) => renameComposer(n, renames))) if (!uniq.includes(n)) uniq.push(n);
      p.composers = uniq;
    }
    concerts.push(out);
  }
  for (const key of Object.keys(ov.concerts || {}))
    if (!seen.has(key)) conflicts.push({ key, name: (ov.concerts[key].fields || {}).name || key, reason: "데이터에 해당 공연 없음(미적용)" });
  const counts = new Map();
  for (const c of concerts) {
    for (const n of new Set(c.pieces.flatMap((p) => p.composers))) counts.set(n, (counts.get(n) || 0) + 1);
  }
  const composers = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { concerts, composers, applied, conflicts };
}

class Store {
  constructor(dataDir) {
    this.dir = dataDir;
    this.adminDir = path.join(dataDir, "admin");
    this.versionsDir = path.join(this.adminDir, "versions");
    fs.mkdirSync(this.versionsDir, { recursive: true });
    this.migrate();
  }
  p(name) {
    return path.join(this.dir, name);
  }
  // 기존 배포: concerts.json 만 있으면 그것을 raw 로 삼는다.
  migrate() {
    for (const [served, raw] of [["concerts.json", "concerts.raw.json"], ["composers.json", "composers.raw.json"]]) {
      if (!fs.existsSync(this.p(raw)) && fs.existsSync(this.p(served))) fs.copyFileSync(this.p(served), this.p(raw));
    }
  }
  importsFile() {
    return path.join(this.adminDir, "manual-concerts.json");
  }
  imported() {
    try {
      const records = JSON.parse(fs.readFileSync(this.importsFile(), "utf-8"));
      if (validateConcerts(records).length) throw new Error("Invalid manual-concerts.json");
      return records;
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e; // Never overwrite unreadable staff-curated data with an empty file.
    }
  }
  withImports(base) {
    const manual = this.imported();
    if (!manual.length) return base;
    const keys = new Set(manual.map(concertKey));
    return [
      ...base.filter((c) => c && !keys.has(concertKey(c)) && (c.sn || !manual.some((m) => sameLegacyConcert(c, m)))),
      ...manual,
    ];
  }
  raw() {
    return this.withImports(readJsonFile(this.p("concerts.raw.json"), []));
  }
  addImported(records) {
    const before = this.imported();
    const file = this.importsFile();
    atomicWrite(file, JSON.stringify([...before, ...records], null, 1));
    try { this.rebuild(); }
    catch (error) {
      atomicWrite(file, JSON.stringify(before, null, 1));
      this.rebuild();
      throw error;
    }
  }
  overrides() {
    const o = readJsonFile(path.join(this.adminDir, "overrides.json"), null);
    return o && typeof o === "object" ? { ...emptyOverrides(), ...o } : emptyOverrides();
  }
  saveOverrides(o) {
    atomicWrite(path.join(this.adminDir, "overrides.json"), JSON.stringify(o, null, 1));
  }
  // 서비스용 concerts.json / composers.json 재생성
  rebuild() {
    if (!fs.existsSync(this.p("concerts.raw.json")) && !fs.existsSync(this.importsFile())) return null;
    const d = derive(this.raw(), this.overrides());
    atomicWrite(this.p("concerts.json"), JSON.stringify(d.concerts));
    atomicWrite(this.p("composers.json"), JSON.stringify(d.composers));
    return d;
  }
  markPublished() {
    atomicWrite(path.join(this.adminDir, "meta.json"), JSON.stringify({ lastPublishAt: new Date().toISOString() }));
  }
  listVersions() {
    if (!fs.existsSync(this.versionsDir)) return [];
    return fs
      .readdirSync(this.versionsDir)
      .filter((v) => /^v\d+$/.test(v))
      .sort()
      .reverse()
      .map((id) => ({ id, ...readJsonFile(path.join(this.versionsDir, id, "meta.json"), {}) }));
  }
  snapshot(reason, protect) {
    const id = `v${Date.now()}`;
    const dir = path.join(this.versionsDir, id);
    fs.mkdirSync(dir);
    const files = [];
    for (const f of VERSIONED) if (fs.existsSync(this.p(f))) { fs.copyFileSync(this.p(f), path.join(dir, f)); files.push(f); }
    const concerts = readJsonFile(this.p("concerts.raw.json"), []).length;
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ at: new Date().toISOString(), reason, files, concerts }));
    this.prune(protect);
    return id;
  }
  prune(protect) {
    for (const v of this.listVersions().filter((v) => v.id !== protect).slice(protect ? KEEP_VERSIONS - 1 : KEEP_VERSIONS)) fs.rmSync(path.join(this.versionsDir, v.id), { recursive: true, force: true });
  }
  // stagingDir 의 파이프라인 산출물을 검증 후 교체. 실패 시 아무것도 바꾸지 않음.
  publishFrom(stagingDir, extraFiles = []) {
    const concerts = readJsonFile(path.join(stagingDir, "concerts.json"), null);
    const composers = readJsonFile(path.join(stagingDir, "composers.json"), null);
    const errs = [...validateConcerts(concerts), ...validateComposers(composers)];
    if (!concerts || concerts.length === 0) errs.push("공연 0건");
    if (errs.length) throw Object.assign(new Error(`검증 실패: ${errs.join(", ")}`), { status: 422 });
    const versionId = this.snapshot("publish 전 백업");
    const pairs = [["sac.db", "sac.db"], ["concerts.json", "concerts.raw.json"], ["composers.json", "composers.raw.json"], ...extraFiles.map((f) => [f, f])];
    for (const [src, dst] of pairs) if (fs.existsSync(path.join(stagingDir, src))) atomicCopy(path.join(stagingDir, src), this.p(dst));
    this.rebuild();
    this.markPublished();
    return versionId;
  }
  rollback(id) {
    if (!/^v\d+$/.test(id)) throw Object.assign(new Error("잘못된 버전 id"), { status: 400 });
    const dir = path.join(this.versionsDir, id);
    if (!fs.existsSync(dir)) throw Object.assign(new Error("버전 없음"), { status: 404 });
    const backup = this.snapshot(`롤백(${id}) 전 백업`, id);
    for (const f of VERSIONED) if (fs.existsSync(path.join(dir, f))) atomicCopy(path.join(dir, f), this.p(f));
    this.rebuild();
    this.markPublished();
    return backup;
  }
}

module.exports = { Store, derive, concertKey, validateConcerts, validateComposers, atomicWrite, readJsonFile, renameComposer, sameLegacyConcert, FIELD_KEYS };
