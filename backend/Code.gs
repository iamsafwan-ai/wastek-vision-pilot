/**
 * WASTEK Vision Pilot - du Telecom
 * Google Apps Script web app (standalone), writing to the Google Sheet in SHEET_ID.
 *
 * This script is the JSON API and storage layer (Sheet + Drive + AI scoring).
 * The pages (capture, dashboard, QR cards) are a static site at FRONTEND_URL.
 *
 * One-time setup: run setup() from the Apps Script editor, then deploy as a
 * Web app (Execute as: Me, Who has access: Anyone).
 */

const SHEET_ID = '19ZB9ejVguUZz6q3Bga6av2XCi0a04MVlS9515Ie7Gik';

const CFG = {
  BINS: 'Bins',
  SUBS: 'Submissions',
  FOLDER: 'WASTEK Vision Pilot - Photos',
  STREAMS: ['General waste', 'Mixed recyclables', 'Paper & card', 'Organic/food', 'Glass', 'Hazardous'],
  BIN_HEAD: ['Bin ID', 'Floor', 'Location', 'Stream', 'Active', 'Added'],
  SUB_HEAD: [
    'Submission ID', 'Timestamp', 'Bin ID', 'Floor', 'Location', 'Stream', 'Cleaner', 'Fill level', 'Note',
    'Photo 1 top view (file ID)', 'Photo 2 side view (file ID)',
    'AI status', 'Contamination %', 'Rating', 'Fill level % (AI)', 'Confidence', 'Materials (JSON)', 'AI notes', 'Analysed at',
    'Input tokens', 'Output tokens', 'Model', 'Review status', 'Review reason', 'Review note', 'Reviewed at'
  ],
  CORR: 'Corrections',
  CORR_HEAD: ['Timestamp', 'Submission ID', 'Bin ID', 'Stream', 'Reason', 'AI composition', 'Corrected composition', 'Note'],
  MAX_ANALYSE_PER_RUN: 5
};

// Materials that belong in each stream. Used in the AI prompt only.
const STREAM_RULES = {
  'General waste': 'non-recyclable items: tissues, napkins, wrappers, food-soiled packaging, foam, mixed small items',
  'Mixed recyclables': 'clean plastic bottles and containers, aluminium cans, drink cartons, paper, cardboard',
  'Paper & card': 'clean paper, cardboard, newspapers, magazines, envelopes',
  'Organic/food': 'food scraps, fruit and vegetable peel, coffee grounds, tea bags, bread',
  'Glass': 'glass bottles and jars',
  'Hazardous': 'batteries, e-waste, lamps, chemicals, aerosols, ink cartridges'
};


/* ------------------------------------------------------------------ */
/* Material catalogue and material-to-stream table (BRD FR-SCO-06)     */
/* Items 1-41: DA Concourse D photo catalogue, 26 Aug 2026.            */
/* Items 42+: du office additions (proposed, confirm with Safwan).     */
/* Stream = where the material belongs for scoring. GW = General waste, MR = Mixed recyclables, PC = Paper & card, OF = Organic/food, GL = Glass, HZ = Hazardous */
/* ------------------------------------------------------------------ */
const MATERIALS = [
  ['Clear PET water bottles', 'MR'], ['Coloured PET soft-drink bottles', 'MR'], ['Clear cold-drink / dessert cups', 'GW'],
  ['Drink cup lids', 'GW'], ['Plastic bottle caps', 'MR'], ['Drinking straws', 'GW'], ['Disposable cutlery', 'GW'],
  ['Clear food trays / clamshells', 'MR'], ['Rigid plastic tubs / buckets', 'MR'], ['Thin plastic film and wrap', 'GW'],
  ['Plastic carrier / retail bags', 'GW'], ['Disposable gloves', 'GW'], ['Sauce / condiment sachets', 'GW'],
  ['Snack and crisp packets', 'GW'], ['Large laminated ingredient pouch', 'GW'], ['Small flexible food wrappers', 'GW'],
  ['Paper hot-drink cups', 'GW'], ['Corrugated paper cup sleeves', 'PC'], ['Paperboard food boxes / cartons', 'PC'],
  ['Paper bowls and plates', 'GW'], ['Paperboard fry cartons', 'PC'], ['Greaseproof food paper / liners', 'GW'],
  ['Paper carrier bags', 'PC'], ['Cardboard and boxboard packaging', 'PC'], ['Food-soiled cardboard / boxboard', 'GW'],
  ['Napkins and facial tissues', 'GW'], ['Thermal paper receipts', 'GW'], ['Printed paper, magazines and newspaper', 'PC'],
  ['Composite milk / juice / beverage cartons', 'MR'], ['Aluminium beverage cans', 'MR'], ['Metal food can / tin', 'MR'],
  ['Aluminium foil', 'GW'], ['Mixed food leftovers and preparation scraps', 'OF'], ['Bakery products, buns and doughnuts', 'OF'],
  ['Fries and other potato products', 'OF'], ['Chicken / meat bones and scraps', 'OF'], ['Coffee grounds and coffee residue', 'OF'],
  ['Residual beverages and liquid waste', 'GW'], ['Disposable stirrers, picks and small sticks', 'GW'],
  ['Cigarette packets / cartons', 'GW'], ['Aluminium foil food trays / plates / containers', 'MR'],
  // du office additions (proposed)
  ['Office printer paper and documents', 'PC'], ['Envelopes', 'PC'], ['Sticky notes and small paper scraps', 'PC'],
  ['Coffee capsules / pods', 'GW'], ['Tea bags', 'OF'], ['Fruit peel and cores', 'OF'], ['Glass bottles and jars', 'GL'],
  ['Batteries', 'HZ'], ['Electronic waste and cables', 'HZ'], ['Pens and stationery', 'GW'], ['Chewing gum and wrappers', 'GW']
];
const STREAM_CODE = { 'General waste': 'GW', 'Mixed recyclables': 'MR', 'Paper & card': 'PC', 'Organic/food': 'OF', 'Glass': 'GL', 'Hazardous': 'HZ' };
/* Where a site has no separate Paper & card or Glass stream, those materials belong in Mixed recyclables. */
function belongsIn_(materialStreamCode, declaredStream, activeStreams) {
  const declared = STREAM_CODE[declaredStream];
  if (materialStreamCode === declared) return true;
  if (declared === 'MR' && (materialStreamCode === 'PC' || materialStreamCode === 'GL') && activeStreams.indexOf(materialStreamCode) < 0) return true;
  return false;
}
function materialStream_(name) {
  const k = String(name || '').toLowerCase().trim();
  const hit = MATERIALS.find(m => m[0].toLowerCase() === k);
  return hit ? hit[1] : null;
}

/* ------------------------------------------------------------------ */
/* Setup and routing                                                   */
/* ------------------------------------------------------------------ */

/** Run once from the editor. Creates the two tabs, the Drive folder and default properties. */
function setup() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  ensureSheet_(ss, CFG.BINS, CFG.BIN_HEAD);
  ensureSheet_(ss, CFG.SUBS, CFG.SUB_HEAD);
  ensureSheet_(ss, CFG.CORR, CFG.CORR_HEAD);
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('FOLDER_ID')) {
    const f = DriveApp.createFolder(CFG.FOLDER);
    props.setProperty('FOLDER_ID', f.getId());
  }
  if (!props.getProperty('PIN')) props.setProperty('PIN', '1234');
  if (!props.getProperty('MODEL')) props.setProperty('MODEL', 'claude-sonnet-5-5');
  Logger.log('Setup complete.');
  Logger.log('Photo folder: ' + DriveApp.getFolderById(props.getProperty('FOLDER_ID')).getUrl());
  Logger.log('Dashboard PIN: ' + props.getProperty('PIN') + '  (change it in Project Settings > Script Properties > PIN)');
}

/** Front end URL (GitHub Pages). The old web-app link redirects there. */
const FRONTEND_URL = 'https://iamsafwan-ai.github.io/wastek-vision-pilot/';

/* JSON API: GET ?action=... or POST (text/plain body = JSON {action, ...}). */
function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.action) return api_(p.action, p);
  const q = p.bin ? ('#bin=' + encodeURIComponent(String(p.bin))) : (p.view === 'qr' ? '#bins' : '');
  const html = '<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=' + FRONTEND_URL + q + '"></head><body><a href="' + FRONTEND_URL + q + '">Open WASTEK Vision Pilot</a></body></html>';
  return HtmlService.createHtmlOutput(html).setTitle('WASTEK Vision Pilot');
}

function doPost(e) {
  let body = {};
  try { body = JSON.parse(e.postData.contents || '{}'); } catch (err) { return json_({ ok: false, error: 'Bad JSON' }); }
  return api_(body.action, body);
}

function api_(action, p) {
  try {
    let data;
    switch (action) {
      case 'ping': data = { time: new Date().toISOString() }; break;
      case 'getBin': data = getBin(p.id); break;
      case 'getBins': data = getBins(); break;
      case 'submit': data = submitCapture(p); break;
      case 'dashboard': data = getDashboard(p.pin); break;
      case 'addBin': data = addBin(p.pin, p.bin || p); break;
      case 'setBinActive': data = setBinActive(p.pin, p.id, p.active === true || p.active === 'true'); break;
      case 'image': checkPin_(p.pin); data = getImage(p.id); break;
      case 'analyse': data = analysePending(p.pin, p.model); break;
      case 'setKey': data = setKey(p.pin, p.key, p.model); break;
      case 'review': data = reviewSubmission(p.pin, p.id, p.status, p.reason, p.note, p.materials); break;
      case 'catalogue': data = MATERIALS.map(m => ({ material: m[0], stream: m[1] })); break;
      default: return json_({ ok: false, error: 'Unknown action' });
    }
    return json_({ ok: true, data: data });
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** Store the Anthropic API key and model from the dashboard (PIN protected). */
function setKey(pin, key, model) {
  checkPin_(pin);
  const props = PropertiesService.getScriptProperties();
  if (key) props.setProperty('ANTHROPIC_API_KEY', String(key).trim());
  if (model) props.setProperty('MODEL', String(model).trim());
  return { hasKey: !!props.getProperty('ANTHROPIC_API_KEY'), model: props.getProperty('MODEL') || '' };
}

/* ------------------------------------------------------------------ */
/* Bins                                                                */
/* ------------------------------------------------------------------ */

function getBins() {
  const sh = sheet_(CFG.BINS);
  const last = sh.getLastRow();
  if (last < 2) return [];
  const rows = sh.getRange(2, 1, last - 1, CFG.BIN_HEAD.length).getValues();
  return rows.filter(r => r[0] !== '').map(r => ({
    id: String(r[0]), floor: String(r[1]), location: String(r[2]), stream: String(r[3]),
    active: String(r[4]).toLowerCase() !== 'no', added: toIso_(r[5])
  }));
}

function getBin(id) {
  const bins = getBins();
  const key = String(id || '').toLowerCase();
  return bins.find(b => b.id.toLowerCase() === key) || null;
}

function addBin(pin, bin) {
  checkPin_(pin);
  const id = String(bin.id || '').trim();
  if (!/^[A-Za-z0-9_\-]{2,20}$/.test(id)) throw new Error('Bin ID: 2 to 20 letters, numbers, - or _ only (no spaces).');
  if (CFG.STREAMS.indexOf(bin.stream) < 0) throw new Error('Unknown stream.');
  if (getBin(id)) throw new Error('Bin ID ' + id + ' already exists.');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    sheet_(CFG.BINS).appendRow([id, String(bin.floor || '').trim(), String(bin.location || '').trim(), bin.stream, 'Yes', new Date()]);
  } finally {
    lock.releaseLock();
  }
  return getBins();
}

function setBinActive(pin, id, active) {
  checkPin_(pin);
  const sh = sheet_(CFG.BINS);
  const last = sh.getLastRow();
  if (last < 2) return getBins();
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]).toLowerCase() === String(id).toLowerCase()) {
      sh.getRange(i + 2, 5).setValue(active ? 'Yes' : 'No');
      break;
    }
  }
  return getBins();
}

/* ------------------------------------------------------------------ */
/* Capture                                                             */
/* ------------------------------------------------------------------ */

/**
 * payload: { binId, cleaner, fill, note, photo1, photo2 }  (photos as data URLs, JPEG)
 */
function submitCapture(payload) {
  const bin = getBin(payload.binId);
  if (!bin) throw new Error('Unknown bin ' + payload.binId);
  if (!bin.active) throw new Error('Bin ' + bin.id + ' is inactive.');
  if (!payload.photo1 || !payload.photo2) throw new Error('Both photos are required.');

  const now = new Date();
  const id = 'S' + Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyMMddHHmmss') + '-' + bin.id;
  const stamp = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyyMMdd_HHmmss');
  const folder = folder_();
  const f1 = saveDataUrl_(folder, payload.photo1, stamp + '_' + bin.id + '_1_top.jpg');
  const f2 = saveDataUrl_(folder, payload.photo2, stamp + '_' + bin.id + '_2_side.jpg');

  const row = [
    id, now, bin.id, bin.floor, bin.location, bin.stream,
    String(payload.cleaner || '').trim().slice(0, 60),
    String(payload.fill || '').slice(0, 20),
    String(payload.note || '').trim().slice(0, 300),
    f1.getId(), f2.getId(),
    'Pending', '', '', '', '', '', '', '', '', '', '', '', '', '', ''
  ];
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    sheet_(CFG.SUBS).appendRow(row);
  } finally {
    lock.releaseLock();
  }
  return { id: id, time: now.toISOString() };
}

function saveDataUrl_(folder, dataUrl, name) {
  const m = /^data:(image\/[a-z]+);base64,(.+)$/i.exec(dataUrl);
  if (!m) throw new Error('Bad image data.');
  const bytes = Utilities.base64Decode(m[2]);
  if (bytes.length > 6 * 1024 * 1024) throw new Error('Photo too large.');
  return folder.createFile(Utilities.newBlob(bytes, m[1], name));
}

/** Returns a data URL for a photo stored in the pilot folder. */
function getImage(fileId) {
  const file = DriveApp.getFileById(fileId);
  const folderId = PropertiesService.getScriptProperties().getProperty('FOLDER_ID');
  let ok = false;
  const parents = file.getParents();
  while (parents.hasNext()) if (parents.next().getId() === folderId) ok = true;
  if (!ok) throw new Error('Not a pilot photo.');
  const blob = file.getBlob();
  return 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes());
}

/* ------------------------------------------------------------------ */
/* Dashboard                                                           */
/* ------------------------------------------------------------------ */

function getDashboard(pin) {
  checkPin_(pin);
  const subs = getSubmissions_();
  const props = PropertiesService.getScriptProperties();
  return {
    bins: getBins(),
    submissions: subs,
    pending: subs.filter(s => s.aiStatus === 'Pending').length,
    hasKey: !!props.getProperty('ANTHROPIC_API_KEY'),
    model: props.getProperty('MODEL') || '',
    tz: Session.getScriptTimeZone(),
    usage: { tokensIn: subs.reduce((a, s) => a + s.tokensIn, 0), tokensOut: subs.reduce((a, s) => a + s.tokensOut, 0), scored: subs.filter(s => s.aiStatus === 'Done').length },
    catalogue: MATERIALS.map(m => ({ material: m[0], stream: m[1] })),
    corrections: getCorrections_(5).length
  };
}

function getSubmissions_() {
  const sh = sheet_(CFG.SUBS);
  const last = sh.getLastRow();
  if (last < 2) return [];
  const rows = sh.getRange(2, 1, last - 1, CFG.SUB_HEAD.length).getValues();
  const out = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r[0] === '') continue;
    let materials = [];
    try { materials = r[16] ? JSON.parse(r[16]) : []; } catch (err) { materials = []; }
    out.push({
      row: i + 2,
      id: String(r[0]), time: toIso_(r[1]), binId: String(r[2]), floor: String(r[3]), location: String(r[4]),
      stream: String(r[5]), cleaner: String(r[6]), fill: String(r[7]), note: String(r[8]),
      photo1: String(r[9]), photo2: String(r[10]),
      aiStatus: String(r[11] || 'Pending'),
      contamination: r[12] === '' ? null : Number(r[12]),
      rating: String(r[13]),
      fillAi: r[14] === '' ? null : Number(r[14]),
      confidence: String(r[15]),
      materials: materials,
      aiNotes: String(r[17]),
      analysedAt: toIso_(r[18]),
      tokensIn: Number(r[19]) || 0, tokensOut: Number(r[20]) || 0, model: String(r[21] || ''),
      reviewStatus: String(r[22] || ''), reviewReason: String(r[23] || ''), reviewNote: String(r[24] || ''), reviewedAt: toIso_(r[25])
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* AI scoring (optional, needs ANTHROPIC_API_KEY in Script Properties) */
/* ------------------------------------------------------------------ */

/** Called from the dashboard button. Scores up to CFG.MAX_ANALYSE_PER_RUN pending rows, oldest first. */
function analysePending(pin, model) {
  checkPin_(pin);
  if (model) PropertiesService.getScriptProperties().setProperty('MODEL', String(model).trim());
  return analysePendingInternal_();
}

/** Attach this to a time-driven trigger (e.g. every hour) if you want automatic scoring. */
function analysePendingScheduled() {
  return analysePendingInternal_();
}

function analysePendingInternal_() {
  const key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!key) return { done: 0, remaining: 0, errors: ['No ANTHROPIC_API_KEY set in Script Properties.'] };
  const subs = getSubmissions_().filter(s => s.aiStatus === 'Pending').reverse(); // oldest first
  const errors = [];
  let done = 0;
  for (let i = 0; i < subs.length && i < CFG.MAX_ANALYSE_PER_RUN; i++) {
    try {
      analyseRow_(subs[i], key);
      done++;
    } catch (err) {
      errors.push(subs[i].id + ': ' + err.message);
      writeAi_(subs[i].row, { status: 'Error', notes: String(err.message).slice(0, 300) });
    }
  }
  const remaining = Math.max(0, subs.length - done - errors.length);
  return { done: done, remaining: remaining, errors: errors };
}

function activeStreams_() {
  return getBins().filter(b => b.active).map(b => STREAM_CODE[b.stream]).filter(Boolean);
}

function analyseRow_(s, key) {
  const img1 = imageBase64_(s.photo1);
  const img2 = imageBase64_(s.photo2);
  const list = MATERIALS.map(m => m[0]).join('; ');
  const examples = getCorrections_(5).map(x => 'Bin ' + x.binId + ' (' + x.stream + '): AI said [' + x.ai + '], reviewer corrected to [' + x.corrected + ']' + (x.reason ? ' (' + x.reason + ')' : '')).join('\n');
  const prompt =
    'You are the WASTEK Vision assessor. Two photos of one waste bin: photo 1 is the top view inside the bin before it was emptied, photo 2 is the side view of the removed bag.\n' +
    'Declared stream of this bin: ' + s.stream + '.\n' +
    'List every material you can see with its share of the contents by apparent volume. Shares must sum to 100. Use ONLY these material names: ' + list + '. ' +
    'If something visible is not in the list, name it as "Other: <short description>". Report only what is visible; never infer hidden materials. ' +
    'Ignore the outer collection liner or bag itself. Do not rate the bag and do not judge which stream items belong to; the system does that.\n' +
    (examples ? 'Reviewer corrections from this site, learn from them:\n' + examples + '\n' : '') +
    'Also estimate the bin fill level in percent from photo 1, and give a confidence (high, medium, low) for the composition.\n' +
    'Reply with JSON only, no prose, exactly: {"materials":[{"material":"name from the list","share_pct":number}],"fill_level_pct":number,"confidence":"high|medium|low","notes":"one short sentence"}. ' +
    'If the photos are unusable (too dark, blurred, not a bin), reply {"error":"reason"}.';

  const model = PropertiesService.getScriptProperties().getProperty('MODEL') || 'claude-sonnet-5-5';
  const body = {
    model: model,
    max_tokens: 700,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Photo 1 (top view):' },
        { type: 'image', source: { type: 'base64', media_type: img1.type, data: img1.data } },
        { type: 'text', text: 'Photo 2 (side view):' },
        { type: 'image', source: { type: 'base64', media_type: img2.type, data: img2.data } },
        { type: 'text', text: prompt }
      ]
    }]
  };
  const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    payload: JSON.stringify(body),
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  const txt = res.getContentText();
  if (code !== 200) throw new Error('API ' + code + ': ' + txt.slice(0, 200));
  const data = JSON.parse(txt);
  const usage = data.usage || {};
  const text = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
  const json = parseJson_(text);
  if (json.error) throw new Error('Unusable photos: ' + json.error);

  const scored = scoreComposition_(json.materials || [], s.stream);
  writeAi_(s.row, {
    status: 'Done',
    contamination: scored.rate,
    rating: rating_(scored.rate, s.stream),
    fillAi: isFinite(Number(json.fill_level_pct)) ? round1_(json.fill_level_pct) : '',
    confidence: String(json.confidence || ''),
    materials: JSON.stringify(scored.materials),
    notes: String(json.notes || '').slice(0, 300),
    analysedAt: new Date(),
    tokensIn: Number(usage.input_tokens) || 0,
    tokensOut: Number(usage.output_tokens) || 0,
    model: String(data.model || model)
  });
}

/** Applies the material-to-stream table: belongs flag per material, out-of-place rate = sum of shares that do not belong. */
function scoreComposition_(materials, declaredStream) {
  const active = activeStreams_();
  const out = (materials || []).map(m => {
    const name = String(m.material || '').slice(0, 80);
    const code = materialStream_(name);
    const belongs = code ? belongsIn_(code, declaredStream, active) : (declaredStream === 'General waste');
    return { material: name, share_pct: round1_(m.share_pct), belongs: belongs, known: !!code };
  });
  const rate = Math.max(0, Math.min(100, round1_(out.filter(m => !m.belongs).reduce((a, m) => a + (m.share_pct || 0), 0))));
  return { materials: out, rate: rate };
}

/** Reviewer confirms or corrects a result (BRD review reason codes). Corrections become examples for later prompts. */
function reviewSubmission(pin, id, status, reason, note, materials) {
  checkPin_(pin);
  const s = getSubmissions_().find(x => x.id === id);
  if (!s) throw new Error('Submission not found');
  const sh = sheet_(CFG.SUBS);
  const now = new Date();
  if (status === 'corrected' && materials && materials.length) {
    const scored = scoreComposition_(materials, s.stream);
    sh.getRange(s.row, 13, 1, 2).setValues([[scored.rate, rating_(scored.rate, s.stream)]]);
    sh.getRange(s.row, 17).setValue(JSON.stringify(scored.materials));
    sheet_(CFG.CORR).appendRow([now, s.id, s.binId, s.stream, String(reason || ''), compText_(s.materials), compText_(scored.materials), String(note || '').slice(0, 300)]);
  }
  sh.getRange(s.row, 23, 1, 4).setValues([[status === 'corrected' ? 'Corrected' : 'Confirmed', String(reason || ''), String(note || '').slice(0, 300), now]]);
  return { ok: true };
}
function compText_(mats) { return (mats || []).map(m => m.material + ' ' + m.share_pct + '%').join(', '); }
function getCorrections_(n) {
  const sh = sheet_(CFG.CORR);
  const last = sh.getLastRow();
  if (last < 2) return [];
  const from = Math.max(2, last - n + 1);
  return sh.getRange(from, 1, last - from + 1, CFG.CORR_HEAD.length).getValues().map(r => ({ binId: String(r[2]), stream: String(r[3]), reason: String(r[4]), ai: String(r[5]), corrected: String(r[6]) }));
}

/** Rating scales from the du WASTEK Vision deck (Nov 2026): general waste 10/25/50, recyclables and food 5/10/20. */
function rating_(cont, stream) {
  const t = stream === 'General waste' ? [10, 25, 50] : [5, 10, 20];
  if (cont <= t[0]) return 'Green';
  if (cont <= t[1]) return 'Yellow';
  if (cont <= t[2]) return 'Amber';
  return 'Red';
}

function writeAi_(row, a) {
  const sh = sheet_(CFG.SUBS);
  // Columns L..S  (12..19): AI status, Contamination %, Rating, Fill level % (AI), Confidence, Materials, AI notes, Analysed at
  sh.getRange(row, 12, 1, 11).setValues([[
    a.status || '', a.contamination === undefined ? '' : a.contamination, a.rating || '',
    a.fillAi === undefined ? '' : a.fillAi, a.confidence || '', a.materials || '', a.notes || '', a.analysedAt || '',
    a.tokensIn === undefined ? '' : a.tokensIn, a.tokensOut === undefined ? '' : a.tokensOut, a.model || ''
  ]]);
}

function imageBase64_(fileId) {
  const blob = DriveApp.getFileById(fileId).getBlob();
  return { type: blob.getContentType() || 'image/jpeg', data: Utilities.base64Encode(blob.getBytes()) };
}

function parseJson_(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end < 0) throw new Error('No JSON in model reply.');
  return JSON.parse(t.slice(start, end + 1));
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function checkPin_(pin) {
  const want = PropertiesService.getScriptProperties().getProperty('PIN') || '1234';
  if (String(pin || '') !== want) throw new Error('Wrong PIN.');
}

function sheet_(name) {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let sh = ss.getSheetByName(name);
  if (!sh && name === CFG.CORR) sh = ensureSheet_(ss, CFG.CORR, CFG.CORR_HEAD);
  if (!sh) throw new Error('Sheet "' + name + '" not found. Run setup() first.');
  if (name === CFG.SUBS && sh.getLastColumn() < CFG.SUB_HEAD.length) {
    sh.getRange(1, 1, 1, CFG.SUB_HEAD.length).setValues([CFG.SUB_HEAD]).setFontWeight('bold').setBackground('#e8f0ec');
  }
  return sh;
}

function ensureSheet_(ss, name, head) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#e8f0ec');
    sh.setFrozenRows(1);
  }
  return sh;
}

function folder_() {
  const id = PropertiesService.getScriptProperties().getProperty('FOLDER_ID');
  if (!id) throw new Error('Run setup() first.');
  return DriveApp.getFolderById(id);
}

function toIso_(v) {
  if (v instanceof Date && !isNaN(v)) return v.toISOString();
  return v ? String(v) : '';
}

function round1_(n) {
  n = Number(n);
  return isFinite(n) ? Math.round(n * 10) / 10 : 0;
}
