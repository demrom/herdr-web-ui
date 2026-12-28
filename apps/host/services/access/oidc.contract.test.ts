import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../index.ts";

const origin = "https://terminal.example";
const issuer = "https://identity.example";
const config = {
  OVIS_OIDC_ORIGIN: origin, OVIS_OIDC_ISSUER: issuer,
  OVIS_OIDC_CLIENT_ID: "terminal", OVIS_OIDC_SUBJECT: "owner",
};
const start = "/api/auth/oidc";
const fetchHost = fetch;
let app: ReturnType<typeof createServer>;
let stateDir: string;

beforeEach(async () => {
  Object.assign(process.env, config);
  stateDir = mkdtempSync(join(tmpdir(), "ovis-oidc-"));
  app = createServer({ port: 0, token: "fixture", stateDir, machines: false, registerBridge: false, tailscaleOwner: null });
  browser = cookies(await request("/", ""));
});

afterEach(() => {
  app.stop(true);
  rmSync(stateDir, { recursive: true, force: true });
  for (const name of Object.keys(config)) delete process.env[name];
});

function cookies(response: Response) {
  return response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
}

let browser = "";
function request(path: string, cookie = browser, method = "GET", client = "192.0.2.3") {
  return fetchHost("http://127.0.0.1:" + app.port + path, {
    method, redirect: "manual", headers: { host: "terminal.example", "x-forwarded-proto": "https", "x-forwarded-for": client, origin, cookie },
  });
}

it("starts a browser-bound code flow at the configured issuer", async () => {
  const provider = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
    jwks_uri: issuer + "/keys", code_challenge_methods_supported: ["S256"],
  }));
  try {
    expect((await request("/api/devices")).status).toBe(401);
    expect((await request(start, "")).headers.get("location")).toBe("/");
    expect((await request(start, browser.replace("__Host-ovis-browser-", "__Host-ovis-browser-x"))).status).toBe(403);
    const [first, second] = await Promise.all([request(start), request(start)]);
    const one = new URL(first.headers.get("location")!).searchParams;
    const two = new URL(second.headers.get("location")!).searchParams;
    for (const field of ["state", "nonce", "code_challenge"]) expect(one.get(field)).not.toBe(two.get(field));
    const both = browser + "; " + cookies(first) + "; " + cookies(second);
    expect((await request(start + "/callback?error=access_denied&state=" + one.get("state"), both)).status).toBe(403);
    expect((await request(start + "/callback?error=access_denied&state=" + two.get("state"), both)).status).toBe(403);
    for (const host of ["TERMINAL.EXAMPLE", "terminal.example:443", "terminal.example."]) {
      expect((await fetchHost("http://127.0.0.1:" + app.port + "/api/devices", {
        headers: { host, authorization: "Bearer fixture", "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.3" },
      })).status).toBe(401);
    }
    for (const host of ["user@terminal.example", "terminal.example:443/path", "terminal.example,pc_lab.example"]) {
      expect((await fetchHost("http://127.0.0.1:" + app.port + "/api/devices", {
        headers: { host, authorization: "Bearer fixture" },
      })).status).toBe(403);
    }
    expect((await fetchHost("http://127.0.0.1:" + app.port + "/api/devices", {
      headers: { host: "terminal.example:8443", authorization: "Bearer fixture", "x-forwarded-proto": "https" },
    })).status).toBe(403);
    const response = await request(start);
    expect(response.status).toBe(303);
    const params = new URL(response.headers.get("location")!).searchParams;
    expect(params.get("response_type")).toBe("code");
    expect(params.get("scope")).toBe("openid");
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("redirect_uri")).toBe(origin + start + "/callback");
    expect(params.get("state")).toBeTruthy();
    expect(params.get("nonce")).toBeTruthy();
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
  } finally {
    provider.mockRestore();
  }
});

it("requires a signed ID token, closes the terminal on logout and rejects the old session", async () => {
  const { generateKeyPairSync, sign, createHash } = await import("node:crypto");
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
  let params: URLSearchParams;
  let claims: object = {};
  let corrupt = false;
  const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let hold = false;
  const provider = spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url) === issuer + "/.well-known/openid-configuration") return Response.json({
      issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
      jwks_uri: issuer + "/keys", code_challenge_methods_supported: ["S256"],
    });
    if (String(url) === issuer + "/keys") return Response.json({ keys: [keys.publicKey.export({ format: "jwk" })] });
    expect(String(url)).toBe(issuer + "/token");
    const body = new URLSearchParams(String(init?.body));
    expect(body.get("redirect_uri")).toBe(origin + start + "/callback");
    expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(params.get("code_challenge"));
    if (hold) { paused.resolve(); await resume.promise; }
    const now = Math.floor(Date.now() / 1000);
    const data = encode({ alg: "RS256" }) + "." + encode({
      iss: issuer, sub: "owner", aud: "terminal", nonce: params.get("nonce"), iat: now, exp: now + 60, ...claims,
    });
    return Response.json({ access_token: "unused", token_type: "Bearer",
      id_token: data + "." + sign("sha256", Buffer.from(corrupt ? data + "!" : data), keys.privateKey).toString("base64url") });
  });
  const other = cookies(await fetchHost("http://127.0.0.1:" + app.port + "/", {
    headers: { host: "terminal.example", "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.9" },
  }));
  async function complete() {
    const response = await request(start);
    params = new URL(response.headers.get("location")!).searchParams;
    const cookie = browser + "; " + cookies(response);
    const path = start + "/callback?code=example&state=" + params.get("state");
    const binding = response.headers.getSetCookie().find(value => value.startsWith("__Host-ovis-" + params.get("state")))!.split(";")[0]!;
    expect((await request(path, "")).status).toBe(400);
    expect((await request(path, browser)).status).toBe(400);
    expect((await request(path, binding)).status).toBe(400);
    expect((await request(path, other + "; " + binding)).status).toBe(400);
    expect((await request(path + "&state=other", cookie)).status).toBe(400);
    const result = await request(path, cookie);
    expect((await request(path, cookie)).status).toBe(400);
    return result;
  }
  try {
    for (claims of [{ nonce: "wrong" }, { iss: "https://other.example" }, { aud: "other" },
      { aud: ["terminal", "other"] }, { aud: ["terminal", "other"], azp: "terminal" }, { azp: "other" }, { exp: 1 }, { sub: "visitor" }]) {
      expect((await complete()).status).toBe(403);
    }
    claims = {};
    corrupt = true;
    expect((await complete()).status).toBe(403);
    corrupt = false;
    for (let i = 0; i < 1024; i++) {
      const entry = await fetchHost("http://127.0.0.1:" + app.port + "/", {
        headers: { host: "terminal.example", "x-forwarded-proto": "https", "x-forwarded-for": "198.51.100." + (1 + Math.floor(i / 16)) },
      });
      expect(entry.status).toBe(200);
    }
    browser = cookies(await request("/", ""));
    for (let i = 0; i < 17; i++) {
      const session = await complete();
      expect(session.status).toBe(303);
      expect((await request("/api/auth", browser + "; " + cookies(session), "DELETE")).status).toBe(204);
      browser = cookies(await request("/", ""));
    }
    const delayed = await request(start);
    params = new URL(delayed.headers.get("location")!).searchParams;
    const delayedCookie = browser + "; " + cookies(delayed);
    const delayedResult = await request(start + "/callback?code=example&state=" + params.get("state"), delayedCookie);
    expect(delayedResult.status).toBe(303);
    expect((await request("/api/auth", delayedCookie, "DELETE")).status).toBe(204);
    expect((await request("/api/devices", browser + "; " + cookies(delayedResult))).status).toBe(401);
    browser = cookies(await request("/", ""));
    const parallel = await request(start);
    const response = await complete();
    expect(response.status).toBe(303);
    const cookie = browser + "; " + cookies(response);
    expect((await request("/api/devices", cookie)).status).toBe(200);
    expect((await request("/api/devices", cookies(delayedResult) + "; " + cookie)).status).toBe(200);
    expect((await request("/api/devices", cookie + "; " + cookies(delayedResult))).status).toBe(200);
    expect((await request("/api/devices", other + "; " + cookie)).status).toBe(200);
    expect((await request("/api/devices", cookie + "; " + other)).status).toBe(200);
    const upgrade = (cookie: string, from = origin) => fetchHost("http://127.0.0.1:" + app.port + "/ws", {
      headers: { host: "terminal.example", "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.3", origin: from, cookie,
        upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
    });
    expect((await upgrade("")).status).toBe(401);
    expect((await upgrade(cookie, "https://other.example")).status).toBe(403);
    const headers = { host: "terminal.example", "x-forwarded-proto": "wss", "x-forwarded-for": "192.0.2.3", origin, cookie };
    const ws = new WebSocket("ws://127.0.0.1:" + app.port + "/ws", { headers });
    const closed = Promise.withResolvers<void>();
    ws.onclose = () => closed.resolve();
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = reject;
    });
    params = new URL(parallel.headers.get("location")!).searchParams;
    const second = await request(start + "/callback?code=example&state=" + params.get("state"), browser + "; " + cookies(parallel));
    expect(second.status).toBe(303);
    expect((await request("/api/devices", cookie)).status).toBe(200);
    expect((await request("/api/devices", cookies(second))).status).toBe(200);
    hold = true;
    const pending = await request(start, cookie);
    const state = new URL(pending.headers.get("location")!).searchParams.get("state");
    const binding = cookies(pending);
    const afterLogout = request(start + "/callback?code=example&state=" + state, cookie + "; " + binding);
    params = new URL(pending.headers.get("location")!).searchParams;
    await paused.promise;
    const sessionOnly = response.headers.getSetCookie().find(value => value.startsWith("__Host-ovis-session-"))!.split(";")[0]!;
    expect((await request("/api/auth", sessionOnly, "DELETE")).status).toBe(204);
    resume.resolve();
    expect((await afterLogout).status).toBe(403);
    await closed.promise;
    expect((await request("/api/devices", cookies(second))).status).toBe(401);
    expect((await upgrade(cookie)).status).toBe(401);
    expect((await request("/api/devices", cookie)).status).toBe(401);
  } finally {
    provider.mockRestore();
  }
});

it("keeps the existing pairing flow on a separate address", async () => {
  const local = "http://127.0.0.1:" + app.port;
  const host = "pc_lab.example";
  const headers = { host, origin: "http://" + host, "x-herdr-machine": "1", "content-type": "application/json" };
  const started = await fetchHost(local + "/api/devices/pair/start", {
    method: "POST", headers: { ...headers, authorization: "Bearer fixture" },
  });
  expect(started.status).toBe(200);
  const { code } = await started.json() as { code: string };
  const paired = await fetchHost(local + "/api/devices/pair", {
    method: "POST", headers, body: JSON.stringify({ code, label: "Phone" }),
  });
  expect(paired.status).toBe(204);
  const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
  expect((await fetchHost(local + "/api/devices", { headers: { host, cookie } })).status).toBe(200);
  expect((await request("/api/devices", cookie)).status).toBe(401);
});

it("limits outstanding attempts per proxy client", async () => {
  const provider = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
    jwks_uri: issuer + "/keys", code_challenge_methods_supported: ["S256"],
  }));
  try {
    for (let i = 0; i < 16; i++) expect((await request(start)).status).toBe(303);
    expect((await request(start)).status).toBe(429);
    const fresh = cookies(await request("/", ""));
    expect((await request(start, fresh)).status).toBe(429);
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
    try {
      const expired = await request(start);
      expect(expired.status).toBe(403);
      expect(expired.headers.has("set-cookie")).toBe(false);
      expect(await expired.text()).toContain('href="/"');
      browser = cookies(await request("/", ""));
      expect((await request(start)).status).toBe(303);
    } finally {
      clock.mockRestore();
    }
    const other = await fetchHost("http://127.0.0.1:" + app.port + "/", {
      headers: { host: "terminal.example", "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.1" },
    });
    expect((await fetchHost("http://127.0.0.1:" + app.port + start, {
      redirect: "manual", headers: { host: "terminal.example", "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.1", cookie: cookies(other) },
    })).status).toBe(303);
  } finally {
    provider.mockRestore();
  }
});

it("counts logged-out pages against the client that started them until they expire", async () => {
  const provider = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
    jwks_uri: issuer + "/keys", code_challenge_methods_supported: ["S256"],
  }));
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    for (let i = 0; i < 32; i++) {
      const page = cookies(await request("/", ""));
      expect((await request(start, page)).status).toBe(303);
      expect((await request("/api/auth", page, "DELETE", "192.0.2.4")).status).toBe(204);
      expect((await request(start, page)).status).toBe(403);
    }
    const fresh = cookies(await request("/", ""));
    expect((await request(start, fresh)).status).toBe(429);
    expect((await request(start, fresh, "GET", "192.0.2.4")).status).toBe(303);
    clock.mockReturnValue(now + 301_000);
    expect((await request(start, cookies(await request("/", "")))).status).toBe(303);
  } finally {
    clock.mockRestore();
    provider.mockRestore();
  }
});

it("cancels a start still waiting for discovery when its browser signs out", async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<Response>();
  const provider = spyOn(globalThis, "fetch").mockImplementation(() => {
    started.resolve();
    return finish.promise;
  });
  try {
    const pending = request(start);
    await started.promise;
    expect((await request("/api/auth", browser, "DELETE")).status).toBe(204);
    finish.resolve(Response.json({
      issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
      jwks_uri: issuer + "/keys", code_challenge_methods_supported: ["S256"],
    }));
    const response = await pending;
    expect(response.status).toBe(403);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect((await request(start, browser)).status).toBe(403);
    browser = cookies(await request("/", ""));
    expect((await request(start)).status).toBe(303);
  } finally {
    provider.mockRestore();
  }
});

it("requires the proxy to supply exactly one client address", async () => {
  for (const forwarded of ["", "not-an-address", "192.0.2.1, 192.0.2.2", "fe80::1%en0"]) {
    const response = await fetchHost("http://127.0.0.1:" + app.port + "/", {
      headers: { host: "terminal.example", "x-forwarded-proto": "https", "x-forwarded-for": forwarded },
    });
    expect(response.status).toBe(403);
  }
});

it("refuses a delayed start after the binding expires even if logout has no cookies", async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<Response>();
  const provider = spyOn(globalThis, "fetch").mockImplementation(() => {
    started.resolve();
    return finish.promise;
  });
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now + 299_000);
  try {
    const pending = request(start);
    await started.promise;
    clock.mockReturnValue(now + 301_000);
    expect((await request("/api/auth", "", "DELETE")).status).toBe(204);
    finish.resolve(Response.json({
      issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
      jwks_uri: issuer + "/keys", code_challenge_methods_supported: ["S256"],
    }));
    const response = await pending;
    expect(response.status).toBe(403);
    expect(response.headers.has("set-cookie")).toBe(false);
  } finally {
    provider.mockRestore();
    clock.mockRestore();
  }
});

it("rejects a different port on the same IPv6 host in expanded notation", async () => {
  process.env["OVIS_OIDC_ORIGIN"] = "https://[2001:db8::1]";
  const server = createServer({ port: 0, token: "fixture", stateDir: join(stateDir, "ipv6"), machines: false, registerBridge: false, tailscaleOwner: null });
  try {
    const response = await fetchHost("http://127.0.0.1:" + server.port + "/api/devices", {
      headers: { host: "[2001:0db8:0:0:0:0:0:1]:8443", authorization: "Bearer fixture", "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.3" },
    });
    expect(response.status).toBe(403);
  } finally {
    server.stop(true);
  }
});
