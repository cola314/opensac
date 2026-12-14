"use strict";
// 모든 데이터는 textContent 로만 렌더링한다(HTML 주입 방지).
const $ = (id) => document.getElementById(id);
function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}
function table(id, head, rows) {
  const t = $(id);
  t.replaceChildren(el("thead", {}, el("tr", {}, head.map((h) => el("th", {}, h)))), el("tbody", {}, rows));
}

let csrf = "";
async function api(method, url, body) {
  if (method !== "GET" && !csrf) csrf = (await (await fetch("/api/admin/csrf")).json()).token;
  const r = await fetch(url, {
    method,
    headers: method === "GET" ? {} : { "content-type": "application/json", "x-csrf-token": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { status: r.status });
  return data;
}

// ---- 탭 ----
const loaders = {};
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
function showTab(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".panel").forEach((p) => (p.hidden = p.id !== `tab-${name}`));
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
  if (loaders[name]) loaders[name]();
}

// ---- 월 업데이트 ----
const now = new Date();
const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
$("month").value = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, "0")}`;
const STATUS_KO = { idle: "대기 중", running: "실행 중", preview_ready: "미리보기 — 반영 대기", failed: "실패", cancelled: "취소됨", published: "반영 완료", discarded: "폐기됨" };
let lastLogLen = -1;

function renderJob(s) {
  const running = s.status === "running";
  $("start").disabled = running || s.status === "preview_ready";
  $("cancel").hidden = !running;
  let line = `${STATUS_KO[s.status] || s.status}${s.month ? ` · ${s.month}` : ""}`;
  if (running) line += ` · ${s.phase === "crawl" ? "크롤링" : "LLM 파이프라인"}`;
  if (s.error) line += ` · ${s.error}`;
  if (s.finishedAt && !running) line += ` · ${s.finishedAt.slice(0, 19).replace("T", " ")}`;
  $("jobStatus").textContent = line;
  $("jobStatus").className = `status-line status-${s.status}`;
  const prog = document.querySelector(".progress");
  prog.hidden = !(running && s.progress);
  if (s.progress) $("bar").style.width = `${Math.round((100 * s.progress.done) / Math.max(1, s.progress.total))}%`;
  const log = s.log || [];
  if (log.length !== lastLogLen) {
    lastLogLen = log.length;
    const pre = $("log");
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.replaceChildren(...(log.length ? log.map((l) => el("span", { class: l.level }, l.line + "\n")) : ["대기 중..."]));
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  }
  renderPreview(s.status === "preview_ready" ? s.preview : null);
}

function delta(a, b) {
  const d = b - a;
  return el("span", { class: d > 0 ? "up" : d < 0 ? "down" : "" }, `${a} → ${b}${d ? ` (${d > 0 ? "+" : ""}${d})` : ""}`);
}
function renderPreview(p) {
  $("previewBox").hidden = !p;
  if (!p) return;
  $("previewErrors").hidden = !p.errors.length;
  $("previewErrors").textContent = p.errors.length ? `반영 불가:\n${p.errors.join("\n")}` : "";
  $("previewWarnings").hidden = !p.warnings.length;
  $("previewWarnings").textContent = p.warnings.length ? `경고:\n${p.warnings.join("\n")}` : "";
  $("confirmWrap").hidden = !p.warnings.length;
  $("publish").disabled = p.errors.length > 0;
  const c = p.counts;
  $("counts").replaceChildren(
    el("tr", {}, el("td", {}, "전체 공연"), el("td", {}, delta(c.concerts.before, c.concerts.after))),
    el("tr", {}, el("td", {}, `${p.month} 공연`), el("td", {}, delta(c.monthConcerts.before, c.monthConcerts.after))),
    el("tr", {}, el("td", {}, "곡"), el("td", {}, delta(c.pieces.before, c.pieces.after))),
    el("tr", {}, el("td", {}, "작곡가"), el("td", {}, delta(c.composers.before, c.composers.after))),
    el("tr", {}, el("td", {}, "수동 수정 적용"), el("td", {}, `${p.overrides.applied}건, 충돌 ${p.overrides.conflicts.length}건`)),
  );
  const box = $("diff");
  box.replaceChildren();
  const listBlock = (title, items, fmt, total) => {
    if (!total) return;
    box.append(el("h2", {}, `${title} (${total})`), el("ul", {}, items.map((x) => el("li", {}, fmt(x)))));
  };
  listBlock("추가된 공연", p.added, (x) => `${x.date} ${x.name} · 곡 ${x.pieces}`, p.addedCount);
  listBlock("사라진 공연", p.removed, (x) => `${x.date} ${x.name}`, p.removedCount);
  listBlock("새 작곡가", p.newComposers, (x) => x, p.newComposersCount);
  listBlock("수정 충돌", p.overrides.conflicts, (x) => `${x.name}: ${x.reason}`, p.overrides.conflicts.length);
  if (p.samples.length) {
    box.append(el("h2", {}, "샘플"));
    for (const s of p.samples)
      box.append(el("div", { class: "muted" }, `${s.date} ${s.name}`), el("ul", {}, s.pieces.map((x) => el("li", {}, `${x.composers.join(", ") || "?"} — ${x.title}`))));
  }
}

async function refreshJob() {
  try { renderJob(await api("GET", "/api/admin/job")); } catch (e) { $("jobStatus").textContent = e.message; }
}
function connectStream() {
  if (!window.EventSource) return setInterval(refreshJob, 2000);
  const es = new EventSource("/api/admin/job/stream");
  es.addEventListener("state", (ev) => {
    const s = JSON.parse(ev.data);
    renderJob(s);
    if (["published", "failed", "cancelled"].includes(s.status)) loadRuns();
  });
  es.onerror = () => { es.close(); setTimeout(connectStream, 3000); };
}

$("start").onclick = async () => {
  const month = $("month").value;
  if (!/^\d{4}-\d{2}$/.test(month)) return alert("월을 선택하세요");
  try { renderJob(await api("POST", "/api/admin/job", { month, force: $("force").checked, skipCrawl: $("skipCrawl").checked })); }
  catch (e) { alert(e.message); }
};
$("cancel").onclick = async () => {
  if (!confirm("실행을 취소할까요?")) return;
  try { renderJob(await api("POST", "/api/admin/job/cancel", {})); } catch (e) { alert(e.message); }
};
$("discard").onclick = async () => {
  if (!confirm("이 결과를 폐기할까요?")) return;
  try { renderJob(await api("POST", "/api/admin/job/discard", {})); } catch (e) { alert(e.message); }
};
$("publish").onclick = async () => {
  const needConfirm = !$("confirmWrap").hidden;
  if (needConfirm && !$("confirm").checked) return alert("경고를 확인하고 체크하세요");
  if (!confirm("서비스 데이터에 반영할까요? (이전 데이터는 버전으로 보관)")) return;
  try { renderJob(await api("POST", "/api/admin/job/publish", { confirm: needConfirm })); $("confirm").checked = false; }
  catch (e) { alert(e.message); }
};

async function loadRuns() {
  const data = await api("GET", "/api/admin/runs").catch(() => []);
  table("runs", ["id", "월", "시작", "상태", "신규/전체", "+곡", "+작곡가"], data.map((r) => el("tr", {},
    el("td", {}, r.id), el("td", {}, r.month), el("td", {}, (r.started_at || "").slice(0, 19)),
    el("td", { class: `status-${r.status}` }, r.status), el("td", {}, `${r.concerts_new || 0} / ${r.concerts_total || 0}`),
    el("td", {}, r.pieces_added || 0), el("td", {}, r.composers_added || 0))));
}

// ---- 공연 수정 ----
let current = null;
let pieces = [];
let listTimer;
const debounce = () => { clearTimeout(listTimer); listTimer = setTimeout(loadConcerts, 250); };
["fMonth", "fQ", "fComposer"].forEach((id) => $(id).addEventListener("input", debounce));

async function loadConcerts() {
  const qs = new URLSearchParams({ month: $("fMonth").value, q: $("fQ").value, composer: $("fComposer").value });
  const list = await api("GET", `/api/admin/concerts?${qs}`).catch((e) => (alert(e.message), []));
  $("concertCount").textContent = `${list.length}건`;
  $("concertList").replaceChildren(...list.slice(0, 500).map((c) => el("li", { class: current && current.key === c.key ? "sel" : "" },
    el("button", { onclick: () => openConcert(c.key), "data-key": c.key },
      c.name,
      c.edited ? el("span", { class: "badge edited" }, "수정") : null,
      c.hidden ? el("span", { class: "badge hidden" }, "숨김") : null,
      el("span", { class: "meta" }, `${c.date} · ${c.place || "-"} · 곡 ${c.pieces}`)))));
}

const FIELDS = ["name", "date", "place", "runtime", "price", "performers", "detail"];
async function openConcert(key) {
  try { current = await api("GET", `/api/admin/concert?key=${encodeURIComponent(key)}`); } catch (e) { return alert(e.message); }
  const o = current.override || {};
  const f = { ...current.raw, ...(o.fields || {}) };
  for (const k of FIELDS) $(`f_${k}`).value = f[k] || "";
  pieces = JSON.parse(JSON.stringify(o.pieces || current.raw.pieces || [])).map((p) => ({ title: p.title, composers: p.composers || [] }));
  $("dTitle").textContent = current.raw.name;
  const changed = o.basePieces && JSON.stringify(o.basePieces) !== JSON.stringify(current.raw.pieces || []);
  $("dConflict").hidden = !changed;
  $("dConflict").textContent = changed ? "파이프라인 곡목이 수정 이후 바뀌었습니다. 현재는 수정본이 우선 적용됩니다." : "";
  $("toggleHide").textContent = o.hidden ? "숨김 해제" : "숨기기";
  $("saveMsg").textContent = "";
  renderPieces();
  $("detail").hidden = false;
  document.querySelector(".split").classList.add("show-detail");
  document.querySelectorAll("#concertList li").forEach((li) => li.classList.toggle("sel", li.firstChild.dataset.key === key));
}
$("back").onclick = () => document.querySelector(".split").classList.remove("show-detail");

function renderPieces() {
  $("pieces").replaceChildren(...pieces.map((p, i) => el("li", {}, el("div", { class: "piece" },
    el("input", { type: "text", value: p.composers.join(", "), placeholder: "작곡가 (쉼표 구분)", "aria-label": `${i + 1}번 작곡가`, maxLength: 600, oninput: (e) => (p.composers = e.target.value.split(",").map((s) => s.trim()).filter(Boolean)) }),
    el("input", { type: "text", value: p.title, placeholder: "곡명", "aria-label": `${i + 1}번 곡명`, maxLength: 300, oninput: (e) => (p.title = e.target.value) }),
    el("div", { class: "btns" },
      el("button", { class: "ghost small", title: "위로", "aria-label": "위로", disabled: i === 0, onclick: () => move(i, -1) }, "↑"),
      el("button", { class: "ghost small", title: "아래로", "aria-label": "아래로", disabled: i === pieces.length - 1, onclick: () => move(i, 1) }, "↓"),
      el("button", { class: "ghost small", title: "삭제", "aria-label": "삭제", onclick: () => { pieces.splice(i, 1); renderPieces(); } }, "✕"))))));
}
function move(i, d) { [pieces[i], pieces[i + d]] = [pieces[i + d], pieces[i]]; renderPieces(); }
$("addPiece").onclick = () => { pieces.push({ title: "", composers: [] }); renderPieces(); };

async function saveOverride(patch, msg) {
  try {
    await api("POST", "/api/admin/concert", { key: current.key, ...patch });
    const key = current.key;
    await openConcert(key);
    $("saveMsg").textContent = msg;
    loadConcerts();
  } catch (e) { alert(e.message); }
}
$("save").onclick = () => {
  const fields = {};
  const raw = current.raw;
  for (const k of FIELDS) { const v = $(`f_${k}`).value.trim(); if (v !== (raw[k] || "")) fields[k] = v; }
  const rawPieces = JSON.stringify((raw.pieces || []).map((p) => ({ title: p.title, composers: p.composers || [] })));
  const clean = pieces.filter((p) => p.title.trim()).map((p) => ({ title: p.title.trim(), composers: p.composers }));
  const patch = { fields };
  patch.pieces = JSON.stringify(clean) === rawPieces ? null : clean;
  saveOverride(patch, "저장됨 — 서비스에 바로 반영");
};
$("toggleHide").onclick = () => saveOverride({ hidden: !(current.override && current.override.hidden) }, "숨김 상태 변경됨");
$("resetOverride").onclick = () => { if (confirm("이 공연의 수동 수정을 모두 해제할까요?")) saveOverride({ fields: null, pieces: null, hidden: false }, "수정 해제됨"); };

// ---- 검수한 새 공연 일괄 등록 ----
let pendingImport = null;
let importBusy = false;
const importLimit = 195 * 1024;
const clearImport = () => {
  pendingImport = null;
  $("importPublish").disabled = true;
  $("importDetails").replaceChildren();
  $("importStatus").textContent = "";
};
const importControls = (busy) => {
  importBusy = busy;
  for (const id of ["importFile", "importSource", "importPreview"]) $(id).disabled = busy;
  $("importPublish").disabled = busy || !pendingImport?.count;
};
$("importSource").addEventListener("input", clearImport);
$("importFile").onchange = async () => {
  if (importBusy) return;
  clearImport();
  const f = $("importFile").files[0];
  $("importFile").value = "";
  if (!f) return;
  if (f.size > importLimit) { $("importStatus").textContent = "파일 용량은 195 KiB 이하여야 합니다."; return; }
  importControls(true);
  try { $("importSource").value = await f.text(); }
  catch (e) { $("importStatus").textContent = e.message; }
  finally { importControls(false); }
};
$("importPreview").onclick = async () => {
  if (importBusy) return;
  clearImport();
  importControls(true);
  try {
    const source = $("importSource").value;
    if (new Blob([source]).size > importLimit) throw new Error("JSON은 195 KiB 이하여야 합니다.");
    const data = JSON.parse(source);
    const result = await api("POST", "/api/admin/manual-import/preview", data);
    pendingImport = { payload: { ...data, token: result.token }, count: result.added.length };
    const blank = result.added.filter((c) => !c.pieces.length).length;
    $("importStatus").textContent = `${result.month} · 신규 ${result.added.length}건 · 기존 ${result.skipped.length}건 제외 · 곡목 미공개 ${blank}건`;
    const box = $("importDetails");
    if (result.newNames.length) box.append(el("p", { class: "msg warn" }, `새 작곡가 표기: ${result.newNames.join(", ")}`));
    const rows = result.added.map((c) => {
      const programme = el("ul", {}, c.pieces.map((p) =>
        el("li", {}, `${p.composers.join(", ") || "(작곡가 미확인)"} · ${p.title}`)));
      return el("li", {}, el("details", {},
        el("summary", {}, `${c.date} ${c.runtime || ""} · ${c.place} · ${c.name} · 곡 ${c.pieces.length}`),
        el("a", { href: `https://www.sac.or.kr/site/main/show/show_view?SN=${c.sn}`, target: "_blank", rel: "noopener" }, "예술의전당 출처"),
        programme));
    });
    box.append(el("ul", {}, rows));
    if (result.skipped.length) box.append(el("details", {}, el("summary", {}, "등록에서 제외된 공연"),
      el("ul", {}, result.skipped.map((c) => el("li", {}, `${c.date} · ${c.name} (${c.sn})`)))));
  } catch (e) { $("importStatus").textContent = e.message; }
  finally { importControls(false); }
};
$("importPublish").onclick = async () => {
  if (importBusy || !pendingImport?.count || !confirm(`미리보기의 신규 공연 ${pendingImport.count}건을 공개할까요?`)) return;
  importControls(true);
  try {
    const result = await api("POST", "/api/admin/manual-import/publish", pendingImport.payload);
    clearImport();
    $("importSource").value = "";
    $("importStatus").textContent = `${result.month} · ${result.added}건 등록 완료`;
  } catch (e) {
    clearImport();
    $("importStatus").textContent = e.message;
  } finally { importControls(false); }
};

// ---- 작곡가 ----
let composerData = { composers: [], renames: {} };
async function loadComposers() {
  composerData = await api("GET", "/api/admin/composers").catch(() => composerData);
  $("composerNames").replaceChildren(...composerData.composers.map((c) => el("option", { value: c.name })));
  renderComposers();
}
function renderComposers() {
  const q = $("cFilter").value.toLowerCase();
  const rows = composerData.composers.filter((c) => !q || c.name.toLowerCase().includes(q)).slice(0, 300).map((c) => el("tr", {},
    el("td", {}, c.name), el("td", {}, c.count),
    el("td", {}, el("button", { class: "ghost small", onclick: () => { $("rFrom").value = c.name; $("rTo").focus(); } }, "이름 수정"))));
  const renames = Object.entries(composerData.renames).map(([a, b]) => el("tr", {}, el("td", { class: "muted" }, `${a} → ${b}`), el("td", {}, ""), el("td", {}, "")));
  table("composerTable", ["이름", "공연 수", ""], [...rows, ...renames]);
}
$("cFilter").addEventListener("input", renderComposers);
$("rename").onclick = async () => {
  const from = $("rFrom").value.trim();
  const to = $("rTo").value.trim();
  if (!from || !to) return alert("두 이름을 입력하세요");
  if (!confirm(`"${from}" → "${to}" 로 합칠까요?`)) return;
  try { await api("POST", "/api/admin/composers/rename", { from, to }); $("rFrom").value = $("rTo").value = ""; loadComposers(); } catch (e) { alert(e.message); }
};

// ---- 버전·기록 ----
async function loadHistory() {
  const versions = await api("GET", "/api/admin/versions").catch(() => []);
  table("versions", ["버전", "시각", "공연 수", "사유", ""], versions.map((v) => el("tr", {},
    el("td", {}, v.id), el("td", {}, (v.at || "").slice(0, 19).replace("T", " ")), el("td", {}, v.concerts ?? ""), el("td", {}, v.reason || ""),
    el("td", {}, el("button", { class: "danger small", onclick: async () => {
      if (!confirm(`${v.id} 로 롤백할까요? (현재 데이터는 새 버전으로 보관)`)) return;
      try { await api("POST", `/api/admin/versions/${encodeURIComponent(v.id)}/rollback`, {}); loadHistory(); } catch (e) { alert(e.message); }
    } }, "롤백")))));
  const audit = await api("GET", "/api/admin/audit").catch(() => []);
  const desc = (a) => a.action === "manual-import" ? `${a.key} 신규 공연 ${a.after.count}건 등록` : a.action === "composer" ? `작곡가 ${a.key} → ${a.after ?? "(해제)"}` : a.action === "rollback" ? `롤백 ${a.key}` : `${a.name || a.key}: ${summarize(a.before)} → ${summarize(a.after)}`;
  table("audit", ["시각", "사용자", "내용", ""], audit.map((a) => el("tr", {},
    el("td", {}, (a.at || "").slice(0, 19).replace("T", " ")), el("td", {}, a.user || ""), el("td", {}, desc(a), a.undoOf ? el("span", { class: "badge" }, "되돌림") : null),
    el("td", {}, ["rollback", "manual-import"].includes(a.action) ? "" : el("button", { class: "ghost small", onclick: async () => {
      if (!confirm("이 수정을 되돌릴까요?")) return;
      try { await api("POST", `/api/admin/audit/${encodeURIComponent(a.id)}/undo`, {}); loadHistory(); } catch (e) { alert(e.message); }
    } }, "되돌리기")))));
}
function summarize(o) {
  if (!o) return "없음";
  const parts = [];
  if (o.hidden) parts.push("숨김");
  if (o.fields) parts.push(Object.entries(o.fields).map(([k, v]) => `${k}=${String(v).slice(0, 30)}`).join(", "));
  if (o.pieces) parts.push(`곡 ${o.pieces.length}개`);
  return parts.join(" / ") || "없음";
}

loaders.update = () => { refreshJob(); loadRuns(); };
loaders.import = () => {};
loaders.concerts = loadConcerts;
loaders.composers = loadComposers;
loaders.history = loadHistory;
connectStream();
showTab((location.hash || "#update").slice(1) in loaders ? location.hash.slice(1) || "update" : "update");
