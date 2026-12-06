import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const rootDir = process.cwd();
const publicDir = path.join(rootDir, "public");
const generatedDir = path.join(rootDir, "worker", "generated");

function copyRecursive(src, dest) {
  if (!fs.existsSync(src)) return;
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

// CRC32 table for ZIP parsing/building
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function parseZip(buffer) {
  // Locate End of Central Directory (EOCD)
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Invalid ZIP: EOCD not found");

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error("Invalid Central Directory header");
    }
    const compressionMethod = buffer.readUInt16LE(ptr + 10);
    const entryCrc32 = buffer.readUInt32LE(ptr + 16);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const uncompressedSize = buffer.readUInt32LE(ptr + 24);
    const fileNameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = buffer.readUInt32LE(ptr + 42);

    const name = buffer.subarray(ptr + 46, ptr + 46 + fileNameLen).toString("utf8");

    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawCompressed = buffer.subarray(dataStart, dataStart + compressedSize);

    let uncompressed;
    if (compressionMethod === 0) {
      uncompressed = Buffer.from(rawCompressed);
    } else if (compressionMethod === 8) {
      uncompressed = zlib.inflateRawSync(rawCompressed);
    } else {
      throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
    }

    entries.push({
      name,
      compressionMethod,
      crc32: entryCrc32,
      compressedSize,
      uncompressedSize,
      rawCompressed: Buffer.from(rawCompressed),
      uncompressed,
    });

    ptr += 46 + fileNameLen + extraLen + commentLen;
  }
  return entries;
}

// 1. Build public/ static assets
fs.rmSync(publicDir, { recursive: true, force: true });
fs.mkdirSync(publicDir, { recursive: true });

copyRecursive(path.join(rootDir, "src/main/resources/static"), publicDir);
copyRecursive(path.join(rootDir, "frontend/js"), path.join(publicDir, "js"));

// WebJars equivalents from npm packages so existing HTML links work offline/edge-cached
copyRecursive(
  path.join(rootDir, "node_modules/bootstrap/dist/css/bootstrap.min.css"),
  path.join(publicDir, "webjars/bootstrap/5.3.8/css/bootstrap.min.css")
);
copyRecursive(
  path.join(rootDir, "node_modules/bootstrap/dist/js/bootstrap.bundle.min.js"),
  path.join(publicDir, "webjars/bootstrap/5.3.8/js/bootstrap.bundle.min.js")
);
copyRecursive(
  path.join(rootDir, "node_modules/bootstrap-icons/font/bootstrap-icons.min.css"),
  path.join(publicDir, "webjars/bootstrap-icons/1.13.1/font/bootstrap-icons.min.css")
);
copyRecursive(
  path.join(rootDir, "node_modules/bootstrap-icons/font/fonts"),
  path.join(publicDir, "webjars/bootstrap-icons/1.13.1/font/fonts")
);

// 2. Generate worker/generated/timesheet-fragment.ts from timesheetMonth.html
fs.mkdirSync(generatedDir, { recursive: true });
const rawTimesheetHtml = fs.readFileSync(
  path.join(rootDir, "src/main/resources/templates/fragments/timesheetMonth.html"),
  "utf8"
);

// Extract from `<div th:fragment="content">` onwards
const fragStart = rawTimesheetHtml.indexOf('<div th:fragment="content">');
if (fragStart < 0) {
  throw new Error("Could not find th:fragment=\"content\" in timesheetMonth.html");
}
let fragHtml = rawTimesheetHtml
  .slice(fragStart)
  .replace('<div th:fragment="content">', "<div>")
  .replace('th:value="${yearMonthValue}"', 'value="__YEAR_MONTH_VALUE__"')
  .replace(
    'th:src="@{/js/timesheetMonth.js(v=${@environment.getProperty(\'app.asset-version\')})}"',
    'src="/js/timesheetMonth.js?v=__ASSET_VERSION__"'
  )
  .replace('th:inline="javascript"', "")
  .replace("/*[[${currentUserName}]]*/ 'user1'", "__CURRENT_USER_JSON__");

const fragmentTs = `// AUTO-GENERATED by scripts/build-assets.mjs — DO NOT EDIT MANUALLY
const TEMPLATE = ${JSON.stringify(fragHtml)};

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function renderTimesheetMonthFragment(
  yearMonthValue: string,
  currentUserName: string,
  assetVersion: string
): string {
  return TEMPLATE
    .replace("__YEAR_MONTH_VALUE__", escapeAttr(yearMonthValue))
    .replace("__ASSET_VERSION__", encodeURIComponent(assetVersion))
    .replace("__CURRENT_USER_JSON__", JSON.stringify(currentUserName));
}
`;
fs.writeFileSync(path.join(generatedDir, "timesheet-fragment.ts"), fragmentTs, "utf8");

// 3. Pre-process UNISS Excel template into worker/generated/uniss-template.ts
const xlsxPath = path.join(
  rootDir,
  "src/main/resources/2026年5月度UNISS勤務表(6桁社員番号＋氏名).xlsx"
);
const xlsxBuf = fs.readFileSync(xlsxPath);
const zipEntries = parseZip(xlsxBuf);

let sheet1Xml = "";
const staticEntries = [];

for (const entry of zipEntries) {
  if (entry.name === "xl/calcChain.xml") {
    // Omit calcChain.xml so Excel recalculates all formulas cleanly on open
    continue;
  }
  if (entry.name === "xl/worksheets/sheet1.xml") {
    sheet1Xml = entry.uncompressed.toString("utf8");
    continue;
  }

  let dataBuf = entry.uncompressed;
  if (entry.name === "[Content_Types].xml") {
    const updated = dataBuf
      .toString("utf8")
      .replace(/<Override[^>]*PartName="\/xl\/calcChain\.xml"[^>]*\/>/g, "");
    dataBuf = Buffer.from(updated, "utf8");
  } else if (entry.name === "xl/_rels/workbook.xml.rels") {
    const updated = dataBuf
      .toString("utf8")
      .replace(/<Relationship[^>]*Target="calcChain\.xml"[^>]*\/>/g, "");
    dataBuf = Buffer.from(updated, "utf8");
  } else if (entry.name === "xl/workbook.xml") {
    let wbXml = dataBuf.toString("utf8");
    if (wbXml.includes("<calcPr")) {
      wbXml = wbXml.replace(/<calcPr[^>]*\/>/, '<calcPr fullCalcOnLoad="1"/>');
    } else {
      wbXml = wbXml.replace("</workbook>", '<calcPr fullCalcOnLoad="1"/></workbook>');
    }
    dataBuf = Buffer.from(wbXml, "utf8");
  }

  const deflated = zlib.deflateRawSync(dataBuf, { level: 9 });
  staticEntries.push({
    name: entry.name,
    compressionMethod: 8,
    crc32: crc32(dataBuf),
    compressedSize: deflated.length,
    uncompressedSize: dataBuf.length,
    base64Data: deflated.toString("base64"),
  });
}

const unissTs = `// AUTO-GENERATED by scripts/build-assets.mjs — DO NOT EDIT MANUALLY
export interface PrecompressedZipEntry {
  name: string;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  base64Data: string;
}

export const UNISS_SHEET1_XML: string = ${JSON.stringify(sheet1Xml)};

export const UNISS_STATIC_ENTRIES: PrecompressedZipEntry[] = ${JSON.stringify(staticEntries, null, 2)};
`;
fs.writeFileSync(path.join(generatedDir, "uniss-template.ts"), unissTs, "utf8");

console.log("Built public/ assets and worker/generated/* successfully.");
