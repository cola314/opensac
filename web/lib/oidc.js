"use strict";
// 관리자 관문이 넘겨준 Keycloak 액세스 토큰(JWT)을 직접 검증한다 — 헤더 값을 그대로 믿지 않는다.
// 서명(RS256, Keycloak 공개키 JWKS)·발급자·대상 클라이언트·만료·역할을 모두 확인. 외부 라이브러리 없이 node:crypto.
const crypto = require("crypto");

function b64urlJson(s) {
  return JSON.parse(Buffer.from(s, "base64url").toString("utf-8"));
}

function createVerifier({ jwksUrl, issuer, clientId, role, fetchImpl = fetch, now = () => Date.now(), cacheMs = 60 * 60 * 1000 }) {
  let keys = new Map(); // kid → KeyObject
  let fetchedAt = 0;
  let inflight = null;

  async function refresh() {
    if (!inflight) {
      inflight = (async () => {
        const r = await fetchImpl(jwksUrl, { signal: AbortSignal.timeout(5000) });
        if (!r.ok) throw new Error(`jwks ${r.status}`);
        const { keys: list = [] } = await r.json();
        const next = new Map();
        for (const k of list) {
          if (k.kty === "RSA" && k.kid && (!k.use || k.use === "sig")) next.set(k.kid, crypto.createPublicKey({ key: k, format: "jwk" }));
        }
        keys = next; fetchedAt = now();
      })().finally(() => { inflight = null; });
    }
    return inflight;
  }

  async function keyFor(kid) {
    if (!keys.has(kid) || now() - fetchedAt > cacheMs) {
      // 모르는 kid 는 키 교체일 수 있어 다시 받되, 30초에 한 번만(위조 토큰으로 Keycloak 을 두드리지 않게)
      if (!keys.has(kid) && now() - fetchedAt < 30_000 && fetchedAt) return null;
      await refresh();
    }
    return keys.get(kid) || null;
  }

  // 성공하면 { user }, 실패하면 { error } (이유는 로그용, 응답에는 내보내지 않음)
  return async function verify(token) {
    if (typeof token !== "string" || token.length > 8192) return { error: "no token" };
    const parts = token.split(".");
    if (parts.length !== 3) return { error: "malformed" };
    let header, payload;
    try { header = b64urlJson(parts[0]); payload = b64urlJson(parts[1]); } catch { return { error: "malformed" }; }
    if (header.alg !== "RS256") return { error: "alg" }; // none·HS256 등 거부
    const key = await keyFor(header.kid);
    if (!key) return { error: "unknown kid" };
    const ok = crypto.verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), key, Buffer.from(parts[2], "base64url"));
    if (!ok) return { error: "signature" };
    const t = Math.floor(now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp < t - 30) return { error: "expired" };
    if (typeof payload.nbf === "number" && payload.nbf > t + 30) return { error: "not yet valid" };
    if (payload.iss !== issuer) return { error: "issuer" };
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (payload.azp !== clientId && !aud.includes(clientId)) return { error: "audience" };
    const roles = payload.resource_access?.[clientId]?.roles || [];
    if (!roles.includes(role)) return { error: "role" };
    return { user: String(payload.email || payload.preferred_username || payload.sub).slice(0, 120) };
  };
}

module.exports = { createVerifier };
