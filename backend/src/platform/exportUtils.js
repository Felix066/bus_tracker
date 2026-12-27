// backend/src/platform/exportUtils.js
// Zero-dependency RFC-4180 CSV, OOXML Excel (.xlsx), and PKZIP (.zip) exporter.
// Uses only Node.js built-in zlib and crypto modules.

const zlib = require('zlib');
const crypto = require('crypto');

const DATASET_SCHEMA_VERSION = '2026.12.26-v1';

// Precompute CRC-32 lookup table (IEEE 802.3)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function xmlEscape(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Neutralize spreadsheet formula injection on untrusted string cells
 * while leaving valid numbers (e.g. -9.299, 76.615) completely untouched.
 */
function sanitizeCellString(val) {
  const s = String(val);
  if (/^[=@\t\r]/.test(s)) return `'${s}`;
  if (/^[+-]/.test(s) && Number.isNaN(Number(s))) return `'${s}`;
  return s;
}

function formatCellValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : '';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') return sanitizeCellString(JSON.stringify(val));
  return sanitizeCellString(val);
}

function csvEscape(val) {
  const str = formatCellValue(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serialize rows to RFC-4180 CSV string with stable column ordering.
 */
function toCsv(rows, columns) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const cols = Array.isArray(columns) && columns.length > 0
    ? columns
    : (safeRows[0] ? Object.keys(safeRows[0]) : []);
  if (cols.length === 0) return '';
  const header = cols.map(csvEscape).join(',');
  const lines = safeRows.map((row) => cols.map((col) => csvEscape(row ? row[col] : '')).join(','));
  return [header, ...lines].join('\r\n') + '\r\n';
}

/**
 * Build a valid PKZIP buffer from [{ name: string, content: Buffer|string }, ...].
 * Uses DEFLATE compression (method 8) via built-in zlib.
 */
function createZipBuffer(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(String(file.name).replace(/^\/+/, ''), 'utf8');
    const rawBuf = Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content ?? ''), 'utf8');
    const compressedBuf = zlib.deflateRawSync(rawBuf, { level: 6 });
    const checksum = crc32(rawBuf);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4);         // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8);          // method: DEFLATE
    localHeader.writeUInt16LE(0, 10);         // mod time
    localHeader.writeUInt16LE(0x5821, 12);    // mod date (neutral valid DOS date)
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);         // extra length

    localParts.push(localHeader, nameBuf, compressedBuf);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4);         // version made by
    centralHeader.writeUInt16LE(20, 6);         // version needed
    centralHeader.writeUInt16LE(0x0800, 8);     // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10);         // method: DEFLATE
    centralHeader.writeUInt16LE(0, 12);         // mod time
    centralHeader.writeUInt16LE(0x5821, 14);    // mod date
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);         // extra length
    centralHeader.writeUInt16LE(0, 32);         // comment length
    centralHeader.writeUInt16LE(0, 34);         // disk number
    centralHeader.writeUInt16LE(0, 36);         // internal attrs
    centralHeader.writeUInt32LE(0, 38);         // external attrs
    centralHeader.writeUInt32LE(offset, 42);    // local header offset

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/**
 * Parse a PKZIP buffer generated by createZipBuffer (for automated tests & verification).
 * Returns { [fileName]: Buffer }.
 */
function parseZipBuffer(zipBuf) {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('Invalid ZIP: EOCD not found.');
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  let ptr = zipBuf.readUInt32LE(eocdOffset + 16);
  const out = {};

  for (let i = 0; i < totalEntries; i++) {
    if (zipBuf.readUInt32LE(ptr) !== 0x02014b50) throw new Error('Invalid ZIP central header.');
    const method = zipBuf.readUInt16LE(ptr + 10);
    const expectedCrc = zipBuf.readUInt32LE(ptr + 16);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);
    const fileName = zipBuf.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8');

    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compData = zipBuf.slice(dataStart, dataStart + compSize);
    const rawData = method === 8 ? zlib.inflateRawSync(compData) : compData;

    if (crc32(rawData) !== expectedCrc) {
      throw new Error(`ZIP CRC mismatch on ${fileName}`);
    }
    out[fileName] = rawData;
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function colIndexToLetter(idx) {
  let n = idx + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/**
 * Build a minimal, standards-compliant OOXML Excel (.xlsx) workbook buffer.
 * Opens natively in Microsoft Excel, LibreOffice, Google Sheets & openpyxl/pandas.
 */
function toXlsxBuffer(sheetName, rows, columns) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const cols = Array.isArray(columns) && columns.length > 0
    ? columns
    : (safeRows[0] ? Object.keys(safeRows[0]) : ['empty']);
  const safeSheet = xmlEscape(String(sheetName || 'Dataset').replace(/[\\/?*[\]:]/g, '').slice(0, 31) || 'Dataset');

  const xmlRows = [];
  // Header row
  const headerCells = cols.map((col, cIdx) => {
    const ref = `${colIndexToLetter(cIdx)}1`;
    return `<c r="${ref}" t="inlineStr"><is><t>${xmlEscape(col)}</t></is></c>`;
  }).join('');
  xmlRows.push(`<row r="1">${headerCells}</row>`);

  // Data rows
  safeRows.forEach((row, rIdx) => {
    const excelRow = rIdx + 2;
    const cells = cols.map((col, cIdx) => {
      const ref = `${colIndexToLetter(cIdx)}${excelRow}`;
      const val = row ? row[col] : null;
      if (val === null || val === undefined || val === '') return '';
      if (typeof val === 'number' && Number.isFinite(val)) {
        return `<c r="${ref}"><v>${val}</v></c>`;
      }
      return `<c r="${ref}" t="inlineStr"><is><t>${xmlEscape(formatCellValue(val))}</t></is></c>`;
    }).join('');
    xmlRows.push(`<row r="${excelRow}">${cells}</row>`);
  });

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '</Types>';

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${safeSheet}" sheetId="1" r:id="rId1"/></sheets>` +
    '</workbook>';

  const workbookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '</Relationships>';

  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${xmlRows.join('')}</sheetData>` +
    '</worksheet>';

  return createZipBuffer([
    { name: '[Content_Types].xml', content: contentTypes },
    { name: '_rels/.rels', content: rootRels },
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: workbookRels },
    { name: 'xl/worksheets/sheet1.xml', content: sheetXml }
  ]);
}

function buildDatasetManifest({ institution, dateFrom, dateTo, datasets, datasetVersion }) {
  return {
    institution_id: institution.id,
    institution_name: institution.institution_name,
    institution_code: institution.institution_code || null,
    export_date: new Date().toISOString(),
    exported_date_range: {
      from: dateFrom || null,
      to: dateTo || null
    },
    counts: {
      trips: (datasets.trips || []).length,
      gps_tracking_history: (datasets.gps_tracking_history || []).length,
      trip_analytics: (datasets.trip_analytics || []).length,
      routes: (datasets.routes || []).length,
      route_stops: (datasets.route_stops || []).length,
      stop_arrivals: (datasets.stop_arrivals || []).length
    },
    number_of_trips: (datasets.trips || []).length,
    number_of_gps_records: (datasets.gps_tracking_history || []).length,
    number_of_routes: (datasets.routes || []).length,
    number_of_stop_arrivals: (datasets.stop_arrivals || []).length,
    dataset_version: datasetVersion || `v-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`,
    database_schema_version: DATASET_SCHEMA_VERSION,
    join_keys: {
      trips_to_gps: 'trips.id = gps_tracking_history.trip_id AND trips.institution_id = gps_tracking_history.institution_id',
      trips_to_analytics: 'trips.id = trip_analytics.trip_id AND trips.institution_id = trip_analytics.institution_id',
      trips_to_stop_arrivals: 'trips.id = stop_arrivals.trip_id AND trips.institution_id = stop_arrivals.institution_id',
      routes_to_stops: 'routes.id = route_stops.route_id AND routes.institution_id = route_stops.institution_id'
    },
    isolation_policy: 'single_institution_only_no_cross_tenant_mixing'
  };
}

const ENC_MAGIC = Buffer.from('WIMBENC1', 'ascii'); // 8-byte envelope header
const ENC_SALT_LEN = 16;
const ENC_IV_LEN = 12;
const ENC_TAG_LEN = 16;
const ENC_MIN_PASSPHRASE_LEN = 12;

/**
 * Encrypt a buffer using AES-256-GCM + scrypt key derivation.
 * Envelope format: [WIMBENC1(8)][salt(16)][iv(12)][authTag(16)][ciphertext]
 */
function encryptBufferAes256Gcm(plainBuffer, passphrase) {
  const secret = String(passphrase || '');
  if (secret.length < ENC_MIN_PASSPHRASE_LEN) {
    throw new Error(`Encryption passphrase must be at least ${ENC_MIN_PASSPHRASE_LEN} characters.`);
  }
  const input = Buffer.isBuffer(plainBuffer) ? plainBuffer : Buffer.from(String(plainBuffer ?? ''), 'utf8');
  const salt = crypto.randomBytes(ENC_SALT_LEN);
  const iv = crypto.randomBytes(ENC_IV_LEN);
  const key = crypto.scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 });

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([ENC_MAGIC, salt, iv, authTag, ciphertext]);
}

/**
 * Decrypt an AES-256-GCM envelope produced by encryptBufferAes256Gcm.
 */
function decryptBufferAes256Gcm(encBuffer, passphrase) {
  const secret = String(passphrase || '');
  const buf = Buffer.isBuffer(encBuffer) ? encBuffer : Buffer.from(encBuffer);
  const headerLen = ENC_MAGIC.length + ENC_SALT_LEN + ENC_IV_LEN + ENC_TAG_LEN;
  if (buf.length < headerLen || !buf.slice(0, ENC_MAGIC.length).equals(ENC_MAGIC)) {
    throw new Error('Invalid encrypted archive format.');
  }
  let pos = ENC_MAGIC.length;
  const salt = buf.slice(pos, pos + ENC_SALT_LEN); pos += ENC_SALT_LEN;
  const iv = buf.slice(pos, pos + ENC_IV_LEN); pos += ENC_IV_LEN;
  const authTag = buf.slice(pos, pos + ENC_TAG_LEN); pos += ENC_TAG_LEN;
  const ciphertext = buf.slice(pos);

  const key = crypto.scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

const E2E_MAGIC = Buffer.from('WIMBE2E1', 'ascii'); // 8-byte ECDH+AES-GCM header
const E2E_HKDF_INFO = Buffer.from('wimb-superadmin-export-e2e-v1', 'utf8');

/**
 * Encrypt a buffer for an authenticated Super Admin browser using ephemeral
 * ECDH (P-256) + HKDF-SHA-256 + AES-256-GCM (forward-secret, zero passphrase).
 * Envelope: [WIMBE2E1(8)][salt(16)][iv(12)][ciphertext][authTag(16)]
 * (authTag is appended to ciphertext so browser Web Crypto subtle.decrypt reads it directly.)
 */
function encryptBufferEcdhP256(plainBuffer, clientPubSpkiBase64) {
  const b64 = String(clientPubSpkiBase64 || '').trim();
  if (!b64) throw new Error('Missing X-Client-Public-Key header.');
  const clientPubDer = Buffer.from(b64, 'base64');
  let clientPubKey;
  try {
    clientPubKey = crypto.createPublicKey({ key: clientPubDer, format: 'der', type: 'spki' });
  } catch (e) {
    throw new Error('Invalid X-Client-Public-Key (expected SPKI DER base64).');
  }
  if (clientPubKey.asymmetricKeyType !== 'ec' || clientPubKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Client public key must use ECDH curve P-256 (prime256v1).');
  }

  const serverKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const sharedSecret = crypto.diffieHellman({ privateKey: serverKeys.privateKey, publicKey: clientPubKey });
  const salt = crypto.randomBytes(ENC_SALT_LEN);
  const iv = crypto.randomBytes(ENC_IV_LEN);
  const aesKey = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, salt, E2E_HKDF_INFO, 32));

  const input = Buffer.isBuffer(plainBuffer) ? plainBuffer : Buffer.from(String(plainBuffer ?? ''), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    envelope: Buffer.concat([E2E_MAGIC, salt, iv, ciphertext, authTag]),
    serverPublicKeyBase64: serverKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    algorithm: 'ECDH-P256-AES-256-GCM'
  };
}

module.exports = {
  DATASET_SCHEMA_VERSION,
  ENC_MIN_PASSPHRASE_LEN,
  sha256Hex,
  toCsv,
  toXlsxBuffer,
  createZipBuffer,
  parseZipBuffer,
  buildDatasetManifest,
  encryptBufferAes256Gcm,
  decryptBufferAes256Gcm,
  encryptBufferEcdhP256
};
