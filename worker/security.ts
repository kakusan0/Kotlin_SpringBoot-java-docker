import { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { AppContext, AuthUser } from "./types";
import { randomTokenHex } from "./crypto";
import { jstNowIso } from "./db";

const SESSION_COOKIE = "SESSION";
const CSRF_COOKIE = "XSRF-TOKEN";
const SESSION_TTL_MS = 30 * 60 * 1000;

interface RateWindow {
  count: number;
  resetAt: number;
}

const globalRateMap = new Map<string, RateWindow>();
const loginRateMap = new Map<string, RateWindow>();

function checkWindow(
  map: Map<string, RateWindow>,
  key: string,
  capacity: number,
  windowMs: number
): boolean {
  const now = Date.now();
  if (map.size > 2000) {
    for (const [k, v] of map) {
      if (v.resetAt <= now) map.delete(k);
    }
  }
  const existing = map.get(key);
  if (!existing || existing.resetAt <= now) {
    map.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (existing.count >= capacity) {
    return false;
  }
  existing.count += 1;
  return true;
}

export function checkLoginRateLimit(ip: string): boolean {
  return checkWindow(loginRateMap, ip, 5, 5 * 60 * 1000);
}

export function getClientIp(req: Request): string {
  const cfIp = req.headers.get("CF-Connecting-IP");
  if (cfIp && cfIp.trim()) return cfIp.trim();
  const xff = req.headers.get("X-Forwarded-For");
  if (xff && xff.trim()) return xff.split(",")[0].trim();
  return "127.0.0.1";
}

export function isSecureRequest(req: Request): boolean {
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export async function createAuthenticatedSession(
  c: Context<AppContext>,
  username: string,
  roles: string[]
): Promise<string> {
  const sessionId = randomTokenHex(24);
  const csrfToken = randomTokenHex(24);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;

  // Enforce single concurrent session per user (maximumSessions(1))
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM sessions WHERE username = ? OR expires_at <= ?").bind(
      username,
      now
    ),
    c.env.DB.prepare(
      "INSERT INTO sessions (session_id, username, roles, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(sessionId, username, JSON.stringify(roles), csrfToken, expiresAt, jstNowIso()),
  ]);

  const secure = isSecureRequest(c.req.raw);
  setCookie(c, SESSION_COOKIE, sessionId, {
    path: "/",
    httpOnly: true,
    secure,
    sameSite: "Lax",
    maxAge: 1800,
  });
  setCookie(c, CSRF_COOKIE, csrfToken, {
    path: "/",
    httpOnly: false,
    secure,
    sameSite: "Lax",
  });

  return sessionId;
}

export async function destroySession(c: Context<AppContext>): Promise<void> {
  const sessionId = getCookie(c, SESSION_COOKIE);
  if (sessionId) {
    await c.env.DB.prepare("DELETE FROM sessions WHERE session_id = ?").bind(sessionId).run();
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  deleteCookie(c, CSRF_COOKIE, { path: "/" });
}

export async function loadUserWithRoles(
  db: D1Database,
  username: string
): Promise<{ username: string; password: string; enabled: boolean; roles: string[] } | null> {
  const userRow = await db
    .prepare("SELECT username, password, enabled FROM users WHERE username = ?")
    .bind(username)
    .first<{ username: string; password: string; enabled: number }>();
  if (!userRow) return null;

  const authRows = await db
    .prepare("SELECT authority FROM authorities WHERE username = ?")
    .bind(username)
    .all<{ authority: string }>();
  const roles = (authRows.results ?? []).map((r) => r.authority);

  return {
    username: userRow.username,
    password: userRow.password,
    enabled: Boolean(userRow.enabled),
    roles,
  };
}

export function hasRole(user: AuthUser | null, role: string): boolean {
  if (!user) return false;
  const full = role.startsWith("ROLE_") ? role : `ROLE_${role}`;
  return user.roles.includes(full) || user.roles.includes(role);
}

function isStaticSkipPath(path: string): boolean {
  return (
    path.startsWith("/css/") ||
    path.startsWith("/js/") ||
    path.startsWith("/webjars/") ||
    path.startsWith("/favicon") ||
    path.startsWith("/actuator/") ||
    path === "/robots.txt"
  );
}

export function uaRuleMatches(ua: string, pattern: string, matchType: string): boolean {
  if (!ua) return false;
  const mt = (matchType || "EXACT").toUpperCase();
  if (mt === "EXACT") return ua.toLowerCase() === pattern.toLowerCase();
  if (mt === "PREFIX") return ua.toLowerCase().startsWith(pattern.toLowerCase());
  if (mt === "REGEX") {
    try {
      return new RegExp(pattern, "i").test(ua);
    } catch {
      return false;
    }
  }
  return false;
}

export const securityMiddleware: MiddlewareHandler<AppContext> = async (c, next) => {
  const startTime = Date.now();
  const requestId = crypto.randomUUID();
  const remoteIp = getClientIp(c.req.raw);
  const url = new URL(c.req.url);
  const path = url.pathname;

  c.set("requestId", requestId);
  c.set("remoteIp", remoteIp);

  // Security headers matching SecurityConfig.java
  c.header("X-Frame-Options", "DENY");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-XSS-Protection", "1; mode=block");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  c.header(
    "Permissions-Policy",
    "geolocation=(), microphone=(), camera=(), usb=(), payment=(), fullscreen=()"
  );
  c.header(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; img-src 'self' data: https:; font-src 'self' data: https://cdn.jsdelivr.net; connect-src 'self' https://date.nager.at; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  if (isSecureRequest(c.req.raw)) {
    c.header("Strict-Transport-Security", "max-age=31536000 ; includeSubDomains");
  }

  // Global Rate Limit (300 req / min / IP)
  if (!checkWindow(globalRateMap, remoteIp, 300, 60 * 1000)) {
    return c.json(
      {
        error: "Too Many Requests",
        message: "リクエスト数が多すぎます。しばらくしてから再度お試しください。",
      },
      429
    );
  }

  // Audit / Blacklist checks for non-static paths
  const ua = c.req.header("user-agent") ?? "";
  const referer = c.req.header("referer") ?? null;

  if (!isStaticSkipPath(path)) {
    // 1. UA Blacklist check
    const uaRules = await c.env.DB.prepare(
      "SELECT pattern, match_type FROM ua_blacklist_rules WHERE deleted = 0"
    ).all<{ pattern: string; match_type: string }>();
    const matchedUaRule = (uaRules.results ?? []).find((r) =>
      uaRuleMatches(ua, r.pattern, r.match_type)
    );
    if (matchedUaRule) {
      const nowIso = jstNowIso();
      c.executionCtx.waitUntil(
        c.env.DB.batch([
          c.env.DB.prepare(
            `INSERT INTO blacklist_ips (ip_address, created_at, deleted, times)
             VALUES (?, ?, 0, 1)
             ON CONFLICT(ip_address) DO UPDATE SET times = times + 1, deleted = 0`
          ).bind(remoteIp, nowIso),
          c.env.DB.prepare(
            `UPDATE whitelist_ips SET blacklisted = 1, blacklisted_count = COALESCE(blacklisted_count, 0) + 1 WHERE ip_address = ?`
          ).bind(remoteIp),
          c.env.DB.prepare(
            `INSERT INTO blacklist_events (created_at, request_id, ip_address, method, path, status, user_agent, referer, reason, source)
             VALUES (?, ?, ?, ?, ?, 404, ?, ?, 'UA', 'FILTER')`
          ).bind(nowIso, requestId, remoteIp, c.req.method, path, ua, referer),
        ])
      );
      return c.body(null, 404);
    }

    // 2. GeoIP check (only when ENFORCE_GEOIP="true")
    const country = (c.req.raw as Request & { cf?: { country?: string } }).cf?.country;
    if (c.env.ENFORCE_GEOIP === "true" && country && country !== "JP" && country !== "XX") {
      const nowIso = jstNowIso();
      c.executionCtx.waitUntil(
        c.env.DB.batch([
          c.env.DB.prepare(
            `INSERT INTO blacklist_ips (ip_address, created_at, deleted, times)
             VALUES (?, ?, 0, 1)
             ON CONFLICT(ip_address) DO UPDATE SET times = times + 1, deleted = 0`
          ).bind(remoteIp, nowIso),
          c.env.DB.prepare(
            `INSERT INTO blacklist_events (created_at, request_id, ip_address, method, path, status, user_agent, referer, reason, source)
             VALUES (?, ?, ?, ?, ?, 404, ?, ?, 'COUNTRY', 'FILTER')`
          ).bind(nowIso, requestId, remoteIp, c.req.method, path, ua, referer),
        ])
      );
      return c.body(null, 404);
    }

    // 3. IP Blacklist check
    const blRow = await c.env.DB.prepare(
      "SELECT id FROM blacklist_ips WHERE ip_address = ? AND deleted = 0 LIMIT 1"
    )
      .bind(remoteIp)
      .first();
    if (blRow) {
      const nowIso = jstNowIso();
      c.executionCtx.waitUntil(
        c.env.DB.batch([
          c.env.DB.prepare("UPDATE blacklist_ips SET times = times + 1 WHERE ip_address = ?").bind(
            remoteIp
          ),
          c.env.DB.prepare(
            "UPDATE whitelist_ips SET blacklisted_count = COALESCE(blacklisted_count, 0) + 1 WHERE ip_address = ?"
          ).bind(remoteIp),
          c.env.DB.prepare(
            `INSERT INTO blacklist_events (created_at, request_id, ip_address, method, path, status, user_agent, referer, reason, source)
             VALUES (?, ?, ?, ?, ?, 404, ?, ?, 'BLACKLIST', 'FILTER')`
          ).bind(nowIso, requestId, remoteIp, c.req.method, path, ua, referer),
        ])
      );
      return c.body(null, 404);
    }

    // 4. Auto-register in whitelist_ips
    c.executionCtx.waitUntil(
      c.env.DB.prepare(
        "INSERT OR IGNORE INTO whitelist_ips (ip_address, created_at, blacklisted, blacklisted_count) VALUES (?, ?, 0, 0)"
      )
        .bind(remoteIp, jstNowIso())
        .run()
    );
  }

  // Session & CSRF resolution
  let authUser: AuthUser | null = null;
  let csrfToken = getCookie(c, CSRF_COOKIE) || "";
  const sessionId = getCookie(c, SESSION_COOKIE);

  if (sessionId) {
    const now = Date.now();
    const sess = await c.env.DB.prepare(
      "SELECT session_id, username, roles, csrf_token, expires_at FROM sessions WHERE session_id = ?"
    )
      .bind(sessionId)
      .first<{
        session_id: string;
        username: string;
        roles: string;
        csrf_token: string;
        expires_at: number;
      }>();

    if (sess && sess.expires_at > now) {
      let parsedRoles: string[] = [];
      try {
        parsedRoles = JSON.parse(sess.roles);
      } catch {
        parsedRoles = [];
      }
      authUser = {
        username: sess.username,
        roles: parsedRoles,
        sessionId: sess.session_id,
      };
      csrfToken = sess.csrf_token;
      // Slide session expiration asynchronously
      c.executionCtx.waitUntil(
        c.env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE session_id = ?")
          .bind(now + SESSION_TTL_MS, sessionId)
          .run()
      );
    } else if (sess) {
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
    }
  }

  if (!csrfToken) {
    csrfToken = randomTokenHex(24);
  }
  setCookie(c, CSRF_COOKIE, csrfToken, {
    path: "/",
    httpOnly: false,
    secure: isSecureRequest(c.req.raw),
    sameSite: "Lax",
  });

  c.set("user", authUser);
  c.set("csrfToken", csrfToken);

  // CSRF Verification on mutating methods (exempting /api/webauthn/**)
  const method = c.req.method.toUpperCase();
  if (
    (method === "POST" || method === "PUT" || method === "DELETE" || method === "PATCH") &&
    !path.startsWith("/api/webauthn/")
  ) {
    const cookieToken = getCookie(c, CSRF_COOKIE) || csrfToken;
    let suppliedToken = c.req.header("X-XSRF-TOKEN") || c.req.query("_csrf") || "";

    if (!suppliedToken) {
      const contentType = c.req.header("content-type") || "";
      if (
        contentType.includes("application/x-www-form-urlencoded") ||
        contentType.includes("multipart/form-data")
      ) {
        try {
          const cloned = c.req.raw.clone();
          const form = await cloned.formData();
          const fToken = form.get("_csrf");
          if (typeof fToken === "string") suppliedToken = fToken;
        } catch {
          // ignore
        }
      }
    }

    // Note: sendBeacon on /timesheet/api/note/saveBeacon may not send header if query not set, check cookie match if supplied
    if (path !== "/timesheet/api/note/saveBeacon") {
      if (!suppliedToken || suppliedToken !== cookieToken) {
        return c.json({ message: "Invalid CSRF token" }, 403);
      }
    }
  }

  await next();

  // Async access log recording
  if (!isStaticSkipPath(path)) {
    const durationMs = Date.now() - startTime;
    const finalUser = c.get("user");
    const status = c.res.status;
    const queryStr = url.search ? url.search.slice(1) : null;
    c.executionCtx.waitUntil(
      c.env.DB.prepare(
        `INSERT INTO access_logs (created_at, request_id, method, path, query, status, duration_ms, remote_ip, user_agent, referer, username, request_bytes, response_bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`
      )
        .bind(
          jstNowIso(),
          requestId,
          c.req.method,
          path,
          queryStr,
          status,
          durationMs,
          remoteIp,
          ua,
          referer,
          finalUser?.username ?? null
        )
        .run()
    );
  }
};
