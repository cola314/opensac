// e2e 용 서버: 임시 DATA_DIR + 가짜 크롤/LLM.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createApp } = require("../server");
const { seedConcerts } = require("./helpers");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "opensac-e2e-"));
fs.writeFileSync(path.join(dataDir, "concerts.json"), JSON.stringify(seedConcerts(6)));
fs.writeFileSync(path.join(dataDir, "composers.json"), "[]");
process.env.FAKE_SLEEP = process.env.FAKE_SLEEP || "0.1";
const { app } = createApp({ dataDir, mlDir: path.join(__dirname, "fake-ml"), adminUser: "admin", adminPass: "pw" });
app.listen(Number(process.env.PORT || 3999), () => console.log("e2e server ready", dataDir));
