const fs = require("fs");
const os = require("os");
const path = require("path");
const { createApp } = require("../server");

const AUTH = "Basic " + Buffer.from("admin:pw").toString("base64");

function seedConcerts(n, month = "2026-05") {
  const [y, m] = month.split("-");
  return Array.from({ length: n }, (_, i) => ({
    name: `기존 공연 ${i}`, date: `${y}.${m}.${String(i % 28 + 1).padStart(2, "0")}`, sn: `old${i}`, place: "IBK",
    pieces: [{ composers: ["Johannes Brahms"], title: `곡 ${i}` }],
  }));
}

async function start({ seed = seedConcerts(4), env = {}, timeoutMs } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "opensac-test-"));
  if (seed) {
    fs.writeFileSync(path.join(dataDir, "concerts.json"), JSON.stringify(seed));
    fs.writeFileSync(path.join(dataDir, "composers.json"), JSON.stringify([{ name: "Johannes Brahms", count: seed.length }]));
  }
  Object.assign(process.env, env);
  const ctx = createApp({ dataDir, mlDir: path.join(__dirname, "fake-ml"), adminUser: "admin", adminPass: "pw", jobTimeoutMs: timeoutMs });
  const server = await new Promise((r) => { const s = ctx.app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const csrf = (await (await fetch(base + "/api/admin/csrf", { headers: { authorization: AUTH } })).json()).token;
  const api = async (method, url, body, extra = {}) => {
    const r = await fetch(base + url, {
      method,
      headers: { authorization: AUTH, "content-type": "application/json", "x-csrf-token": csrf, ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };
  const waitStatus = async (pred, ms = 15000) => {
    const t0 = Date.now();
    for (;;) {
      const s = (await api("GET", "/api/admin/job")).body;
      if (pred(s)) return s;
      if (Date.now() - t0 > ms) throw new Error("timeout: " + JSON.stringify(s.status));
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const close = () => { for (const k of Object.keys(env)) delete process.env[k]; return new Promise((r) => server.close(r)); };
  return { ...ctx, dataDir, base, api, csrf, waitStatus, close };
}

module.exports = { start, seedConcerts, AUTH };
