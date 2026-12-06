import { Hono } from "hono";
import { AppContext, TimesheetEntryDto, UserSettingsDto } from "./types";
import { base64ToBytes, decryptField } from "./crypto";
import { isValidIsoDate, queryEntriesInRange } from "./timesheet";
import { hasRole } from "./security";
import {
  PrecompressedZipEntry,
  UNISS_SHEET1_XML,
  UNISS_STATIC_ENTRIES,
} from "./generated/uniss-template";

const encoder = new TextEncoder();

const JP_WEEK = ["日", "月", "火", "水", "木", "金", "土"];
const WORKING_NOTES = new Set(["午前休", "午後休", "休日出勤", "振替出勤", "現場休"]);
const WORKING_NOTES_UNISS = new Set(["午前休", "午後休", "休日出勤", "振替出勤"]);
const BLANK_NOTES = new Set([
  "休日",
  "祝日",
  "年休",
  "会社休",
  "対象外",
  "振替休日",
  "特別休暇",
  "欠勤",
]);
const ANNUAL_LEAVE_NOTES = new Set(["午前休", "午後休", "年休"]);

// Fast CRC32 for ZIP creation
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}
function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  await writer.write(data as unknown as BufferSource);
  await writer.close();
  const outBuf = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(outBuf);
}

interface ZipMember {
  name: string;
  compressionMethod: number;
  crc32: number;
  compressedData: Uint8Array;
  uncompressedSize: number;
}

function buildZipArchive(members: ZipMember[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const m of members) {
    const nameBytes = encoder.encode(m.name);
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, m.compressionMethod, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x21, true);
    lv.setUint32(14, m.crc32, true);
    lv.setUint32(18, m.compressedData.length, true);
    lv.setUint32(22, m.uncompressedSize, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const cdHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, m.compressionMethod, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, m.crc32, true);
    cv.setUint32(20, m.compressedData.length, true);
    cv.setUint32(24, m.uncompressedSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdHeader.set(nameBytes, 46);

    localParts.push(localHeader, m.compressedData);
    cdParts.push(cdHeader);
    offset += localHeader.length + m.compressedData.length;
  }

  let cdSize = 0;
  for (const p of cdParts) cdSize += p.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, members.length, true);
  ev.setUint16(10, members.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + cdSize + 22;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of cdParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

function xmlEscape(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatMinutesToHM(min?: number | null): string {
  if (min == null) return "";
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h}:${String(m).padStart(2, "0")}`;
}

function formatShortTime(t?: string | null): string {
  if (!t) return "";
  return t.endsWith(":00") ? t.slice(0, 5) : t;
}

function enumerateDates(from: string, to: string): string[] {
  const out: string[] = [];
  const cur = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

async function fetchJpHolidaysForYears(years: number[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const uniqueYears = Array.from(new Set(years));
  await Promise.all(
    uniqueYears.map(async (yr) => {
      try {
        const resp = await fetch(`https://date.nager.at/api/v3/PublicHolidays/${yr}/JP`, {
          cf: { cacheTtl: 3600 },
        });
        if (!resp.ok) return;
        const arr = (await resp.json()) as Array<{
          date?: string;
          localName?: string;
          name?: string;
        }>;
        for (const item of arr) {
          if (item.date) {
            map.set(item.date, item.localName || item.name || "祝日");
          }
        }
      } catch {
        // Ignore external fetch failures
      }
    })
  );
  return map;
}

export async function loadUserSettings(
  db: D1Database,
  userName: string,
  encKey?: string
): Promise<UserSettingsDto | null> {
  const row = await db
    .prepare("SELECT * FROM user_settings WHERE user_name = ?")
    .bind(userName)
    .first<{
      id: number;
      user_name: string;
      company_affiliation: string | null;
      section: number | null;
      branch_office: string | null;
      work_group: number | null;
      employee_number: string | null;
      site_regular_hours: string | null;
      display_name: string | null;
      created_at: string;
      updated_at: string;
    }>();
  if (!row) return null;

  const [empNo, dispName] = await Promise.all([
    decryptField(row.employee_number, encKey),
    decryptField(row.display_name, encKey),
  ]);

  return {
    id: row.id,
    userName: row.user_name,
    companyAffiliation: row.company_affiliation ?? undefined,
    section: row.section ?? undefined,
    branchOffice: row.branch_office ?? undefined,
    workGroup: row.work_group ?? undefined,
    employeeNumber: empNo ?? undefined,
    siteRegularHours: row.site_regular_hours ?? undefined,
    displayName: dispName ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ============================================================================
// 1. UNISS Template XLSX Generator (preserves exact styles & formulas)
// ============================================================================
function replaceCellInSheetXml(
  xml: string,
  cellRef: string,
  value: string | number | null
): string {
  const re = new RegExp(
    `<c r="${cellRef}"([^>/]*)(?:/>|>[\\s\\S]*?<\\/c>)`
  );
  return xml.replace(re, (_match, attrs: string) => {
    // Strip existing t="..." attribute, preserve s="..." style attribute
    const styleMatch = /\bs="(\d+)"/.exec(attrs);
    const styleAttr = styleMatch ? ` s="${styleMatch[1]}"` : "";
    if (value === null || value === "") {
      return `<c r="${cellRef}"${styleAttr}/>`;
    }
    if (typeof value === "number") {
      return `<c r="${cellRef}"${styleAttr}><v>${value}</v></c>`;
    }
    return `<c r="${cellRef}"${styleAttr} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(
      value
    )}</t></is></c>`;
  });
}

export async function generateUnissXlsxBytes(
  db: D1Database,
  username: string,
  fromDate: string,
  toDate: string,
  encKey?: string
): Promise<Uint8Array> {
  const [entries, settings] = await Promise.all([
    queryEntriesInRange(db, username, fromDate, toDate, encKey),
    loadUserSettings(db, username, encKey),
  ]);
  const entryMap = new Map<string, TimesheetEntryDto>();
  for (const e of entries) entryMap.set(e.workDate, e);

  const year = Number.parseInt(fromDate.slice(0, 4), 10);
  const month = Number.parseInt(fromDate.slice(5, 7), 10);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const holidays = await fetchJpHolidaysForYears([year, year + 1]);

  let xml = UNISS_SHEET1_XML;

  // Header & User Settings cells
  xml = replaceCellInSheetXml(xml, "M2", year);
  xml = replaceCellInSheetXml(xml, "O2", month);
  xml = replaceCellInSheetXml(xml, "D2", settings?.companyAffiliation ?? null);
  xml = replaceCellInSheetXml(xml, "I2", settings?.branchOffice ?? null);
  xml = replaceCellInSheetXml(xml, "G3", settings?.section ?? null);
  xml = replaceCellInSheetXml(xml, "K3", settings?.workGroup ?? null);
  xml = replaceCellInSheetXml(xml, "D4", settings?.employeeNumber ?? null);

  if (settings?.siteRegularHours) {
    const [hh, mm, ss = "0"] = settings.siteRegularHours.split(":");
    const totalSec =
      Number.parseInt(hh, 10) * 3600 +
      Number.parseInt(mm, 10) * 60 +
      Number.parseInt(ss, 10);
    xml = replaceCellInSheetXml(xml, "J4", totalSec / 86400.0);
  }
  xml = replaceCellInSheetXml(xml, "D5", settings?.displayName || username);

  // Daily rows 10..40 (31 rows in template)
  for (let day = 1; day <= 31; day++) {
    const rowNum = 9 + day;
    if (day > daysInMonth) {
      for (const col of [
        "B",
        "E",
        "F",
        "G",
        "H",
        "I",
        "K",
        "L",
        "M",
        "N",
        "O",
        "P",
        "Q",
        "R",
        "S",
        "T",
        "U",
        "AB",
      ]) {
        xml = replaceCellInSheetXml(xml, `${col}${rowNum}`, null);
      }
      continue;
    }

    const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const dow = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
    const isWeekend = dow === 0 || dow === 6;
    const isHolidayOrWeekend = isWeekend || holidays.has(dateStr);

    const entry = entryMap.get(dateStr);
    const noteVal = entry?.note ?? "";

    // Parse irregular items
    let irregularItems: Array<{ type: string; desc?: string }> = [];
    if (entry?.irregularWorkData) {
      try {
        const parsed = JSON.parse(entry.irregularWorkData);
        if (Array.isArray(parsed)) irregularItems = parsed;
      } catch {
        // fallback
      }
    }
    if (irregularItems.length === 0 && entry?.irregularWorkType) {
      irregularItems = [{ type: entry.irregularWorkType, desc: entry.irregularWorkDesc }];
    }

    const irrTypes = new Set(irregularItems.map((i) => i.type));
    const hasWorkingIrregular = irrTypes.has("振替出勤") || irrTypes.has("休日出勤");
    const workingDayVal =
      (!isWeekend && noteVal !== "祝日" && noteVal !== "休日") || hasWorkingIrregular ? 1 : 0;

    const shouldBlank =
      (isHolidayOrWeekend && !WORKING_NOTES_UNISS.has(noteVal)) || BLANK_NOTES.has(noteVal);

    xml = replaceCellInSheetXml(xml, `B${rowNum}`, workingDayVal);

    if (!shouldBlank && entry?.startTime) {
      const [sh, sm] = entry.startTime.split(":").map((n) => Number.parseInt(n, 10));
      xml = replaceCellInSheetXml(xml, `E${rowNum}`, sh);
      xml = replaceCellInSheetXml(xml, `F${rowNum}`, sm);
    } else {
      xml = replaceCellInSheetXml(xml, `E${rowNum}`, null);
      xml = replaceCellInSheetXml(xml, `F${rowNum}`, null);
    }

    if (!shouldBlank && entry?.endTime) {
      const [eh, em] = entry.endTime.split(":").map((n) => Number.parseInt(n, 10));
      xml = replaceCellInSheetXml(xml, `G${rowNum}`, eh);
      xml = replaceCellInSheetXml(xml, `H${rowNum}`, em);
    } else {
      xml = replaceCellInSheetXml(xml, `G${rowNum}`, null);
      xml = replaceCellInSheetXml(xml, `H${rowNum}`, null);
    }

    if (!shouldBlank && entry?.breakMinutes != null && (entry.startTime || entry.endTime)) {
      xml = replaceCellInSheetXml(xml, `I${rowNum}`, entry.breakMinutes);
    } else {
      xml = replaceCellInSheetXml(xml, `I${rowNum}`, null);
    }

    const halfDayVal =
      !isHolidayOrWeekend && (noteVal === "午前休" || noteVal === "午後休") ? "4:00" : null;
    xml = replaceCellInSheetXml(xml, `K${rowNum}`, halfDayVal);
    xml = replaceCellInSheetXml(xml, `L${rowNum}`, entry?.lateTime || null);
    xml = replaceCellInSheetXml(xml, `M${rowNum}`, entry?.earlyTime || null);

    const loc = !shouldBlank ? entry?.workLocation : null;
    xml = replaceCellInSheetXml(xml, `N${rowNum}`, loc === "出社" ? "○" : null);
    xml = replaceCellInSheetXml(xml, `O${rowNum}`, loc === "在宅" ? "○" : null);

    xml = replaceCellInSheetXml(
      xml,
      `P${rowNum}`,
      ANNUAL_LEAVE_NOTES.has(noteVal) || irrTypes.has("有給休暇") ? "○" : null
    );
    xml = replaceCellInSheetXml(xml, `Q${rowNum}`, irrTypes.has("特別休暇") ? "○" : null);
    xml = replaceCellInSheetXml(xml, `R${rowNum}`, irrTypes.has("欠勤") ? "○" : null);
    xml = replaceCellInSheetXml(xml, `S${rowNum}`, irrTypes.has("振替休日") ? "○" : null);
    xml = replaceCellInSheetXml(xml, `T${rowNum}`, irrTypes.has("振替出勤") ? "○" : null);
    xml = replaceCellInSheetXml(
      xml,
      `U${rowNum}`,
      irrTypes.has("休日出勤") ||
        (isHolidayOrWeekend && (noteVal === "午前休" || noteVal === "午後休"))
        ? "○"
        : null
    );

    const bullets: string[] = [];
    if (entry?.lateDesc) bullets.push(`・遅刻: ${entry.lateDesc}`);
    if (entry?.earlyDesc) bullets.push(`・早退: ${entry.earlyDesc}`);
    for (const item of irregularItems) {
      if (item.type) {
        bullets.push(item.desc ? `・${item.type}: ${item.desc}` : `・${item.type}`);
      }
    }
    let remarkText = bullets.join("\n");
    if (entry?.freeNote) {
      remarkText = remarkText ? `${remarkText}\n${entry.freeNote}` : entry.freeNote;
    }
    xml = replaceCellInSheetXml(xml, `AB${rowNum}`, remarkText || null);
  }

  // Populate AR10..AR40 with calendar year's JP holidays in YYYY/MM/DD
  const yearHolidays = Array.from(holidays.keys())
    .filter((d) => d.startsWith(`${year}-`))
    .sort();
  for (let i = 0; i < 31; i++) {
    const rowNum = 10 + i;
    const hDate = yearHolidays[i] ? yearHolidays[i].replace(/-/g, "/") : null;
    xml = replaceCellInSheetXml(xml, `AR${rowNum}`, hDate);
  }

  const sheetBytes = encoder.encode(xml);
  const deflatedSheet = await deflateRaw(sheetBytes);

  const members: ZipMember[] = UNISS_STATIC_ENTRIES.map((e: PrecompressedZipEntry) => ({
    name: e.name,
    compressionMethod: e.compressionMethod,
    crc32: e.crc32,
    compressedData: base64ToBytes(e.base64Data),
    uncompressedSize: e.uncompressedSize,
  }));

  members.push({
    name: "xl/worksheets/sheet1.xml",
    compressionMethod: 8,
    crc32: crc32(sheetBytes),
    compressedData: deflatedSheet,
    uncompressedSize: sheetBytes.length,
  });

  return buildZipArchive(members);
}

// ============================================================================
// 2. Standard XLSX Generator
// ============================================================================
export async function generateStandardXlsxBytes(
  db: D1Database,
  username: string,
  fromDate: string,
  toDate: string,
  encKey?: string
): Promise<Uint8Array> {
  const entries = await queryEntriesInRange(db, username, fromDate, toDate, encKey);
  const entryMap = new Map<string, TimesheetEntryDto>();
  for (const e of entries) entryMap.set(e.workDate, e);

  const startYear = Number.parseInt(fromDate.slice(0, 4), 10);
  const endYear = Number.parseInt(toDate.slice(0, 4), 10);
  const startMonth = Number.parseInt(fromDate.slice(5, 7), 10);
  const holidays = await fetchJpHolidaysForYears([startYear, endYear]);

  const dates = enumerateDates(fromDate, toDate);
  const colLetters = ["A", "B", "C", "D", "E", "F", "G", "H"];
  const headers = ["備考", "日付", "曜日", "出勤時間", "退勤時間", "休憩", "稼働時間", "実働"];

  const rowsXml: string[] = [];
  // Row 1: Title
  rowsXml.push(
    `<row r="1" ht="24" customHeight="1"><c r="A1" s="1" t="inlineStr"><is><t>${startYear}年${String(
      startMonth
    ).padStart(2, "0")}月度 勤務表</t></is></c></row>`
  );
  // Row 3: Company & Name
  rowsXml.push(
    `<row r="3"><c r="A3" s="2" t="inlineStr"><is><t>会社名：ユーニスイースト株式会社</t></is></c><c r="H3" s="3" t="inlineStr"><is><t>氏名：${xmlEscape(
      username
    )}</t></is></c></row>`
  );
  // Row 5: Headers
  const headerCells = headers
    .map(
      (h, idx) =>
        `<c r="${colLetters[idx]}5" s="4" t="inlineStr"><is><t>${xmlEscape(h)}</t></is></c>`
    )
    .join("");
  rowsXml.push(`<row r="5" ht="20" customHeight="1">${headerCells}</row>`);

  // Rows 6+: Daily data
  dates.forEach((d, i) => {
    const r = 6 + i;
    const dt = new Date(`${d}T00:00:00Z`);
    const day = dt.getUTCDate();
    const dow = dt.getUTCDay();
    const isHoliday = holidays.has(d);
    const isWeekend = dow === 0 || dow === 6;
    const entry = entryMap.get(d);
    const rawNote = entry?.note ?? (isHoliday ? "祝日" : isWeekend ? "休日" : "");
    const displayNote = rawNote === "現場休" ? "休日" : rawNote;

    const shouldBlank =
      ((isHoliday || isWeekend) && !WORKING_NOTES.has(rawNote)) || BLANK_NOTES.has(rawNote);

    // Style: 5 = normal, 6 = holiday/Sunday (#FF99CC), 7 = Saturday (#CCCCFF)
    const styleId = isHoliday || dow === 0 ? 6 : dow === 6 ? 7 : 5;

    const vals: Array<string | number> = [
      displayNote,
      `${day}日`,
      JP_WEEK[dow],
      shouldBlank ? "" : formatShortTime(entry?.startTime),
      shouldBlank ? "" : formatShortTime(entry?.endTime),
      shouldBlank || entry?.breakMinutes == null ? "" : entry.breakMinutes,
      shouldBlank ? "" : formatMinutesToHM(entry?.durationMinutes),
      shouldBlank ? "" : formatMinutesToHM(entry?.workingMinutes),
    ];

    const cellsXml = vals
      .map((v, cIdx) => {
        const ref = `${colLetters[cIdx]}${r}`;
        if (typeof v === "number") {
          return `<c r="${ref}" s="${styleId}"><v>${v}</v></c>`;
        }
        return `<c r="${ref}" s="${styleId}" t="inlineStr"><is><t>${xmlEscape(
          v
        )}</t></is></c>`;
      })
      .join("");
    rowsXml.push(`<row r="${r}">${cellsXml}</row>`);
  });

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cols>
    <col min="1" max="1" width="16" customWidth="1"/>
    <col min="2" max="3" width="10" customWidth="1"/>
    <col min="4" max="8" width="12" customWidth="1"/>
  </cols>
  <sheetData>${rowsXml.join("")}</sheetData>
  <mergeCells count="1"><mergeCell ref="A1:H1"/></mergeCells>
</worksheet>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="3">
    <font><sz val="11"/><name val="Meiryo"/></font>
    <font><b/><sz val="14"/><name val="Meiryo"/></font>
    <font><b/><sz val="11"/><name val="Meiryo"/></font>
  </fonts>
  <fills count="5">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFD9D9D9"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFF99CC"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFCCCCFF"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color auto="1"/></left>
      <right style="thin"><color auto="1"/></right>
      <top style="thin"><color auto="1"/></top>
      <bottom style="thin"><color auto="1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="8">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="left"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="right"/></xf>
    <xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;

  const safeSheetName = xmlEscape(username.slice(0, 31) || "Sheet1");
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="${safeSheetName}" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const files: Array<[string, string]> = [
    ["[Content_Types].xml", contentTypesXml],
    ["_rels/.rels", rootRelsXml],
    ["xl/workbook.xml", workbookXml],
    ["xl/_rels/workbook.xml.rels", wbRelsXml],
    ["xl/styles.xml", stylesXml],
    ["xl/worksheets/sheet1.xml", sheetXml],
  ];

  const members: ZipMember[] = await Promise.all(
    files.map(async ([name, content]) => {
      const raw = encoder.encode(content);
      const comp = await deflateRaw(raw);
      return {
        name,
        compressionMethod: 8,
        crc32: crc32(raw),
        compressedData: comp,
        uncompressedSize: raw.length,
      };
    })
  );

  return buildZipArchive(members);
}

// ============================================================================
// 3. Lightweight Japanese PDF 1.4 Generator (Built-in Adobe-Japan1 CIDFont)
// ============================================================================
function utf16BeHex(str: string): string {
  let hex = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    hex += code.toString(16).padStart(4, "0").toUpperCase();
  }
  return `<${hex}>`;
}

function estimateTextWidthPt(str: string, fontSize: number): number {
  let units = 0;
  for (let i = 0; i < str.length; i++) {
    units += str.charCodeAt(i) > 0x7f ? 1.0 : 0.52;
  }
  return units * fontSize;
}

export async function generatePdfBytes(
  db: D1Database,
  username: string,
  fromDate: string,
  toDate: string,
  encKey?: string
): Promise<Uint8Array> {
  const entries = await queryEntriesInRange(db, username, fromDate, toDate, encKey);
  const entryMap = new Map<string, TimesheetEntryDto>();
  for (const e of entries) entryMap.set(e.workDate, e);

  const startYear = Number.parseInt(fromDate.slice(0, 4), 10);
  const endYear = Number.parseInt(toDate.slice(0, 4), 10);
  const startMonth = Number.parseInt(fromDate.slice(5, 7), 10);
  const holidays = await fetchJpHolidaysForYears([startYear, endYear]);
  const dates = enumerateDates(fromDate, toDate);

  const headers = ["備考", "日付", "曜日", "出勤時間", "退勤時間", "休憩", "稼働時間", "実働"];
  const colWidths = [85, 50, 40, 65, 65, 45, 65, 65]; // total = 480pt
  const marginX = 57.5;
  const pageWidth = 595;
  const pageHeight = 842;
  const rowHeight = 19;

  const rowsPerPage = 34;
  const pageChunks: string[][] = [];
  for (let i = 0; i < dates.length; i += rowsPerPage) {
    pageChunks.push(dates.slice(i, i + rowsPerPage));
  }
  if (pageChunks.length === 0) pageChunks.push([]);

  const pageStreams: string[] = pageChunks.map((chunk, pageIdx) => {
    const ops: string[] = [];
    let y = pageHeight - 45;

    if (pageIdx === 0) {
      const title = `${startYear}年${String(startMonth).padStart(2, "0")}月度 勤務表`;
      const tw = estimateTextWidthPt(title, 14);
      ops.push(`BT /F1 14 Tf ${(pageWidth - tw) / 2} ${y} Td ${utf16BeHex(title)} Tj ET`);
      y -= 24;

      const comp = "会社名：ユーニスイースト株式会社";
      const userStr = `氏名：${username}`;
      const uw = estimateTextWidthPt(userStr, 10);
      ops.push(`BT /F1 10 Tf ${marginX} ${y} Td ${utf16BeHex(comp)} Tj ET`);
      ops.push(`BT /F1 10 Tf ${marginX + 480 - uw} ${y} Td ${utf16BeHex(userStr)} Tj ET`);
      y -= 16;
    }

    // Table header row
    const headerTop = y;
    const headerBottom = y - rowHeight;
    ops.push(`0.85 0.85 0.85 rg ${marginX} ${headerBottom} 480 ${rowHeight} re f`);
    ops.push(`0 0 0 rg 0.5 w`);

    let cx = marginX;
    for (let c = 0; c < headers.length; c++) {
      const w = colWidths[c];
      ops.push(`${cx} ${headerBottom} ${w} ${rowHeight} re S`);
      const hw = estimateTextWidthPt(headers[c], 9);
      ops.push(
        `BT /F1 9 Tf ${cx + (w - hw) / 2} ${headerBottom + 5.5} Td ${utf16BeHex(headers[c])} Tj ET`
      );
      cx += w;
    }
    y = headerBottom;

    // Data rows
    for (const d of chunk) {
      const rowBottom = y - rowHeight;
      const dt = new Date(`${d}T00:00:00Z`);
      const day = dt.getUTCDate();
      const dow = dt.getUTCDay();
      const isHoliday = holidays.has(d);
      const isWeekend = dow === 0 || dow === 6;
      const entry = entryMap.get(d);
      const rawNote = entry?.note ?? (isHoliday ? "祝日" : isWeekend ? "休日" : "");
      const displayNote = rawNote === "現場休" ? "休日" : rawNote;
      const shouldBlank =
        ((isHoliday || isWeekend) && !WORKING_NOTES.has(rawNote)) || BLANK_NOTES.has(rawNote);

      if (isHoliday || dow === 0) {
        ops.push(`1.0 0.6 0.8 rg ${marginX} ${rowBottom} 480 ${rowHeight} re f 0 0 0 rg`);
      } else if (dow === 6) {
        ops.push(`0.8 0.8 1.0 rg ${marginX} ${rowBottom} 480 ${rowHeight} re f 0 0 0 rg`);
      }

      const cells = [
        displayNote,
        `${day}日`,
        JP_WEEK[dow],
        shouldBlank ? "" : formatShortTime(entry?.startTime),
        shouldBlank ? "" : formatShortTime(entry?.endTime),
        shouldBlank || entry?.breakMinutes == null ? "" : String(entry.breakMinutes),
        shouldBlank ? "" : formatMinutesToHM(entry?.durationMinutes),
        shouldBlank ? "" : formatMinutesToHM(entry?.workingMinutes),
      ];

      let rx = marginX;
      for (let c = 0; c < cells.length; c++) {
        const w = colWidths[c];
        ops.push(`${rx} ${rowBottom} ${w} ${rowHeight} re S`);
        const txt = cells[c];
        if (txt) {
          const tw = estimateTextWidthPt(txt, 9);
          ops.push(
            `BT /F1 9 Tf ${rx + Math.max(2, (w - tw) / 2)} ${rowBottom + 5.5} Td ${utf16BeHex(
              txt
            )} Tj ET`
          );
        }
        rx += w;
      }
      y = rowBottom;
    }

    return ops.join("\n");
  });

  // Assemble PDF objects
  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Type0 Font, Obj 4: CIDFont, Obj 5: FontDescriptor
  // Obj 6..(6 + 2*N - 1): Page + Contents pairs
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  objects[1] = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`;
  objects[3] = `3 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiKakuGo-W5 /Encoding /UniJIS-UTF16-H /DescendantFonts [4 0 R] >>\nendobj\n`;
  objects[4] = `4 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiKakuGo-W5 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /FontDescriptor 5 0 R /DW 1000 >>\nendobj\n`;
  objects[5] = `5 0 obj\n<< /Type /FontDescriptor /FontName /HeiseiKakuGo-W5 /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>\nendobj\n`;

  let nextObj = 6;
  for (const streamContent of pageStreams) {
    const pageObj = nextObj++;
    const contentObj = nextObj++;
    pageObjNums.push(pageObj);
    const streamBytes = encoder.encode(streamContent);
    objects[pageObj] = `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`;
    objects[contentObj] = `${contentObj} 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n${streamContent}\nendstream\nendobj\n`;
  }

  objects[2] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums
    .map((n) => `${n} 0 R`)
    .join(" ")}] /Count ${pageObjNums.length} >>\nendobj\n`;

  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let byteOffset = 0;

  const header = encoder.encode("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  chunks.push(header);
  byteOffset += header.length;

  const totalObjs = nextObj;
  for (let i = 1; i < totalObjs; i++) {
    offsets[i] = byteOffset;
    const buf = encoder.encode(objects[i]);
    chunks.push(buf);
    byteOffset += buf.length;
  }

  const xrefStart = byteOffset;
  let xref = `xref\n0 ${totalObjs}\n0000000000 65535 f \n`;
  for (let i = 1; i < totalObjs; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  const xrefBuf = encoder.encode(xref);
  chunks.push(xrefBuf);
  byteOffset += xrefBuf.length;

  const finalPdf = new Uint8Array(byteOffset);
  let p = 0;
  for (const ch of chunks) {
    finalPdf.set(ch, p);
    p += ch.length;
  }
  return finalPdf;
}

// ============================================================================
// 4. Report HTTP Router (/timesheet/report/*)
// ============================================================================
function contentDispositionAttachment(filename: string): string {
  return `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function createTimesheetReportRouter(): Hono<AppContext> {
  const router = new Hono<AppContext>();

  router.use("*", async (c, next) => {
    const user = c.get("user");
    if (!user) return c.body(null, 401);
    if (!hasRole(user, "UNISS")) return c.body(null, 403);
    await next();
  });

  function checkTargetUserAuth(cUser: { username: string; roles: string[] }, target: string) {
    return cUser.username === target || hasRole({ ...cUser, sessionId: "" }, "ADMIN");
  }

  router.get("/xlsx", async (c) => {
    const user = c.get("user")!;
    const username = (c.req.query("username") ?? "").trim();
    const from = (c.req.query("from") ?? "").trim();
    const to = (c.req.query("to") ?? "").trim();
    if (!username || !isValidIsoDate(from) || !isValidIsoDate(to) || from > to) {
      return c.json({ message: "日付の形式が正しくありません" }, 400);
    }
    if (!checkTargetUserAuth(user, username)) return c.body(null, 403);

    const bytes = await generateStandardXlsxBytes(
      c.env.DB,
      username,
      from,
      to,
      c.env.APP_ENCRYPTION_KEY
    );
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": contentDispositionAttachment(
          `timesheet_${username}_${from}_to_${to}.xlsx`
        ),
      },
    });
  });

  router.get("/pdf", async (c) => {
    const user = c.get("user")!;
    const username = (c.req.query("username") ?? "").trim();
    const from = (c.req.query("from") ?? "").trim();
    const to = (c.req.query("to") ?? "").trim();
    if (!username || !isValidIsoDate(from) || !isValidIsoDate(to) || from > to) {
      return c.json({ message: "日付の形式が正しくありません" }, 400);
    }
    if (!checkTargetUserAuth(user, username)) return c.body(null, 403);

    const bytes = await generatePdfBytes(
      c.env.DB,
      username,
      from,
      to,
      c.env.APP_ENCRYPTION_KEY
    );
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": contentDispositionAttachment(
          `timesheet_${username}_${from}_to_${to}.pdf`
        ),
      },
    });
  });

  router.get("/uniss-xlsx", async (c) => {
    const user = c.get("user")!;
    const username = (c.req.query("username") ?? "").trim();
    const from = (c.req.query("from") ?? "").trim();
    const to = (c.req.query("to") ?? "").trim();
    if (!username || !isValidIsoDate(from) || !isValidIsoDate(to) || from > to) {
      return c.json({ message: "日付の形式が正しくありません" }, 400);
    }
    if (!checkTargetUserAuth(user, username)) return c.body(null, 403);

    const bytes = await generateUnissXlsxBytes(
      c.env.DB,
      username,
      from,
      to,
      c.env.APP_ENCRYPTION_KEY
    );
    const yyyy = from.slice(0, 4);
    const mm = String(Number.parseInt(from.slice(5, 7), 10));
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": contentDispositionAttachment(
          `${yyyy}年${mm}月度UNISS勤務表(${username}).xlsx`
        ),
      },
    });
  });

  router.get("/submit", async (c) => {
    const user = c.get("user")!;
    const username = (c.req.query("username") ?? "").trim();
    const from = (c.req.query("from") ?? "").trim();
    const to = (c.req.query("to") ?? "").trim();
    const format = (c.req.query("format") ?? "xlsx").trim().toLowerCase();
    if (!username || !isValidIsoDate(from) || !isValidIsoDate(to) || from > to) {
      return c.json({ message: "日付の形式が正しくありません" }, 400);
    }
    if (!checkTargetUserAuth(user, username)) return c.body(null, 403);

    if (format === "pdf") {
      const bytes = await generatePdfBytes(
        c.env.DB,
        username,
        from,
        to,
        c.env.APP_ENCRYPTION_KEY
      );
      return new Response(bytes as unknown as BodyInit, {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": contentDispositionAttachment(
            `timesheet_${username}_${from}_to_${to}.pdf`
          ),
        },
      });
    }

    const bytes = await generateStandardXlsxBytes(
      c.env.DB,
      username,
      from,
      to,
      c.env.APP_ENCRYPTION_KEY
    );
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": contentDispositionAttachment(
          `timesheet_${username}_${from}_to_${to}.xlsx`
        ),
      },
    });
  });

  return router;
}
