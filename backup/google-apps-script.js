/**
 * Discover Your Self (DYS) — Permanent Google Sheets Backup Webhook
 *
 * SETUP (2 minutes):
 * 1. Create a new Google Sheet (e.g. "DYS Registrations Backup").
 * 2. Open Extensions -> Apps Script.
 * 3. Delete any default code and paste this entire file.
 * 4. Optional: Set BACKUP_SECRET below (must match BACKUP_WEBHOOK_SECRET in Vercel env vars).
 * 5. Click Deploy -> New deployment -> Select type: Web app.
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 6. Copy the Web App URL (https://script.google.com/macros/s/.../exec)
 *    and set it as BACKUP_WEBHOOK_URL in Vercel Environment Variables (and local .env).
 */

const BACKUP_SECRET = ''; // Optional: set a shared secret string matching BACKUP_WEBHOOK_SECRET

const HEADERS = [
  'pass_id',
  'created_at_ist',
  'created_at_iso',
  'category_table',
  'full_name',
  'age',
  'whatsapp_number',
  'occupation',
  'institution_or_company',
  'degree_or_position',
  'branch',
  'marital_status',
  'gender',
  'quiz_score',
  'percentage',
  'paid_amount',
  'payment_mode',
  'utr_or_payment_id',
  'address',
  'language',
  'remarks'
];

function doGet() {
  return jsonResponse({ ok: true, service: 'DYS Google Sheets Backup Webhook' });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    const data = JSON.parse((e && e.postData && e.postData.contents) || '{}');

    if (BACKUP_SECRET && data.secret !== BACKUP_SECRET) {
      return jsonResponse({ ok: false, error: 'Unauthorized' });
    }

    if (!data.pass_id) {
      return jsonResponse({ ok: false, error: 'Missing pass_id' });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const rowValues = HEADERS.map(function (col) {
      return data[col] !== undefined && data[col] !== null ? String(data[col]) : '';
    });

    // 1. Save to Master_Backup sheet
    upsertRow(ss, 'Master_Backup', data.pass_id, rowValues);

    // 2. Save to Category sheet (e.g. DYS_male_student_Saturday1)
    const categoryName = String(data.category_table || 'DYS_male_student_Saturday1').slice(0, 99);
    upsertRow(ss, categoryName, data.pass_id, rowValues);

    return jsonResponse({ ok: true, pass_id: data.pass_id, category: categoryName });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function upsertRow(ss, sheetName, passId, rowValues) {
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
  }

  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    const passIds = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < passIds.length; i++) {
      if (String(passIds[i][0]).trim() === String(passId).trim()) {
        sheet.getRange(i + 2, 1, 1, rowValues.length).setValues([rowValues]);
        return;
      }
    }
  }

  sheet.appendRow(rowValues);
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
