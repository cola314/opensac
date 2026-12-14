const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const http = require("http");
const { createVerifier } = require("../lib/oidc");
const { start } = require("./helpers");

const ISS = "https://keycloak.example/realms/study";
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

function sign(payload, { key = privateKey, kid = "k1", alg = "RS256" } = {}) {
  const h = b64({ alg, kid, typ: "JWT" });
  const p = b64(payload);
  const sig = alg === "none" ? "" : crypto.sign("RSA-SHA256", Buffer.from(h + "." + p), key).toString("base64url");
  return `${h}.${p}.${sig}`;
}
const good = (over = {}) => ({
  iss: ISS, azp: "admin-tools", exp: Math.floor(Date.now() / 1000) + 300, email: "me@example.com",
  resource_access: { "admin-tools": { roles: ["admin"] } }, ...over,
});
const fakeFetch = async () => ({ ok: true, json: async () => ({ keys: [jwk] }) });
const verifier = () => createVerifier({ jwksUrl: "x", issuer: ISS, clientId: "admin-tools", role: "admin", fetchImpl: fakeFetch });

test("올바른 토큰은 통과", async () => {
  assert.deepEqual(await verifier()(sign(good())), { user: "me@example.com" });
});

test("위조·변조·잘못된 토큰은 거부", async () => {
  const v = verifier();
  const cases = {
    "다른 키 서명": sign(good(), { key: other.privateKey }),
    "alg none": sign(good(), { alg: "none" }),
    "만료": sign(good({ exp: Math.floor(Date.now() / 1000) - 120 })),
    "다른 발급자": sign(good({ iss: "https://evil.example/realms/study" })),
    "다른 클라이언트": sign(good({ azp: "pe-cards", aud: "pe-cards" })),
    "역할 없음": sign(good({ resource_access: { "admin-tools": { roles: ["member"] } } })),
    "모르는 kid": sign(good(), { kid: "nope" }),
    "형식 틀림": "abc.def",
  };
  for (const [name, tok] of Object.entries(cases)) assert.ok((await v(tok)).error, name);
  // 본문만 바꿔치기(서명 그대로)
  const [h, , s] = sign(good()).split(".");
  assert.ok((await v(`${h}.${b64(good({ email: "evil@example.com" }))}.${s}`)).error, "본문 변조");
});

test("관리 API — 관문 토큰으로 비밀번호 없이, 위조 토큰·헤더만으로는 401", async () => {
  const jwks = http.createServer((_q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ keys: [jwk] })); });
  await new Promise((r) => jwks.listen(0, r));
  const t = await start({ env: { OIDC_ISSUER: ISS, OIDC_JWKS_URL: `http://127.0.0.1:${jwks.address().port}` } });
  try {
    const ok = await fetch(t.base + "/api/admin/whoami", { headers: { "x-auth-request-access-token": sign(good()) } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).user, "me@example.com");
    assert.equal((await fetch(t.base + "/admin/", { headers: { "x-auth-request-access-token": sign(good()) } })).status, 200);
    assert.equal((await fetch(t.base + "/api/admin/whoami", { headers: { "x-auth-request-access-token": sign(good(), { key: other.privateKey }) } })).status, 401);
    assert.equal((await fetch(t.base + "/api/admin/whoami", { headers: { "x-auth-request-email": "me@example.com" } })).status, 401, "헤더만으로는 안 됨");
  } finally { await t.close(); jwks.close(); delete process.env.OIDC_ISSUER; delete process.env.OIDC_JWKS_URL; }
});
