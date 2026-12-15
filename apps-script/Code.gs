/**
 * Task Hub — Google Apps Script backend
 * เก็บข้อมูลทั้งหมดใน Google Sheet (แท็บ Tasks, FollowUps, Activity, People, Companies)
 *
 * วิธีใช้: เปิด Google Sheet > ส่วนขยาย > Apps Script > วางไฟล์นี้เป็น Code.gs
 *          และสร้างไฟล์ HTML ชื่อ Index แล้ววาง Index.html
 *          จากนั้นรันฟังก์ชัน setup() หนึ่งครั้ง แล้ว Deploy เป็น Web app
 */

// ถ้าสคริปต์ไม่ได้ผูกกับชีต ให้ใส่ ID ของ Google Sheet ตรงนี้ (ส่วนที่อยู่ใน URL ระหว่าง /d/ กับ /edit)
const SPREADSHEET_ID = '1o9ySXIL_5X3uDx3eSuovBzzGNwSpmatSGtHA7i96UKk';
const TZ = 'Asia/Bangkok';

const HEADERS = {
  Tasks: ['id', 'title', 'company', 'department', 'type', 'recurrence', 'period', 'priority', 'status',
    'assignees', 'watchers', 'start', 'due', 'progress', 'tags', 'description', 'checklist',
    'seriesId', 'createdAt', 'updatedAt', 'completedAt', 'completedBy'],
  FollowUps: ['id', 'taskId', 'waitingFor', 'email', 'followedBy', 'since', 'nextRemind',
    'intervalDays', 'status', 'note', 'receivedAt'],
  Activity: ['time', 'taskId', 'user', 'text'],
  People: ['name', 'email', 'company'],
  Companies: ['company', 'department']
};

const STATUS_TH = { todo: 'ยังไม่เริ่ม', doing: 'กำลังทำ', waiting: 'รอคนอื่น', review: 'ตรวจสอบ', done: 'เสร็จแล้ว' };
const FIELD_TH = { title: 'ชื่องาน', status: 'สถานะ', priority: 'ความเร่งด่วน', due: 'กำหนดส่ง',
  start: 'วันเริ่ม', assignees: 'ผู้รับผิดชอบ', progress: 'ความคืบหน้า', period: 'งวด' };

/* ---------------- Web app ---------------- */

function doGet() {
  // ถ้าตั้ง ACCESS_CODE แล้ว (ใช้เวอร์ชัน GitHub Pages) จะไม่เปิดหน้าเว็บที่ลิงก์นี้ เพื่อไม่ให้ใครเข้าได้โดยไม่ใส่รหัส
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('ACCESS_CODE')) {
    const app = props.getProperty('APP_URL') || '';
    return HtmlService.createHtmlOutput('<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<div style="font-family:sans-serif;padding:32px;max-width:480px">' +
      '<h2>Task Hub</h2><p>ลิงก์นี้เป็น API สำหรับแอป กรุณาเปิดแอป Task Hub แทน</p>' +
      (app ? '<p><a href="' + app.replace(/"/g, '') + '" target="_top">เปิดแอป Task Hub</a></p>' : '') + '</div>')
      .setTitle('Task Hub');
  }
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Task Hub')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * API สำหรับหน้าเว็บที่อยู่นอก Google (เช่น GitHub Pages)
 * ต้องตั้ง Script Property ชื่อ ACCESS_CODE (ตั้งค่าโปรเจกต์ > คุณสมบัติของสคริปต์) เป็นรหัสเข้าใช้งาน
 */
function doPost(e) {
  let out;
  try {
    const code = PropertiesService.getScriptProperties().getProperty('ACCESS_CODE') || '';
    if (!code) throw new Error('ผู้ดูแลยังไม่ได้ตั้งรหัส ACCESS_CODE ใน Script Properties ของ Apps Script');
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (String(req.key || '') !== code) throw new Error('UNAUTHORIZED');
    const fns = {
      getData: getData, saveTask: saveTask, completeTask: completeTask, deleteTask: deleteTask,
      saveFollowUp: saveFollowUp, resolveFollowUp: resolveFollowUp, remindNow: remindNow, addComment: addComment
    };
    const fn = fns[req.fn];
    if (!fn) throw new Error('ไม่รู้จักคำสั่ง ' + req.fn);
    out = { ok: true, result: fn.apply(null, req.args || []) };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------------- API ที่หน้าเว็บเรียก ---------------- */

function getData() {
  return JSON.stringify(snapshot_());
}

function saveTask(task, actor) {
  return withLock_(function () {
    const tasks = read_('Tasks');
    const old = tasks.filter(function (t) { return t.id === task.id; })[0];
    const t = Object.assign({}, old || {}, task);
    if (!t.id) {
      t.id = uid_('T');
      t.createdAt = now_();
    }
    if (!t.seriesId) t.seriesId = t.id;
    if (t.type !== 'recurring') { t.type = 'adhoc'; t.recurrence = 'none'; t.period = ''; }
    if (typeof t.checklist !== 'string') t.checklist = JSON.stringify(t.checklist || []);
    t.updatedAt = now_();

    let next = null;
    if (t.status === 'done' && (!old || old.status !== 'done')) {
      next = finish_(t, actor, tasks);
    } else if (t.status !== 'done') {
      t.completedAt = ''; t.completedBy = '';
    }
    upsert_('Tasks', t);

    if (!old) {
      log_(t.id, actor, 'สร้างงาน' + (t.period ? ' ' + periodLabel_(t.period, t.recurrence) : ''));
    } else {
      const changes = Object.keys(FIELD_TH).filter(function (k) { return String(old[k] || '') !== String(t[k] || ''); })
        .map(function (k) {
          const v = k === 'status' ? STATUS_TH[t[k]] : (k === 'progress' ? t[k] + '%' : t[k]);
          return FIELD_TH[k] + ' → ' + (v || '-');
        });
      if (changes.length) log_(t.id, actor, 'แก้ไข: ' + changes.join(', '));
    }
    if (t.status === 'done' && (!old || old.status !== 'done')) log_(t.id, actor, 'ทำเสร็จแล้ว ✓');
    if (next) log_(next.id, actor, 'สร้างงานรอบใหม่อัตโนมัติ ' + periodLabel_(next.period, next.recurrence));
    return respond_(t.id);
  });
}

function completeTask(id, actor) {
  return withLock_(function () {
    const tasks = read_('Tasks');
    const t = tasks.filter(function (x) { return x.id === id; })[0];
    if (!t) throw new Error('ไม่พบงานนี้ในชีต');
    if (t.status === 'done') return respond_(id);
    const next = finish_(t, actor, tasks);
    t.updatedAt = now_();
    upsert_('Tasks', t);
    log_(t.id, actor, 'ทำเสร็จแล้ว ✓');
    if (next) log_(next.id, actor, 'สร้างงานรอบใหม่อัตโนมัติ ' + periodLabel_(next.period, next.recurrence));
    return respond_(id);
  });
}

function deleteTask(id, actor) {
  return withLock_(function () {
    const t = read_('Tasks').filter(function (x) { return x.id === id; })[0];
    deleteWhere_('Tasks', function (r) { return r.id === id; });
    deleteWhere_('FollowUps', function (r) { return r.taskId === id; });
    log_(id, actor, 'ลบงาน "' + (t ? t.title : id) + '"');
    return respond_('');
  });
}

function saveFollowUp(fu, actor) {
  return withLock_(function () {
    const isNew = !fu.id;
    const f = Object.assign({}, fu);
    if (isNew) {
      f.id = uid_('F');
      f.status = 'open';
      f.since = f.since || today_();
      f.intervalDays = String(f.intervalDays || 2);
      f.nextRemind = addDays_(today_(), Number(f.intervalDays));
      f.followedBy = f.followedBy || actor || '';
    }
    upsert_('FollowUps', f);
    log_(f.taskId, actor, (isNew ? 'เพิ่มรายการรอ: ' : 'แก้ไขรายการรอ: ') + f.waitingFor);
    return respond_(f.taskId);
  });
}

function resolveFollowUp(id, actor) {
  return withLock_(function () {
    const f = read_('FollowUps').filter(function (x) { return x.id === id; })[0];
    if (!f) throw new Error('ไม่พบรายการรอนี้');
    f.status = 'received';
    f.receivedAt = now_();
    upsert_('FollowUps', f);
    log_(f.taskId, actor, 'ได้รับแล้ว: ' + f.waitingFor);
    return respond_(f.taskId);
  });
}

function remindNow(id, actor) {
  return withLock_(function () {
    const f = read_('FollowUps').filter(function (x) { return x.id === id; })[0];
    if (!f) throw new Error('ไม่พบรายการรอนี้');
    if (!f.email) throw new Error('ยังไม่ได้ใส่อีเมลของคนที่เรารออยู่ — แก้ไขรายการรอแล้วใส่อีเมลก่อน');
    const t = read_('Tasks').filter(function (x) { return x.id === f.taskId; })[0] || { title: '' };
    sendFollowUpMail_(f, t, actor);
    f.nextRemind = addDays_(today_(), Number(f.intervalDays || 2));
    upsert_('FollowUps', f);
    log_(f.taskId, actor, 'ส่งอีเมลเตือน ' + f.waitingFor + ' (' + f.email + ')');
    return respond_(f.taskId);
  });
}

function addComment(taskId, text, actor) {
  return withLock_(function () {
    if (String(text || '').trim()) log_(taskId, actor, '💬 ' + String(text).trim());
    return respond_(taskId);
  });
}

/* ---------------- งานประจำวัน (ตั้ง trigger) ---------------- */

/** ส่งอีเมลเตือนรายการรอที่ถึงกำหนด + สรุปงานใกล้ครบกำหนดให้ผู้รับผิดชอบ */
function dailyReminders() {
  const today = today_();
  const tasks = read_('Tasks');
  const people = read_('People');

  // 1) เตือนคนที่เรารออยู่
  read_('FollowUps').forEach(function (f) {
    if (f.status !== 'open' || !f.email || !f.nextRemind || f.nextRemind > today) return;
    const t = tasks.filter(function (x) { return x.id === f.taskId; })[0];
    if (!t || t.status === 'done') return;
    sendFollowUpMail_(f, t, f.followedBy);
    f.nextRemind = addDays_(today, Number(f.intervalDays || 2));
    upsert_('FollowUps', f);
    log_(f.taskId, 'ระบบ', 'ส่งอีเมลเตือนอัตโนมัติ ' + f.waitingFor);
  });

  // 2) สรุปงานเกินกำหนด / ครบกำหนดภายใน 2 วัน ให้แต่ละคน
  const soon = addDays_(today, 2);
  people.forEach(function (p) {
    if (!p.email) return;
    const mine = tasks.filter(function (t) {
      return t.status !== 'done' && t.due && t.due <= soon &&
        splitList_(t.assignees).indexOf(p.name) >= 0;
    });
    if (!mine.length) return;
    const lines = mine.map(function (t) {
      return '• [' + t.priority + '] ' + t.title + (t.period ? ' (' + periodLabel_(t.period, t.recurrence) + ')' : '') +
        ' — ' + t.company + ' — ครบกำหนด ' + t.due + (t.due < today ? ' (เกินกำหนด)' : '');
    });
    MailApp.sendEmail(p.email, 'Task Hub: งานใกล้ครบกำหนด ' + mine.length + ' งาน',
      'สวัสดี ' + p.name + '\n\nงานของคุณที่ต้องดูวันนี้:\n' + lines.join('\n') +
      '\n\nเปิด Task Hub: ' + ScriptApp.getService().getUrl());
  });
}

/** รันครั้งเดียว เพื่อให้ dailyReminders ทำงานทุกวันตอน 8 โมงเช้า */
function installDailyTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (tr) {
    if (tr.getHandlerFunction() === 'dailyReminders') ScriptApp.deleteTrigger(tr);
  });
  ScriptApp.newTrigger('dailyReminders').timeBased().everyDays(1).atHour(8).inTimezone(TZ).create();
}

/* ---------------- ตั้งค่าเริ่มต้น ---------------- */

/** รันครั้งแรกครั้งเดียว: สร้างแท็บทั้งหมด + ข้อมูลตัวอย่าง (ถ้าแท็บ Tasks ยังว่าง) */
function setup() {
  Object.keys(HEADERS).forEach(sheet_);
  if (read_('Tasks').length) return;

  const people = [['สมชาย', '', 'บ.สยามเทค'], ['วิภา', '', 'บ.กรีนฟู้ด'], ['ธนา', '', 'บ.เอเชียโลจิสติกส์'],
    ['นภา', '', 'บ.สยามเทค'], ['มานพ', '', 'บ.กรีนฟู้ด']];
  people.forEach(function (p) { append_('People', { name: p[0], email: p[1], company: p[2] }); });
  [['บ.สยามเทค', 'ฝ่ายไอที'], ['บ.สยามเทค', 'การตลาด'], ['บ.กรีนฟู้ด', 'ฝ่ายบัญชี'], ['บ.กรีนฟู้ด', 'ฝ่ายขาย'],
    ['บ.กรีนฟู้ด', 'ฝ่าย QA'], ['บ.เอเชียโลจิสติกส์', 'ฝ่ายอาคาร'], ['บ.เอเชียโลจิสติกส์', 'บริการลูกค้า']]
    .forEach(function (c) { append_('Companies', { company: c[0], department: c[1] }); });

  const d = function (n) { return addDays_(today_(), n); };
  const ym = today_().slice(0, 7);
  const prevMonth = fmtD_(addMonths_(parseD_(ym + '-01'), -1)).slice(0, 7);
  const samples = [
    { title: 'ปิดงบการเงินประจำเดือน', company: 'บ.กรีนฟู้ด', department: 'ฝ่ายบัญชี', type: 'recurring', recurrence: 'monthly', period: prevMonth, priority: 'P1', status: 'doing', assignees: 'วิภา', start: d(-3), due: d(3), progress: '50', tags: 'บัญชี,ปิดงบ', checklist: '[{"t":"กระทบยอดธนาคาร","d":true},{"t":"บันทึกค่าเสื่อม","d":false},{"t":"ส่งงบให้ผู้บริหาร","d":false}]' },
    { title: 'ยื่นภาษี ภ.ง.ด.53', company: 'บ.กรีนฟู้ด', department: 'ฝ่ายบัญชี', type: 'recurring', recurrence: 'monthly', period: prevMonth, priority: 'P2', status: 'waiting', assignees: 'วิภา,มานพ', start: d(-2), due: d(6), progress: '30', tags: 'ภาษี,บัญชี' },
    { title: 'ต่อสัญญาเช่าระบบ ERP', company: 'บ.สยามเทค', department: 'ฝ่ายไอที', type: 'recurring', recurrence: 'yearly', period: String(Number(ym.slice(0, 4)) + 1), priority: 'P1', status: 'doing', assignees: 'สมชาย', start: d(-10), due: d(3), progress: '60', tags: 'สัญญา,IT' },
    { title: 'รายงานยอดขายประจำสัปดาห์', company: 'บ.กรีนฟู้ด', department: 'ฝ่ายขาย', type: 'recurring', recurrence: 'weekly', period: mondayOf_(d(-7)), priority: 'P3', status: 'todo', assignees: 'มานพ', start: d(0), due: d(1), progress: '0', tags: 'รายงาน' },
    { title: 'แก้ไขข้อร้องเรียนลูกค้า #2291', company: 'บ.เอเชียโลจิสติกส์', department: 'บริการลูกค้า', type: 'adhoc', priority: 'P1', status: 'doing', assignees: 'วิภา', start: d(-4), due: d(-1), progress: '40', tags: 'ลูกค้า,CS' },
    { title: 'ตรวจรับงานติดตั้งกล้อง CCTV', company: 'บ.เอเชียโลจิสติกส์', department: 'ฝ่ายอาคาร', type: 'adhoc', priority: 'P2', status: 'waiting', assignees: 'ธนา', watchers: 'สมชาย', start: d(1), due: d(7), progress: '80', tags: 'ผู้รับเหมา,อาคาร', description: 'ตรวจรับการติดตั้งกล้อง CCTV 24 จุด ที่คลังสินค้าบางนา' },
    { title: 'จัดงานสัมมนาลูกค้า Q1', company: 'บ.สยามเทค', department: 'การตลาด', type: 'adhoc', priority: 'P3', status: 'todo', assignees: 'นภา,ธนา', start: d(20), due: d(60), progress: '15', tags: 'Event,การตลาด' }
  ];
  samples.forEach(function (s) {
    const t = Object.assign({ recurrence: 'none', period: '', watchers: '', description: '', checklist: '[]' }, s);
    t.id = uid_('T'); t.seriesId = t.id; t.createdAt = now_(); t.updatedAt = now_();
    upsert_('Tasks', t);
    log_(t.id, 'ระบบ', 'สร้างงานตัวอย่าง');
    if (t.title.indexOf('CCTV') >= 0) {
      append_('FollowUps', { id: uid_('F'), taskId: t.id, waitingFor: 'ใบเสนอราคาจาก บ.ไทยซีซีทีวี', email: '', followedBy: 'ธนา', since: d(-3), nextRemind: d(1), intervalDays: '2', status: 'open', note: '' });
    }
    if (t.title.indexOf('ภ.ง.ด.53') >= 0) {
      append_('FollowUps', { id: uid_('F'), taskId: t.id, waitingFor: 'ใบกำกับภาษีจากฝ่ายจัดซื้อ', email: '', followedBy: 'วิภา', since: d(-6), nextRemind: d(-1), intervalDays: '2', status: 'open', note: '' });
    }
  });
}

/* ---------------- ตัวช่วย: งวด / วันที่ ---------------- */

function finish_(t, actor, tasks) {
  t.status = 'done';
  t.progress = '100';
  t.completedAt = now_();
  t.completedBy = actor || '';
  if (t.type !== 'recurring' || !t.recurrence || t.recurrence === 'none') return null;

  const series = t.seriesId || t.id;
  const np = nextPeriod_(t.recurrence, t.period);
  const exists = tasks.some(function (x) {
    return x.id !== t.id && (x.seriesId || x.id) === series && np && x.period === np;
  });
  if (exists) return null;
  const n = Object.assign({}, t, {
    id: uid_('T'), seriesId: series, period: np, status: 'todo', progress: '0',
    start: shift_(t.start, t.recurrence), due: shift_(t.due, t.recurrence),
    checklist: resetChecklist_(t.checklist), createdAt: now_(), updatedAt: now_(),
    completedAt: '', completedBy: ''
  });
  upsert_('Tasks', n);
  return n;
}

function resetChecklist_(json) {
  try {
    return JSON.stringify((JSON.parse(json || '[]') || []).map(function (i) { return { t: i.t, d: false }; }));
  } catch (e) { return '[]'; }
}

function pad_(n) { return (n < 10 ? '0' : '') + n; }
function parseD_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}
function fmtD_(d) { return d.getFullYear() + '-' + pad_(d.getMonth() + 1) + '-' + pad_(d.getDate()); }
function addDays_(s, n) { const d = parseD_(s); d.setDate(d.getDate() + n); return fmtD_(d); }
function addMonths_(d, n) {
  const day = d.getDate();
  const r = new Date(d.getFullYear(), d.getMonth() + n, 1);
  const last = new Date(r.getFullYear(), r.getMonth() + 1, 0).getDate();
  r.setDate(Math.min(day, last));
  return r;
}
function mondayOf_(s) { const d = parseD_(s); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return fmtD_(d); }
function shift_(s, rec) {
  const d = parseD_(s);
  if (!d) return s || '';
  if (rec === 'daily') return addDays_(s, 1);
  if (rec === 'weekly') return addDays_(s, 7);
  return fmtD_(addMonths_(d, rec === 'monthly' ? 1 : rec === 'quarterly' ? 3 : 12));
}
/** รูปแบบงวด: daily/weekly = YYYY-MM-DD, monthly = YYYY-MM, quarterly = YYYY-Qn, yearly = YYYY (ค.ศ.) */
function nextPeriod_(rec, p) {
  if (!p) return '';
  if (rec === 'daily') return addDays_(p, 1);
  if (rec === 'weekly') return addDays_(p, 7);
  if (rec === 'monthly') return fmtD_(addMonths_(parseD_(p + '-01'), 1)).slice(0, 7);
  if (rec === 'quarterly') {
    const m = /^(\d{4})-Q([1-4])$/.exec(p);
    if (!m) return '';
    const q = Number(m[2]);
    return q === 4 ? (Number(m[1]) + 1) + '-Q1' : m[1] + '-Q' + (q + 1);
  }
  if (rec === 'yearly') return String(Number(p) + 1);
  return '';
}
const TH_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
function periodLabel_(p, rec) {
  if (!p) return '';
  if (rec === 'monthly') return 'งวด ' + TH_MONTHS[Number(p.slice(5, 7)) - 1] + ' ' + (Number(p.slice(0, 4)) + 543);
  if (rec === 'quarterly') return 'งวด Q' + p.slice(-1) + '/' + (Number(p.slice(0, 4)) + 543);
  if (rec === 'yearly') return 'ปี ' + (Number(p) + 543);
  if (rec === 'weekly') {
    const a = parseD_(p), b = parseD_(addDays_(p, 6));
    return 'งวด ' + a.getDate() + (a.getMonth() !== b.getMonth() ? ' ' + TH_MONTHS[a.getMonth()] : '') +
      '–' + b.getDate() + ' ' + TH_MONTHS[b.getMonth()] + ' ' + (b.getFullYear() + 543);
  }
  const d = parseD_(p);
  return 'งวด ' + d.getDate() + ' ' + TH_MONTHS[d.getMonth()] + ' ' + (d.getFullYear() + 543);
}

/* ---------------- ตัวช่วย: ชีต ---------------- */

function book_() {
  if (SPREADSHEET_ID) return SpreadsheetApp.openById(SPREADSHEET_ID);
  const props = PropertiesService.getScriptProperties();
  let active = null;
  try { active = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) { active = null; }
  if (active) {
    // จำ ID ไว้ เผื่อเว็บแอปหาชีตเองไม่เจอ
    if (props.getProperty('SHEET_ID') !== active.getId()) props.setProperty('SHEET_ID', active.getId());
    return active;
  }
  const saved = props.getProperty('SHEET_ID');
  if (saved) return SpreadsheetApp.openById(saved);
  throw new Error('หา Google Sheet ไม่เจอ — ใส่ ID ของชีตในบรรทัด SPREADSHEET_ID ด้านบนของ Code.gs แล้ว Deploy เวอร์ชันใหม่');
}

function sheet_(name) {
  const ss = book_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange('A:Z').setNumberFormat('@'); // เก็บทุกค่าเป็นข้อความ (กันวันที่/ตัวเลขถูกแปลง)
    sh.getRange(1, 1, 1, HEADERS[name].length).setValues([HEADERS[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
    return sh;
  }
  // เติมคอลัมน์ที่ขาด (กรณีชีตเก่า)
  const lastCol = Math.max(sh.getLastColumn(), 1);
  const head = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
  const missing = HEADERS[name].filter(function (h) { return head.indexOf(h) < 0; });
  if (missing.length) {
    const start = head.filter(String).length + 1;
    sh.getRange(1, start, 1, missing.length).setValues([missing]).setFontWeight('bold');
  }
  return sh;
}

function header_(sh) {
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
}

function cell_(v, key) {
  if (v instanceof Date) {
    return Utilities.formatDate(v, TZ, (key === 'time' || /At$/.test(key)) ? 'yyyy-MM-dd HH:mm' : 'yyyy-MM-dd');
  }
  return v === null || v === undefined ? '' : String(v);
}

function read_(name) {
  const sh = sheet_(name);
  if (sh.getLastRow() < 2) return [];
  const values = sh.getDataRange().getValues();
  const head = values.shift().map(String);
  return values.filter(function (r) { return r.some(function (c) { return c !== ''; }); })
    .map(function (r) {
      const o = {};
      head.forEach(function (h, i) { if (h) o[h] = cell_(r[i], h); });
      return o;
    });
}

function toRow_(head, obj) {
  return head.map(function (h) {
    const v = obj[h];
    if (v === undefined || v === null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

function upsert_(name, obj) {
  const sh = sheet_(name);
  const head = header_(sh);
  const col = head.indexOf('id') + 1;
  const n = sh.getLastRow() - 1;
  const ids = n > 0 ? sh.getRange(2, col, n, 1).getValues().map(function (r) { return String(r[0]); }) : [];
  const idx = ids.indexOf(String(obj.id));
  const row = toRow_(head, obj);
  if (idx >= 0) sh.getRange(idx + 2, 1, 1, row.length).setValues([row]);
  else append_(name, obj);
}

function append_(name, obj) {
  const sh = sheet_(name);
  const row = toRow_(header_(sh), obj);
  const r = sh.getLastRow() + 1;
  sh.getRange(r, 1, 1, row.length).setNumberFormat('@').setValues([row]);
}

function deleteWhere_(name, pred) {
  const sh = sheet_(name);
  if (sh.getLastRow() < 2) return;
  const values = sh.getDataRange().getValues();
  const head = values.shift().map(String);
  for (let i = values.length - 1; i >= 0; i--) {
    const o = {};
    head.forEach(function (h, j) { if (h) o[h] = cell_(values[i][j], h); });
    if (pred(o)) sh.deleteRow(i + 2);
  }
}

function log_(taskId, actor, text) {
  append_('Activity', { time: now_(), taskId: taskId, user: actor || me_() || '', text: text });
}

function sendFollowUpMail_(f, t, actor) {
  MailApp.sendEmail(f.email, '[ติดตามงาน] ' + t.title,
    'เรียน ' + f.waitingFor + '\n\n' +
    'ขอติดตามเรื่อง "' + t.title + '"' + (t.company ? ' ของ ' + t.company : '') +
    (t.due ? ' ซึ่งมีกำหนดส่ง ' + t.due : '') + '\n' +
    (f.note ? 'รายละเอียด: ' + f.note + '\n' : '') +
    '\nรบกวนช่วยดำเนินการหรือแจ้งความคืบหน้าด้วยครับ/ค่ะ\n\nขอบคุณครับ/ค่ะ\n' + (actor || f.followedBy || ''));
}

function snapshot_() {
  const act = read_('Activity');
  return {
    tasks: read_('Tasks'),
    followUps: read_('FollowUps'),
    activity: act.slice(Math.max(0, act.length - 1500)),
    people: read_('People'),
    companies: read_('Companies'),
    me: me_(),
    today: today_()
  };
}

function respond_(id) { return JSON.stringify({ data: snapshot_(), id: id }); }
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}
function splitList_(s) { return String(s || '').split(',').map(function (x) { return x.trim(); }).filter(String); }
function me_() { try { return Session.getActiveUser().getEmail() || ''; } catch (e) { return ''; } }
function today_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'); }
function now_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm'); }
function uid_(p) { return p + Utilities.getUuid().replace(/-/g, '').slice(0, 10); }
