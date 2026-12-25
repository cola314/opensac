const express = require("express");
const path = require("path");
const fs = require("fs");
const { Store } = require("./lib/store");
const { JobManager } = require("./lib/jobs");
const { Edits } = require("./lib/edits");
const { ManualImport } = require("./lib/manual-import");
const metrics = require("./lib/metrics");
const { basicAuth, rateLimit, csrf } = require("./lib/security");
const { createVerifier } = require("./lib/oidc");

function tryLoadSqlite() {
  try {
    return require("better-sqlite3");
  } catch {
    return null;
  }
}

function createApp(opts = {}) {
  const DATA_DIR = path.resolve(opts.dataDir || process.env.DATA_DIR || path.join(__dirname, "..", "ml", "data"));
  const ML_DIR = path.resolve(opts.mlDir || process.env.ML_DIR || path.join(__dirname, "..", "ml"));
  const ADMIN_USER = opts.adminUser ?? (process.env.ADMIN_USER || "");
  const ADMIN_PASS = opts.adminPass ?? (process.env.ADMIN_PASS || "");
  fs.mkdirSync(DATA_DIR, { recursive: true });

  const store = new Store(DATA_DIR);
  store.rebuild();
  const jobs = new JobManager(store, {
    mlDir: ML_DIR,
    python: process.env.PYTHON_BIN || "python3",
    timeoutMs: Number(opts.jobTimeoutMs || process.env.JOB_TIMEOUT_MS) || 90 * 60 * 1000,
  });
  const edits = new Edits(store);
  const manualImport = new ManualImport({ store, jobs, edits });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  const readJson = (f, fb) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), "utf-8"));
    } catch {
      return fb;
    }
  };

  function loadSnMap() {
    const Database = tryLoadSqlite();
    const dbPath = path.join(DATA_DIR, "sac.db");
    if (!Database || !fs.existsSync(dbPath)) return null;
    try {
      const db = new Database(dbPath, { readonly: true });
      const rows = db.prepare("SELECT name, program_code, sn FROM concerts").all();
      db.close();
      return new Map(rows.map((r) => [r.name, r]));
    } catch (e) {
      console.warn("sn map load failed:", e.message);
      return null;
    }
  }

  app.get("/api/concerts", (_req, res) => {
    const concerts = readJson("concerts.json", []);
    const snMap = loadSnMap();
    if (snMap) {
      for (const c of concerts) {
        const e = c.name && snMap.get(c.name);
        if (e) {
          if (!c.program_code && e.program_code) c.program_code = e.program_code;
          if (!c.sn && e.sn) c.sn = e.sn;
        }
      }
    }
    res.json(concerts);
  });

  app.get("/api/composers", (_req, res) => res.json(readJson("composers.json", [])));

  // ---- admin ----
  // OIDC_ISSUER 가 있으면 관리자 관문이 넘긴 Keycloak 토큰을 서명 검증해 비밀번호 없이 통과(admin-tools:admin 역할).
  const oidcIssuer = opts.oidcIssuer ?? process.env.OIDC_ISSUER;
  const verifyToken = oidcIssuer ? createVerifier({
    issuer: oidcIssuer,
    jwksUrl: opts.oidcJwksUrl ?? process.env.OIDC_JWKS_URL ?? `${oidcIssuer}/protocol/openid-connect/certs`,
    clientId: opts.oidcClientId ?? process.env.OIDC_CLIENT_ID ?? "admin-tools",
    role: opts.oidcRole ?? process.env.OIDC_ROLE ?? "admin",
  }) : null;
  const auth = basicAuth(ADMIN_USER, ADMIN_PASS, { verifyToken });
  const { token: csrfToken, mw: csrfMw } = csrf();
  const noStore = (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
  app.use("/admin", rateLimit({ max: 120 }), auth, noStore, express.static(path.join(__dirname, "admin")));
  app.use("/api/admin", rateLimit({ max: 300 }), rateLimit({ max: 30, methods: ["POST", "PUT", "DELETE"] }), auth, noStore, express.json({ limit: "200kb" }), csrfMw);

  const wrap = (fn) => (req, res) => {
    try {
      res.json(fn(req, res));
    } catch (e) {
      res.status(e.status || 500).json({ error: e.status ? e.message : "서버 오류" });
      if (!e.status) console.error(e);
    }
  };

  app.get("/api/admin/csrf", (_req, res) => res.json({ token: csrfToken }));
  app.get("/api/admin/whoami", (req, res) => res.json({ user: req.adminUser }));

  app.get("/api/admin/job", (_req, res) => res.json(jobs.publicState()));
  app.get("/api/admin/job/stream", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const send = (s) => res.write(`event: state\ndata: ${JSON.stringify(s)}\n\n`);
    send(jobs.publicState());
    jobs.on("change", send);
    const ping = setInterval(() => res.write(": ping\n\n"), 20000);
    const end = () => res.end();
    jobs.once("stop", end);
    req.on("close", () => { jobs.off("change", send); jobs.off("stop", end); clearInterval(ping); });
  });
  app.post("/api/admin/job", wrap((req) => {
    const b = req.body || {};
    return jobs.start({ month: b.month, force: b.force === true, skipCrawl: b.skipCrawl === true, user: req.adminUser });
  }));
  app.post("/api/admin/job/cancel", wrap(() => jobs.cancel()));
  app.post("/api/admin/job/discard", wrap(() => jobs.discard()));
  app.post("/api/admin/job/publish", wrap((req) => jobs.publish({ confirm: (req.body || {}).confirm === true, user: req.adminUser })));

  app.get("/api/admin/versions", wrap(() => store.listVersions()));
  app.post("/api/admin/versions/:id/rollback", wrap((req) => {
    if (jobs.state.status === "running") throw Object.assign(new Error("작업 실행 중"), { status: 409 });
    const backup = store.rollback(req.params.id);
    edits.audit({ user: req.adminUser, action: "rollback", key: req.params.id, before: backup, after: req.params.id });
    return { ok: true, backup };
  }));

  app.post("/api/admin/manual-import/preview", wrap((req) => manualImport.preview(req.body, req.adminUser)));
  app.post("/api/admin/manual-import/publish", wrap((req) => manualImport.publish(req.body, req.adminUser)));

  app.get("/api/admin/concerts", wrap((req) => edits.list({
    month: String(req.query.month || "").slice(0, 7),
    q: String(req.query.q || "").slice(0, 100),
    composer: String(req.query.composer || "").slice(0, 100),
  })));
  app.get("/api/admin/concert", wrap((req) => edits.get(String(req.query.key || ""))));
  app.post("/api/admin/concert", wrap((req) => {
    const b = req.body || {};
    const patch = {};
    for (const k of ["fields", "pieces", "hidden"]) if (k in b) patch[k] = b[k];
    return edits.setOverride(String(b.key || ""), patch, req.adminUser);
  }));
  app.get("/api/admin/composers", wrap(() => ({ composers: readJson("composers.json", []), renames: store.overrides().composerRenames })));
  app.post("/api/admin/composers/rename", wrap((req) => edits.renameComposer((req.body || {}).from, (req.body || {}).to, req.adminUser)));
  app.get("/api/admin/audit", wrap(() => edits.auditLog(200)));
  app.post("/api/admin/audit/:id/undo", wrap((req) => edits.undo(req.params.id, req.adminUser)));

  app.get("/api/admin/runs", wrap(() => {
    const Database = tryLoadSqlite();
    const dbPath = path.join(DATA_DIR, "sac.db");
    if (!Database || !fs.existsSync(dbPath)) return [];
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.prepare(`SELECT id, month, started_at, finished_at, status, concerts_total, concerts_new,
        pieces_added, composers_added, error_message FROM pipeline_runs ORDER BY id DESC LIMIT 20`).all();
    } catch {
      return [];
    } finally {
      db.close();
    }
  }));
  app.get("/api/admin/csvs", wrap(() => fs.readdirSync(DATA_DIR)
    .filter((f) => /^sac_\d{4}_\d{2}\.csv$/.test(f))
    .map((f) => { const s = fs.statSync(path.join(DATA_DIR, f)); return { name: f, size: s.size, mtime: s.mtime }; })));

  app.use(express.static(path.join(__dirname, "public")));

  // /metrics 는 공개 포트에 두지 않는다 — 별도 포트(METRICS_PORT)로만.
  const metricsApp = express();
  metricsApp.get("/metrics", (_req, res) => res.type("text/plain; version=0.0.4").send(metrics.render(store, jobs)));
  return { app, metricsApp, store, jobs, edits };
}

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  const { app, metricsApp, store, jobs } = createApp();
  const METRICS_PORT = Number(process.env.METRICS_PORT || 9100);
  const servers = [];
  if (METRICS_PORT) servers.push(metricsApp.listen(METRICS_PORT, () => console.log(`  metrics: :${METRICS_PORT}/metrics`)));
  servers.push(app.listen(PORT, () => {
    console.log(`SAC Classical Finder running at http://localhost:${PORT}`);
    console.log(`  data dir: ${store.dir}`);
    console.log(`  admin: ${process.env.ADMIN_USER ? "enabled" : "disabled (set ADMIN_USER/ADMIN_PASS)"}`);
  }));

  // 컨테이너의 1번 프로세스는 종료 신호를 직접 받아야 꺼진다. 안 받으면 배포마다 30초를 기다리다 강제 종료된다.
  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} 받음, 종료`);
    const closed = servers.map((s) => new Promise((r) => s.close(r)));
    jobs.stop();
    // 응답을 다 보낸 연결은 바로 닫는다. 그냥 두면 다음 요청을 기다리며 몇 초 더 열려 있다.
    setInterval(() => servers.forEach((s) => s.closeIdleConnections()), 100).unref();
    // 처리 중인 요청은 5초까지 기다리고, 그래도 남은 연결은 끊는다.
    setTimeout(() => servers.forEach((s) => s.closeAllConnections()), 5000).unref();
    await Promise.all(closed);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

module.exports = { createApp };
