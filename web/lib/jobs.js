"use strict";
// 월 업데이트 작업: 크롤 → 파이프라인(스테이징) → 미리보기 → 반영. 한 번에 하나.
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { EventEmitter } = require("events");
const { validateConcerts, validateComposers, readJsonFile, derive, atomicWrite } = require("./store");

const MAX_LOG = 1000;
const SECRET_RE = /(sk-or-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]+)/g;
function redact(line) {
  return String(line).replace(SECRET_RE, "[REDACTED]");
}

function parseMonth(month) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || ""));
  if (!m) return null;
  const y = Number(m[1]);
  const mm = Number(m[2]);
  if (y < 2020 || y > 2100 || mm < 1 || mm > 12) return null;
  return { y, mm, month: `${m[1]}-${m[2]}` };
}

// "2026.05.22" / "2026-05-22" → "2026-05"
function monthOf(date) {
  const m = /^(\d{4})[.-](\d{2})/.exec(String(date || ""));
  return m ? `${m[1]}-${m[2]}` : "";
}

function buildPreview(store, stagingDir, month) {
  const live = store.raw();
  const next = readJsonFile(path.join(stagingDir, "concerts.json"), null);
  const nextComposers = readJsonFile(path.join(stagingDir, "composers.json"), null);
  const errors = [...validateConcerts(next), ...validateComposers(nextComposers)];
  const warnings = [];
  if (!Array.isArray(next) || next.length === 0) errors.push("결과 공연 0건");
  const safeNext = store.withImports(Array.isArray(next) ? next : []);
  const pieces = (arr) => arr.reduce((n, c) => n + ((c && c.pieces) || []).length, 0);
  const inMonth = (arr) => arr.filter((c) => monthOf(c.date) === month);
  const liveMonth = inMonth(live);
  const nextMonth = inMonth(safeNext);
  // 월별 기대치: 같은 달 기존 건수, 없으면 다른 달 중앙값
  const byMonth = {};
  for (const c of live) { const k = monthOf(c.date); if (k && k !== month) byMonth[k] = (byMonth[k] || 0) + 1; }
  const vals = Object.values(byMonth).sort((a, b) => a - b);
  const median = vals.length ? vals[Math.floor(vals.length / 2)] : 0;
  const expected = liveMonth.length || median;
  if (expected > 0 && nextMonth.length < expected * 0.5)
    warnings.push(`${month} 공연 ${nextMonth.length}건 — 기대치 ${expected}건의 50% 미만`);
  if (live.length > 0 && safeNext.length < live.length * 0.5)
    warnings.push(`전체 공연 ${safeNext.length}건 — 현재 ${live.length}건의 50% 미만`);
  const noPieces = nextMonth.filter((c) => !c.pieces || c.pieces.length === 0).length;
  if (nextMonth.length && noPieces / nextMonth.length > 0.5)
    warnings.push(`${month} 공연 중 곡목 없음 ${noPieces}/${nextMonth.length}`);
  const keyOf = (c) => `${c.name}|${c.date}`;
  const liveKeys = new Set(live.map(keyOf));
  const nextKeys = new Set(safeNext.map(keyOf));
  const added = safeNext.filter((c) => !liveKeys.has(keyOf(c)));
  const removed = live.filter((c) => !nextKeys.has(keyOf(c)));
  const liveComposerNames = new Set(readJsonFile(store.p("composers.raw.json"), []).map((c) => c.name));
  const newComposers = (nextComposers || []).filter((c) => !liveComposerNames.has(c.name)).map((c) => c.name);
  const d = derive(safeNext, store.overrides());
  return {
    month,
    counts: {
      concerts: { before: live.length, after: safeNext.length },
      monthConcerts: { before: liveMonth.length, after: nextMonth.length },
      pieces: { before: pieces(live), after: pieces(safeNext) },
      composers: { before: liveComposerNames.size, after: (nextComposers || []).length },
    },
    added: added.slice(0, 50).map((c) => ({ name: c.name, date: c.date, pieces: (c.pieces || []).length })),
    addedCount: added.length,
    removed: removed.slice(0, 50).map((c) => ({ name: c.name, date: c.date })),
    removedCount: removed.length,
    newComposers: newComposers.slice(0, 50),
    newComposersCount: newComposers.length,
    samples: nextMonth.slice(0, 5).map((c) => ({ name: c.name, date: c.date, pieces: (c.pieces || []).slice(0, 4) })),
    overrides: { applied: d.applied.length, conflicts: d.conflicts },
    errors,
    warnings,
  };
}

class JobManager extends EventEmitter {
  constructor(store, opts = {}) {
    super();
    this.store = store;
    this.mlDir = opts.mlDir;
    this.python = opts.python || "python3";
    this.timeoutMs = opts.timeoutMs || 90 * 60 * 1000;
    this.env = opts.env || process.env;
    this.stateFile = path.join(store.adminDir, "job.json");
    this.child = null;
    this.state = readJsonFile(this.stateFile, null) || { status: "idle" };
    if (this.state.status === "running") {
      this.state.status = "failed";
      this.state.error = "서버 재시작으로 중단됨";
      this.state.finishedAt = new Date().toISOString();
      this.persist();
    }
  }
  persist() {
    atomicWrite(this.stateFile, JSON.stringify(this.state));
    this.emit("change", this.publicState());
  }
  publicState() {
    return { ...this.state, running: this.state.status === "running" };
  }
  log(line, level = "log") {
    const l = this.state.log || (this.state.log = []);
    l.push({ t: Date.now(), level, line: redact(line) });
    if (l.length > MAX_LOG) l.splice(0, l.length - MAX_LOG);
    const m = /\[(\d+)\/(\d+)\]|진행: (\d+)\/(\d+)/.exec(line);
    if (m) this.state.progress = { done: Number(m[1] || m[3]), total: Number(m[2] || m[4]) };
    this.scheduleFlush();
  }
  scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.persist(); }, 300);
  }
  // 반영 대기 중인 미리보기를 덮어쓰지 않는다 — 폐기/반영 후 새로 시작.
  start({ month, force = false, skipCrawl = false, user = "" }) {
    const pm = parseMonth(month);
    if (!pm) throw Object.assign(new Error("month 는 YYYY-MM (2020~2100)"), { status: 400 });
    if (this.state.status === "running") throw Object.assign(new Error("이미 실행 중"), { status: 409 });
    if (this.state.status === "preview_ready") throw Object.assign(new Error("반영 대기 중인 결과가 있음 — 반영 또는 폐기 먼저"), { status: 409 });
    const id = `j${Date.now()}`;
    const staging = path.join(this.store.adminDir, "staging");
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    for (const [src, dst] of [["sac.db", "sac.db"], ["concerts.raw.json", "concerts.json"], ["composers.raw.json", "composers.json"]])
      if (fs.existsSync(this.store.p(src))) fs.copyFileSync(this.store.p(src), path.join(staging, dst));
    const csv = `sac_${pm.y}_${String(pm.mm).padStart(2, "0")}.csv`;
    if (skipCrawl && fs.existsSync(this.store.p(csv))) fs.copyFileSync(this.store.p(csv), path.join(staging, csv));
    this.state = { id, month: pm.month, force: !!force, user, status: "running", phase: skipCrawl ? "pipeline" : "crawl", startedAt: new Date().toISOString(), log: [], progress: null, staging, csv };
    this.persist();
    this.timer = setTimeout(() => this.cancel("시간 초과"), this.timeoutMs);
    this.run(pm, skipCrawl).catch((e) => this.finish("failed", e.message));
    return this.publicState();
  }
  async run(pm, skipCrawl) {
    const st = this.state;
    if (!skipCrawl) {
      const code = await this.exec(["crawl.py", "--year", String(pm.y), "--month", String(pm.mm)]);
      if (st !== this.state || st.status !== "running") return;
      if (code !== 0) return this.finish("failed", `크롤 실패 (exit ${code})`);
    } else if (!fs.existsSync(path.join(st.staging, st.csv))) {
      return this.finish("failed", "skipCrawl: 저장된 CSV 없음");
    }
    st.phase = "pipeline";
    st.progress = null;
    this.persist();
    const args = ["run_pipeline.py", "--month", pm.month];
    if (st.force) args.push("--force");
    const code = await this.exec(args);
    if (st !== this.state || st.status !== "running") return;
    if (code !== 0) return this.finish("failed", `파이프라인 실패 (exit ${code})`);
    st.phase = "preview";
    st.preview = buildPreview(this.store, st.staging, pm.month);
    this.finish("preview_ready");
  }
  exec(args) {
    return new Promise((resolve) => {
      this.log(`$ python3 ${args.join(" ")}`, "info");
      const env = { ...this.env, DATA_DIR: this.state.staging, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1" };
      const child = spawn(this.python, args, { cwd: this.mlDir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      this.child = child;
      const onData = (level) => (chunk) => chunk.toString().split(/\r?\n/).filter(Boolean).forEach((l) => this.log(l, level));
      child.stdout.on("data", onData("log"));
      child.stderr.on("data", onData("err"));
      child.on("error", (e) => { this.log(`spawn error: ${e.message}`, "err"); });
      child.on("close", (code) => { this.child = null; resolve(code == null ? -1 : code); });
    });
  }
  finish(status, error) {
    clearTimeout(this.timer);
    this.state.status = status;
    if (error) { this.state.error = error; this.log(error, "err"); }
    this.state.finishedAt = new Date().toISOString();
    if (status !== "preview_ready" && this.state.staging) fs.rmSync(this.state.staging, { recursive: true, force: true });
    this.persist();
  }
  cancel(reason = "취소됨") {
    if (this.state.status !== "running") throw Object.assign(new Error("실행 중 아님"), { status: 409 });
    this.killChild();
    this.finish("cancelled", reason);
    return this.publicState();
  }
  killChild() {
    if (this.child) { try { process.kill(-this.child.pid, "SIGTERM"); } catch { this.child.kill("SIGTERM"); } }
  }
  // 서버 종료: 돌던 작업은 멈추고 이유를 남긴다. 실시간 화면(SSE)은 "stop" 을 받고 연결을 닫는다.
  stop() {
    if (this.state.status === "running") {
      this.killChild();
      this.finish("failed", "서버 재시작으로 중단됨");
    }
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; this.persist(); }
    this.emit("stop");
  }
  discard() {
    if (this.state.status !== "preview_ready") throw Object.assign(new Error("폐기할 결과 없음"), { status: 409 });
    this.finish("discarded");
    return this.publicState();
  }
  publish({ confirm = false, user = "" } = {}) {
    if (this.state.status !== "preview_ready") throw Object.assign(new Error("반영할 결과 없음"), { status: 409 });
    const pv = buildPreview(this.store, this.state.staging, this.state.month);
    this.state.preview = pv;
    if (pv.errors.length) throw Object.assign(new Error(`검증 실패: ${pv.errors.join("; ")}`), { status: 422 });
    if (pv.warnings.length && !confirm) throw Object.assign(new Error("경고 확인 필요 (confirm)"), { status: 428 });
    const versionId = this.store.publishFrom(this.state.staging, [this.state.csv]);
    this.state.publishedBy = user;
    this.state.backupVersion = versionId;
    this.finish("published");
    return this.publicState();
  }
}

module.exports = { JobManager, buildPreview, parseMonth, redact, monthOf };
