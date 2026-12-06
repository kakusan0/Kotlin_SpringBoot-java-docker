import { Hono } from "hono";
import { AppContext } from "./types";
import { encryptField, verifyPassword } from "./crypto";
import { ensureDbInitialized, jstCurrentYearMonth, jstNowIso } from "./db";
import {
  checkLoginRateLimit,
  createAuthenticatedSession,
  destroySession,
  hasRole,
  loadUserWithRoles,
  securityMiddleware,
  uaRuleMatches,
} from "./security";
import {
  cleanNonNull,
  createTimesheetApiRouter,
  isValidIsoDate,
  normalizeTimeOrNull,
} from "./timesheet";
import { createTimesheetReportRouter, loadUserSettings } from "./reports";
import { createWebAuthnRouter } from "./webauthn";
import {
  renderMainPage,
  renderManageHubPage,
  renderManageIpPage,
  renderManageUaPage,
} from "./views";

const app = new Hono<AppContext>();

// Health endpoints (bypass DB init if needed, or lightweight check)
app.get("/actuator/health", (c) =>
  c.json({ groups: ["liveness", "readiness"], status: "UP" })
);
app.get("/actuator/info", (c) =>
  c.json({ app: "kotlin-springboot-timesheet-worker", runtime: "cloudflare-workers" })
);

// Initialize D1 schema idempotently + apply security/session/CSRF/audit middleware
app.use("*", async (c, next) => {
  await ensureDbInitialized(c.env.DB);
  await next();
});
app.use("*", securityMiddleware);

// ============================================================================
// Page & Auth Routes
// ============================================================================
app.get("/", (c) => c.redirect("/tools", 302));
app.get("/home", (c) => c.redirect("/tools", 302));

app.get("/login", (c) => {
  const user = c.get("user");
  const isLogout = c.req.query("logout") !== undefined;
  const isError = c.req.query("error") !== undefined;
  if (user && !isLogout && !isError) {
    return c.redirect("/tools", 302);
  }
  const msgParam = c.req.query("message");
  const usernameParam = c.req.query("username") ?? null;

  return c.html(
    renderMainPage({
      requestPath: "/tools",
      currentScreen: "ツール",
      currentScreenPath: "toolsList",
      user,
      csrfToken: c.get("csrfToken"),
      assetVersion: c.env.APP_ASSET_VERSION ?? "1.0.0",
      showLoginModal: true,
      loginMessage: isLogout ? msgParam || "ログアウトしました" : null,
      loginError: isError
        ? msgParam || "ユーザー名またはパスワードが正しくありません"
        : null,
      loginUsername: usernameParam,
    })
  );
});

app.post("/login", async (c) => {
  const ip = c.get("remoteIp");
  const isAjax =
    c.req.header("X-Requested-With") === "XMLHttpRequest" ||
    c.req.header("sec-fetch-mode") !== "navigate";

  if (!checkLoginRateLimit(ip)) {
    const rateMsg = "ログイン試行回数が上限に達しました。5分後に再度お試しください。";
    if (isAjax) return c.json({ message: rateMsg }, 429);
    return c.redirect(`/login?error=true&message=${encodeURIComponent(rateMsg)}`, 302);
  }

  const form = await c.req.formData().catch(() => null);
  const username = String(form?.get("username") ?? "").trim();
  const password = String(form?.get("password") ?? "");

  const userInfo = username ? await loadUserWithRoles(c.env.DB, username) : null;
  const valid =
    userInfo && userInfo.enabled
      ? await verifyPassword(password, userInfo.password)
      : false;

  if (!valid || !userInfo) {
    const errMsg = "ユーザー名またはパスワードが正しくありません";
    if (isAjax) return c.json({ message: errMsg }, 401);
    return c.redirect(
      `/login?error=true&username=${encodeURIComponent(username)}`,
      302
    );
  }

  await createAuthenticatedSession(c, userInfo.username, userInfo.roles);
  if (isAjax) return c.json({ success: true, redirectUrl: "/tools" });
  return c.redirect("/tools", 302);
});

app.post("/logout", async (c) => {
  await destroySession(c);
  return c.redirect("/tools", 302);
});

app.get("/tools", (c) =>
  c.html(
    renderMainPage({
      requestPath: "/tools",
      currentScreen: "ツール",
      currentScreenPath: "toolsList",
      user: c.get("user"),
      csrfToken: c.get("csrfToken"),
      assetVersion: c.env.APP_ASSET_VERSION ?? "1.0.0",
    })
  )
);

app.get("/tools/password", (c) =>
  c.html(
    renderMainPage({
      requestPath: "/tools/password",
      currentScreen: "パスワード生成",
      currentScreenPath: "passwordGeneration",
      user: c.get("user"),
      csrfToken: c.get("csrfToken"),
      assetVersion: c.env.APP_ASSET_VERSION ?? "1.0.0",
    })
  )
);

app.get("/tools/passkey", (c) => {
  const user = c.get("user");
  if (!user) return c.redirect("/tools", 302);
  return c.html(
    renderMainPage({
      requestPath: "/tools/passkey",
      currentScreen: "パスキー",
      currentScreenPath: "passkeyTools",
      user,
      csrfToken: c.get("csrfToken"),
      assetVersion: c.env.APP_ASSET_VERSION ?? "1.0.0",
    })
  );
});

app.get("/timesheet", (c) => {
  const user = c.get("user");
  if (!user) return c.redirect("/login", 302);
  if (!hasRole(user, "UNISS")) return c.text("Forbidden", 403);

  const monthParam = (c.req.query("month") ?? "").trim();
  const ym = /^\d{4}-\d{2}$/.test(monthParam) ? monthParam : jstCurrentYearMonth();

  return c.html(
    renderMainPage({
      requestPath: "/timesheet",
      currentScreen: "勤務表",
      currentScreenPath: "timesheetMonth",
      user,
      csrfToken: c.get("csrfToken"),
      assetVersion: c.env.APP_ASSET_VERSION ?? "1.0.0",
      yearMonthValue: ym,
    })
  );
});

// ============================================================================
// Admin Pages (/manage/*)
// ============================================================================
app.get("/manage", (c) => {
  const user = c.get("user");
  if (!user) return c.redirect("/login", 302);
  if (!hasRole(user, "ADMIN")) return c.text("Forbidden", 403);
  return c.html(
    renderManageHubPage(c.get("csrfToken"), c.env.APP_ASSET_VERSION ?? "1.0.0")
  );
});

app.get("/manage/ip", async (c) => {
  const user = c.get("user");
  if (!user) return c.redirect("/login", 302);
  if (!hasRole(user, "ADMIN")) return c.text("Forbidden", 403);

  const [wlRes, blRes, logRes] = await Promise.all([
    c.env.DB.prepare(
      "SELECT id, ip_address, created_at, blacklisted, blacklisted_count FROM whitelist_ips WHERE COALESCE(blacklisted, 0) = 0 ORDER BY created_at DESC"
    ).all<{
      id: number;
      ip_address: string;
      created_at: string;
      blacklisted: number;
      blacklisted_count: number;
    }>(),
    c.env.DB.prepare(
      "SELECT id, ip_address, created_at, deleted, times FROM blacklist_ips ORDER BY created_at DESC"
    ).all<{
      id: number;
      ip_address: string;
      created_at: string;
      deleted: number;
      times: number;
    }>(),
    c.env.DB.prepare(
      `SELECT a.remote_ip, a.path, a.user_agent
       FROM access_logs a
       INNER JOIN (
         SELECT remote_ip, MAX(id) AS max_id
         FROM access_logs
         WHERE remote_ip IS NOT NULL
         GROUP BY remote_ip
       ) latest ON a.id = latest.max_id`
    ).all<{ remote_ip: string; path: string | null; user_agent: string | null }>(),
  ]);

  const latestPathsByIp: Record<string, string> = {};
  const latestUserAgentsByIp: Record<string, string> = {};
  for (const row of logRes.results ?? []) {
    if (row.remote_ip) {
      if (row.path) latestPathsByIp[row.remote_ip] = row.path;
      if (row.user_agent) latestUserAgentsByIp[row.remote_ip] = row.user_agent;
    }
  }

  return c.html(
    renderManageIpPage({
      csrfToken: c.get("csrfToken"),
      assetVersion: c.env.APP_ASSET_VERSION ?? "1.0.0",
      whitelist: (wlRes.results ?? []).map((r) => ({
        id: r.id,
        ipAddress: r.ip_address,
        createdAt: r.created_at,
        blacklisted: Boolean(r.blacklisted),
        blacklistedCount: r.blacklisted_count ?? 0,
      })),
      blacklist: (blRes.results ?? []).map((r) => ({
        id: r.id,
        ipAddress: r.ip_address,
        createdAt: r.created_at,
        deleted: Boolean(r.deleted),
        times: r.times ?? 1,
      })),
      latestPathsByIp,
      latestUserAgentsByIp,
    })
  );
});

app.get("/manage/ua", async (c) => {
  const user = c.get("user");
  if (!user) return c.redirect("/login", 302);
  if (!hasRole(user, "ADMIN")) return c.text("Forbidden", 403);

  const rules = await c.env.DB.prepare(
    "SELECT id, pattern, match_type FROM ua_blacklist_rules WHERE deleted = 0 ORDER BY created_at DESC, id DESC"
  ).all<{ id: number; pattern: string; match_type: string }>();

  return c.html(
    renderManageUaPage({
      csrfToken: c.get("csrfToken"),
      assetVersion: c.env.APP_ASSET_VERSION ?? "1.0.0",
      uaRules: (rules.results ?? []).map((r) => ({
        id: r.id,
        pattern: r.pattern,
        matchType: r.match_type,
      })),
    })
  );
});

// ============================================================================
// Sub-routers: WebAuthn, Timesheet API, Timesheet Reports
// ============================================================================
app.route("/api/webauthn", createWebAuthnRouter());
app.route("/timesheet/api", createTimesheetApiRouter());
app.route("/timesheet/report", createTimesheetReportRouter());

// ============================================================================
// Calendar Holiday Endpoints (/api/calendar/*)
// ============================================================================
app.get("/api/calendar/holidays", async (c) => {
  const year = Number.parseInt(c.req.query("year") ?? "", 10);
  if (!Number.isFinite(year)) {
    return c.json({ message: "パラメータの型が正しくありません" }, 400);
  }
  const rows = await c.env.DB.prepare(
    "SELECT holiday_date, name FROM calendar_holidays WHERE year = ? ORDER BY holiday_date ASC"
  )
    .bind(year)
    .all<{ holiday_date: string; name: string }>();
  const map: Record<string, string> = {};
  for (const r of rows.results ?? []) map[r.holiday_date] = r.name;
  return c.json(map);
});

app.get("/api/calendar/holidays/list", async (c) => {
  const year = Number.parseInt(c.req.query("year") ?? "", 10);
  if (!Number.isFinite(year)) {
    return c.json({ message: "パラメータの型が正しくありません" }, 400);
  }
  const rows = await c.env.DB.prepare(
    "SELECT id, holiday_date, name, year, created_at, updated_at FROM calendar_holidays WHERE year = ? ORDER BY holiday_date ASC"
  )
    .bind(year)
    .all<{
      id: number;
      holiday_date: string;
      name: string;
      year: number;
      created_at: string;
      updated_at: string;
    }>();
  return c.json(
    (rows.results ?? []).map((r) => ({
      id: r.id,
      holidayDate: r.holiday_date,
      name: r.name,
      year: r.year,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  );
});

app.get("/api/calendar/holidays/range", async (c) => {
  const from = (c.req.query("from") ?? "").trim();
  const to = (c.req.query("to") ?? "").trim();
  if (!isValidIsoDate(from) || !isValidIsoDate(to) || from > to) {
    return c.json({ message: "日付の形式が正しくありません" }, 400);
  }
  const rows = await c.env.DB.prepare(
    "SELECT holiday_date, name FROM calendar_holidays WHERE holiday_date >= ? AND holiday_date <= ? ORDER BY holiday_date ASC"
  )
    .bind(from, to)
    .all<{ holiday_date: string; name: string }>();
  const map: Record<string, string> = {};
  for (const r of rows.results ?? []) map[r.holiday_date] = r.name;
  return c.json(map);
});

app.post("/api/calendar/holidays", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);

  const body = await c.req
    .json<{ date?: string; name?: string }>()
    .catch(() => ({ date: "", name: "" }));
  const date = (body.date ?? "").trim();
  const name = (body.name ?? "").trim();
  if (!isValidIsoDate(date) || !name || name.length > 128) {
    return c.json({ message: "入力値に問題があります" }, 400);
  }
  const year = Number.parseInt(date.slice(0, 4), 10);
  const nowIso = jstNowIso();
  try {
    await c.env.DB.prepare(
      "INSERT INTO calendar_holidays (holiday_date, name, year, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(date, name, year, nowIso, nowIso)
      .run();
  } catch {
    return c.json({ message: "指定された日付の休日は既に登録されています" }, 400);
  }
  const row = await c.env.DB.prepare(
    "SELECT id, holiday_date, name, year, created_at, updated_at FROM calendar_holidays WHERE holiday_date = ?"
  )
    .bind(date)
    .first<{
      id: number;
      holiday_date: string;
      name: string;
      year: number;
      created_at: string;
      updated_at: string;
    }>();
  return c.json({
    success: true,
    holiday: row
      ? {
          id: row.id,
          holidayDate: row.holiday_date,
          name: row.name,
          year: row.year,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }
      : null,
  });
});

app.delete("/api/calendar/holidays/:id", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  const id = Number.parseInt(c.req.param("id"), 10);
  if (!Number.isFinite(id)) return c.json({ message: "Invalid ID" }, 400);

  const res = await c.env.DB.prepare("DELETE FROM calendar_holidays WHERE id = ?")
    .bind(id)
    .run();
  if ((res.meta.changes ?? 0) === 0) return c.body(null, 404);
  return c.json({ success: true, deleted: 1 });
});

// ============================================================================
// User Settings Endpoints (/api/user-settings)
// ============================================================================
app.get("/api/user-settings", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);

  const settings = await loadUserSettings(
    c.env.DB,
    user.username,
    c.env.APP_ENCRYPTION_KEY
  );
  if (!settings) return c.body(null, 200);
  return c.json(cleanNonNull(settings as unknown as Record<string, unknown>));
});

app.post("/api/user-settings", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body) return c.json({ message: "入力値に問題があります" }, 400);

  const companyAffiliation = String(body.companyAffiliation ?? "").trim() || null;
  const branchOffice = String(body.branchOffice ?? "").trim() || null;
  const sectionRaw = String(body.section ?? "").trim();
  const section = sectionRaw ? Number.parseInt(sectionRaw, 10) : null;
  const workGroupRaw = String(body.workGroup ?? "").trim();
  const workGroup = workGroupRaw ? Number.parseInt(workGroupRaw, 10) : null;
  const employeeNumber = String(body.employeeNumber ?? "").trim() || null;
  const displayName = String(body.displayName ?? "").trim() || user.username;

  if (section != null && (!Number.isFinite(section) || section < 1 || section > 5)) {
    return c.json({ message: "入力値に問題があります" }, 400);
  }
  if (workGroup != null && (!Number.isFinite(workGroup) || workGroup < 1 || workGroup > 5)) {
    return c.json({ message: "入力値に問題があります" }, 400);
  }
  if (employeeNumber && !/^[0-9]{1,20}$/.test(employeeNumber)) {
    return c.json({ message: "入力値に問題があります" }, 400);
  }

  let siteRegularHours: string | null = null;
  try {
    siteRegularHours = normalizeTimeOrNull(body.siteRegularHours);
  } catch {
    return c.json({ message: "入力値に問題があります" }, 400);
  }

  const [encEmpNo, encDisplay] = await Promise.all([
    encryptField(employeeNumber, c.env.APP_ENCRYPTION_KEY),
    encryptField(displayName, c.env.APP_ENCRYPTION_KEY),
  ]);
  const nowIso = jstNowIso();

  await c.env.DB.prepare(
    `INSERT INTO user_settings
      (user_name, company_affiliation, section, branch_office, work_group, employee_number, site_regular_hours, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_name) DO UPDATE SET
      company_affiliation = excluded.company_affiliation,
      section = excluded.section,
      branch_office = excluded.branch_office,
      work_group = excluded.work_group,
      employee_number = excluded.employee_number,
      site_regular_hours = excluded.site_regular_hours,
      display_name = excluded.display_name,
      updated_at = excluded.updated_at`
  )
    .bind(
      user.username,
      companyAffiliation,
      section,
      branchOffice,
      workGroup,
      encEmpNo,
      siteRegularHours,
      encDisplay,
      nowIso,
      nowIso
    )
    .run();

  const updated = await loadUserSettings(
    c.env.DB,
    user.username,
    c.env.APP_ENCRYPTION_KEY
  );
  return c.json(cleanNonNull((updated ?? {}) as unknown as Record<string, unknown>));
});

// ============================================================================
// Admin IP & UA Blacklist APIs (/api/ip/*, /api/ua-blacklist/*)
// ============================================================================
app.get("/api/ip/whitelist", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  if (!hasRole(user, "ADMIN")) return c.json({ message: "Forbidden" }, 403);

  const res = await c.env.DB.prepare(
    "SELECT id, ip_address, created_at, blacklisted, blacklisted_count FROM whitelist_ips WHERE COALESCE(blacklisted, 0) = 0 ORDER BY created_at DESC"
  ).all<{
    id: number;
    ip_address: string;
    created_at: string;
    blacklisted: number;
    blacklisted_count: number;
  }>();
  return c.json(
    (res.results ?? []).map((r) => ({
      id: r.id,
      ipAddress: r.ip_address,
      createdAt: r.created_at,
      blacklisted: Boolean(r.blacklisted),
      blacklistedCount: r.blacklisted_count ?? 0,
    }))
  );
});

app.get("/api/ip/blacklist", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  if (!hasRole(user, "ADMIN")) return c.json({ message: "Forbidden" }, 403);

  const res = await c.env.DB.prepare(
    "SELECT id, ip_address, created_at, deleted, times FROM blacklist_ips ORDER BY created_at DESC"
  ).all<{
    id: number;
    ip_address: string;
    created_at: string;
    deleted: number;
    times: number;
  }>();
  return c.json(
    (res.results ?? []).map((r) => ({
      id: r.id,
      ipAddress: r.ip_address,
      createdAt: r.created_at,
      deleted: Boolean(r.deleted),
      times: r.times ?? 1,
    }))
  );
});

app.post("/api/ip/blacklist", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  if (!hasRole(user, "ADMIN")) return c.json({ message: "Forbidden" }, 403);

  const body = await c.req.json<{ ipAddress?: string }>().catch(() => ({ ipAddress: "" }));
  const ip = (body.ipAddress ?? "").trim();
  if (!ip) return c.json({ message: "入力値に問題があります" }, 400);

  const nowIso = jstNowIso();
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO blacklist_ips (ip_address, created_at, deleted, times)
       VALUES (?, ?, 0, 1)
       ON CONFLICT(ip_address) DO UPDATE SET times = times + 1, deleted = 0`
    ).bind(ip, nowIso),
    c.env.DB.prepare(
      "UPDATE whitelist_ips SET blacklisted = 1, blacklisted_count = COALESCE(blacklisted_count, 0) + 1 WHERE ip_address = ?"
    ).bind(ip),
    c.env.DB.prepare(
      `INSERT INTO blacklist_events (created_at, request_id, ip_address, method, path, status, reason, source)
       VALUES (?, ?, ?, 'POST', '/api/ip/blacklist', 201, 'MANUAL', 'API')`
    ).bind(nowIso, c.get("requestId"), ip),
  ]);
  return c.body(null, 201);
});

app.delete("/api/ip/blacklist/:id", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  if (!hasRole(user, "ADMIN")) return c.json({ message: "Forbidden" }, 403);

  const id = Number.parseInt(c.req.param("id"), 10);
  if (!Number.isFinite(id)) return c.json({ message: "Invalid ID" }, 400);
  await c.env.DB.prepare("UPDATE blacklist_ips SET deleted = 1 WHERE id = ?").bind(id).run();
  return c.body(null, 204);
});

app.post("/api/ip/auto-blacklist-ua-missing", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  if (!hasRole(user, "ADMIN")) return c.json({ message: "Forbidden" }, 403);

  const rows = await c.env.DB.prepare(
    "SELECT DISTINCT remote_ip FROM access_logs WHERE remote_ip IS NOT NULL AND (user_agent IS NULL OR trim(user_agent) = '')"
  ).all<{ remote_ip: string }>();

  const ips = (rows.results ?? []).map((r) => r.remote_ip).filter(Boolean);
  const nowIso = jstNowIso();
  if (ips.length > 0) {
    const stmts: D1PreparedStatement[] = [];
    for (const ip of ips) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO blacklist_ips (ip_address, created_at, deleted, times)
           VALUES (?, ?, 0, 1)
           ON CONFLICT(ip_address) DO UPDATE SET times = times + 1, deleted = 0`
        ).bind(ip, nowIso),
        c.env.DB.prepare(
          "UPDATE whitelist_ips SET blacklisted = 1, blacklisted_count = COALESCE(blacklisted_count, 0) + 1 WHERE ip_address = ?"
        ).bind(ip),
        c.env.DB.prepare(
          `INSERT INTO blacklist_events (created_at, ip_address, reason, source)
           VALUES (?, ?, 'UA_MISSING', 'AUTO')`
        ).bind(nowIso, ip)
      );
    }
    await c.env.DB.batch(stmts);
  }
  return c.json({ totalCandidates: ips.length, processed: ips.length });
});

app.get("/api/ua-blacklist", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  if (!hasRole(user, "ADMIN")) return c.json({ message: "Forbidden" }, 403);

  const res = await c.env.DB.prepare(
    "SELECT id, pattern, match_type, deleted FROM ua_blacklist_rules WHERE deleted = 0 ORDER BY created_at DESC, id DESC"
  ).all<{ id: number; pattern: string; match_type: string; deleted: number }>();

  return c.json(
    (res.results ?? []).map((r) => ({
      id: r.id,
      pattern: r.pattern,
      matchType: r.match_type,
      deleted: Boolean(r.deleted),
    }))
  );
});

app.post("/api/ua-blacklist", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  if (!hasRole(user, "ADMIN")) return c.json({ message: "Forbidden" }, 403);

  const body = await c.req
    .json<{ pattern?: string; matchType?: string }>()
    .catch(() => ({ pattern: "", matchType: "EXACT" }));
  const pattern = (body.pattern ?? "").trim();
  const matchType = (body.matchType ?? "EXACT").trim().toUpperCase();

  if (!pattern) return c.json({ message: "入力値に問題があります" }, 400);
  if (!["EXACT", "PREFIX", "REGEX"].includes(matchType)) {
    return c.json({ message: "matchType must be EXACT|PREFIX|REGEX" }, 400);
  }

  const nowIso = jstNowIso();
  const insertRes = await c.env.DB.prepare(
    "INSERT INTO ua_blacklist_rules (pattern, match_type, deleted, created_at, updated_at) VALUES (?, ?, 0, ?, ?)"
  )
    .bind(pattern, matchType, nowIso, nowIso)
    .run();
  const ruleId = insertRes.meta.last_row_id ?? 0;

  // Retroactively block matching IPs from access_logs
  const logs = await c.env.DB.prepare(
    "SELECT DISTINCT remote_ip, user_agent FROM access_logs WHERE remote_ip IS NOT NULL AND user_agent IS NOT NULL"
  ).all<{ remote_ip: string; user_agent: string }>();

  const matchedIps = new Set<string>();
  for (const row of logs.results ?? []) {
    if (uaRuleMatches(row.user_agent, pattern, matchType)) {
      matchedIps.add(row.remote_ip);
    }
  }

  if (matchedIps.size > 0) {
    const stmts: D1PreparedStatement[] = [];
    for (const ip of matchedIps) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO blacklist_ips (ip_address, created_at, deleted, times)
           VALUES (?, ?, 0, 1)
           ON CONFLICT(ip_address) DO UPDATE SET times = times + 1, deleted = 0`
        ).bind(ip, nowIso),
        c.env.DB.prepare(
          "UPDATE whitelist_ips SET blacklisted = 1, blacklisted_count = COALESCE(blacklisted_count, 0) + 1 WHERE ip_address = ?"
        ).bind(ip),
        c.env.DB.prepare(
          `INSERT INTO blacklist_events (created_at, ip_address, reason, source)
           VALUES (?, ?, ?, 'AUTO')`
        ).bind(nowIso, ip, `UA_RULE_${matchType}`)
      );
    }
    await c.env.DB.batch(stmts);
  }

  return c.json({ ruleId, blockedIpsCount: matchedIps.size }, 201);
});

app.delete("/api/ua-blacklist/:id", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  if (!hasRole(user, "ADMIN")) return c.json({ message: "Forbidden" }, 403);

  const id = Number.parseInt(c.req.param("id"), 10);
  if (!Number.isFinite(id)) return c.json({ message: "Invalid ID" }, 400);
  await c.env.DB.prepare(
    "UPDATE ua_blacklist_rules SET deleted = 1, updated_at = ? WHERE id = ?"
  )
    .bind(jstNowIso(), id)
    .run();
  return c.body(null, 204);
});

// ============================================================================
// GeoIP Status & Aipo Stubs (/api/geoip/status, /api/aipo/*)
// ============================================================================
app.get("/api/geoip/status", (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  const testIp = c.req.query("ip") || c.get("remoteIp");
  const cfCountry =
    (c.req.raw as Request & { cf?: { country?: string } }).cf?.country ?? null;
  return c.json({
    enabled: true,
    testIp,
    countryCode: cfCountry,
  });
});

app.get("/api/aipo/status", (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  return c.json({ loggedIn: false });
});

app.post("/api/aipo/login", (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  return c.json(
    {
      success: false,
      message:
        "Cloudflare Workers 無料枠環境ではヘッドレスブラウザ（Selenium）による Aipo 自動操作は利用できません。UNISS Excel ダウンロードをご利用ください。",
    },
    400
  );
});

app.post("/api/aipo/submit", (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  return c.json(
    {
      success: false,
      message: "Cloudflare Workers 無料枠環境では Aipo 自動送信は利用できません。",
    },
    400
  );
});

app.post("/api/aipo/logout", (c) => {
  const user = c.get("user");
  if (!user) return c.json({ message: "Unauthorized" }, 401);
  return c.json({ success: true, message: "ログアウトしました" });
});

export default app;
