// Runs apps-script/Code.gs in a Node VM against an in-memory spreadsheet.
// Run: node --test tests/code.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const isDate = (v) => Object.prototype.toString.call(v) === '[object Date]';
const CODE = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');

function makeSheet(name, rows, sheetsRef) {
  const data = rows.map((r) => r.slice());
  const sheet = {
    name, data, validation: null, frozen: 0,
    getName: () => sheet.name,
    setName(n) {
      if (sheetsRef) {
        delete sheetsRef[sheet.name];
        sheetsRef[n] = sheet;
      }
      sheet.name = n;
      return sheet;
    },
    getLastRow: () => {
      for (let i = data.length - 1; i >= 0; i--) if (data[i].some((c) => c !== '' && c != null)) return i + 1;
      return 0;
    },
    getMaxColumns: () => Math.max(14, ...data.map((r) => r.length)),
    getLastColumn: () => Math.max(0, ...data.map((r) => r.length)),
    insertColumnAfter(colPos) {
      data.forEach((r) => {
        while (r.length < colPos) r.push('');
        r.splice(colPos, 0, '');
      });
    },
    copyTo() {
      const tempName = 'Copy of ' + sheet.name;
      const cloned = makeSheet(tempName, data.map((r) => r.slice()), sheetsRef);
      if (sheetsRef) sheetsRef[tempName] = cloned;
      return cloned;
    },
    getRange(row, col, numRows = 1, numCols = 1) {
      const range = {
        getValues: () => Array.from({ length: numRows }, (_, i) =>
          Array.from({ length: numCols }, (_, j) => (data[row - 1 + i] || [])[col - 1 + j] ?? '')),
        setValues(values) {
          values.forEach((r, i) => r.forEach((v, j) => {
            while (data.length < row + i) data.push([]);
            data[row - 1 + i][col - 1 + j] = v;
          }));
          return range;
        },
        setValue(v) { return range.setValues(Array.from({ length: numRows }, () => Array(numCols).fill(v))); },
        clearContent() { return range.setValue(''); },
        copyTo() { return range; },
        setFontWeight: () => range,
        setDataValidation(rule) { sheet.validation = rule; return range; },
        getSheet: () => sheet, getColumn: () => col, getRow: () => row, getNumRows: () => numRows,
      };
      return range;
    },
    appendRow(r) { data.splice(sheet.getLastRow(), 0, r.slice()); },
    setFrozenRows(n) { sheet.frozen = n; },
  };
  return sheet;
}

const MASTER_HEADER = ['Admission ID', 'Patient name', 'Hospital record number', 'Age at referral', 'Sex',
  'ER / hospital admission date', 'Referral date', 'Hospital end date', 'Hospital stay (days)', 'Days to referral',
  'Ward / room', 'Referring staff / doctor', 'GCS at referral', 'Diagnosis', 'Hospital outcome',
  'Brain death declared', 'Brain death date / time', 'Family approached', 'DNR decision', 'Donation consent',
  'Organs retrieved', 'Retrieval date', 'Recipient hospital', 'Non-donation reason', 'Case notes', 'Data checks'];

function setup({ masterRows = 3, formulaRows = 5, mailFails = false, nowYear = 2026, donors = null, donorZone = 'Asia/Manila' } = {}) {
  const rows = [MASTER_HEADER];
  for (let i = 1; i <= masterRows; i++) {
    const r = Array(26).fill('');
    r[0] = 'PMOD-2026-' + String(i * 2).padStart(4, '0');
    r[1] = 'Existing ' + i; r[8] = '=FORMULA'; r[9] = '=FORMULA'; r[25] = '=CHECK';
    rows.push(r);
  }
  for (let i = 0; i < formulaRows; i++) {
    const r = Array(26).fill(''); r[8] = '=FORMULA'; r[9] = '=FORMULA'; r[25] = '=CHECK'; rows.push(r);
  }
  const sheets = {};
  const master = makeSheet('Master 2026', rows, sheets);
  sheets['Master 2026'] = master;
  const mails = [];
  const events = [];
  const errors = [];
  const donorSheets = {};
  Object.entries(donors || {}).forEach(([n, r]) => {
    const s = makeSheet(n, r);
    const original = s.getRange;
    s.getRange = (...a) => { events.push('read:' + n); return original(...a); };
    donorSheets[n] = s;
  });
  const donorBook = { getSheetByName: (n) => donorSheets[n] || null, getSpreadsheetTimeZone: () => donorZone };
  const lockState = { tryOk: true, held: false };
  const book = {
    getSheetByName: (n) => sheets[n] || null,
    insertSheet: (n) => (sheets[n] = makeSheet(n, [], sheets)),
    getUrl: () => 'https://docs.google.com/spreadsheets/d/TEST/edit',
  };
  const rule = { list: null };
  const ctx = {
    console: { error(m) { errors.push(String(m)); }, log() {} },
    Logger: { log() {} },
    SpreadsheetApp: {
      CopyPasteType: { PASTE_FORMAT: 'PASTE_FORMAT' },
      getActiveSpreadsheet: () => book, openById: (id) => { if (id !== 'DONOR') return book; events.push('open:' + lockState.held); return donorBook; }, flush() {},
      newDataValidation: () => ({ requireValueInList(l) { rule.list = l; return this; }, setAllowInvalid() { return this; }, build: () => rule }),
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k === 'SITE_URL' ? 'https://example.org/referral/' : k === 'DONOR_SHEET_ID' && donors ? 'DONOR' : null) }) },
    LockService: { getScriptLock: () => ({ waitLock() { lockState.held = true; }, tryLock() { lockState.held = lockState.tryOk; return lockState.tryOk; }, releaseLock() { lockState.held = false; } }) },
    MailApp: {
      sendEmail(o) { if (mailFails) throw new Error('quota'); mails.push(o); events.push('mail'); },
      getRemainingDailyQuota: () => 100,
    },
    Utilities: {
      formatDate: (d, tz, fmt) => (fmt === 'yyyy' ? String(nowYear)
        : fmt === 'yyyy-MM-dd' ? new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
          : d.toISOString()),
    },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (s) => ({ setMimeType: () => ({ body: JSON.parse(s) }) }) },
  };
  vm.createContext(ctx);
  vm.runInContext(CODE, ctx);
  const post = (body) => ctx.doPost({ postData: { contents: JSON.stringify(body) } }).body;
  return { ctx, master, sheets, mails, post, events, errors, lockState };
}

const VALID = {
  patient_name: 'Juan Dela Cruz', hrn: '0012345', age: '45', sex: 'Male', hospital: 'Davao Doctors Hospital',
  ward: 'ICU 3', admission_date: '2026-11-02', gcs: '3', diagnosis: 'Acute CVD bleed',
  brain_death: 'Yes', brain_death_datetime: '2026-11-05T15:40', ventilator: 'Yes',
  doctor_name: 'Dr. Maria Santos', prc: '0123456', doctor_email: 'MSantos@Example.com',
  contact_number: '0917 123 4567', notes: '', raw_text: 'Name: Juan',
};

test('submit writes first empty row, next ID, and leaves formula columns alone', () => {
  const { master, sheets, post } = setup();
  const res = post({ action: 'submit', source: 'chat', referral: VALID });
  assert.equal(res.ok, true);
  assert.equal(res.admissionId, 'PMOD-2026-0007');
  assert.match(res.reference, /^SHR-[A-Z0-9]{6}$/);
  const row = master.data[4];
  assert.equal(row[0], 'PMOD-2026-0007');
  assert.equal(row[1], 'Juan Dela Cruz');
  assert.equal(row[2], "'0012345");
  assert.equal(row[3], 45);
  assert.equal(row[4], 'Male');
  assert.ok(isDate(row[5]));
  assert.equal(row[8], '=FORMULA');
  assert.equal(row[9], '=FORMULA');
  assert.equal(row[26], '=CHECK');
  assert.equal(master.data[0][21], 'Tissues donated');
  assert.equal(row[11], 'Dr. Maria Santos (PRC 0123456)');
  assert.equal(row[12], 3);
  assert.equal(row[14], 'Needs review');
  assert.equal(row[15], 'Yes');
  assert.equal(row[16].getHours(), 15);
  assert.equal(row[17], 'Unknown');
  assert.match(row[25], /Web referral SHR-.*chat reader/);
  assert.match(row[25], /Referring hospital: Davao Doctors Hospital/);
  assert.equal(master.data.length, 9, 'no row appended below formula rows');
  const web = sheets['Web Referrals'];
  assert.equal(web.data[1][0], res.reference);
  assert.equal(web.data[1][10], 'Received');
  assert.equal(web.data[1][12], 'Sent');
  assert.equal(web.data[1][13], 'Sent');
});

test('team email carries the transcribed row and doctor gets a thank-you', () => {
  const { post, mails } = setup();
  const res = post({ action: 'submit', referral: VALID });
  assert.equal(mails.length, 2);
  const team = mails[0];
  assert.equal(team.to, 'almanalaysay93@gmail.com,share@spmcdvo.net');
  assert.match(team.subject, /DECLARED BRAIN DEATH/);
  assert.match(team.htmlBody, /Patient name \(B\)/);
  assert.match(team.htmlBody, /Juan Dela Cruz/);
  assert.match(team.htmlBody, /Needs review/);
  const thanks = mails[1];
  assert.equal(thanks.to, 'msantos@example.com');
  assert.match(thanks.htmlBody, /Thank you, Dr\. Maria Santos/);
  assert.match(thanks.htmlBody, /We received your referral/);
  assert.match(thanks.htmlBody, /Davao Doctors Hospital/);
  assert.ok(!thanks.htmlBody.includes('Today that doctor was you'));
  assert.ok(thanks.htmlBody.includes('https://example.org/referral/status.html?ref=' + res.reference));
});

test('no doctor email means no thank-you email', () => {
  const { post, mails } = setup();
  const res = post({ action: 'submit', referral: { ...VALID, doctor_email: '' } });
  assert.equal(res.ok, true);
  assert.equal(res.thankYouEmail, 'Not requested');
  assert.equal(mails.length, 1);
});

test('missing required fields and bad values are refused without writing', () => {
  const { master, post } = setup();
  const before = JSON.stringify(master.data);
  const res = post({ action: 'submit', referral: { ...VALID, patient_name: '', doctor_name: ' ', gcs: '22', doctor_email: 'nope' } });
  assert.equal(res.ok, false);
  assert.deepEqual(res.fields.sort(), ['doctor_email', 'doctor_name', 'gcs', 'patient_name']);
  assert.equal(JSON.stringify(master.data), before);
});

test('impossible dates are refused', () => {
  const { post } = setup();
  assert.equal(post({ action: 'submit', referral: { ...VALID, admission_date: '2026-02-30' } }).ok, false);
});

test('HTML in fields is escaped in emails', () => {
  const { post, mails } = setup();
  post({ action: 'submit', referral: { ...VALID, diagnosis: '<script>x</script>' } });
  assert.ok(!mails[0].htmlBody.includes('<script>'));
  assert.ok(mails[0].htmlBody.includes('&lt;script&gt;'));
});

test('mail failure still saves the referral and records Failed', () => {
  const { post, sheets } = setup({ mailFails: true });
  const res = post({ action: 'submit', referral: VALID });
  assert.equal(res.ok, true);
  assert.equal(sheets['Web Referrals'].data[1][12], 'Failed');
});

test('status lookup returns status only, never patient data', () => {
  const { post, sheets } = setup();
  const res = post({ action: 'submit', referral: VALID });
  sheets['Web Referrals'].data[1][10] = 'Coordinator en route';
  const st = post({ action: 'status', reference: res.reference.toLowerCase() });
  assert.equal(st.ok, true);
  assert.equal(st.status, 'Coordinator en route');
  assert.ok(!JSON.stringify(st).includes('Juan'));
  assert.equal(post({ action: 'status', reference: 'SHR-ZZZZZZ' }).ok, false);
  assert.equal(post({ action: 'status', reference: 'bad' }).ok, false);
});

test('second referral gets the next ID and the next empty row', () => {
  const { master, post } = setup();
  post({ action: 'submit', referral: VALID });
  const res = post({ action: 'submit', referral: { ...VALID, patient_name: 'Second' } });
  assert.equal(res.admissionId, 'PMOD-2026-0008');
  assert.equal(master.data[5][1], 'Second');
});

test('honeypot submit writes nothing', () => {
  const { master, post, mails } = setup();
  const before = JSON.stringify(master.data);
  assert.equal(post({ action: 'submit', website: 'spam', referral: VALID }).ok, true);
  assert.equal(JSON.stringify(master.data), before);
  assert.equal(mails.length, 0);
});

test('onEdit stamps status time only for the status column', () => {
  const { ctx, post, sheets } = setup();
  post({ action: 'submit', referral: VALID });
  const web = sheets['Web Referrals'];
  web.data[1][11] = 'old';
  ctx.onEdit({ range: web.getRange(2, 11) });
  assert.ok(isDate(web.data[1][11]));
  web.data[1][11] = 'old';
  ctx.onEdit({ range: web.getRange(2, 3) });
  assert.equal(web.data[1][11], 'old');
});

test('long pasted referral is kept up to 20000 characters', () => {
  const { master, post } = setup();
  const raw = 'NAME: SANTOS, PEDRO\n' + 'x'.repeat(15000);
  post({ action: 'submit', referral: { ...VALID, raw_text: raw } });
  assert.ok(master.data[4][25].includes(raw), 'full pasted text in Case notes');
  const over = 'y'.repeat(25000);
  post({ action: 'submit', referral: { ...VALID, raw_text: over } });
  assert.ok(!master.data[5][25].includes(over));
  assert.ok(master.data[5][25].includes('y'.repeat(20000)));
});

test('both emails show the clinical notes and the referral as sent', () => {
  const { post, mails } = setup();
  const raw = 'Good evening doctors!\nNAME: SANTOS, PEDRO\nNEURO PE:\nFixed dilated pupils';
  post({ action: 'submit', referral: { ...VALID, notes: 'NIHSS: 35\nBrainstem: Fixed dilated pupils', raw_text: raw } });
  const [team, thanks] = mails;
  for (const m of [team, thanks]) {
    assert.match(m.htmlBody, /Clinical notes/);
    assert.match(m.htmlBody, /NIHSS: 35/);
    assert.match(m.htmlBody, /Referral as sent/);
    assert.ok(m.htmlBody.includes('Good evening doctors!\nNAME: SANTOS, PEDRO'), 'line breaks kept');
    assert.match(m.body, /Referral as sent/);
  }
  assert.match(thanks.htmlBody, /Acute CVD bleed/);
});

test('find returns referrals by reference, PRC or email without patient details', () => {
  const { post } = setup();
  const a = post({ action: 'submit', referral: VALID });
  post({ action: 'submit', referral: { ...VALID, patient_name: 'Second' } });
  const byRef = post({ action: 'find', identity: a.reference.toLowerCase() });
  assert.equal(byRef.ok, true);
  assert.equal(byRef.referrals.length, 1);
  assert.equal(byRef.identifiedBy, 'reference');
  const byPrc = post({ action: 'find', identity: '0123456' });
  assert.equal(byPrc.referrals.length, 2);
  const byEmail = post({ action: 'find', identity: 'MSANTOS@example.com' });
  assert.equal(byEmail.referrals.length, 2);
  assert.ok(!JSON.stringify(byPrc).includes('Juan'), 'no patient name');
  assert.ok(!JSON.stringify(byPrc).includes('Second'));
  assert.equal(post({ action: 'find', identity: '9999999' }).ok, false);
  assert.equal(post({ action: 'find', identity: 'hello' }).ok, false);
});

test('update writes allowed columns, appends notes, logs and emails', () => {
  const { master, sheets, mails, post } = setup();
  const a = post({ action: 'submit', referral: { ...VALID, brain_death: 'No', brain_death_datetime: '' } });
  mails.length = 0;
  const res = post({ action: 'update', reference: a.reference, identity: '0123456', update: {
    brain_death: 'Yes', brain_death_datetime: '2026-11-07T14:00', gcs: '3', ward: 'ICU 5',
    expired: true, expired_datetime: '2026-11-08T09:30', dnr: true, note: 'Family informed.',
    raw_text: 'Update: declared BD 11/7 2PM',
  } });
  assert.equal(res.ok, true);
  const row = master.data[4];
  assert.equal(row[10], 'ICU 5');
  assert.equal(row[12], 3);
  assert.equal(row[15], 'Yes');
  assert.equal(row[16].getHours(), 14);
  assert.equal(row[14], 'Expired');
  assert.equal(row[7].getHours(), 9);
  assert.equal(row[18], 'Yes');
  assert.equal(row[8], '=FORMULA', 'formula column untouched');
  assert.equal(row[26], '=CHECK', 'Data checks formula untouched');
  assert.match(row[25], /Web referral SHR-/, 'earlier notes kept');
  assert.match(row[25], /Update .* identified by PRC/);
  assert.match(row[25], /Note: Family informed\./);
  assert.equal(sheets['Web Referrals'].data[1][10], 'Under review');
  const log = sheets['Referral Updates'];
  assert.equal(log.data[1][1], a.reference);
  assert.match(log.data[1][4], /Brain death declared \(P\): No -> Yes/);
  assert.equal(log.data[1][6], 'Sent');
  assert.equal(mails.length, 2);
  assert.match(mails[0].subject, /UPDATE - PATIENT EXPIRED/);
  assert.match(mails[0].htmlBody, /Family informed\./);
  assert.equal(mails[1].to, 'msantos@example.com');
  assert.match(mails[1].subject, /Update received/);
});

test('update is refused when the identity belongs to another referral or nothing changed', () => {
  const { master, post } = setup();
  const a = post({ action: 'submit', referral: VALID });
  const before = JSON.stringify(master.data);
  const wrong = post({ action: 'update', reference: a.reference, identity: '7654321', update: { note: 'x' } });
  assert.equal(wrong.ok, false);
  const other = post({ action: 'update', reference: a.reference, identity: 'someone@else.com', update: { note: 'x' } });
  assert.equal(other.ok, false);
  const empty = post({ action: 'update', reference: a.reference, identity: a.reference, update: {} });
  assert.equal(empty.ok, false);
  const bad = post({ action: 'update', reference: a.reference, identity: a.reference, update: { gcs: '22' } });
  assert.deepEqual(bad.fields, ['gcs']);
  assert.equal(JSON.stringify(master.data), before);
  assert.equal(post({ action: 'update', reference: a.reference, identity: a.reference, update: { note: 'ok' } }).ok, true);
});

test('web app transcribes and updates in the right yearly tab (2027..2035) with Tissues donated at col V', () => {
  const { ctx, sheets, mails, post } = setup({ nowYear: 2027 });
  ctx.setup();
  for (let y = 2027; y <= 2035; y++) {
    assert.ok(sheets['Master ' + y], 'Master ' + y + ' created');
    assert.equal(sheets['Master ' + y].data[0][21], 'Tissues donated');
    assert.equal(sheets['Master ' + y].data[1][8], '=FORMULA');
    assert.equal(sheets['Master ' + y].data[1][26], '=CHECK');
  }
  const res = post({
    action: 'submit', source: 'chat',
    referral: { ...VALID, organs_donated: 'Kidneys', tissues_donated: 'Corneas' }
  });
  assert.equal(res.ok, true);
  assert.equal(res.masterTab, 'Master 2027');
  assert.equal(res.admissionId, 'PMOD-2027-0001');
  const row27 = sheets['Master 2027'].data[1];
  assert.equal(row27[0], 'PMOD-2027-0001');
  assert.equal(row27[20], 'Kidneys');
  assert.equal(row27[21], 'Corneas');
  assert.equal(row27[26], '=CHECK');
  assert.match(mails[0].htmlBody, /Master 2027/);

  const upd = post({
    action: 'update', reference: res.reference, identity: '0123456',
    update: { ward: 'ICU 9', note: 'Transferred in 2027' }
  });
  assert.equal(upd.ok, true);
  assert.equal(sheets['Master 2027'].data[1][10], 'ICU 9');
  assert.match(sheets['Master 2027'].data[1][25], /Transferred in 2027/);
  assert.equal(sheets['Master 2027'].data[1][26], '=CHECK');
});

/** Adds a Master 2027 tab with the live layout: "Doctor's department" sits after the referring doctor. */
function add2027(env, change = (h) => h) {
  const head = MASTER_HEADER.slice();
  head.splice(21, 0, 'Tissues donated');
  head.splice(12, 0, "Doctor's department");
  const header = change(head);
  const blank = () => header.map((h) => (['Hospital stay (days)', 'Days to referral', 'Data checks'].includes(h) ? '=F' : ''));
  const sheet = makeSheet('Master 2027', [header, blank(), blank()], env.sheets);
  env.sheets['Master 2027'] = sheet;
  return { sheet, cell: (row, h) => sheet.data[row - 1][header.indexOf(h)] };
}

test('an extra Master column does not shift the values of a new referral or an update', () => {
  const env = setup({ nowYear: 2027 });
  const { cell } = add2027(env);
  const res = env.post({ action: 'submit', source: 'form', referral: { ...VALID, organs_donated: 'Kidneys', tissues_donated: 'Corneas' } });
  assert.equal(res.masterTab, 'Master 2027');
  const expected = {
    'Admission ID': 'PMOD-2027-0001', 'Patient name': 'Juan Dela Cruz', 'Hospital record number': "'0012345", 'Age at referral': 45,
    Sex: 'Male', 'Ward / room': 'ICU 3', 'Referring staff / doctor': 'Dr. Maria Santos (PRC 0123456)', "Doctor's department": '',
    'GCS at referral': 3, Diagnosis: 'Acute CVD bleed', 'Hospital outcome': 'Needs review', 'Brain death declared': 'Yes',
    'Family approached': 'Unknown', 'DNR decision': 'Unknown', 'Donation consent': 'Unknown', 'Organs retrieved': 'Kidneys',
    'Tissues donated': 'Corneas', 'Retrieval date': '', 'Recipient hospital': '', 'Non-donation reason': '',
    'Hospital stay (days)': '=F', 'Days to referral': '=F', 'Data checks': '=F',
  };
  Object.entries(expected).forEach(([h, v]) => assert.equal(cell(2, h), v, h));
  assert.ok(isDate(cell(2, 'Brain death date / time')));
  assert.match(cell(2, 'Case notes'), /Referring hospital: Davao Doctors Hospital/);
  assert.match(env.mails[0].htmlBody, /GCS at referral \(N\)/);
  assert.doesNotMatch(env.mails[0].htmlBody, /Case notes \(/);

  const upd = env.post({ action: 'update', reference: res.reference, identity: '0123456',
    update: { ward: 'ICU 9', gcs: '4', brain_death: 'No', expired: true, expired_datetime: '2027-01-05T10:00', dnr: true, note: 'Second look' } });
  assert.equal(upd.ok, true);
  const after = { 'Ward / room': 'ICU 9', 'GCS at referral': 4, 'Brain death declared': 'No', 'Hospital outcome': 'Expired',
    'DNR decision': 'Yes', "Doctor's department": '', Diagnosis: 'Acute CVD bleed', 'Family approached': 'Unknown', 'Data checks': '=F' };
  Object.entries(after).forEach(([h, v]) => assert.equal(cell(2, h), v, h));
  assert.ok(isDate(cell(2, 'Hospital end date')));
  assert.match(cell(2, 'Case notes'), /Second look/);
  assert.match(cell(2, 'Case notes'), /GCS \(N\): 4/);
});

test('a value whose column is missing goes to the case notes', () => {
  const env = setup({ nowYear: 2027 });
  const { cell } = add2027(env, (h) => h.map((x) => (x === 'Diagnosis' ? 'Dx' : x)));
  assert.equal(env.post({ action: 'submit', source: 'form', referral: VALID }).ok, true);
  assert.equal(cell(2, 'Dx'), '');
  assert.match(cell(2, 'Case notes'), /Diagnosis: Acute CVD bleed/);
});

test('the donor recheck reads name and sex by header', () => {
  const env = setup({ nowYear: 2027 });
  add2027(env, (h) => { const x = h.filter((n) => n !== 'Sex'); x.push('Sex'); return x; });
  const res = env.post({ action: 'submit', source: 'form', referral: VALID });
  const found = env.ctx.masterPatients_(env.ctx.book_(), [res.admissionId])[res.admissionId];
  assert.equal(found.name, 'Juan Dela Cruz');
  assert.equal(found.sex, 'Male');
});

/* ---------- Donor check ---------- */

const CASES = JSON.parse(readFileSync(new URL('./fixtures/donor-match.json', import.meta.url), 'utf8'));
const WEB_HEAD = ['Timestamp', 'Full Name', 'Birthday', 'Sex', 'Organs'];
const FORM_HEAD = ['Timestamp', 'Full Name (First Name, Middle Name, Last Name)', 'Birthday', 'Sex', 'I wish to donate after my death my:'];
const MANILA_BIRTH = () => new Date('1980-01-24T16:00:00Z'); // 1980-01-25 00:00 in Manila
const donorRow = (o = {}) => ['', o.name ?? 'JUAN DELA CRUZ', o.birth ?? MANILA_BIRTH(), o.sex ?? 'Male', o.choices ?? 'Kidneys'];
const twoTabs = (web = [], form = []) => ({ 'Web Sign-ups': [WEB_HEAD, ...web], 'Form Responses 1': [FORM_HEAD, ...form] });
const REF = { ...VALID, age: '46', referral_date: '2026-11-24' };
const send = (s, extra = {}) => s.post({ action: 'submit', referral: { ...REF, ...extra } });

for (const c of CASES) {
  test('donor rule: ' + c.label, () => {
    const { ctx } = setup();
    assert.equal(ctx.donorMatches_({ name: c.name, sex: c.sex, age: c.age, on: c.on },
      { name: c.donor_name, sex: c.donor_sex, birthday: c.birthday, choices: c.choices }), c.public);
  });
}

test('AC001 and AC004: a match in either tab alerts on submit and status, with a boolean only', () => {
  for (const donors of [twoTabs([donorRow()]), twoTabs([], [donorRow()])]) {
    const s = setup({ donors });
    const res = send(s);
    assert.deepEqual(Object.keys(res).sort(), ['admissionId', 'donorAlert', 'masterTab', 'ok', 'reference', 'status', 'thankYouEmail']);
    assert.equal(res.donorAlert, true);
    const st = s.post({ action: 'status', reference: res.reference });
    assert.deepEqual(Object.keys(st).sort(), ['donorAlert', 'ok', 'reference', 'status', 'submittedAt', 'updatedAt']);
    assert.equal(st.donorAlert, true);
    assert.equal(s.sheets['Web Referrals'].data[0][14], 'Donor alert');
  }
});

test('AC002, AC005 and AC015: no match, None, and None conflict give no public alert', () => {
  for (const o of [{ name: 'Juan B. Dela Cruz' }, { sex: 'Female' }, { choices: 'None' }, { choices: 'None, Kidneys' }]) {
    const s = setup({ donors: twoTabs([donorRow(o)]) });
    const res = send(s);
    assert.equal(res.donorAlert, false);
    assert.equal(s.post({ action: 'status', reference: res.reference }).donorAlert, false);
  }
});

test('AC003: donor, header, lock and write errors still save the referral', () => {
  const broken = [
    (s) => { s.ctx.SpreadsheetApp.openById = () => { throw new Error('Juan Dela Cruz secret'); }; },
    (s) => { s.lockState.tryOk = false; },
    (s) => { s.ctx.storeDonorFlag_ = () => { throw new Error('write'); }; },
  ];
  for (const b of broken) {
    const s = setup({ donors: twoTabs([donorRow()]) });
    b(s);
    const res = send(s);
    assert.equal(res.ok, true);
    assert.equal(res.donorAlert, false);
    assert.ok(!s.errors.join().includes('Juan'));
    assert.equal(s.post({ action: 'status', reference: res.reference }).donorAlert, false);
  }
  for (const donors of [{ 'Web Sign-ups': [WEB_HEAD] }, { ...twoTabs(), 'Web Sign-ups': [['Name'], ['x']] }]) {
    const s = setup({ donors });
    assert.equal(send(s).donorAlert, false);
    assert.match(s.errors[0], /^DONOR_(TAB|HEADER)_MISSING$/);
  }
});

test('AC007: an older row, a 14-column sheet, a foreign header and a foreign value give false', () => {
  const s = setup();
  const res = send(s);
  const web = s.sheets['Web Referrals'];
  const status = () => s.post({ action: 'status', reference: res.reference }).donorAlert;
  assert.equal(web.getMaxColumns(), 14);
  assert.equal(status(), false);
  web.data[0][14] = 'Staff notes'; web.data[1][14] = 'Possible';
  assert.equal(status(), false);
  assert.equal(s.ctx.storeDonorFlag_(res.reference), false);
  web.data[0][14] = 'Donor alert'; web.data[1][14] = 'possible';
  assert.equal(status(), false);
});

test('a row that moves before the flag write is found by reference', () => {
  const s = setup();
  const a = send(s); const b = send(s);
  const web = s.sheets['Web Referrals'];
  [web.data[1], web.data[2]] = [web.data[2], web.data[1]];
  assert.equal(s.ctx.storeDonorFlag_(a.reference), true);
  assert.equal(s.post({ action: 'status', reference: a.reference }).donorAlert, true);
  assert.equal(s.post({ action: 'status', reference: b.reference }).donorAlert, false);
  assert.equal(s.ctx.storeDonorFlag_('SHR-ZZZZZZ'), false);
});

test('AC010: both emails go first, unchanged, and no lock is held during the donor read', () => {
  const hit = setup({ donors: twoTabs([donorRow()]) });
  const miss = setup();
  hit.ctx.newReference_ = miss.ctx.newReference_ = () => 'SHR-AAAAAA';
  send(hit); send(miss);
  assert.deepEqual(hit.events.slice(0, 3), ['mail', 'mail', 'open:false']);
  const content = (m) => m.map((x) => [x.to, x.subject, x.body, x.htmlBody].join('|')).join('||').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T');
  assert.equal(content(hit.mails), content(miss.mails));
});

test('AC012: the second tab is not read after 5 seconds', () => {
  const s = setup({ donors: twoTabs([donorRow({ name: 'Other Person' })], [donorRow()]) });
  // One header read and three column reads finish the first tab.
  s.ctx.nowMs_ = () => (s.events.filter((e) => e === 'read:Web Sign-ups').length >= 4 ? 6000 : 0);
  assert.equal(send(s).donorAlert, false);
  assert.ok(s.events.includes('read:Web Sign-ups'));
  assert.ok(!s.events.includes('read:Form Responses 1'));
});

test('AC013: empty sex is refused, Unknown saves with no alert', () => {
  const s = setup({ donors: twoTabs([donorRow()]) });
  assert.deepEqual(send(s, { sex: '' }).fields, ['sex']);
  const res = send(s, { sex: 'Unknown' });
  assert.equal(res.ok, true);
  assert.equal(res.donorAlert, false);
});

test('age and birthday are not used, and the Birthday column is not needed', () => {
  for (const extra of [{ age: '1' }, { age: '' }, { referral_date: '2026-01-24' }]) {
    assert.equal(send(setup({ donors: twoTabs([donorRow()]) }), extra).donorAlert, true);
  }
  const noBirthday = {
    'Web Sign-ups': [['Timestamp', 'Full Name', 'Sex', 'Organs'], ['', 'JUAN DELA CRUZ', 'Male', 'Kidneys']],
    'Form Responses 1': [FORM_HEAD],
  };
  const s = setup({ donors: noBirthday });
  assert.equal(send(s).donorAlert, true);
  assert.deepEqual(s.errors, []);
});

/* ---------- Donor recheck ---------- */

const flagOf = (s, ref) => s.post({ action: 'status', reference: ref }).donorAlert;
const update = (s, ref) => s.post({ action: 'update', reference: ref, identity: '0123456', update: { note: 'Still on ventilator' } });

test('an update checks the referral again and flags a donor who signed up later', () => {
  const donors = twoTabs([donorRow({ name: 'Other Person' })]);
  const s = setup({ donors });
  const res = send(s);
  assert.equal(res.donorAlert, false);
  donors['Web Sign-ups'].push(donorRow());
  s.ctx.SpreadsheetApp.openById = (id) => (id === 'DONOR'
    ? { getSheetByName: (n) => makeSheet(n, donors[n]), getSpreadsheetTimeZone: () => 'Asia/Manila' }
    : s.ctx.SpreadsheetApp.getActiveSpreadsheet());
  const upd = update(s, res.reference);
  assert.equal(upd.ok, true);
  assert.deepEqual(Object.keys(upd).sort(), ['changes', 'doctorEmail', 'ok', 'reference', 'status']);
  assert.equal(flagOf(s, res.reference), true);
});

test('an update uses the name now in the Master row', () => {
  const s = setup({ donors: twoTabs([donorRow({ name: 'Juan Dela Cruz Santos' })]) });
  const res = send(s);
  assert.equal(res.donorAlert, false);
  const row = s.master.data.find((r) => r[0] === res.admissionId);
  row[1] = 'Santos, Juan Dela Cruz';
  update(s, res.reference);
  assert.equal(flagOf(s, res.reference), true);
});

test('a donor error during the update recheck still saves the update', () => {
  const s = setup({ donors: twoTabs([donorRow({ name: 'Other Person' })]) });
  const res = send(s);
  s.ctx.SpreadsheetApp.openById = (id) => { if (id === 'DONOR') throw new Error('Juan Dela Cruz secret'); return s.ctx.SpreadsheetApp.getActiveSpreadsheet(); };
  assert.equal(update(s, res.reference).ok, true);
  assert.equal(flagOf(s, res.reference), false);
  assert.ok(!s.errors.join().includes('Juan'));
});

test('the daily recheck flags only unflagged referrals that now match', () => {
  const donors = twoTabs([donorRow({ name: 'Other Person' })]);
  const s = setup({ donors });
  const a = send(s);
  const b = send(s, { patient_name: 'Pedro Santos' });
  assert.equal(s.ctx.recheckDonors(), 0);
  donors['Web Sign-ups'].push(donorRow());
  s.ctx.SpreadsheetApp.openById = (id) => (id === 'DONOR'
    ? { getSheetByName: (n) => makeSheet(n, donors[n]), getSpreadsheetTimeZone: () => 'Asia/Manila' }
    : s.ctx.SpreadsheetApp.getActiveSpreadsheet());
  assert.equal(s.ctx.recheckDonors(), 1);
  assert.equal(flagOf(s, a.reference), true);
  assert.equal(flagOf(s, b.reference), false);
  assert.equal(s.ctx.recheckDonors(), 0);
});

test('the daily recheck does nothing without DONOR_SHEET_ID', () => {
  const s = setup();
  send(s);
  assert.equal(s.ctx.recheckDonors(), 0);
});

test('installDonorRecheckTrigger keeps one daily trigger', () => {
  const s = setup();
  const triggers = [];
  const made = [];
  s.ctx.ScriptApp = {
    getProjectTriggers: () => triggers.slice(),
    deleteTrigger: (t) => triggers.splice(triggers.indexOf(t), 1),
    newTrigger: (fn) => {
      const spec = { fn };
      const b = { timeBased: () => b, everyDays: (n) => { spec.days = n; return b; }, atHour: (h) => { spec.hour = h; return b; },
        inTimezone: (z) => { spec.zone = z; return b; },
        create: () => { const t = { getHandlerFunction: () => fn }; triggers.push(t); made.push(spec); return t; } };
      return b;
    },
  };
  s.ctx.installDonorRecheckTrigger();
  s.ctx.installDonorRecheckTrigger();
  assert.equal(triggers.length, 1);
  assert.deepEqual(made[1], { fn: 'recheckDonors', days: 1, hour: 6, zone: 'Asia/Manila' });
});

test('the check is off without DONOR_SHEET_ID, and the honeypot is unchanged', () => {
  assert.equal(send(setup()).donorAlert, false);
  const s = setup({ donors: twoTabs([donorRow()]) });
  assert.deepEqual(s.post({ action: 'submit', website: 'x', referral: REF }), { ok: true, reference: 'SHR-000000' });
  assert.equal(s.events.length, 0);
});
