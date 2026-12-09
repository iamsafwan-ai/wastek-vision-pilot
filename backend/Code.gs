/**
 * WASTEK Vision (multi-site: Company > Site > Building are managed in the Sites tab)
 * Google Apps Script web app (standalone), writing to the Google Sheet in SHEET_ID.
 *
 * This script is the JSON API and storage layer (Sheet + Drive + AI scoring).
 * The pages (capture, dashboard, QR cards) are a static site at FRONTEND_URL.
 *
 * One-time setup: run setup() from the Apps Script editor, then deploy as a
 * Web app (Execute as: Me, Who has access: Anyone).
 */

const SHEET_ID = '1h2ONF7mYizkTncMX3QnJ8TRL9BaXf8w4Af8XjS8hAzQ';

const CFG = {
  BINS: 'Bins',
  SUBS: 'Submissions',
  FOLDER: 'WASTEK Vision Pilot - Photos',
  STREAMS: ['General waste', 'Mixed recyclables', 'Paper & card', 'Organic/food', 'Glass', 'Hazardous'],
  BIN_HEAD: ['Bin ID', 'Site', 'Building', 'Floor', 'Location', 'Stream', 'Active', 'Added'],
  SUB_HEAD: [
    'Submission ID', 'Timestamp', 'Bin ID', 'Site', 'Building', 'Floor', 'Location', 'Stream', 'Cleaner', 'Fill level', 'Note',
    'Photo 1 top view (file ID)', 'Photo 2 side view (file ID)',
    'AI status', 'Contamination %', 'Rating', 'Fill level % (AI)', 'Confidence', 'Materials (JSON)', 'AI notes', 'Analysed at',
    'Input tokens', 'Output tokens', 'Model', 'Review status', 'Review reason', 'Review note', 'Reviewed at'
  ],
  CORR: 'Corrections',
  CORR_HEAD: ['Timestamp', 'Submission ID', 'Bin ID', 'Stream', 'Reason', 'AI composition', 'Corrected composition', 'Note'],
  SITES: 'Sites',
  SITE_HEAD: ['Company', 'Site', 'Building', 'Active', 'Added'],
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
/* Per-execution memo and short-lived CacheService copies              */
/* One Apps Script execution serves one request, so module-level       */
/* variables live for that request only.                               */
/* ------------------------------------------------------------------ */
let SS_ = null, BINS_ = null, SITES_ = null;
const SHEETS_ = {};
const CACHE_BINS_S = 60, CACHE_DASH_S = 30;
function ss_() { return SS_ || (SS_ = SpreadsheetApp.openById(SHEET_ID)); }
function cacheGet_(key) {
  try { const v = CacheService.getScriptCache().get(key); return v ? JSON.parse(v) : null; } catch (err) { return null; }
}
function cachePut_(key, obj, seconds) {
  try { CacheService.getScriptCache().put(key, JSON.stringify(obj), seconds); } catch (err) { /* value over 100 KB: skip caching */ }
}
/** Call after any write that changes bins, sites, submissions or settings shown on the dashboard. */
function invalidate_() {
  BINS_ = null; SITES_ = null;
  try { CacheService.getScriptCache().removeAll(['bins', 'dash']); } catch (err) {}
}

/* ------------------------------------------------------------------ */
/* Setup and routing                                                   */
/* ------------------------------------------------------------------ */

/** Run once from the editor. Creates the tabs (Bins, Submissions, Corrections, Sites), the Drive folder and default properties. */
function setup() {
  const ss = ss_();
  ensureSheet_(ss, CFG.BINS, CFG.BIN_HEAD);
  ensureSheet_(ss, CFG.SUBS, CFG.SUB_HEAD);
  ensureSheet_(ss, CFG.CORR, CFG.CORR_HEAD);
  ensureSheet_(ss, CFG.SITES, CFG.SITE_HEAD);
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
  const html = '<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=' + FRONTEND_URL + q + '"></head><body><a href="' + FRONTEND_URL + q + '">Open WASTEK Vision</a></body></html>';
  return HtmlService.createHtmlOutput(html).setTitle('WASTEK Vision');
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
      case 'uploadPhoto': data = uploadPhoto(p.binId, p.which, p.photo); break;
      case 'submitRefs': data = submitRefs(p); break;
      case 'dashboard': data = getDashboard(p.pin); break;
      case 'addBin': data = addBin(p.pin, p.bin || p); break;
      case 'setBinActive': data = setBinActive(p.pin, p.id, p.active === true || p.active === 'true'); break;
      case 'editBin': data = editBin(p.pin, p.id, p.bin || p); break;
      case 'deleteBin': data = deleteBin(p.pin, p.id); break;
      case 'setPin': data = setPin(p.pin, p.newPin); break;
      case 'image': checkPin_(p.pin); data = getImage(p.id); break;
      case 'analyse': data = analysePending(p.pin, p.model); break;
      case 'setKey': data = setKey(p.pin, p.key, p.model); break;
      case 'review': data = reviewSubmission(p.pin, p.id, p.status, p.reason, p.note, p.materials); break;
      case 'deleteSubmission': data = deleteSubmission(p.pin, p.id); break;
      case 'importBins': data = importBins(p.pin, p.rows || []); break;
      case 'getSites': checkPin_(p.pin); data = getSites_(); break;
      case 'addSite': data = addSite(p.pin, p.site || {}); break;
      case 'editSite': data = editSite(p.pin, p.old || {}, p.site || {}); break;
      case 'deleteSite': data = deleteSite(p.pin, p.site || {}); break;
      case 'setSiteActive': data = setSiteActive(p.pin, p.site || {}, p.active === true || p.active === 'true'); break;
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
  invalidate_();
  return { hasKey: !!props.getProperty('ANTHROPIC_API_KEY'), model: props.getProperty('MODEL') || '' };
}

/** Change the dashboard PIN (current PIN required). New PIN: 4 to 8 digits. */
function setPin(pin, newPin) {
  checkPin_(pin);
  const np = String(newPin || '').trim();
  if (!/^\d{4,8}$/.test(np)) throw new Error('New PIN must be 4 to 8 digits.');
  PropertiesService.getScriptProperties().setProperty('PIN', np);
  return { changed: true };
}

/* ------------------------------------------------------------------ */
/* Bins                                                                */
/* ------------------------------------------------------------------ */

/** Bins list: read once per request, and kept in CacheService for CACHE_BINS_S seconds. */
function getBins() {
  if (BINS_) return BINS_;
  const cached = cacheGet_('bins');
  if (Array.isArray(cached)) return (BINS_ = cached);
  const sh = sheet_(CFG.BINS);
  const last = sh.getLastRow();
  if (last < 2) { BINS_ = []; cachePut_('bins', BINS_, CACHE_BINS_S); return BINS_; }
  const rows = sh.getRange(2, 1, last - 1, CFG.BIN_HEAD.length).getValues();
  BINS_ = rows.filter(r => r[0] !== '').map(r => ({
    id: String(r[0]), site: String(r[1]), building: String(r[2]), floor: String(r[3]), location: String(r[4]), stream: String(r[5]),
    active: String(r[6]).toLowerCase() !== 'no', added: toIso_(r[7])
  }));
  cachePut_('bins', BINS_, CACHE_BINS_S);
  return BINS_;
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
  const loc = checkSiteBuilding_(bin.site, bin.building);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    sheet_(CFG.BINS).appendRow([id, loc.site, loc.building, cleanText_(bin.floor), cleanText_(bin.location), bin.stream, 'Yes', new Date()]);
    invalidate_();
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
      sh.getRange(i + 2, 7).setValue(active ? 'Yes' : 'No');
      invalidate_();
      break;
    }
  }
  return getBins();
}

/** Row number (1-based) of a bin in the Bins tab, or 0. */
function binRow_(sh, id) {
  const last = sh.getLastRow();
  if (last < 2) return 0;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  const key = String(id || '').toLowerCase();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]).toLowerCase() === key) return i + 2;
  return 0;
}

/** Update site, building, floor, location and stream of a bin. The Bin ID cannot be changed. */
function editBin(pin, id, bin) {
  checkPin_(pin);
  bin = bin || {};
  if (CFG.STREAMS.indexOf(bin.stream) < 0) throw new Error('Unknown stream.');
  const loc = checkSiteBuilding_(bin.site, bin.building);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = sheet_(CFG.BINS);
    const row = binRow_(sh, id);
    if (!row) throw new Error('Bin ' + id + ' not found.');
    sh.getRange(row, 2, 1, 5).setValues([[loc.site, loc.building, cleanText_(bin.floor), cleanText_(bin.location), bin.stream]]);
    invalidate_();
  } finally {
    lock.releaseLock();
  }
  return getBins();
}

/** Delete a bin row. Submissions keep the bin ID text. */
function deleteBin(pin, id) {
  checkPin_(pin);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = sheet_(CFG.BINS);
    const row = binRow_(sh, id);
    if (!row) throw new Error('Bin ' + id + ' not found.');
    sh.deleteRow(row);
    invalidate_();
  } finally {
    lock.releaseLock();
  }
  return getBins();
}

function cleanText_(v) { return String(v == null ? '' : v).trim().slice(0, 80); }

/* ------------------------------------------------------------------ */
/* Companies, sites and buildings (Sites tab, one row per building)    */
/* A site with no buildings yet is one row with an empty Building.     */
/* Company of a bin is derived from its site name, so a site name     */
/* belongs to one company only.                                        */
/* ------------------------------------------------------------------ */

const lc_ = v => String(v == null ? '' : v).trim().toLowerCase();

/** All Sites rows, no PIN check (internal). */
function getSites_() {
  if (SITES_) return SITES_;
  const sh = sheet_(CFG.SITES);
  const last = sh.getLastRow();
  if (last < 2) return (SITES_ = []);
  return SITES_ = sh.getRange(2, 1, last - 1, CFG.SITE_HEAD.length).getValues()
    .filter(r => String(r[1]).trim() !== '')
    .map(r => ({ company: String(r[0]).trim(), site: String(r[1]).trim(), building: String(r[2]).trim(), active: String(r[3]).toLowerCase() !== 'no' }));
}

/** PIN protected list of sites. */
function getSites(pin) {
  checkPin_(pin);
  return getSites_();
}

/** Row number (1-based) of a company/site/building row in the Sites tab, or 0. Match is case-insensitive. */
function siteRow_(sh, x) {
  const last = sh.getLastRow();
  if (last < 2) return 0;
  const rows = sh.getRange(2, 1, last - 1, 3).getValues();
  for (let i = 0; i < rows.length; i++) {
    if (lc_(rows[i][0]) === lc_(x.company) && lc_(rows[i][1]) === lc_(x.site) && lc_(rows[i][2]) === lc_(x.building)) return i + 2;
  }
  return 0;
}

function cleanSite_(x) {
  x = x || {};
  const o = { company: cleanText_(x.company), site: cleanText_(x.site), building: cleanText_(x.building) };
  if (!o.company) throw new Error('Company is required.');
  if (!o.site) throw new Error('Site is required.');
  return o;
}

/** A site name belongs to one company. Throws when the site exists under another company (rows in skipRows are ignored). */
function checkSiteCompany_(sites, x, skip) {
  const other = sites.find((s, i) => i !== skip && lc_(s.site) === lc_(x.site) && lc_(s.company) !== lc_(x.company));
  if (other) throw new Error('Site ' + other.site + ' already belongs to company ' + other.company + '.');
}

function binsUsing_(site, building) {
  return getBins().filter(b => lc_(b.site) === lc_(site) && lc_(b.building) === lc_(building));
}

/** Add a company/site/building row. A site added without a building replaces nothing; adding the first building to a site fills its empty row. */
function addSite(pin, x) {
  checkPin_(pin);
  const o = cleanSite_(x);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = sheet_(CFG.SITES);
    const sites = getSites_();
    checkSiteCompany_(sites, o, -1);
    if (siteRow_(sh, o)) throw new Error(o.building ? 'Building ' + o.building + ' already exists in ' + o.site + '.' : 'Site ' + o.site + ' already exists.');
    if (o.building) {
      const empty = siteRow_(sh, { company: o.company, site: o.site, building: '' });
      if (empty) { sh.getRange(empty, 3).setValue(o.building); invalidate_(); return { sites: getSites_(), bins: getBins() }; }
    } else if (sites.some(s => lc_(s.site) === lc_(o.site))) {
      throw new Error('Site ' + o.site + ' already exists.');
    }
    sh.appendRow([o.company, o.site, o.building, 'Yes', new Date()]);
    invalidate_();
  } finally {
    lock.releaseLock();
  }
  return { sites: getSites_(), bins: getBins() };
}

/**
 * Update one Sites row (old values identify the row).
 * A new company is applied to every row of the same site, so the site keeps one company.
 * Bins registered against the old site and building are moved to the new names.
 */
function editSite(pin, oldX, newX) {
  checkPin_(pin);
  const o = { company: cleanText_(oldX && oldX.company), site: cleanText_(oldX && oldX.site), building: cleanText_(oldX && oldX.building) };
  const n = cleanSite_(newX);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = sheet_(CFG.SITES);
    const row = siteRow_(sh, o);
    if (!row) throw new Error('Site row not found. Refresh and try again.');
    const sites = getSites_();
    const dup = siteRow_(sh, n);
    if (dup && dup !== row) throw new Error('That company, site and building already exist.');
    /* other rows of the renamed site must not belong to another company, unless they are rows of the same site being recompanied */
    const sameSite = lc_(n.site) === lc_(o.site);
    const other = sites.find(s => lc_(s.site) === lc_(n.site) && lc_(s.company) !== lc_(n.company) && !(sameSite && lc_(s.company) === lc_(o.company)));
    if (other) throw new Error('Site ' + other.site + ' already belongs to company ' + other.company + '.');
    sh.getRange(row, 1, 1, 3).setValues([[n.company, n.site, n.building]]);
    /* keep one company per site */
    if (lc_(n.company) !== lc_(o.company)) {
      const last = sh.getLastRow();
      const rows = sh.getRange(2, 1, last - 1, 2).getValues();
      for (let i = 0; i < rows.length; i++) if (lc_(rows[i][1]) === lc_(n.site)) sh.getRange(i + 2, 1).setValue(n.company);
    }
    /* move bins to the new site and building names */
    if (n.site !== o.site || n.building !== o.building) {
      const bs = sheet_(CFG.BINS);
      const last = bs.getLastRow();
      if (last >= 2) {
        const rows = bs.getRange(2, 2, last - 1, 2).getValues();
        let changed = false;
        rows.forEach(r => { if (lc_(r[0]) === lc_(o.site) && lc_(r[1]) === lc_(o.building)) { r[0] = n.site; r[1] = n.building; changed = true; } });
        if (changed) bs.getRange(2, 2, last - 1, 2).setValues(rows);
      }
    }
    invalidate_();
  } finally {
    lock.releaseLock();
  }
  return { sites: getSites_(), bins: getBins() };
}

/** Delete a Sites row only when no bin is registered against that site and building. */
function deleteSite(pin, x) {
  checkPin_(pin);
  const o = { company: cleanText_(x && x.company), site: cleanText_(x && x.site), building: cleanText_(x && x.building) };
  if (binsUsing_(o.site, o.building).length) throw new Error('Remove or move the bins first.');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = sheet_(CFG.SITES);
    const row = siteRow_(sh, o);
    if (!row) throw new Error('Site row not found. Refresh and try again.');
    sh.deleteRow(row);
    invalidate_();
  } finally {
    lock.releaseLock();
  }
  return { sites: getSites_(), bins: getBins() };
}

function setSiteActive(pin, x, active) {
  checkPin_(pin);
  const sh = sheet_(CFG.SITES);
  const row = siteRow_(sh, { company: cleanText_(x && x.company), site: cleanText_(x && x.site), building: cleanText_(x && x.building) });
  if (!row) throw new Error('Site row not found. Refresh and try again.');
  sh.getRange(row, 4).setValue(active ? 'Yes' : 'No');
  invalidate_();
  return { sites: getSites_(), bins: getBins() };
}

/**
 * Bins must use a site and building from the Sites tab (case-insensitive); the stored text takes the Sites spelling.
 * While the Sites tab is empty any text is accepted, so the pilot works before setup.
 */
function checkSiteBuilding_(site, building) {
  const s = cleanText_(site), b = cleanText_(building);
  const sites = getSites_();
  if (!sites.length) return { site: s, building: b };
  const hit = sites.find(x => lc_(x.site) === lc_(s) && lc_(x.building) === lc_(b));
  if (!hit) throw new Error('Site and building not found in Configuration. Add them there first.');
  return { site: hit.site, building: hit.building };
}

/* Stream display names used on the dashboard and in import files. */
const STREAM_ALIAS = { 'general waste': 'General waste', 'mixed recyclables': 'Mixed recyclables', 'paper and card': 'Paper & card', 'paper & card': 'Paper & card', 'food waste': 'Organic/food', 'organic/food': 'Organic/food', 'glass': 'Glass', 'hazardous': 'Hazardous' };

/**
 * Bulk import. rows: [{id, company, site, building, floor, location, stream}].
 * Missing Sites rows are created. Bins are written in one setValues call.
 * Rows whose Bin ID already exists (or repeats in the file) are skipped with a reason.
 */
function importBins(pin, rows) {
  checkPin_(pin);
  if (!Array.isArray(rows) || !rows.length) throw new Error('No rows to import.');
  if (rows.length > 2000) throw new Error('Import up to 2000 bins at a time.');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  const skipped = [];
  let added = 0;
  try {
    const existing = {};
    getBins().forEach(b => { existing[lc_(b.id)] = true; });
    const sites = getSites_().slice();
    const newSites = [], fillEmpty = [], binRows = [];
    const now = new Date();
    rows.forEach(r => {
      const id = String((r && r.id) || '').trim();
      if (!id) { skipped.push({ id: '', reason: 'Missing Bin ID' }); return; }
      if (!/^[A-Za-z0-9_\-]{2,20}$/.test(id)) { skipped.push({ id: id, reason: 'Bin ID: 2 to 20 letters, numbers, - or _ only' }); return; }
      if (existing[lc_(id)]) { skipped.push({ id: id, reason: 'Bin ID already exists' }); return; }
      const stream = STREAM_ALIAS[lc_(r.stream)] || (CFG.STREAMS.indexOf(String(r.stream || '').trim()) >= 0 ? String(r.stream).trim() : '');
      if (!stream) { skipped.push({ id: id, reason: 'Unknown stream' }); return; }
      const company = cleanText_(r.company), site = cleanText_(r.site), building = cleanText_(r.building);
      if (!site) { skipped.push({ id: id, reason: 'Missing site' }); return; }
      let hit = sites.find(x => lc_(x.site) === lc_(site) && lc_(x.building) === lc_(building));
      const siteOwner = sites.find(x => lc_(x.site) === lc_(site));
      if (company && siteOwner && lc_(siteOwner.company) !== lc_(company)) { skipped.push({ id: id, reason: 'Site ' + siteOwner.site + ' belongs to company ' + siteOwner.company }); return; }
      if (!hit) {
        const co = siteOwner ? siteOwner.company : company;
        if (!co) { skipped.push({ id: id, reason: 'Missing company for a new site' }); return; }
        const siteName = siteOwner ? siteOwner.site : site;
        const empty = building ? sites.find(x => lc_(x.site) === lc_(site) && x.building === '') : null;
        if (empty) { fillEmpty.push({ company: empty.company, site: empty.site, building: building }); empty.building = building; hit = empty; }
        else { hit = { company: co, site: siteName, building: building, active: true }; sites.push(hit); newSites.push([co, siteName, building, 'Yes', now]); }
      }
      existing[lc_(id)] = true;
      binRows.push([id, hit.site, hit.building, cleanText_(r.floor), cleanText_(r.location), stream, 'Yes', now]);
    });
    const ssh = sheet_(CFG.SITES);
    fillEmpty.forEach(x => { const row = siteRow_(ssh, { company: x.company, site: x.site, building: '' }); if (row) ssh.getRange(row, 3).setValue(x.building); });
    if (newSites.length) ssh.getRange(ssh.getLastRow() + 1, 1, newSites.length, CFG.SITE_HEAD.length).setValues(newSites);
    if (binRows.length) {
      const bsh = sheet_(CFG.BINS);
      bsh.getRange(bsh.getLastRow() + 1, 1, binRows.length, CFG.BIN_HEAD.length).setValues(binRows);
      added = binRows.length;
    }
    invalidate_();
  } finally {
    lock.releaseLock();
  }
  return { added: added, skipped: skipped, sites: getSites_(), bins: getBins() };
}

/* ------------------------------------------------------------------ */
/* Capture                                                             */
/* ------------------------------------------------------------------ */

/**
 * Original one-request capture, kept for compatibility.
 * payload: { binId, cleaner, fill, note, photo1, photo2 }  (photos as data URLs, JPEG)
 */
function submitCapture(payload) {
  const bin = activeBin_(payload.binId);
  if (!payload.photo1 || !payload.photo2) throw new Error('Both photos are required.');

  const now = new Date();
  const stamp = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyyMMdd_HHmmss');
  const folder = folder_();
  const f1 = saveDataUrl_(folder, payload.photo1, stamp + '_' + bin.id + '_1_top.jpg');
  const f2 = saveDataUrl_(folder, payload.photo2, stamp + '_' + bin.id + '_2_side.jpg');
  return appendSubmission_(bin, payload, f1.getId(), f2.getId(), now);
}

/** Active bin or an error (capture actions). */
function activeBin_(binId) {
  const bin = getBin(binId);
  if (!bin) throw new Error('Unknown bin ' + binId);
  if (!bin.active) throw new Error('Bin ' + bin.id + ' is inactive.');
  return bin;
}

/**
 * Fast capture, step 1: the phone uploads each photo as soon as it is taken.
 * which: 1 (top view) or 2 (side view). Returns { fileId }.
 */
function uploadPhoto(binId, which, photo) {
  const bin = activeBin_(binId);
  const n = String(which) === '2' ? 2 : 1;
  if (!photo) throw new Error('Photo is missing.');
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd_HHmmss');
  const f = saveDataUrl_(folder_(), photo, stamp + '_' + bin.id + '_' + n + (n === 1 ? '_top' : '_side') + '.jpg');
  return { fileId: f.getId() };
}

/**
 * Fast capture, step 2: Submit sends only the two file IDs and the details.
 * payload: { binId, cleaner, fill, note, photo1Id, photo2Id }
 */
function submitRefs(payload) {
  const bin = activeBin_(payload.binId);
  if (!payload.photo1Id || !payload.photo2Id) throw new Error('Both photos are required.');
  if (String(payload.photo1Id) === String(payload.photo2Id)) throw new Error('The two photos must be different files.');
  checkPilotFile_(payload.photo1Id);
  checkPilotFile_(payload.photo2Id);
  return appendSubmission_(bin, payload, String(payload.photo1Id), String(payload.photo2Id), new Date());
}

/** Throws unless the file exists and sits in the pilot photo folder. */
function checkPilotFile_(fileId) {
  let file;
  try { file = DriveApp.getFileById(String(fileId)); } catch (err) { throw new Error('Photo not found. Please take it again.'); }
  const folderId = PropertiesService.getScriptProperties().getProperty('FOLDER_ID');
  const parents = file.getParents();
  while (parents.hasNext()) if (parents.next().getId() === folderId) return;
  throw new Error('Not a pilot photo.');
}

/** Appends one Submissions row. Used by submit (old) and submitRefs (new). */
function appendSubmission_(bin, payload, photo1Id, photo2Id, now) {
  const id = 'S' + Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyMMddHHmmss') + '-' + bin.id;
  const row = [
    id, now, bin.id, bin.site, bin.building, bin.floor, bin.location, bin.stream,
    String(payload.cleaner || '').trim().slice(0, 60),
    String(payload.fill || '').slice(0, 20),
    String(payload.note || '').trim().slice(0, 300),
    photo1Id, photo2Id,
    'Pending'
  ];
  /* AI and review columns start empty: pad to the header width */
  while (row.length < CFG.SUB_HEAD.length) row.push('');
  if (row.length !== CFG.SUB_HEAD.length) throw new Error('Internal error: submission row has ' + row.length + ' columns.');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    sheet_(CFG.SUBS).appendRow(row);
    invalidate_();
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
  const cached = cacheGet_('dash');
  if (cached && Array.isArray(cached.bins)) return cached;
  const subs = getSubmissions_();
  const props = PropertiesService.getScriptProperties();
  const out = {
    bins: getBins(),
    sites: getSites_(),
    submissions: subs,
    pending: subs.filter(s => s.aiStatus === 'Pending').length,
    hasKey: !!props.getProperty('ANTHROPIC_API_KEY'),
    model: props.getProperty('MODEL') || '',
    tz: Session.getScriptTimeZone(),
    usage: { tokensIn: subs.reduce((a, s) => a + s.tokensIn, 0), tokensOut: subs.reduce((a, s) => a + s.tokensOut, 0), scored: subs.filter(s => s.aiStatus === 'Done').length },
    catalogue: MATERIALS.map(m => ({ material: m[0], stream: m[1] })),
    corrections: getCorrections_(5).length
  };
  cachePut_('dash', out, CACHE_DASH_S);
  return out;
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
    try { materials = r[18] ? JSON.parse(r[18]) : []; } catch (err) { materials = []; }
    out.push({
      row: i + 2,
      id: String(r[0]), time: toIso_(r[1]), binId: String(r[2]), site: String(r[3]), building: String(r[4]),
      floor: String(r[5]), location: String(r[6]),
      stream: String(r[7]), cleaner: String(r[8]), fill: String(r[9]), note: String(r[10]),
      photo1: String(r[11]), photo2: String(r[12]),
      aiStatus: String(r[13] || 'Pending'),
      contamination: r[14] === '' ? null : Number(r[14]),
      rating: String(r[15]),
      fillAi: r[16] === '' ? null : Number(r[16]),
      confidence: String(r[17]),
      materials: materials,
      aiNotes: String(r[19]),
      analysedAt: toIso_(r[20]),
      tokensIn: Number(r[21]) || 0, tokensOut: Number(r[22]) || 0, model: String(r[23] || ''),
      reviewStatus: String(r[24] || ''), reviewReason: String(r[25] || ''), reviewNote: String(r[26] || ''), reviewedAt: toIso_(r[27])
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
  if (done || errors.length) invalidate_();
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
    'Score whatever waste items are visible, even if the photo does not show a bin or a bag; in that case say so in notes and set confidence to low. Reply {"error":"reason"} only if the photos are too dark, blurred, or show no waste item at all.';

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
    sh.getRange(s.row, 15, 1, 2).setValues([[scored.rate, rating_(scored.rate, s.stream)]]);   // O, P: Contamination %, Rating
    sh.getRange(s.row, 19).setValue(JSON.stringify(scored.materials));                        // S: Materials (JSON)
    sheet_(CFG.CORR).appendRow([now, s.id, s.binId, s.stream, String(reason || ''), compText_(s.materials), compText_(scored.materials), String(note || '').slice(0, 300)]);
  }
  sh.getRange(s.row, 25, 1, 4).setValues([[status === 'corrected' ? 'Corrected' : 'Confirmed', String(reason || ''), String(note || '').slice(0, 300), now]]);
  invalidate_();
  return { ok: true };
}
/** Delete a submission: its row, its two photo files (to Drive trash) and any Corrections rows for it. */
function deleteSubmission(pin, id) {
  checkPin_(pin);
  const key = String(id || '');
  if (!key) throw new Error('Submission not found');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const s = getSubmissions_().find(x => x.id === key);
    if (!s) throw new Error('Submission not found');
    sheet_(CFG.SUBS).deleteRow(s.row);
    [s.photo1, s.photo2].forEach(function (fid) {
      if (!fid) return;
      try { DriveApp.getFileById(fid).setTrashed(true); } catch (err) { /* file already gone: ignore */ }
    });
    const csh = sheet_(CFG.CORR);
    const last = csh.getLastRow();
    if (last >= 2) {
      const ids = csh.getRange(2, 2, last - 1, 1).getValues();
      for (let i = ids.length - 1; i >= 0; i--) if (String(ids[i][0]) === key) csh.deleteRow(i + 2);
    }
    invalidate_();
  } finally {
    lock.releaseLock();
  }
  return { deleted: true };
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
  // Columns N..X (14..24): AI status, Contamination %, Rating, Fill level % (AI), Confidence, Materials, AI notes, Analysed at, Input tokens, Output tokens, Model
  sh.getRange(row, 14, 1, 11).setValues([[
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
  if (SHEETS_[name]) return SHEETS_[name];
  const ss = ss_();
  let sh = ss.getSheetByName(name);
  if (!sh && name === CFG.CORR) sh = ensureSheet_(ss, CFG.CORR, CFG.CORR_HEAD);
  if (!sh && name === CFG.SITES) sh = ensureSheet_(ss, CFG.SITES, CFG.SITE_HEAD);
  if (!sh) throw new Error('Sheet "' + name + '" not found. Run setup() first.');
  if (name === CFG.SUBS) fixHeader_(sh, CFG.SUB_HEAD);
  if (name === CFG.BINS) fixHeader_(sh, CFG.BIN_HEAD);
  if (name === CFG.SITES) fixHeader_(sh, CFG.SITE_HEAD);
  SHEETS_[name] = sh;
  return sh;
}

/** Rewrites row 1 when the header has fewer columns or different text. Existing data rows are not moved. */
function fixHeader_(sh, head) {
  const lastCol = sh.getLastColumn();
  const width = Math.max(lastCol, head.length);
  const cur = lastCol ? sh.getRange(1, 1, 1, width).getValues()[0].map(v => String(v)) : [];
  const same = lastCol >= head.length && head.every((h, i) => cur[i] === h);
  if (same) return;
  sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#e8f0ec');
  if (lastCol > head.length) sh.getRange(1, head.length + 1, 1, lastCol - head.length).clearContent();
  sh.setFrozenRows(1);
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

/** Run from the editor only. Clears all pilot rows (Bins, Submissions, Corrections) but keeps headers, photos and the Sites tab. */
function resetPilotData() {
  const ss = ss_();
  [CFG.BINS, CFG.SUBS, CFG.CORR].forEach(function (name) {
    const sh = ss.getSheetByName(name);
    if (sh && sh.getLastRow() > 1) sh.deleteRows(2, sh.getLastRow() - 1);
  });
  invalidate_();
  Logger.log('Pilot rows cleared.');
}
