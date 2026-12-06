import { Hono } from "hono";
import { AppContext, TimesheetEntryDto } from "./types";
import { decryptField, encryptField } from "./crypto";
import {
  jstCurrentYearMonth,
  jstNowIso,
  jstNowTimeString,
  jstTodayDateString,
} from "./db";
import { hasRole } from "./security";

export interface EvalResult {
  durationMinutes: number | null;
  workingMinutes: number | null;
  errors: string[];
}

export function normalizeTimeOrNull(raw: unknown): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) throw new Error("TIME_PARSE_ERROR");
  const hh = Number.parseInt(m[1], 10);
  const mm = Number.parseInt(m[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) throw new Error("TIME_PARSE_ERROR");
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`;
}

export function isValidIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function evaluateTimesheet(
  startTime: string | null,
  endTime: string | null,
  breakMinutes: number | null
): EvalResult {
  const breakM = breakMinutes ?? 0;
  const errors: string[] = [];
  if (breakM < 0) errors.push("休憩は0以上");

  if (startTime && endTime) {
    const [sh, sm] = startTime.split(":").map((n) => Number.parseInt(n, 10));
    const [eh, em] = endTime.split(":").map((n) => Number.parseInt(n, 10));
    const sTot = sh * 60 + sm;
    const eTot = eh * 60 + em;
    const duration = eTot >= sTot ? eTot - sTot : eTot + 1440 - sTot;

    if (duration <= 0) errors.push("勤務時間が0以下");
    if (duration > 1440) errors.push("勤務が24時間を超過");
    if (duration > 720) errors.push("最大勤務(12h)超過");

    let working: number | null = null;
    if (duration > 0) {
      if (breakM > duration * 0.5) errors.push("休憩が勤務の50%を超過");
      if (breakM > duration) errors.push("休憩が勤務時間を超過");
      if (duration <= 1440) {
        working = Math.max(duration - breakM, 0);
      }
    }
    return {
      durationMinutes: duration > 0 && duration <= 1440 ? duration : duration,
      workingMinutes: working,
      errors,
    };
  }

  if (breakM > 0) errors.push("開始/終了未確定で休憩設定不可");
  return { durationMinutes: null, workingMinutes: null, errors };
}

export interface DbTimesheetRow {
  id: number;
  work_date: string;
  user_name: string;
  start_time: string | null;
  end_time: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
  break_minutes: number | null;
  duration_minutes: number | null;
  working_minutes: number | null;
  version: number;
  holiday_work: number;
  work_location: string | null;
  irregular_work_type: string | null;
  irregular_work_desc: string | null;
  late_time: string | null;
  late_desc: string | null;
  early_time: string | null;
  early_desc: string | null;
  paid_leave: string | null;
  irregular_work_data: string | null;
  free_note: string | null;
}

export function cleanNonNull<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && v !== undefined) {
      out[k] = v;
    }
  }
  return out as Partial<T>;
}

export async function rowToEntryDto(
  row: DbTimesheetRow,
  encKey?: string
): Promise<TimesheetEntryDto> {
  const [note, irregularWorkDesc, lateDesc, earlyDesc, freeNote] = await Promise.all([
    decryptField(row.note, encKey),
    decryptField(row.irregular_work_desc, encKey),
    decryptField(row.late_desc, encKey),
    decryptField(row.early_desc, encKey),
    decryptField(row.free_note, encKey),
  ]);

  const evalRes = evaluateTimesheet(row.start_time, row.end_time, row.break_minutes);

  return cleanNonNull({
    id: row.id,
    workDate: row.work_date,
    userName: row.user_name,
    startTime: row.start_time ?? undefined,
    endTime: row.end_time ?? undefined,
    note: note ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    breakMinutes: row.break_minutes ?? 0,
    durationMinutes: evalRes.durationMinutes ?? row.duration_minutes ?? undefined,
    workingMinutes: evalRes.workingMinutes ?? row.working_minutes ?? undefined,
    version: row.version,
    holidayWork: Boolean(row.holiday_work),
    workLocation: row.work_location ?? undefined,
    irregularWorkType: row.irregular_work_type ?? undefined,
    irregularWorkDesc: irregularWorkDesc ?? undefined,
    irregularWorkData: row.irregular_work_data ?? undefined,
    lateTime: row.late_time ?? undefined,
    lateDesc: lateDesc ?? undefined,
    earlyTime: row.early_time ?? undefined,
    earlyDesc: earlyDesc ?? undefined,
    freeNote: freeNote ?? undefined,
    paidLeave: row.paid_leave ?? undefined,
  }) as TimesheetEntryDto;
}

export async function queryEntriesInRange(
  db: D1Database,
  userName: string,
  fromDate: string,
  toDate: string,
  encKey?: string
): Promise<TimesheetEntryDto[]> {
  const res = await db
    .prepare(
      "SELECT * FROM timesheet_entries WHERE user_name = ? AND work_date >= ? AND work_date <= ? ORDER BY work_date ASC"
    )
    .bind(userName, fromDate, toDate)
    .all<DbTimesheetRow>();
  const rows = res.results ?? [];
  return Promise.all(rows.map((r) => rowToEntryDto(r, encKey)));
}

function trimToNull(val: unknown): string | null {
  if (val == null) return null;
  const t = String(val).trim();
  return t.length > 0 ? t : null;
}

export interface SaveEntryPayload {
  workDate: string;
  startTime?: string | null;
  endTime?: string | null;
  breakMinutes?: number | string | null;
  force?: boolean;
  holidayWork?: boolean;
  note?: string | null;
  workLocation?: string | null;
  irregularWorkType?: string | null;
  irregularWorkDesc?: string | null;
  irregularWorkData?: string | null;
  lateTime?: string | null;
  lateDesc?: string | null;
  earlyTime?: string | null;
  earlyDesc?: string | null;
  freeNote?: string | null;
  paidLeave?: string | null;
}

export async function saveOrUpdateEntry(
  db: D1Database,
  userName: string,
  body: SaveEntryPayload,
  encKey?: string
): Promise<{ status: 200; entry: TimesheetEntryDto } | { status: 400 | 409; message: string }> {
  const workDate = trimToNull(body.workDate);
  if (!workDate || !isValidIsoDate(workDate)) {
    return { status: 400, message: "日付の形式が正しくありません" };
  }

  let parsedStart: string | null = null;
  let parsedEnd: string | null = null;
  try {
    parsedStart = normalizeTimeOrNull(body.startTime);
    parsedEnd = normalizeTimeOrNull(body.endTime);
  } catch {
    return { status: 400, message: "日付の形式が正しくありません" };
  }

  let parsedBreak: number | null = null;
  if (body.breakMinutes !== undefined && body.breakMinutes !== null && body.breakMinutes !== "") {
    const n = Number(body.breakMinutes);
    if (!Number.isFinite(n) || n < 0) {
      return { status: 400, message: "入力値に問題があります" };
    }
    parsedBreak = Math.trunc(n);
  }

  const existingRow = await db
    .prepare("SELECT * FROM timesheet_entries WHERE user_name = ? AND work_date = ?")
    .bind(userName, workDate)
    .first<DbTimesheetRow>();

  const existing = existingRow ? await rowToEntryDto(existingRow, encKey) : null;
  const force = Boolean(body.force);

  // Full row reset check (when frontend sends force=true with all empty fields)
  const isFullClear =
    force &&
    body.startTime == null &&
    body.endTime == null &&
    (body.breakMinutes == null || body.breakMinutes === "");

  const startProvided = body.startTime !== undefined && (body.startTime !== null || isFullClear);
  const endProvided = body.endTime !== undefined && (body.endTime !== null || isFullClear);
  const breakProvided =
    body.breakMinutes !== undefined && (body.breakMinutes !== null || isFullClear);
  const noteProvided = body.note !== undefined && body.note !== null;

  const clearIrregular =
    body.irregularWorkType != null && String(body.irregularWorkType).trim() === "";
  const clearLate = body.lateTime != null && String(body.lateTime).trim() === "";
  const clearEarly = body.earlyTime != null && String(body.earlyTime).trim() === "";
  const clearFreeNote = body.freeNote != null && String(body.freeNote).trim() === "";
  const clearPaidLeave = body.paidLeave != null && String(body.paidLeave).trim() === "";
  const clearWorkLocation = body.workLocation != null && String(body.workLocation).trim() === "";

  const finalStart = startProvided ? parsedStart : (existing?.startTime ?? null);
  const finalEnd = endProvided ? parsedEnd : (existing?.endTime ?? null);
  const finalBreak = breakProvided
    ? (parsedBreak ?? 0)
    : (existing?.breakMinutes ?? 0);
  const finalNote = noteProvided ? trimToNull(body.note) : (existing?.note ?? null);
  const finalHolidayWork =
    body.holidayWork !== undefined ? Boolean(body.holidayWork) : (existing?.holidayWork ?? false);

  const finalWorkLocation = clearWorkLocation
    ? null
    : (trimToNull(body.workLocation) ?? (isFullClear ? null : (existing?.workLocation ?? null)));

  const finalIrregularType = clearIrregular
    ? null
    : (trimToNull(body.irregularWorkType) ?? (existing?.irregularWorkType ?? null));
  const finalIrregularDesc = clearIrregular
    ? null
    : (trimToNull(body.irregularWorkDesc) ?? (existing?.irregularWorkDesc ?? null));
  const finalIrregularData = clearIrregular
    ? null
    : (trimToNull(body.irregularWorkData) ?? (existing?.irregularWorkData ?? null));

  const finalLateTime = clearLate
    ? null
    : (trimToNull(body.lateTime) ?? (existing?.lateTime ?? null));
  const finalLateDesc = clearLate
    ? null
    : (trimToNull(body.lateDesc) ?? (existing?.lateDesc ?? null));

  const finalEarlyTime = clearEarly
    ? null
    : (trimToNull(body.earlyTime) ?? (existing?.earlyTime ?? null));
  const finalEarlyDesc = clearEarly
    ? null
    : (trimToNull(body.earlyDesc) ?? (existing?.earlyDesc ?? null));

  const finalFreeNote = clearFreeNote
    ? null
    : (trimToNull(body.freeNote) ?? (existing?.freeNote ?? null));
  const finalPaidLeave = clearPaidLeave
    ? null
    : (trimToNull(body.paidLeave) ?? (existing?.paidLeave ?? null));

  const evalRes = evaluateTimesheet(finalStart, finalEnd, finalBreak);
  const nowIso = jstNowIso();

  const [encNote, encIrrDesc, encLateDesc, encEarlyDesc, encFreeNote] = await Promise.all([
    encryptField(finalNote, encKey),
    encryptField(finalIrregularDesc, encKey),
    encryptField(finalLateDesc, encKey),
    encryptField(finalEarlyDesc, encKey),
    encryptField(finalFreeNote, encKey),
  ]);

  if (!existingRow) {
    await db
      .prepare(
        `INSERT INTO timesheet_entries (
          work_date, user_name, start_time, end_time, note, created_at, updated_at,
          break_minutes, duration_minutes, working_minutes, version, holiday_work,
          work_location, irregular_work_type, irregular_work_desc, irregular_work_data,
          late_time, late_desc, early_time, early_desc, free_note, paid_leave
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        workDate,
        userName,
        finalStart,
        finalEnd,
        encNote,
        nowIso,
        nowIso,
        finalBreak,
        evalRes.durationMinutes,
        evalRes.workingMinutes,
        finalHolidayWork ? 1 : 0,
        finalWorkLocation,
        finalIrregularType,
        encIrrDesc,
        finalIrregularData,
        finalLateTime,
        encLateDesc,
        finalEarlyTime,
        encEarlyDesc,
        encFreeNote,
        finalPaidLeave
      )
      .run();
  } else {
    const sql = force
      ? `UPDATE timesheet_entries SET
          start_time = ?, end_time = ?, note = ?, updated_at = ?,
          break_minutes = ?, duration_minutes = ?, working_minutes = ?,
          version = version + 1, holiday_work = ?, work_location = ?,
          irregular_work_type = ?, irregular_work_desc = ?, irregular_work_data = ?,
          late_time = ?, late_desc = ?, early_time = ?, early_desc = ?,
          free_note = ?, paid_leave = ?
         WHERE id = ?`
      : `UPDATE timesheet_entries SET
          start_time = ?, end_time = ?, note = ?, updated_at = ?,
          break_minutes = ?, duration_minutes = ?, working_minutes = ?,
          version = version + 1, holiday_work = ?, work_location = ?,
          irregular_work_type = ?, irregular_work_desc = ?, irregular_work_data = ?,
          late_time = ?, late_desc = ?, early_time = ?, early_desc = ?,
          free_note = ?, paid_leave = ?
         WHERE id = ? AND version = ?`;

    const params: unknown[] = [
      finalStart,
      finalEnd,
      encNote,
      nowIso,
      finalBreak,
      evalRes.durationMinutes,
      evalRes.workingMinutes,
      finalHolidayWork ? 1 : 0,
      finalWorkLocation,
      finalIrregularType,
      encIrrDesc,
      finalIrregularData,
      finalLateTime,
      encLateDesc,
      finalEarlyTime,
      encEarlyDesc,
      encFreeNote,
      finalPaidLeave,
      existingRow.id,
    ];
    if (!force) params.push(existingRow.version);

    const res = await db
      .prepare(sql)
      .bind(...params)
      .run();
    if (!force && (res.meta.changes ?? 0) === 0) {
      return { status: 409, message: "同時更新により保存できませんでした" };
    }
  }

  const savedRow = await db
    .prepare("SELECT * FROM timesheet_entries WHERE user_name = ? AND work_date = ?")
    .bind(userName, workDate)
    .first<DbTimesheetRow>();

  const dto = await rowToEntryDto(savedRow!, encKey);
  return { status: 200, entry: dto };
}

export function createTimesheetApiRouter(): Hono<AppContext> {
  const router = new Hono<AppContext>();

  // Guard: ROLE_UNISS required
  router.use("*", async (c, next) => {
    const user = c.get("user");
    if (!user) return c.json({ message: "Unauthorized" }, 401);
    if (!hasRole(user, "UNISS")) return c.json({ message: "Forbidden" }, 403);
    await next();
  });

  // GET /timesheet/api?from=...&to=...
  router.get("/", async (c) => {
    const user = c.get("user")!;
    const from = (c.req.query("from") ?? "").trim();
    const to = (c.req.query("to") ?? from).trim() || from;
    if (!from || !isValidIsoDate(from) || !isValidIsoDate(to) || from > to) {
      return c.json({ message: "日付の形式が正しくありません" }, 400);
    }
    const list = await queryEntriesInRange(
      c.env.DB,
      user.username,
      from,
      to,
      c.env.APP_ENCRYPTION_KEY
    );
    return c.json(list);
  });

  // GET /timesheet/api/today
  router.get("/today", async (c) => {
    const user = c.get("user")!;
    const today = jstTodayDateString();
    const row = await c.env.DB.prepare(
      "SELECT * FROM timesheet_entries WHERE user_name = ? AND work_date = ?"
    )
      .bind(user.username, today)
      .first<DbTimesheetRow>();
    if (!row) return c.body(null, 200);
    return c.json(await rowToEntryDto(row, c.env.APP_ENCRYPTION_KEY));
  });

  // POST /timesheet/api/clock-in
  router.post("/clock-in", async (c) => {
    const user = c.get("user")!;
    const today = jstTodayDateString();
    const existing = await c.env.DB.prepare(
      "SELECT * FROM timesheet_entries WHERE user_name = ? AND work_date = ?"
    )
      .bind(user.username, today)
      .first<DbTimesheetRow>();
    if (existing && existing.start_time && !existing.end_time) {
      return c.json({ message: "既に出勤打刻済みです" }, 409);
    }
    const res = await saveOrUpdateEntry(
      c.env.DB,
      user.username,
      { workDate: today, startTime: jstNowTimeString() },
      c.env.APP_ENCRYPTION_KEY
    );
    if (res.status !== 200) return c.json({ message: res.message }, res.status);
    return c.json(res.entry);
  });

  // POST /timesheet/api/clock-out
  router.post("/clock-out", async (c) => {
    const user = c.get("user")!;
    const today = jstTodayDateString();
    const existing = await c.env.DB.prepare(
      "SELECT * FROM timesheet_entries WHERE user_name = ? AND work_date = ?"
    )
      .bind(user.username, today)
      .first<DbTimesheetRow>();
    if (!existing) return c.json({ message: "本日の勤怠データが見つかりません" }, 404);
    if (!existing.start_time) return c.json({ message: "出勤打刻がありません" }, 409);

    const res = await saveOrUpdateEntry(
      c.env.DB,
      user.username,
      { workDate: today, endTime: jstNowTimeString() },
      c.env.APP_ENCRYPTION_KEY
    );
    if (res.status !== 200) return c.json({ message: res.message }, res.status);
    return c.json(res.entry);
  });

  // POST /timesheet/api/entry
  router.post("/entry", async (c) => {
    const user = c.get("user")!;
    let body: SaveEntryPayload;
    try {
      body = await c.req.json<SaveEntryPayload>();
    } catch {
      return c.json({ message: "不正な入力値が検出されました" }, 400);
    }
    const res = await saveOrUpdateEntry(
      c.env.DB,
      user.username,
      body,
      c.env.APP_ENCRYPTION_KEY
    );
    if (res.status !== 200) return c.json({ message: res.message }, res.status);
    return c.json({ success: true, entry: res.entry });
  });

  // POST /timesheet/api/batch
  router.post("/batch", async (c) => {
    const user = c.get("user")!;
    const body = await c.req.json<{ entries?: SaveEntryPayload[] }>().catch(() => ({ entries: [] }));
    const entries = body.entries ?? [];
    if (!Array.isArray(entries) || entries.length === 0) {
      return c.json({ message: "入力値に問題があります" }, 400);
    }

    let saved = 0;
    const failures: Array<Record<string, unknown>> = [];
    for (const item of entries) {
      const res = await saveOrUpdateEntry(
        c.env.DB,
        user.username,
        item,
        c.env.APP_ENCRYPTION_KEY
      );
      if (res.status === 200) {
        saved++;
      } else {
        failures.push({
          workDate: item.workDate,
          error: res.message,
          startTime: item.startTime,
          endTime: item.endTime,
          breakMinutes: item.breakMinutes,
        });
      }
    }
    return c.json({
      saved,
      total: entries.length,
      failed: failures.length,
      failures,
    });
  });

  // GET /timesheet/api/summary?month=YYYY-MM
  router.get("/summary", async (c) => {
    const user = c.get("user")!;
    const month = (c.req.query("month") ?? jstCurrentYearMonth()).trim();
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return c.json({ message: "日付の形式が正しくありません" }, 400);
    }
    const [y, m] = month.split("-").map((n) => Number.parseInt(n, 10));
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const from = `${month}-01`;
    const to = `${month}-${String(lastDay).padStart(2, "0")}`;

    const list = await queryEntriesInRange(
      c.env.DB,
      user.username,
      from,
      to,
      c.env.APP_ENCRYPTION_KEY
    );
    let totalWorking = 0;
    let totalBreak = 0;
    let daysCount = 0;
    for (const e of list) {
      if (e.workingMinutes != null) totalWorking += e.workingMinutes;
      if (e.breakMinutes != null) totalBreak += e.breakMinutes;
      if (e.startTime || e.endTime) daysCount++;
    }
    const averageWorkingMinutes = daysCount > 0 ? totalWorking / daysCount : 0;
    return c.json({
      userName: user.username,
      yearMonth: month,
      totalWorkingMinutes: totalWorking,
      totalBreakMinutes: totalBreak,
      averageWorkingMinutes,
      daysCount,
    });
  });

  // POST /timesheet/api/note & /add-note & /note/saveBeacon
  router.post("/note", async (c) => {
    const user = c.get("user")!;
    const today = jstTodayDateString();
    const body = await c.req.json<{ note?: string }>().catch(() => ({ note: "" }));
    const existing = await c.env.DB.prepare(
      "SELECT id FROM timesheet_entries WHERE user_name = ? AND work_date = ?"
    )
      .bind(user.username, today)
      .first();
    if (!existing) return c.json({ message: "本日の勤怠データが見つかりません" }, 404);
    const res = await saveOrUpdateEntry(
      c.env.DB,
      user.username,
      { workDate: today, note: body.note ?? "" },
      c.env.APP_ENCRYPTION_KEY
    );
    if (res.status !== 200) return c.json({ message: res.message }, res.status);
    return c.json(res.entry);
  });

  router.post("/note/saveBeacon", async (c) => {
    const user = c.get("user")!;
    const today = jstTodayDateString();
    let note = c.req.query("note") ?? "";
    if (!note) {
      const fd = await c.req.formData().catch(() => null);
      if (fd && typeof fd.get("note") === "string") note = String(fd.get("note"));
    }
    const existing = await c.env.DB.prepare(
      "SELECT id FROM timesheet_entries WHERE user_name = ? AND work_date = ?"
    )
      .bind(user.username, today)
      .first();
    if (!existing) return c.json({ message: "本日の勤怠データが見つかりません" }, 404);
    const res = await saveOrUpdateEntry(
      c.env.DB,
      user.username,
      { workDate: today, note },
      c.env.APP_ENCRYPTION_KEY
    );
    if (res.status !== 200) return c.json({ message: res.message }, res.status);
    return c.json(res.entry);
  });

  router.post("/add-note", async (c) => {
    const user = c.get("user")!;
    const today = jstTodayDateString();
    const body = await c.req.json<{ note?: string }>().catch(() => ({ note: "" }));
    if (!body.note || !body.note.trim()) {
      return c.json({ message: "入力値に問題があります" }, 400);
    }
    const existing = await c.env.DB.prepare(
      "SELECT id FROM timesheet_entries WHERE user_name = ? AND work_date = ?"
    )
      .bind(user.username, today)
      .first();
    if (!existing) return c.json({ message: "本日の勤怠データが見つかりません" }, 404);
    const res = await saveOrUpdateEntry(
      c.env.DB,
      user.username,
      { workDate: today, note: body.note },
      c.env.APP_ENCRYPTION_KEY
    );
    if (res.status !== 200) return c.json({ message: res.message }, res.status);
    return c.json(res.entry);
  });

  // POST /timesheet/api/break
  router.post("/break", async (c) => {
    const user = c.get("user")!;
    const today = jstTodayDateString();
    const body = await c.req.json<{ minutes?: number }>().catch(() => ({ minutes: 0 }));
    if (body.minutes == null || body.minutes < 0) {
      return c.json({ message: "入力値に問題があります" }, 400);
    }
    const res = await saveOrUpdateEntry(
      c.env.DB,
      user.username,
      { workDate: today, breakMinutes: body.minutes },
      c.env.APP_ENCRYPTION_KEY
    );
    if (res.status !== 200) return c.json({ message: res.message }, res.status);
    return c.json(res.entry);
  });

  // GET /timesheet/api/stream (Server-Sent Events heartbeat compatible with serverless Workers)
  router.get("/stream", () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode("retry: 30000\nevent: heartbeat\ndata: ping\n\n"));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  });

  return router;
}
