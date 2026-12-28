import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import * as oidc from "openid-client";
import { parseCookies } from "./auth.ts";

export const oidcStart = "/api/auth/oidc";
export const oidcCallback = oidcStart + "/callback";
const browserName = "__Host-ovis-browser-";
const sessionName = "__Host-ovis-session-";
const lifetime = 3600;
const attemptLifetime = 300;
const perClient = 16;
// Retained pages outlive completed attempts, including successful sign-ins.
const pagesPerClient = 32;
const pendingLimit = 1024;
const sessionLimit = 1024;

type Grant = { key: string; expires: number; listeners: Set<() => void> };
type Attempt = { client: string; binding: string; nonce: string; verifier: string; expires: number; claimed: boolean };
type Browser = { pageClient: string; pageExpires: number; revoked?: boolean; expires: number; attempts: Map<string, Attempt>; grant?: Grant };

export function oidcClientAddress(request: Request) {
  const value = request.headers.get("x-forwarded-for");
  if (!value || value.includes("%") || !isIP(value)) return;
  return isIP(value) === 6 ? new URL("https://[" + value + "]").hostname : value;
}

function cookie(name: string, value: string, seconds: number) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;
}

function answer(status: number, location?: string, cookies: string[] = []) {
  const headers = new Headers({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
  if (location) headers.set("location", location);
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(null, { status, headers });
}

function https(value: string, endpoint = false) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || (!endpoint && url.search) || url.hash) throw new Error("Expected an HTTPS URL");
  return url;
}

export function hostOidc(token: string) {
  const { OVIS_OIDC_ORIGIN: origin, OVIS_OIDC_ISSUER: issuer, OVIS_OIDC_CLIENT_ID: id, OVIS_OIDC_SUBJECT: subject } = process.env;
  if ([origin, issuer, id, subject].every(value => value === undefined)) return;
  if (!origin || !issuer || !id || !subject || !token || https(origin).origin !== origin || https(origin).hostname.endsWith(".") || https(origin).port === "80") {
    throw new Error("Set OVIS_TOKEN, OVIS_OIDC_ORIGIN, OVIS_OIDC_ISSUER, OVIS_OIDC_CLIENT_ID and OVIS_OIDC_SUBJECT");
  }
  const provider = https(issuer);
  const redirect = origin + oidcCallback;
  const browsers = new Map<string, Browser>();
  const pageKey = randomBytes(32);
  let configuration: Promise<oidc.Configuration> | undefined;

  async function discover() {
    const config = await oidc.discovery(provider, id!, { id_token_signed_response_alg: "RS256" }, oidc.None(), {
      timeout: 5, execute: [oidc.enableNonRepudiationChecks],
    });
    const metadata = config.serverMetadata();
    if (metadata.issuer !== issuer || !metadata.code_challenge_methods_supported?.includes("S256")) throw new Error("Invalid discovery");
    for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri]) https(endpoint!, true);
    return config;
  }

  function revoke(browser: Browser) {
    const grant = browser.grant;
    if (!grant) return;
    delete browser.grant;
    for (const close of grant.listeners) close();
  }

  // A page visit costs no registry space. Authenticate the short-lived identifier before reserving a start.
  function pageTag(value: string) {
    return createHmac("sha256", pageKey).update(value).digest("base64url");
  }

  function pageExpiry(key: string) {
    const parts = key.split(".");
    const [id, expires, tag] = parts;
    if (parts.length !== 3 || !id || !expires || !tag || !/^\d+$/.test(expires)) return 0;
    const expected = Buffer.from(pageTag(id + "." + expires));
    const actual = Buffer.from(tag);
    return actual.length === expected.length && timingSafeEqual(actual, expected) ? Number(expires) : 0;
  }

  function bindings(cookies: Map<string, string>) {
    const matched: [string, Browser][] = [];
    for (const [name, value] of cookies) {
      if (!name.startsWith(browserName) || value !== "1") continue;
      const key = name.slice(browserName.length);
      const browser = browsers.get(key);
      if (browser && !browser.revoked && browser.expires > Date.now()) matched.push([key, browser]);
    }
    return matched;
  }

  function invalidate(cookies: Map<string, string>) {
    const clear: string[] = [];
    for (const [name, value] of cookies) {
      const prefix = name.startsWith(browserName) ? browserName : name.startsWith(sessionName) ? sessionName : null;
      if (!prefix) continue;
      const key = name.slice(prefix.length);
      const browser = browsers.get(key);
      if (browser && (prefix === browserName ? value === "1" : browser.grant?.key === value)) {
        // A signed page cookie must not recreate a logged-out record before its original expiry.
        if (browser.pageExpires > Date.now()) {
          browser.revoked = true;
          browser.expires = browser.pageExpires;
        } else browsers.delete(key);
        browser.attempts.clear();
        revoke(browser);
      }
      clear.push(cookie(name, "", 0));
    }
    return clear;
  }

  function session(request: Request) {
    const cookies = parseCookies(request.headers.get("cookie"));
    const matched = bindings(cookies).find(([key, browser]) =>
      browser.grant && browser.grant.expires > Date.now() && browser.grant.key === cookies.get(sessionName + key));
    if (!matched) return;
    const browser = matched[1];
    const grant = browser.grant;
    if (!grant || grant.expires <= Date.now()) return;
    return (close: () => void) => {
      if (browser.grant !== grant || grant.expires <= Date.now()) close();
      else grant.listeners.add(close);
      return () => { grant.listeners.delete(close); };
    };
  }

  function issue(browser: Browser) {
    // Successful parallel callbacks share the same grant and never extend its lifetime.
    if (browser.grant && browser.grant.expires > Date.now()) return browser.grant;
    revoke(browser);
    const grant = { key: oidc.randomState(), expires: Date.now() + lifetime * 1000, listeners: new Set<() => void>() };
    browser.grant = grant;
    setTimeout(() => { if (browser.grant === grant) revoke(browser); }, lifetime * 1000).unref();
    return grant;
  }

  function prune() {
    const now = Date.now();
    for (const [key, browser] of browsers) {
      for (const [state, attempt] of browser.attempts) {
        if (attempt.expires <= now) browser.attempts.delete(state);
      }
      if (browser.grant && browser.grant.expires <= now) revoke(browser);
      if (!browser.attempts.size && !browser.grant && browser.pageExpires <= now) browsers.delete(key);
    }
  }

  function pendingFor(client?: string) {
    let count = 0;
    for (const browser of browsers.values()) {
      for (const attempt of browser.attempts.values()) if (!client || attempt.client === client) count++;
    }
    return count;
  }

  async function login(request: Request, url: URL, client: string) {
    if (request.method !== "GET") return answer(405);
    const cookies = parseCookies(request.headers.get("cookie"));
    prune();
    const state = url.searchParams.get("state");
    const available = bindings(cookies);
    if (url.pathname === oidcStart) {
      if (url.search || ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") ?? "")) return answer(403);
      if (pendingFor(client) >= perClient || pendingFor() >= pendingLimit) return answer(429);
      if (!available.length) {
        for (const [name, value] of cookies) {
          if (!name.startsWith(browserName) || value !== "1") continue;
          const key = name.slice(browserName.length);
          const expires = pageExpiry(key);
          if (expires > Date.now() && !browsers.has(key)) {
            // Logout releases attempts but retains the page to prevent replay. Charge it to its original client.
            const now = Date.now();
            const pages = [...browsers.values()].filter(browser => browser.pageExpires > now);
            if (pages.length >= pendingLimit || pages.filter(browser => browser.pageClient === client).length >= pagesPerClient) return answer(429);
            const record = { pageClient: client, pageExpires: expires, expires, attempts: new Map<string, Attempt>() };
            browsers.set(key, record);
            available.push([key, record]);
            break;
          }
        }
      }
    }
    const selected = url.pathname === oidcStart ? available.at(-1) : available.find(([, record]) => state && record.attempts.has(state));
    if (!selected) {
      if (url.pathname !== oidcStart) return answer(400);
      if (![...cookies.keys()].some(name => name.startsWith(browserName))) return answer(303, "/");
      return new Response('<!doctype html><title>Ovis</title><a href="/">Open a new sign-in page</a>', {
        status: 403, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
          "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; frame-ancestors 'none'" },
      });
    }
    const [browser, record] = selected;
    const attempts = record.attempts;
    let claimed = false;
    let starting: string | undefined;
    try {
      if (url.pathname === oidcStart) {
        if (attempts.size >= perClient) return answer(429);
        const state = oidc.randomState();
        const nonce = oidc.randomNonce();
        const verifier = oidc.randomPKCECodeVerifier();
        const binding = oidc.randomState();
        // Reserve before discovery so logout can cancel even a start that has sent no response yet.
        const attempt = { client, binding, verifier, nonce, expires: Date.now() + attemptLifetime * 1000, claimed: false };
        attempts.set(state, attempt);
        starting = state;
        configuration ??= discover().catch(error => { configuration = undefined; throw error; });
        const config = await configuration;
        const location = oidc.buildAuthorizationUrl(config, {
          redirect_uri: redirect, scope: "openid", state, nonce, code_challenge_method: "S256",
          code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        });
        if (browsers.get(browser) !== record || record.expires <= Date.now() ||
            attempts.get(state) !== attempt || attempt.expires <= Date.now()) return answer(403);
        record.expires = Math.max(record.expires, attempt.expires);
        const seconds = Math.ceil((record.expires - Date.now()) / 1000);
        return answer(303, location.href, [cookie("__Host-ovis-" + state, binding, attemptLifetime), cookie(browserName + browser, "1", seconds + attemptLifetime)]);
      }
      if (!state || !configuration || new Set(url.searchParams.keys()).size !== url.searchParams.size) return answer(400);
      const name = "__Host-ovis-" + state;
      const attempt = attempts.get(state);
      if (!attempt || attempt.claimed || attempt.expires <= Date.now() || cookies.get(name) !== attempt.binding) return answer(400);
      attempt.claimed = true;
      claimed = true;
      const clear = cookie(name, "", 0);
      if (url.searchParams.has("error") || !url.searchParams.get("code")) return answer(403, undefined, [clear]);
      const tokens = await oidc.authorizationCodeGrant(await configuration, new URL(redirect + url.search), {
        expectedState: state, expectedNonce: attempt.nonce, pkceCodeVerifier: attempt.verifier, idTokenExpected: true,
      });
      const claims = tokens.claims()!;
      if (attempts.get(state) !== attempt || attempt.expires <= Date.now() || claims.sub !== subject || claims.iss !== issuer || claims.iat > Date.now() / 1000 + 30 ||
          (Array.isArray(claims.aud) && claims.aud.length !== 1) ||
          (claims.azp !== undefined && claims.azp !== id)) return answer(403, undefined, [clear]);
      if (!record.grant && [...browsers.values()].filter(browser => browser.grant).length >= sessionLimit) {
        return answer(429, undefined, [clear]);
      }
      const grant = issue(record);
      const seconds = Math.ceil((grant.expires - Date.now()) / 1000);
      record.expires = Math.max(record.expires, grant.expires);
      const bindingSeconds = Math.ceil((record.expires - Date.now()) / 1000);
      return answer(303, "/", [clear, cookie(sessionName + browser, grant.key, seconds), cookie(browserName + browser, "1", bindingSeconds + attemptLifetime)]);
    } catch {
      if (starting) attempts.delete(starting);
      return answer(403);
    } finally {
      if (state && claimed) attempts.delete(state);
    }
  }

  return {
    origin, session, login,
    entry(request: Request) {
      const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'" });
      prune();
      const cookies = parseCookies(request.headers.get("cookie"));
      if (!bindings(cookies).length) {
        const page = oidc.randomState() + "." + (Date.now() + attemptLifetime * 1000);
        const browser = page + "." + pageTag(page);
        for (const clear of invalidate(cookies)) headers.append("set-cookie", clear);
        // Keep the identifier available for logout while a start near the deadline awaits discovery.
        headers.append("set-cookie", cookie(browserName + browser, "1", attemptLifetime * 2));
      }
      return new Response(`<!doctype html><meta name="viewport" content="width=device-width"><title>Ovis</title><a href="${oidcStart}">Sign in with OpenID Connect</a>`, { headers });
    },
    authority(host: string) {
      // Include HTTP hostnames with underscores without expanding the local trust rules in access.ts.
      if (!/^(?:\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d{1,5})?$/i.test(host)) return "invalid";
      try {
        const authority = new URL("https://" + host);
        authority.hostname = authority.hostname.replace(/\.$/, "");
        if (authority.hostname !== new URL(origin).hostname) return "other";
        return authority.origin === origin ? "oidc" : "invalid";
      } catch {
        return "invalid";
      }
    },
    logout(request: Request) {
      return answer(204, undefined, invalidate(parseCookies(request.headers.get("cookie"))));
    },
  };
}
