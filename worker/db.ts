let initializedDb: WeakSet<D1Database> = new WeakSet();

const INIT_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    username TEXT NOT NULL PRIMARY KEY,
    password TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE TABLE IF NOT EXISTS authorities (
    username TEXT NOT NULL,
    authority TEXT NOT NULL,
    FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ix_authorities_username_authority ON authorities (username, authority)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT NOT NULL PRIMARY KEY,
    username TEXT NOT NULL,
    roles TEXT NOT NULL,
    csrf_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_username ON sessions (username)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at)`,
  `CREATE TABLE IF NOT EXISTS webauthn_challenges (
    challenge_key TEXT NOT NULL PRIMARY KEY,
    challenge TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS webauthn_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    credential_id TEXT NOT NULL UNIQUE,
    public_key_cose TEXT NOT NULL,
    sign_count INTEGER NOT NULL DEFAULT 0,
    transports TEXT,
    attestation_type TEXT,
    aaguid TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_webauthn_credentials_username ON webauthn_credentials (username)`,
  `CREATE TABLE IF NOT EXISTS user_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_name TEXT NOT NULL UNIQUE,
    company_affiliation TEXT,
    section INTEGER,
    branch_office TEXT,
    work_group INTEGER,
    employee_number TEXT,
    site_regular_hours TEXT,
    display_name TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_settings_user_name ON user_settings (user_name)`,
  `CREATE TABLE IF NOT EXISTS timesheet_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_date TEXT NOT NULL,
    user_name TEXT NOT NULL,
    start_time TEXT,
    end_time TEXT,
    note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    break_minutes INTEGER DEFAULT 0,
    duration_minutes INTEGER,
    working_minutes INTEGER,
    version INTEGER NOT NULL DEFAULT 0,
    holiday_work INTEGER NOT NULL DEFAULT 0,
    work_location TEXT,
    irregular_work_type TEXT,
    irregular_work_desc TEXT,
    late_time TEXT,
    late_desc TEXT,
    early_time TEXT,
    early_desc TEXT,
    paid_leave TEXT,
    irregular_work_data TEXT,
    free_note TEXT,
    UNIQUE (user_name, work_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_timesheet_entries_work_date ON timesheet_entries (work_date)`,
  `CREATE INDEX IF NOT EXISTS idx_timesheet_user_date ON timesheet_entries (user_name, work_date)`,
  `CREATE TABLE IF NOT EXISTS calendar_holidays (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    holiday_date TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    year INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_calendar_holidays_date ON calendar_holidays (holiday_date)`,
  `CREATE INDEX IF NOT EXISTS idx_calendar_holidays_year ON calendar_holidays (year)`,
  `CREATE TABLE IF NOT EXISTS report_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    from_date TEXT NOT NULL,
    to_date TEXT NOT NULL,
    format TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    file_path TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_report_jobs_username ON report_jobs (username)`,
  `CREATE TABLE IF NOT EXISTS access_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    request_id TEXT NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    query TEXT,
    status INTEGER NOT NULL,
    duration_ms INTEGER,
    remote_ip TEXT,
    user_agent TEXT,
    referer TEXT,
    username TEXT,
    request_bytes INTEGER,
    response_bytes INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_access_logs_created_at ON access_logs (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_access_logs_remote_ip ON access_logs (remote_ip, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS blacklist_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    request_id TEXT,
    ip_address TEXT NOT NULL,
    method TEXT,
    path TEXT,
    status INTEGER,
    user_agent TEXT,
    referer TEXT,
    reason TEXT NOT NULL,
    source TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_blacklist_events_ip ON blacklist_events (ip_address)`,
  `CREATE TABLE IF NOT EXISTS blacklist_ips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip_address TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    times INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE INDEX IF NOT EXISTS idx_blacklist_ips_deleted ON blacklist_ips (deleted)`,
  `CREATE TABLE IF NOT EXISTS whitelist_ips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip_address TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    blacklisted INTEGER NOT NULL DEFAULT 0,
    blacklisted_count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_whitelist_ips_blacklisted ON whitelist_ips (blacklisted)`,
  `CREATE TABLE IF NOT EXISTS ua_blacklist_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pattern TEXT NOT NULL,
    match_type TEXT NOT NULL DEFAULT 'EXACT',
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ua_blacklist_rules_deleted ON ua_blacklist_rules (deleted)`,
  `INSERT OR IGNORE INTO users (username, password, enabled) VALUES
    ('角谷亮洋', '{pbkdf2}100000$dW5pc3Mtc2FsdC1rYWt1dGFuaS0yMDI2$iFr2TaF1Uhzwv1iwe4U4yO+HR/1n4n0SSFJJ4F5HG/g=', 1),
    ('admin', '{pbkdf2}100000$dW5pc3Mtc2FsdC1hZG1pbi0yMDI2ISEh$kF3vLhIGdax5YAhPfvw6FHuHHrKLK9pFMnhQO2Pk6go=', 1)`,
  `INSERT OR IGNORE INTO authorities (username, authority) VALUES
    ('角谷亮洋', 'ROLE_USER'),
    ('角谷亮洋', 'ROLE_UNISS'),
    ('角谷亮洋', 'ROLE_ADMIN'),
    ('admin', 'ROLE_ADMIN')`,
  `INSERT OR IGNORE INTO calendar_holidays (holiday_date, name, year, created_at, updated_at) VALUES
    ('2024-01-01', '元日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-01-08', '成人の日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-02-11', '建国記念の日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-02-12', '振替休日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-02-23', '天皇誕生日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-03-20', '春分の日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-04-29', '昭和の日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-05-03', '憲法記念日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-05-04', 'みどりの日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-05-05', 'こどもの日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-05-06', '振替休日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z'),
    ('2024-07-15', '海の日', 2024, '2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z')`,
];

export async function ensureDbInitialized(db: D1Database): Promise<void> {
  if (initializedDb.has(db)) return;
  try {
    // Fast check if users table is already populated
    const row = await db
      .prepare("SELECT username FROM users WHERE username = 'admin' LIMIT 1")
      .first();
    if (row) {
      initializedDb.add(db);
      return;
    }
  } catch {
    // Table doesn't exist yet — run full idempotent schema setup
  }

  await db.batch(INIT_STATEMENTS.map((sql) => db.prepare(sql)));
  initializedDb.add(db);
}

export function jstNowIso(): string {
  return new Date().toISOString();
}

export function jstTodayDateString(): string {
  const jst = new Date(Date.now() + 9 * 3600 * 1000);
  return jst.toISOString().slice(0, 10);
}

export function jstNowTimeString(): string {
  const jst = new Date(Date.now() + 9 * 3600 * 1000);
  return jst.toISOString().slice(11, 16) + ":00";
}

export function jstCurrentYearMonth(): string {
  return jstTodayDateString().slice(0, 7);
}
