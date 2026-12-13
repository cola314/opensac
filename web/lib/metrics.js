"use strict";
// Prometheus 텍스트 포맷. 클러스터 내부 전용 포트에서만 노출한다.
const fs = require("fs");
const path = require("path");
const { readJsonFile } = require("./store");

function parseDate(d) {
  const m = /^(\d{4})[.-](\d{2})[.-](\d{2})/.exec(String(d || ""));
  return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00+09:00`) / 1000 : null;
}

function render(store, jobs) {
  const concerts = readJsonFile(store.p("concerts.json"), []);
  const meta = readJsonFile(path.join(store.adminDir, "meta.json"), {});
  let last = 0;
  const byMonth = {};
  for (const c of concerts) {
    const t = parseDate(c.date);
    if (t && t > last) last = t;
    const m = /^(\d{4})[.-](\d{2})/.exec(c.date || "");
    if (m) byMonth[`${m[1]}-${m[2]}`] = (byMonth[`${m[1]}-${m[2]}`] || 0) + 1;
  }
  let publish = meta.lastPublishAt ? Date.parse(meta.lastPublishAt) / 1000 : 0;
  if (!publish) { try { publish = fs.statSync(store.p("concerts.raw.json")).mtimeMs / 1000; } catch { publish = 0; } }
  const st = jobs.state.status;
  const lines = [
    "# HELP opensac_last_publish_timestamp_seconds 마지막 데이터 반영 시각",
    "# TYPE opensac_last_publish_timestamp_seconds gauge",
    `opensac_last_publish_timestamp_seconds ${Math.floor(publish)}`,
    "# HELP opensac_data_last_concert_timestamp_seconds 서비스 데이터 중 가장 늦은 공연 날짜",
    "# TYPE opensac_data_last_concert_timestamp_seconds gauge",
    `opensac_data_last_concert_timestamp_seconds ${last}`,
    "# HELP opensac_concerts_total 서비스 중인 공연 수",
    "# TYPE opensac_concerts_total gauge",
    `opensac_concerts_total ${concerts.length}`,
    "# HELP opensac_concerts_by_month 월별 공연 수",
    "# TYPE opensac_concerts_by_month gauge",
    ...Object.entries(byMonth).sort().map(([m, n]) => `opensac_concerts_by_month{month="${m}"} ${n}`),
    "# HELP opensac_last_run_status 마지막 월 업데이트 결과 (1 정상, 0 실패)",
    "# TYPE opensac_last_run_status gauge",
    `opensac_last_run_status ${st === "failed" ? 0 : 1}`,
    "# HELP opensac_job_running 월 업데이트 실행 중 여부",
    "# TYPE opensac_job_running gauge",
    `opensac_job_running ${st === "running" ? 1 : 0}`,
  ];
  return lines.join("\n") + "\n";
}

module.exports = { render, parseDate };
