const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { seedConcerts, AUTH } = require("./helpers");

// Windows 는 SIGTERM 을 받는 쪽이 처리할 수 없다.
test("종료 신호: 작업을 멈추고 실시간 연결이 열려 있어도 바로 꺼진다", { skip: process.platform === "win32" }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "opensac-stop-"));
  fs.writeFileSync(path.join(dataDir, "concerts.json"), JSON.stringify(seedConcerts(4)));
  fs.writeFileSync(path.join(dataDir, "composers.json"), JSON.stringify([{ name: "Johannes Brahms", count: 4 }]));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(port), METRICS_PORT: "0", DATA_DIR: dataDir, ML_DIR: path.join(__dirname, "fake-ml"),
      ADMIN_USER: "admin", ADMIN_PASS: "pw", FAKE_SLEEP: "20" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
  try {
    await new Promise((r) => child.stdout.on("data", (d) => String(d).includes("running at") && r()));
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: AUTH, "content-type": "application/json" };
    const token = (await (await fetch(base + "/api/admin/csrf", { headers })).json()).token;
    const started = await fetch(base + "/api/admin/job", { method: "POST", headers: { ...headers, "x-csrf-token": token }, body: JSON.stringify({ month: "2026-06" }) });
    assert.equal((await started.json()).status, "running");
    const stream = await fetch(base + "/api/admin/job/stream", { headers });
    const t0 = Date.now();
    child.kill("SIGTERM");
    const text = await stream.text();
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0}ms`);
    assert.match(text, /서버 재시작으로 중단됨/);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "admin", "job.json"), "utf-8"));
    assert.equal(saved.status, "failed");
    assert.equal(saved.error, "서버 재시작으로 중단됨");
  } finally { child.kill("SIGKILL"); }
});
