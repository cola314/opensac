"use strict";
const crypto = require("crypto");

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// verifyToken(있으면): 관리자 관문이 넘긴 Keycloak 액세스 토큰(X-Auth-Request-Access-Token)을 서명까지 검증해 통과.
// 토큰이 없거나 틀리면 Basic 비밀번호로(관문 없이 쓸 때 대비).
function basicAuth(user, pass, { verifyToken = null } = {}) {
  return async (req, res, next) => {
    const token = req.headers["x-auth-request-access-token"];
    if (verifyToken && token) {
      try {
        const r = await verifyToken(String(token));
        if (r.user) { req.adminUser = r.user; return next(); }
        console.warn(`admin token rejected: ${r.error}`);
      } catch (e) { console.warn(`admin token check failed: ${e.message}`); }
    }
    if (!user || !pass) return res.status(503).send("Admin disabled (ADMIN_USER/ADMIN_PASS unset)");
    const header = req.headers["authorization"] || "";
    if (header.startsWith("Basic ")) {
      const decoded = Buffer.from(header.slice(6), "base64").toString();
      const i = decoded.indexOf(":");
      if (i > 0 && safeEqual(decoded.slice(0, i), user) && safeEqual(decoded.slice(i + 1), pass)) {
        // oauth2-proxy 게이트 뒤면 실제 사용자 이메일을 감사 로그에 남긴다
        req.adminUser = String(req.headers["x-auth-request-email"] || req.headers["x-auth-request-user"] || user).slice(0, 120);
        return next();
      }
    }
    res.set("WWW-Authenticate", 'Basic realm="opensac admin"');
    return res.status(401).send("Auth required");
  };
}

// 고정 창 rate limit (IP 별)
function rateLimit({ windowMs = 60000, max = 120, methods = null } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    if (methods && !methods.includes(req.method)) return next();
    const now = Date.now();
    const ip = req.ip || "?";
    let h = hits.get(ip);
    if (!h || now - h.start > windowMs) { h = { start: now, n: 0 }; hits.set(ip, h); }
    h.n++;
    if (hits.size > 5000) for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k);
    if (h.n > max) { res.set("Retry-After", String(Math.ceil((h.start + windowMs - now) / 1000))); return res.status(429).json({ error: "요청이 너무 많음" }); }
    next();
  };
}

// CSRF: 상태 변경 요청은 GET /api/admin/csrf 로 받은 토큰을 X-CSRF-Token 헤더로 보내야 함 + Origin 일치.
function csrf() {
  const token = crypto.randomBytes(24).toString("hex");
  const mw = (req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (origin) {
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      try { if (new URL(origin).host !== host) return res.status(403).json({ error: "origin 불일치" }); } catch { return res.status(403).json({ error: "origin 오류" }); }
    }
    if (!safeEqual(req.headers["x-csrf-token"] || "", token)) return res.status(403).json({ error: "CSRF 토큰 오류" });
    next();
  };
  return { token, mw };
}

module.exports = { basicAuth, rateLimit, csrf, safeEqual };
