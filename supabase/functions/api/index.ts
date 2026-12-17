// WASTEK Vision pilot API: Supabase Edge Function 'api'.
// Port of backend/Code.gs (Google Apps Script). Same actions, same request and response JSON:
//   POST body (any content type, JSON text) {action, ...}  ->  {ok:true, data} | {ok:false, error}
// Data: Postgres tables sites, bins, submissions, corrections, config (see ../../schema.sql).
// Photos: private Storage bucket 'photos', object path <binId>/<timestamp>_<which>.jpg.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected by Supabase. PIN, MODEL and
// ANTHROPIC_API_KEY live in the config table (the key is written by the setKey action).
// Deploy with Verify JWT OFF: the front end calls this URL without a Supabase token.

import { createClient } from "npm:@supabase/supabase-js@2";

// deno-lint-ignore no-explicit-any
type Any = any;

const FRONTEND_URL = "https://iamsafwan-ai.github.io/wastek-vision-pilot/";
const BUCKET = "photos";
const TZ = "Asia/Dubai";
const SIGNED_URL_SECONDS = 3600;

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-schedule-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const CFG = {
  STREAMS: ["General waste", "Mixed recyclables", "Paper & card", "Organic/food", "Glass", "Hazardous", "E-waste", "Washroom tissue"],
  MAX_ANALYSE_PER_RUN: 5,
};

/* ------------------------------------------------------------------ */
/* Material catalogue and material-to-stream table (BRD FR-SCO-06)     */
/* Items 1-41: DA Concourse D photo catalogue, 26 Aug 2026.            */
/* Items 42+: du office additions (proposed, confirm with Safwan).     */
/* GW = General waste, MR = Mixed recyclables, PC = Paper & card,      */
/* OF = Organic/food, GL = Glass, HZ = Hazardous, EW = E-waste         */
/* ------------------------------------------------------------------ */
const MATERIALS: [string, string][] = [
  ["Clear PET water bottles", "MR"], ["Coloured PET soft-drink bottles", "MR"], ["Clear cold-drink / dessert cups", "GW"],
  ["Drink cup lids", "GW"], ["Plastic bottle caps", "MR"], ["Drinking straws", "GW"], ["Disposable cutlery", "GW"],
  ["Clear food trays / clamshells", "MR"], ["Rigid plastic tubs / buckets", "MR"], ["Thin plastic film and wrap", "GW"],
  ["Plastic carrier / retail bags", "GW"], ["Disposable gloves", "GW"], ["Sauce / condiment sachets", "GW"],
  ["Snack and crisp packets", "GW"], ["Large laminated ingredient pouch", "GW"], ["Small flexible food wrappers", "GW"],
  ["Paper hot-drink cups", "GW"], ["Corrugated paper cup sleeves", "PC"], ["Paperboard food boxes / cartons", "PC"],
  ["Paper bowls and plates", "GW"], ["Paperboard fry cartons", "PC"], ["Greaseproof food paper / liners", "GW"],
  ["Paper carrier bags", "PC"], ["Cardboard and boxboard packaging", "PC"], ["Food-soiled cardboard / boxboard", "GW"],
  ["Napkins and facial tissues", "GW"], ["Thermal paper receipts", "GW"], ["Printed paper, magazines and newspaper", "PC"],
  ["Composite milk / juice / beverage cartons", "MR"], ["Aluminium beverage cans", "MR"], ["Metal food can / tin", "MR"],
  ["Aluminium foil", "GW"], ["Mixed food leftovers and preparation scraps", "OF"], ["Bakery products, buns and doughnuts", "OF"],
  ["Fries and other potato products", "OF"], ["Chicken / meat bones and scraps", "OF"], ["Coffee grounds and coffee residue", "OF"],
  ["Residual beverages and liquid waste", "GW"], ["Disposable stirrers, picks and small sticks", "GW"],
  ["Cigarette packets / cartons", "GW"], ["Aluminium foil food trays / plates / containers", "MR"],
  // du office additions (proposed)
  ["Office printer paper and documents", "PC"], ["Envelopes", "PC"], ["Sticky notes and small paper scraps", "PC"],
  ["Coffee capsules / pods", "GW"], ["Tea bags", "OF"], ["Fruit peel and cores", "OF"], ["Glass bottles and jars", "GL"],
  ["Batteries", "HZ"], ["Electronic waste and cables", "EW"], ["Pens and stationery", "GW"], ["Chewing gum and wrappers", "GW"],
  ["Small electronic devices and accessories", "EW"], ["Printer toner and ink cartridges", "EW"],
  // washroom items (Safwan, 15 Dec 2026): hand-drying tissue can be composted, toilet tissue goes to general waste
  ["Washroom hand tissue / paper towels", "OF"], ["Toilet tissue", "GW"],
];
const STREAM_CODE: Record<string, string> = { "General waste": "GW", "Mixed recyclables": "MR", "Paper & card": "PC", "Organic/food": "OF", "Glass": "GL", "Hazardous": "HZ", "E-waste": "EW", "Washroom tissue": "WT" };
/* Where a site has no separate Paper & card or Glass stream, those materials belong in Mixed recyclables.
   E-waste and Hazardous cover for each other where only one of the two is collected. */
function belongsIn_(materialStreamCode: string, declaredStream: string, activeStreams: string[]): boolean {
  const declared = STREAM_CODE[declaredStream];
  if (materialStreamCode === declared) return true;
  if (declared === "MR" && (materialStreamCode === "PC" || materialStreamCode === "GL") && activeStreams.indexOf(materialStreamCode) < 0) return true;
  /* Washroom tissue is a bin stream only (Safwan, 17 Dec 2026): washroom bins whose bag is sent to composting.
     Compostable material (code OF, for example hand tissue) belongs in it; no material has the code WT. */
  if (declared === "WT" && materialStreamCode === "OF") return true;
  if (declared === "HZ" && materialStreamCode === "EW" && activeStreams.indexOf("EW") < 0) return true;
  if (declared === "EW" && materialStreamCode === "HZ" && activeStreams.indexOf("HZ") < 0) return true;
  return false;
}
/* The stream of a material can be changed in the Material library page. Changes are kept in the config table
   (key MATERIAL_STREAMS, JSON {material: code}) and override the table above. */
type Ovr = Record<string, string>;
function parseOvr_(raw: string): Ovr {
  try { const o = JSON.parse(raw || "{}"); return o && typeof o === "object" ? o : {}; } catch (_e) { return {}; }
}
function materialStream_(name: Any, ovr: Ovr = {}): string | null {
  const k = String(name || "").toLowerCase().trim();
  const hit = MATERIALS.find((m) => m[0].toLowerCase() === k);
  return hit ? (ovr[hit[0]] || hit[1]) : null;
}
const catalogue_ = (ovr: Ovr = {}) => MATERIALS.map((m) => ({ material: m[0], stream: ovr[m[0]] || m[1], standard: m[1] }));

/* Stream display names used on the dashboard and in import files. */
const STREAM_ALIAS: Record<string, string> = { "washroom tissue": "Washroom tissue", "general waste": "General waste", "mixed recyclables": "Mixed recyclables", "paper and card": "Paper & card", "paper & card": "Paper & card", "food waste": "Organic/food", "organic/food": "Organic/food", "glass": "Glass", "hazardous": "Hazardous", "e-waste": "E-waste", "ewaste": "E-waste", "e waste": "E-waste", "electronic waste": "E-waste" };

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */
const lc_ = (v: Any) => String(v == null ? "" : v).trim().toLowerCase();
function cleanText_(v: Any): string { return String(v == null ? "" : v).trim().slice(0, 80); }
function round1_(n: Any): number { n = Number(n); return isFinite(n) ? Math.round(n * 10) / 10 : 0; }
function toIso_(v: Any): string {
  if (!v) return "";
  const d = new Date(v);
  return isNaN(d.getTime()) ? String(v) : d.toISOString();
}
const NOT_ALLOWED = "Not allowed for this login.";
/** Random 6-digit PIN (100000 to 999999) for a customer login. */
function randomPin_(): string { const a = new Uint32Array(1); crypto.getRandomValues(a); return String(100000 + (a[0] % 900000)); }
function accRow_(r: Any) {
  return { id: Number(r.id), company: String(r.company ?? ""), pin: String(r.pin ?? ""), role: String(r.role ?? "customer"), label: String(r.label ?? ""), active: r.active !== false, created: toIso_(r.created) };
}
function compText_(mats: Any[]): string { return (mats || []).map((m: Any) => m.material + " " + m.share_pct + "%").join(", "); }
function must<T = Any>(res: { data: T; error: Any }): T {
  if (res.error) throw new Error(res.error.message || String(res.error));
  return res.data;
}
/** Date parts in Asia/Dubai (the Apps Script project time zone). */
function dubai_(d: Date) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(d)) p[x.type] = x.value;
  return p;
}
/** yyMMddHHmmss in Asia/Dubai, used in submission IDs. */
function subStamp_(d: Date): string { const p = dubai_(d); return p.year.slice(-2) + p.month + p.day + p.hour + p.minute + p.second; }
/** yyyyMMdd_HHmmss_SSS in Asia/Dubai, used in photo object names. */
function fileStamp_(d: Date): string { const p = dubai_(d); return p.year + p.month + p.day + "_" + p.hour + p.minute + p.second + "_" + String(d.getMilliseconds()).padStart(3, "0"); }

/* Photo object paths written by this API: <binId>/<yyyyMMdd_HHmmss_SSS>_<1|2>.jpg */
const PHOTO_PATH_RE = /^[A-Za-z0-9_\-]{2,20}\/[0-9_]+_[12]\.jpg$/;

function bytesToBase64_(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function base64ToBytes_(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function parseJson_(text: Any): Any {
  const t = String(text || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end < 0) throw new Error("No JSON in model reply.");
  return JSON.parse(t.slice(start, end + 1));
}

/** Rating scales from the du WASTEK Vision deck (Nov 2026): general waste 10/25/50, recyclables and food 5/10/20. */
function rating_(cont: number, stream: string): string {
  const t = stream === "General waste" ? [10, 25, 50] : [5, 10, 20];
  if (cont <= t[0]) return "Green";
  if (cont <= t[1]) return "Yellow";
  if (cont <= t[2]) return "Amber";
  return "Red";
}

/* ------------------------------------------------------------------ */
/* One Api instance per request (per-request memo of bins, sites,      */
/* config; module state is shared between requests in Deno)            */
/* ------------------------------------------------------------------ */
const supabase = createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", {
  auth: { persistSession: false, autoRefreshToken: false },
});

class Api {
  sb = supabase;
  BINS_: Any[] | null = null;
  SITES_: Any[] | null = null;
  CONF_: Record<string, string> | null = null;

  invalidate_() { this.BINS_ = null; this.SITES_ = null; this.CONF_ = null; }

  /* ---------- config (replaces Script Properties) ---------- */
  async conf_(): Promise<Record<string, string>> {
    if (this.CONF_) return this.CONF_;
    const rows = must(await this.sb.from("config").select("key,value")) as Any[];
    const o: Record<string, string> = {};
    (rows || []).forEach((r) => { o[r.key] = r.value == null ? "" : String(r.value); });
    return (this.CONF_ = o);
  }
  async getConf_(key: string): Promise<string> { return (await this.conf_())[key] || ""; }
  async setConf_(key: string, value: string) {
    must(await this.sb.from("config").upsert({ key, value }, { onConflict: "key" }));
    this.CONF_ = null;
  }
  /* ---------- logins: admin (config PIN) or customer (active row in the access table) ---------- */
  AUTH: { role: string; company: string | null } | null = null;

  /** Resolves a PIN to {role, company}. Admin is the config PIN; a customer PIN is an active access row. */
  async auth_(pin: Any): Promise<{ role: string; company: string | null }> {
    const p = String(pin || "");
    const want = (await this.getConf_("PIN")) || "1234";
    if (p && p === want) return (this.AUTH = { role: "admin", company: null });
    if (p.trim()) {
      /* a missing access table (migration not run yet) behaves like no match */
      const { data, error } = await this.sb.from("access").select("company").eq("pin", p.trim()).eq("active", true).limit(1);
      if (!error && data && data.length) return (this.AUTH = { role: "customer", company: String(data[0].company || "") });
    }
    this.AUTH = null;
    throw new Error("Wrong PIN.");
  }
  async admin_(pin: Any) {
    const a = await this.auth_(pin);
    if (a.role !== "admin") throw new Error(NOT_ALLOWED);
    return a;
  }
  isCust_(): boolean { return !!this.AUTH && this.AUTH.role === "customer"; }

  /* ---------- customer scoping (admin sees everything) ---------- */
  async mySites_(): Promise<Any[]> {
    const all = await this.getSites_();
    if (!this.isCust_()) return all;
    const co = lc_(this.AUTH!.company);
    return all.filter((s) => lc_(s.company) === co);
  }
  async mySiteSet_(): Promise<Set<string>> { return new Set((await this.mySites_()).map((s) => lc_(s.site))); }
  async myBins_(): Promise<Any[]> {
    const all = await this.getBins();
    if (!this.isCust_()) return all;
    const set = await this.mySiteSet_();
    return all.filter((b) => set.has(lc_(b.site)));
  }
  async binIsMine_(b: Any): Promise<boolean> { return !this.isCust_() || (!!b && (await this.mySiteSet_()).has(lc_(b.site))); }
  /** Customer company spelling as stored in Sites (falls back to the access row text). */
  async myCompanyName_(): Promise<string> {
    const co = String((this.AUTH && this.AUTH.company) || "");
    const hit = (await this.getSites_()).find((s) => lc_(s.company) === lc_(co));
    return cleanText_(hit ? hit.company : co);
  }
  /**
   * Submissions of the customer's sites. A submission counts by its stored site; when that site name
   * no longer exists in Sites (renamed since), the bin's current site decides.
   */
  async subsMine_(subs: Any[]): Promise<Any[]> {
    if (!this.isCust_()) return subs;
    const mine = await this.mySiteSet_();
    const known = new Set((await this.getSites_()).map((s) => lc_(s.site)));
    const binSite: Record<string, string> = {};
    (await this.getBins()).forEach((b) => { binSite[lc_(b.id)] = lc_(b.site); });
    return subs.filter((s) => {
      const site = lc_(s.site);
      if (site && known.has(site)) return mine.has(site);
      return mine.has(binSite[lc_(s.binId)] || "");
    });
  }

  /** Reads every row (PostgREST returns at most 1000 rows per request). */
  async selectAll_(table: string, cols: string, order: [string, boolean][], filter?: (q: Any) => Any): Promise<Any[]> {
    const out: Any[] = [];
    const page = 1000;
    for (let from = 0; ; from += page) {
      let q: Any = this.sb.from(table).select(cols);
      if (filter) q = filter(q);
      order.forEach(([c, asc]) => { q = q.order(c, { ascending: asc }); });
      const rows = must(await q.range(from, from + page - 1)) as Any[];
      out.push(...(rows || []));
      if (!rows || rows.length < page) break;
    }
    return out;
  }

  /* ---------- dispatcher (same switch as api_ in Code.gs) ---------- */
  async api_(action: Any, p: Any, hdr: { scheduleKey?: string } = {}): Promise<Any> {
    switch (action) {
      case "ping": return { time: new Date().toISOString() };
      case "login": { const a = await this.auth_(p.pin); return { role: a.role, company: a.company }; }
      /* getBin and getBins stay open for the capture page; with a PIN they are scoped to that login */
      case "getBin": {
        if (p.pin === undefined || p.pin === null || p.pin === "") return await this.getBin(p.id);
        await this.auth_(p.pin);
        const b = await this.getBin(p.id);
        return b && (await this.binIsMine_(b)) ? b : null;
      }
      case "getBins": {
        if (p.pin === undefined || p.pin === null || p.pin === "") return await this.getBins();
        await this.auth_(p.pin);
        return await this.myBins_();
      }
      case "submit": return await this.submitCapture(p);
      case "uploadPhoto": return await this.uploadPhoto(p.binId, p.which, p.photo);
      case "submitRefs": return await this.submitRefs(p);
      case "dashboard": return await this.getDashboard(p.pin);
      case "addBin": return await this.addBin(p.pin, p.bin || p);
      case "setBinActive": return await this.setBinActive(p.pin, p.id, p.active === true || p.active === "true");
      case "editBin": return await this.editBin(p.pin, p.id, p.bin || p);
      case "deleteBin": return await this.deleteBin(p.pin, p.id);
      case "setPin": return await this.setPin(p.pin, p.newPin);
      case "image": await this.auth_(p.pin); await this.checkImageScope_(p.id); return await this.getImage(p.id);
      case "analyse": return await this.analysePending(p.pin, p.model, p.retryErrors === true, Array.isArray(p.ids) ? p.ids : undefined);
      case "setKey": return await this.setKey(p.pin, p.key, p.model);
      case "review": return await this.reviewSubmission(p.pin, p.id, p.status, p.reason, p.note, p.materials);
      case "deleteSubmission": return await this.deleteSubmission(p.pin, p.id);
      case "importBins": return await this.importBins(p.pin, p.rows || []);
      case "getSites": await this.auth_(p.pin); return await this.mySites_();
      case "addSite": return await this.addSite(p.pin, p.site || {});
      case "editSite": return await this.editSite(p.pin, p.old || {}, p.site || {});
      case "deleteSite": return await this.deleteSite(p.pin, p.site || {});
      case "setSiteActive": return await this.setSiteActive(p.pin, p.site || {}, p.active === true || p.active === "true");
      case "catalogue": return catalogue_(await this.ovr_());
      case "setMaterialStream": return await this.setMaterialStream(p.pin, p.material, p.stream);
      case "listAccess": return await this.listAccess(p.pin);
      case "addAccess": return await this.addAccess(p.pin, p.company, p.label, p.newPin);
      case "setAccessPin": return await this.setAccessPin(p.pin, p.id, p.newPin);
      case "setAccessActive": return await this.setAccessActive(p.pin, p.id, p.active === true || p.active === "true");
      case "deleteAccess": return await this.deleteAccess(p.pin, p.id);
      case "analyseScheduled": return await this.analyseScheduled(hdr.scheduleKey);
      default: throw new UnknownAction();
    }
  }

  /** Store the Anthropic API key and model from the dashboard (PIN protected). */
  async setKey(pin: Any, key: Any, model: Any) {
    await this.admin_(pin);
    if (key) await this.setConf_("ANTHROPIC_API_KEY", String(key).trim());
    if (model) await this.setConf_("MODEL", String(model).trim());
    const c = await this.conf_();
    return { hasKey: !!c.ANTHROPIC_API_KEY, model: c.MODEL || "" };
  }

  /** Change the dashboard PIN (current PIN required). New PIN: 4 to 8 digits. */
  async setPin(pin: Any, newPin: Any) {
    await this.admin_(pin);
    const np = String(newPin || "").trim();
    if (!/^\d{4,8}$/.test(np)) throw new Error("New PIN must be 4 to 8 digits.");
    const used = await this.sb.from("access").select("id").eq("pin", np).limit(1);
    if (!used.error && used.data && used.data.length) throw new Error("That PIN is used by a customer login. Choose another.");
    await this.setConf_("PIN", np);
    return { changed: true };
  }

  /* ---------- Bins ---------- */
  async getBins(): Promise<Any[]> {
    if (this.BINS_) return this.BINS_;
    const rows = await this.selectAll_("bins", "id,site,building,floor,location,stream,active,added", [["added", true], ["id", true]]);
    this.BINS_ = rows.map((r) => ({
      id: String(r.id), site: String(r.site ?? ""), building: String(r.building ?? ""), floor: String(r.floor ?? ""),
      location: String(r.location ?? ""), stream: String(r.stream ?? ""), active: r.active !== false, added: toIso_(r.added),
    }));
    return this.BINS_;
  }

  async getBin(id: Any) {
    const bins = await this.getBins();
    const key = String(id || "").toLowerCase();
    return bins.find((b) => b.id.toLowerCase() === key) || null;
  }

  async addBin(pin: Any, bin: Any) {
    await this.auth_(pin);
    const id = String(bin.id || "").trim();
    if (!/^[A-Za-z0-9_\-]{2,20}$/.test(id)) throw new Error("Bin ID: 2 to 20 letters, numbers, - or _ only (no spaces).");
    if (CFG.STREAMS.indexOf(bin.stream) < 0) throw new Error("Unknown stream.");
    if (await this.getBin(id)) throw new Error("Bin ID " + id + " already exists.");
    const loc = await this.checkSiteBuilding_(bin.site, bin.building);
    if (this.isCust_() && !(await this.mySiteSet_()).has(lc_(loc.site))) throw new Error(NOT_ALLOWED);
    must(await this.sb.from("bins").insert({
      id, site: loc.site, building: loc.building, floor: cleanText_(bin.floor), location: cleanText_(bin.location),
      stream: bin.stream, active: true, added: new Date().toISOString(),
    }));
    this.invalidate_();
    return await this.myBins_();
  }

  async setBinActive(pin: Any, id: Any, active: boolean) {
    await this.auth_(pin);
    const b = await this.getBin(id);
    if (b && !(await this.binIsMine_(b))) throw new Error("Bin " + id + " not found.");
    if (b) {
      must(await this.sb.from("bins").update({ active: !!active }).eq("id", b.id));
      this.invalidate_();
    }
    return await this.myBins_();
  }

  /** Update site, building, floor, location and stream of a bin. The Bin ID cannot be changed. */
  async editBin(pin: Any, id: Any, bin: Any) {
    await this.auth_(pin);
    bin = bin || {};
    if (CFG.STREAMS.indexOf(bin.stream) < 0) throw new Error("Unknown stream.");
    const loc = await this.checkSiteBuilding_(bin.site, bin.building);
    const b = await this.getBin(id);
    if (!b || !(await this.binIsMine_(b))) throw new Error("Bin " + id + " not found.");
    if (this.isCust_() && !(await this.mySiteSet_()).has(lc_(loc.site))) throw new Error(NOT_ALLOWED);
    must(await this.sb.from("bins").update({
      site: loc.site, building: loc.building, floor: cleanText_(bin.floor), location: cleanText_(bin.location), stream: bin.stream,
    }).eq("id", b.id));
    this.invalidate_();
    /* a new stream changes the rule for this bin: its inspections follow, and scored ones are re-rated (no AI call) */
    if (b.stream !== bin.stream) {
      const subs = await this.getSubmissions_((q) => q.eq("bin_id", b.id));
      for (const s of subs) {
        const upd: Any = { stream: bin.stream };
        if (s.aiStatus === "Done" && Array.isArray(s.materials)) {
          const scored = await this.scoreComposition_(s.materials, bin.stream);
          upd.contamination = scored.rate; upd.rating = rating_(scored.rate, bin.stream); upd.materials = scored.materials;
        }
        must(await this.sb.from("submissions").update(upd).eq("id", s.id));
      }
    }
    return await this.myBins_();
  }

  /** Delete a bin row. Submissions keep the bin ID text. */
  async deleteBin(pin: Any, id: Any) {
    await this.auth_(pin);
    const b = await this.getBin(id);
    if (!b || !(await this.binIsMine_(b))) throw new Error("Bin " + id + " not found.");
    must(await this.sb.from("bins").delete().eq("id", b.id));
    this.invalidate_();
    return await this.myBins_();
  }

  /* ---------- Companies, sites and buildings (one row per building) ---------- */
  async getSites_(): Promise<Any[]> {
    if (this.SITES_) return this.SITES_;
    const rows = await this.selectAll_("sites", "company,site,building,active,added", [["added", true], ["site", true], ["building", true]]);
    this.SITES_ = rows
      .filter((r) => String(r.site ?? "").trim() !== "")
      .map((r) => ({ company: String(r.company ?? "").trim(), site: String(r.site ?? "").trim(), building: String(r.building ?? "").trim(), active: r.active !== false }));
    return this.SITES_;
  }

  /** Stored row (exact key values) matching company/site/building case-insensitively, or null. */
  async siteRow_(x: Any): Promise<Any | null> {
    const sites = await this.getSites_();
    return sites.find((r) => lc_(r.company) === lc_(x.company) && lc_(r.site) === lc_(x.site) && lc_(r.building) === lc_(x.building)) || null;
  }

  cleanSite_(x: Any) {
    x = x || {};
    const o = { company: cleanText_(x.company), site: cleanText_(x.site), building: cleanText_(x.building) };
    if (!o.company) throw new Error("Customer is required.");
    if (!o.site) throw new Error("Site is required.");
    return o;
  }

  checkSiteCompany_(sites: Any[], x: Any) {
    const other = sites.find((s) => lc_(s.site) === lc_(x.site) && lc_(s.company) !== lc_(x.company));
    if (other) throw new Error(this.isCust_() ? "Site " + other.site + " is already in use. Choose another site name." : "Site " + other.site + " already belongs to customer " + other.company + ".");
  }

  async binsUsing_(site: Any, building: Any) {
    return (await this.getBins()).filter((b) => lc_(b.site) === lc_(site) && lc_(b.building) === lc_(building));
  }

  async sitesAndBins_() {
    this.invalidate_();
    return { sites: await this.mySites_(), bins: await this.myBins_() };
  }

  /** Add a company/site/building row. Adding the first building to a site fills its empty row. */
  async addSite(pin: Any, x: Any) {
    await this.auth_(pin);
    if (this.isCust_()) x = Object.assign({}, x || {}, { company: await this.myCompanyName_() });
    const o = this.cleanSite_(x);
    const sites = await this.getSites_();
    this.checkSiteCompany_(sites, o);
    if (await this.siteRow_(o)) throw new Error(o.building ? "Building " + o.building + " already exists in " + o.site + "." : "Site " + o.site + " already exists.");
    if (o.building) {
      const empty = await this.siteRow_({ company: o.company, site: o.site, building: "" });
      if (empty) {
        must(await this.sb.from("sites").update({ building: o.building }).eq("site", empty.site).eq("building", empty.building));
        return await this.sitesAndBins_();
      }
    } else if (sites.some((s) => lc_(s.site) === lc_(o.site))) {
      throw new Error("Site " + o.site + " already exists.");
    }
    must(await this.sb.from("sites").insert({ company: o.company, site: o.site, building: o.building, active: true, added: new Date().toISOString() }));
    return await this.sitesAndBins_();
  }

  /**
   * Update one Sites row (old values identify the row).
   * A new company is applied to every row of the same site, so the site keeps one company.
   * Bins registered against the old site and building are moved to the new names.
   */
  async editSite(pin: Any, oldX: Any, newX: Any) {
    await this.auth_(pin);
    const o = { company: cleanText_(oldX && oldX.company), site: cleanText_(oldX && oldX.site), building: cleanText_(oldX && oldX.building) };
    if (this.isCust_()) newX = Object.assign({}, newX || {}, { company: o.company });
    const n = this.cleanSite_(newX);
    const row = await this.siteRow_(o);
    if (!row || (this.isCust_() && lc_(row.company) !== lc_(this.AUTH!.company))) throw new Error("Site row not found. Refresh and try again.");
    const sites = await this.getSites_();
    const dup = await this.siteRow_(n);
    if (dup && dup !== row) throw new Error("That company, site and building already exist.");
    const sameSite = lc_(n.site) === lc_(o.site);
    const other = sites.find((s) => lc_(s.site) === lc_(n.site) && lc_(s.company) !== lc_(n.company) && !(sameSite && lc_(s.company) === lc_(o.company)));
    if (other) throw new Error(this.isCust_() ? "Site " + other.site + " is already in use. Choose another site name." : "Site " + other.site + " already belongs to customer " + other.company + ".");
    must(await this.sb.from("sites").update({ company: n.company, site: n.site, building: n.building }).eq("site", row.site).eq("building", row.building));
    /* keep one company per site */
    if (lc_(n.company) !== lc_(o.company)) {
      this.SITES_ = null;
      const all = await this.getSites_();
      for (const s of all) {
        if (lc_(s.site) === lc_(n.site) && s.company !== n.company) {
          must(await this.sb.from("sites").update({ company: n.company }).eq("site", s.site).eq("building", s.building));
        }
      }
    }
    /* move bins to the new site and building names */
    if (n.site !== o.site || n.building !== o.building) {
      const ids = (await this.getBins()).filter((b) => lc_(b.site) === lc_(o.site) && lc_(b.building) === lc_(o.building)).map((b) => b.id);
      if (ids.length) must(await this.sb.from("bins").update({ site: n.site, building: n.building }).in("id", ids));
    }
    return await this.sitesAndBins_();
  }

  /** Delete a Sites row only when no bin is registered against that site and building. */
  async deleteSite(pin: Any, x: Any) {
    await this.auth_(pin);
    const o = { company: cleanText_(x && x.company), site: cleanText_(x && x.site), building: cleanText_(x && x.building) };
    if (this.isCust_()) {
      const own = await this.siteRow_(o);
      if (!own || lc_(own.company) !== lc_(this.AUTH!.company)) throw new Error("Site row not found. Refresh and try again.");
    }
    if ((await this.binsUsing_(o.site, o.building)).length) throw new Error("Remove or move the bins first.");
    const row = await this.siteRow_(o);
    if (!row) throw new Error("Site row not found. Refresh and try again.");
    must(await this.sb.from("sites").delete().eq("site", row.site).eq("building", row.building));
    return await this.sitesAndBins_();
  }

  async setSiteActive(pin: Any, x: Any, active: boolean) {
    await this.auth_(pin);
    const row = await this.siteRow_({ company: cleanText_(x && x.company), site: cleanText_(x && x.site), building: cleanText_(x && x.building) });
    if (!row || (this.isCust_() && lc_(row.company) !== lc_(this.AUTH!.company))) throw new Error("Site row not found. Refresh and try again.");
    must(await this.sb.from("sites").update({ active: !!active }).eq("site", row.site).eq("building", row.building));
    return await this.sitesAndBins_();
  }

  /**
   * Bins must use a site and building from the Sites table (case-insensitive); the stored text takes the Sites spelling.
   * While the Sites table is empty any text is accepted, so the pilot works before setup.
   */
  async checkSiteBuilding_(site: Any, building: Any) {
    const s = cleanText_(site), b = cleanText_(building);
    const sites = await this.getSites_();
    if (!sites.length) return { site: s, building: b };
    const hit = sites.find((x) => lc_(x.site) === lc_(s) && lc_(x.building) === lc_(b));
    if (!hit) throw new Error("Site and building not found in Configuration. Add them there first.");
    return { site: hit.site, building: hit.building };
  }

  /**
   * Bulk import. rows: [{id, company, site, building, floor, location, stream}].
   * Missing Sites rows are created. Bins are written in one insert.
   * Rows whose Bin ID already exists (or repeats in the file) are skipped with a reason.
   */
  async importBins(pin: Any, rows: Any) {
    await this.auth_(pin);
    const cust = this.isCust_();
    const myCo = cust ? await this.myCompanyName_() : "";
    if (!Array.isArray(rows) || !rows.length) throw new Error("No rows to import.");
    if (rows.length > 2000) throw new Error("Import up to 2000 bins at a time.");
    const skipped: Any[] = [];
    let added = 0;
    const existing: Record<string, boolean> = {};
    (await this.getBins()).forEach((b) => { existing[lc_(b.id)] = true; });
    const sites = (await this.getSites_()).map((s) => Object.assign({}, s));
    const newSites: Any[] = [], fillEmpty: Any[] = [], binRows: Any[] = [];
    const now = new Date().toISOString();
    rows.forEach((r: Any) => {
      const id = String((r && r.id) || "").trim();
      if (!id) { skipped.push({ id: "", reason: "Missing Bin ID" }); return; }
      if (!/^[A-Za-z0-9_\-]{2,20}$/.test(id)) { skipped.push({ id: id, reason: "Bin ID: 2 to 20 letters, numbers, - or _ only" }); return; }
      if (existing[lc_(id)]) { skipped.push({ id: id, reason: "Bin ID already exists" }); return; }
      const stream = STREAM_ALIAS[lc_(r.stream)] || (CFG.STREAMS.indexOf(String(r.stream || "").trim()) >= 0 ? String(r.stream).trim() : "");
      if (!stream) { skipped.push({ id: id, reason: "Unknown stream" }); return; }
      /* a customer login always imports into its own company */
      const company = cust ? myCo : cleanText_(r.company), site = cleanText_(r.site), building = cleanText_(r.building);
      if (!site) { skipped.push({ id: id, reason: "Missing site" }); return; }
      let hit = sites.find((x) => lc_(x.site) === lc_(site) && lc_(x.building) === lc_(building));
      const siteOwner = sites.find((x) => lc_(x.site) === lc_(site));
      if (company && siteOwner && lc_(siteOwner.company) !== lc_(company)) { skipped.push({ id: id, reason: cust ? "Site " + siteOwner.site + " is not available for this login" : "Site " + siteOwner.site + " belongs to customer " + siteOwner.company }); return; }
      if (!hit) {
        const co = siteOwner ? siteOwner.company : company;
        if (!co) { skipped.push({ id: id, reason: "Missing customer for a new site" }); return; }
        const siteName = siteOwner ? siteOwner.site : site;
        const empty = building ? sites.find((x) => lc_(x.site) === lc_(site) && x.building === "") : null;
        if (empty) { fillEmpty.push({ company: empty.company, site: empty.site, building: building }); empty.building = building; hit = empty; }
        else { hit = { company: co, site: siteName, building: building, active: true }; sites.push(hit); newSites.push({ company: co, site: siteName, building: building, active: true, added: now }); }
      }
      existing[lc_(id)] = true;
      binRows.push({ id, site: hit.site, building: hit.building, floor: cleanText_(r.floor), location: cleanText_(r.location), stream, active: true, added: now });
    });
    for (const x of fillEmpty) {
      must(await this.sb.from("sites").update({ building: x.building }).eq("site", x.site).eq("building", ""));
    }
    if (newSites.length) must(await this.sb.from("sites").insert(newSites));
    if (binRows.length) {
      must(await this.sb.from("bins").insert(binRows));
      added = binRows.length;
    }
    const sb = await this.sitesAndBins_();
    return { added: added, skipped: skipped, sites: sb.sites, bins: sb.bins };
  }

  /* ---------- Capture ---------- */

  /** Active bin or an error (capture actions). */
  async activeBin_(binId: Any) {
    const bin = await this.getBin(binId);
    if (!bin) throw new Error("Unknown bin " + binId);
    if (!bin.active) throw new Error("Bin " + bin.id + " is inactive.");
    return bin;
  }

  /** Decodes a JPEG/PNG data URL and uploads it to the photos bucket. Returns the object path. */
  async saveDataUrl_(binId: string, n: number, dataUrl: Any): Promise<string> {
    const m = /^data:(image\/[a-z]+);base64,(.+)$/i.exec(String(dataUrl || ""));
    if (!m) throw new Error("Bad image data.");
    let bytes: Uint8Array;
    try { bytes = base64ToBytes_(m[2]); } catch (_e) { throw new Error("Bad image data."); }
    if (bytes.length > 6 * 1024 * 1024) throw new Error("Photo too large.");
    const path = binId + "/" + fileStamp_(new Date()) + "_" + n + ".jpg";
    must(await this.sb.storage.from(BUCKET).upload(path, bytes, { contentType: "image/jpeg", upsert: false }));
    return path;
  }

  /**
   * Original one-request capture, kept for compatibility.
   * payload: { binId, cleaner, fill, note, photo1, photo2 }  (photos as data URLs, JPEG)
   */
  async submitCapture(payload: Any) {
    const bin = await this.activeBin_(payload.binId);
    if (!payload.photo1 || !payload.photo2) throw new Error("Both photos are required.");
    const now = new Date();
    const f1 = await this.saveDataUrl_(bin.id, 1, payload.photo1);
    const f2 = await this.saveDataUrl_(bin.id, 2, payload.photo2);
    return await this.appendSubmission_(bin, payload, f1, f2, now);
  }

  /**
   * Fast capture, step 1: the phone uploads each photo as soon as it is taken.
   * which: 1 (top view) or 2 (side view). Returns { fileId } (the storage object path).
   */
  async uploadPhoto(binId: Any, which: Any, photo: Any) {
    const bin = await this.activeBin_(binId);
    const n = String(which) === "2" ? 2 : 1;
    if (!photo) throw new Error("Photo is missing.");
    const path = await this.saveDataUrl_(bin.id, n, photo);
    return { fileId: path };
  }

  /**
   * Fast capture, step 2: Submit sends only the two file IDs and the details.
   * payload: { binId, cleaner, fill, note, photo1Id, photo2Id }
   */
  async submitRefs(payload: Any) {
    const bin = await this.activeBin_(payload.binId);
    if (!payload.photo1Id || !payload.photo2Id) throw new Error("Both photos are required.");
    if (String(payload.photo1Id) === String(payload.photo2Id)) throw new Error("The two photos must be different files.");
    await this.checkPilotFile_(payload.photo1Id);
    await this.checkPilotFile_(payload.photo2Id);
    /* takenAt: capture time sent by a phone that queued the inspection offline (kept within the last 30 days) */
    const now = new Date();
    let when = now;
    const t = payload.takenAt ? new Date(String(payload.takenAt)) : null;
    if (t && !isNaN(t.getTime()) && t.getTime() < now.getTime() + 5 * 60000 && now.getTime() - t.getTime() < 30 * 86400000) when = t;
    return await this.appendSubmission_(bin, payload, String(payload.photo1Id), String(payload.photo2Id), when, !!payload.takenAt);
  }

  /** Throws unless the object exists in the photos bucket with a pilot path. */
  async checkPilotFile_(fileId: Any) {
    const path = String(fileId || "");
    if (!PHOTO_PATH_RE.test(path)) throw new Error("Not a pilot photo.");
    const slash = path.indexOf("/");
    const dir = path.slice(0, slash), name = path.slice(slash + 1);
    const { data, error } = await this.sb.storage.from(BUCKET).list(dir, { search: name, limit: 100 });
    if (error || !(data || []).some((o: Any) => o.name === name)) throw new Error("Photo not found. Please take it again.");
  }

  /** Inserts one submission. Used by submit (old) and submitRefs (new). */
  async appendSubmission_(bin: Any, payload: Any, photo1Id: string, photo2Id: string, now: Date, queued = false) {
    const id = "S" + subStamp_(now) + "-" + bin.id;
    const res = await this.sb.from("submissions").insert({
      id, ts: now.toISOString(), bin_id: bin.id, site: bin.site, building: bin.building, floor: bin.floor,
      location: bin.location, stream: bin.stream,
      cleaner: String(payload.cleaner || "").trim().slice(0, 60),
      fill: String(payload.fill || "").slice(0, 20),
      note: String(payload.note || "").trim().slice(0, 300),
      photo1: photo1Id, photo2: photo2Id, ai_status: "Pending",
    });
    if (res.error) {
      if (res.error.code === "23505") {
        /* a queued inspection retried after a lost reply: the same capture time gives the same id, so it is already saved */
        if (queued) return { id: id, time: now.toISOString(), duplicate: true };
        throw new Error("This bin was submitted a second ago. Wait a moment and try again.");
      }
      throw new Error(res.error.message);
    }
    return { id: id, time: now.toISOString() };
  }

  /** Returns a signed URL (1 hour) for a photo stored in the pilot bucket: { url }. */
  async getImage(fileId: Any) {
    const path = String(fileId || "");
    if (!PHOTO_PATH_RE.test(path)) throw new Error("Not a pilot photo.");
    const d = must(await this.sb.storage.from(BUCKET).createSignedUrl(path, SIGNED_URL_SECONDS)) as Any;
    return { url: d.signedUrl };
  }

  /** A customer login may open only photos of its own submissions. */
  async checkImageScope_(fileId: Any) {
    if (!this.isCust_()) return;
    const path = String(fileId || "");
    if (!PHOTO_PATH_RE.test(path)) throw new Error("Not a pilot photo.");
    /* path is limited to letters, digits, _ - / . by PHOTO_PATH_RE, so it is safe inside the or() filter */
    const rows = await this.getSubmissions_((q) => q.or("photo1.eq." + path + ",photo2.eq." + path));
    if (!(await this.subsMine_(rows)).length) throw new Error(NOT_ALLOWED);
  }

  /* ---------- Dashboard ---------- */
  async getDashboard(pin: Any) {
    await this.auth_(pin);
    if (this.isCust_()) {
      /* customer: own company only; no AI key, model, usage or token fields */
      const subs = await this.subsMine_(await this.getSubmissions_());
      await this.addPhotoUrls_(subs);
      subs.forEach((s) => {
        delete s.tokensIn; delete s.tokensOut; delete s.model;
        if (s.aiStatus !== "Done") s.aiNotes = "";
      });
      return {
        bins: await this.myBins_(),
        sites: await this.mySites_(),
        submissions: subs,
        pending: subs.filter((s) => s.aiStatus === "Pending").length,
        tz: TZ,
        catalogue: catalogue_(await this.ovr_()),
      };
    }
    const subs = await this.getSubmissions_();
    await this.addPhotoUrls_(subs);
    const c = await this.conf_();
    return {
      bins: await this.getBins(),
      sites: await this.getSites_(),
      submissions: subs,
      pending: subs.filter((s) => s.aiStatus === "Pending").length,
      hasKey: !!c.ANTHROPIC_API_KEY,
      model: c.MODEL || "",
      tz: TZ,
      usage: { tokensIn: subs.reduce((a, s) => a + s.tokensIn, 0), tokensOut: subs.reduce((a, s) => a + s.tokensOut, 0), scored: subs.filter((s) => s.aiStatus === "Done").length },
      catalogue: catalogue_(await this.ovr_()),
      corrections: (await this.getCorrections_(5)).length,
    };
  }

  /** Adds photo1Url and photo2Url (signed, 1 hour) to each submission, in batched createSignedUrls calls. */
  async addPhotoUrls_(subs: Any[]) {
    const paths = Array.from(new Set(subs.flatMap((s) => [s.photo1, s.photo2]).filter((p) => p && PHOTO_PATH_RE.test(p))));
    const map: Record<string, string> = {};
    for (let i = 0; i < paths.length; i += 1000) {
      const chunk = paths.slice(i, i + 1000);
      const { data, error } = await this.sb.storage.from(BUCKET).createSignedUrls(chunk, SIGNED_URL_SECONDS);
      if (error) continue; /* thumbnails fall back to the image action */
      (data || []).forEach((d: Any) => { if (d && d.path && d.signedUrl && !d.error) map[d.path] = d.signedUrl; });
    }
    subs.forEach((s) => { s.photo1Url = map[s.photo1] || ""; s.photo2Url = map[s.photo2] || ""; });
  }

  /** All submissions, newest first, in the shape Code.gs returned (without the sheet row number). */
  async getSubmissions_(filter?: (q: Any) => Any, oldestFirst = false): Promise<Any[]> {
    const rows = await this.selectAll_("submissions", "*", [["ts", oldestFirst], ["id", oldestFirst]], filter);
    return rows.map((r) => {
      let materials: Any = r.materials;
      if (typeof materials === "string") { try { materials = JSON.parse(materials); } catch (_e) { materials = []; } }
      if (!Array.isArray(materials)) materials = [];
      return {
        id: String(r.id), time: toIso_(r.ts), binId: String(r.bin_id ?? ""), site: String(r.site ?? ""), building: String(r.building ?? ""),
        floor: String(r.floor ?? ""), location: String(r.location ?? ""),
        stream: String(r.stream ?? ""), cleaner: String(r.cleaner ?? ""), fill: String(r.fill ?? ""), note: String(r.note ?? ""),
        photo1: String(r.photo1 ?? ""), photo2: String(r.photo2 ?? ""),
        aiStatus: String(r.ai_status || "Pending"),
        contamination: r.contamination == null ? null : Number(r.contamination),
        rating: String(r.rating ?? ""),
        fillAi: r.fill_ai == null ? null : Number(r.fill_ai),
        confidence: String(r.confidence ?? ""),
        materials: materials,
        aiNotes: String(r.ai_notes ?? ""),
        analysedAt: toIso_(r.analysed_at),
        tokensIn: Number(r.tokens_in) || 0, tokensOut: Number(r.tokens_out) || 0, model: String(r.model || ""),
        reviewStatus: String(r.review_status || ""), reviewReason: String(r.review_reason || ""), reviewNote: String(r.review_note || ""), reviewedAt: toIso_(r.reviewed_at),
      };
    });
  }

  /* ---------- AI scoring (needs ANTHROPIC_API_KEY in the config table) ---------- */

  /** Called from the dashboard button. Scores up to CFG.MAX_ANALYSE_PER_RUN pending rows, oldest first. */
  async analysePending(pin: Any, model: Any, retryErrors = false, ids?: string[]) {
    await this.admin_(pin);
    if (model) await this.setConf_("MODEL", String(model).trim());
    return await this.analysePendingInternal_(retryErrors, ids);
  }

  /** Called every 30 minutes by pg_cron (public.run_vision_analyse) with header x-schedule-key = config SCHEDULE_KEY. */
  async analyseScheduled(key: Any) {
    const want = await this.getConf_("SCHEDULE_KEY");
    if (!want || String(key || "") !== want) throw new Error("Not allowed.");
    return await this.analysePendingInternal_();
  }

  /** When ids is given (max 10), analyses exactly those submissions in any status and ignores MAX_ANALYSE_PER_RUN. */
  async analysePendingInternal_(retryErrors = false, ids?: string[]) {
    const key = await this.getConf_("ANTHROPIC_API_KEY");
    if (!key) return { done: 0, remaining: 0, errors: ["No ANTHROPIC_API_KEY set. Add it with Connect Claude on the Configuration page."] };
    let idList: string[] | null = null;
    if (ids !== undefined) {
      idList = Array.from(new Set(ids.map((x) => String(x).trim()).filter(Boolean)));
      if (!idList.length) return { done: 0, remaining: 0, errors: ["No submissions selected."] };
      if (idList.length > 10) return { done: 0, remaining: 0, errors: ["Select at most 10 submissions at a time."] };
    }
    const subs = idList
      ? await this.getSubmissions_((q) => q.in("id", idList), true)
      : await this.getSubmissions_((q) => retryErrors ? q.in("ai_status", ["Pending", "Error"]) : q.eq("ai_status", "Pending"), true); // oldest first
    const limit = idList ? subs.length : CFG.MAX_ANALYSE_PER_RUN;
    const errors: string[] = [];
    let done = 0;
    for (let i = 0; i < subs.length && i < limit; i++) {
      try {
        await this.analyseRow_(subs[i], key);
        done++;
      } catch (err) {
        const msg = String((err as Any)?.message || err);
        errors.push(subs[i].id + ": " + msg);
        try { await this.writeAi_(subs[i].id, { status: "Error", notes: msg.slice(0, 300) }); } catch (_e) { /* keep going */ }
      }
    }
    const remaining = Math.max(0, subs.length - done - errors.length);
    return { done: done, remaining: remaining, errors: errors };
  }

  async activeStreams_(): Promise<string[]> {
    return (await this.getBins()).filter((b) => b.active).map((b) => STREAM_CODE[b.stream]).filter(Boolean);
  }

  async analyseRow_(s: Any, key: string) {
    const img1 = await this.imageBase64_(s.photo1);
    const img2 = await this.imageBase64_(s.photo2);
    const list = MATERIALS.map((m) => m[0]).join("; ");
    const examples = (await this.getCorrections_(5)).map((x) => "Bin " + x.binId + " (" + x.stream + "): AI said [" + x.ai + "], reviewer corrected to [" + x.corrected + "]" + (x.reason ? " (" + x.reason + ")" : "")).join("\n");
    const prompt =
      "You are the WASTEK Vision assessor. Two photos of one waste bin: photo 1 is the top view inside the bin before it was emptied, photo 2 is the side view of the removed bag.\n" +
      "Declared stream of this bin: " + s.stream + ".\n" +
      "List every material you can see with its share of the contents by apparent volume. Shares must sum to 100. Use ONLY these material names: " + list + ". " +
      'If something visible is not in the list, name it as "Other: <short description>". Report only what is visible; never infer hidden materials. ' +
      "Ignore the outer collection liner or bag itself. Do not rate the bag and do not judge which stream items belong to; the system does that.\n" +
      (examples ? "Reviewer corrections from this site, learn from them:\n" + examples + "\n" : "") +
      "Also estimate the bin fill level in percent from photo 1, and give a confidence (high, medium, low) for the composition.\n" +
      'Reply with JSON only, no prose, exactly: {"materials":[{"material":"name from the list","share_pct":number}],"fill_level_pct":number,"confidence":"high|medium|low","notes":"one short sentence"}. ' +
      'Score whatever waste items are visible, even if the photo does not show a bin or a bag; in that case say so in notes and set confidence to low. Reply {"error":"reason"} only if the photos are too dark, blurred, or show no waste item at all.';

    const model = (await this.getConf_("MODEL")) || "claude-sonnet-5-5";
    const body = {
      model: model,
      max_tokens: 1500,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "Photo 1 (top view):" },
          { type: "image", source: { type: "base64", media_type: img1.type, data: img1.data } },
          { type: "text", text: "Photo 2 (side view):" },
          { type: "image", source: { type: "base64", media_type: img2.type, data: img2.data } },
          { type: "text", text: prompt },
        ],
      }],
    };
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(body),
    });
    const code = res.status;
    const txt = await res.text();
    if (code !== 200) throw new Error("API " + code + ": " + txt.slice(0, 200));
    const data = JSON.parse(txt);
    const usage = data.usage || {};
    const text = (data.content || []).filter((c: Any) => c.type === "text").map((c: Any) => c.text).join("\n");
    const json = parseJson_(text);
    if (json.error) throw new Error("Unusable photos: " + json.error);

    const scored = await this.scoreComposition_(json.materials || [], s.stream);
    await this.writeAi_(s.id, {
      status: "Done",
      contamination: scored.rate,
      rating: rating_(scored.rate, s.stream),
      fillAi: isFinite(Number(json.fill_level_pct)) ? round1_(json.fill_level_pct) : null,
      confidence: String(json.confidence || ""),
      materials: scored.materials,
      notes: String(json.notes || "").slice(0, 300),
      analysedAt: new Date().toISOString(),
      tokensIn: Number(usage.input_tokens) || 0,
      tokensOut: Number(usage.output_tokens) || 0,
      model: String(data.model || model),
    });
  }

  /** Applies the material-to-stream table: belongs flag per material, out-of-place rate = sum of shares that do not belong. */
  async scoreComposition_(materials: Any[], declaredStream: string) {
    const active = await this.activeStreams_();
    const ovr = await this.ovr_();
    const out = (materials || []).map((m: Any) => {
      const name = String(m.material || "").slice(0, 80);
      const code = materialStream_(name, ovr);
      const belongs = code ? belongsIn_(code, declaredStream, active) : (declaredStream === "General waste");
      return { material: name, share_pct: round1_(m.share_pct), belongs: belongs, known: !!code };
    });
    const rate = Math.max(0, Math.min(100, round1_(out.filter((m) => !m.belongs).reduce((a, m) => a + (m.share_pct || 0), 0))));
    return { materials: out, rate: rate };
  }

  async ovr_(): Promise<Ovr> { return parseOvr_(await this.getConf_("MATERIAL_STREAMS")); }

  /** Admin changes the stream a library material belongs to. Scored inspections that contain it are re-rated
      with the new rule (no AI call): belongs flags, out-of-place rate and band. */
  async setMaterialStream(pin: Any, material: Any, stream: Any) {
    await this.admin_(pin);
    const hit = MATERIALS.find((m) => m[0].toLowerCase() === String(material || "").toLowerCase().trim());
    if (!hit) throw new Error("Material not found in the library.");
    const code = String(stream || "").toUpperCase().trim();
    if (Object.values(STREAM_CODE).indexOf(code) < 0) throw new Error("Unknown stream.");
    const ovr = await this.ovr_();
    if (code === hit[1]) delete ovr[hit[0]]; else ovr[hit[0]] = code;
    await this.setConf_("MATERIAL_STREAMS", JSON.stringify(ovr));
    const key = hit[0].toLowerCase();
    const subs = (await this.getSubmissions_((q) => q.eq("ai_status", "Done")))
      .filter((s) => (s.materials || []).some((m: Any) => String(m.material || "").toLowerCase().trim() === key));
    let rescored = 0;
    for (const s of subs) {
      const scored = await this.scoreComposition_(s.materials, s.stream);
      must(await this.sb.from("submissions").update({ contamination: scored.rate, rating: rating_(scored.rate, s.stream), materials: scored.materials }).eq("id", s.id));
      rescored++;
    }
    return { material: hit[0], stream: code, standard: hit[1], rescored: rescored, catalogue: catalogue_(ovr) };
  }

  /** Reviewer confirms or corrects a result. Corrections become examples for later prompts. */
  async reviewSubmission(pin: Any, id: Any, status: Any, reason: Any, note: Any, materials: Any) {
    await this.admin_(pin);
    const s = (await this.getSubmissions_((q) => q.eq("id", String(id || ""))))[0];
    if (!s) throw new Error("Submission not found");
    const now = new Date().toISOString();
    if (status === "corrected" && materials && materials.length) {
      const scored = await this.scoreComposition_(materials, s.stream);
      must(await this.sb.from("submissions").update({ contamination: scored.rate, rating: rating_(scored.rate, s.stream), materials: scored.materials }).eq("id", s.id));
      must(await this.sb.from("corrections").insert({
        ts: now, submission_id: s.id, bin_id: s.binId, stream: s.stream, reason: String(reason || ""),
        ai_composition: compText_(s.materials), corrected_composition: compText_(scored.materials), note: String(note || "").slice(0, 300),
      }));
    }
    must(await this.sb.from("submissions").update({
      review_status: status === "corrected" ? "Corrected" : "Confirmed", review_reason: String(reason || ""),
      review_note: String(note || "").slice(0, 300), reviewed_at: now,
    }).eq("id", s.id));
    return { ok: true };
  }

  /** Delete a submission: its row, its two photo objects and any corrections rows for it. */
  async deleteSubmission(pin: Any, id: Any) {
    await this.admin_(pin);
    const key = String(id || "");
    if (!key) throw new Error("Submission not found");
    const rows = must(await this.sb.from("submissions").select("id,photo1,photo2").eq("id", key).limit(1)) as Any[];
    if (!rows || !rows.length) throw new Error("Submission not found");
    const s = rows[0];
    must(await this.sb.from("submissions").delete().eq("id", key));
    const paths = [s.photo1, s.photo2].filter((p: Any) => p && PHOTO_PATH_RE.test(String(p)));
    if (paths.length) { try { await this.sb.storage.from(BUCKET).remove(paths); } catch (_e) { /* object already gone: ignore */ } }
    must(await this.sb.from("corrections").delete().eq("submission_id", key));
    return { deleted: true };
  }

  /* ---------- Customer access (admin only) ---------- */
  async listAccess(pin: Any) {
    await this.admin_(pin);
    const rows = must(await this.sb.from("access").select("id,company,pin,role,label,active,created").order("created", { ascending: true }).order("id", { ascending: true })) as Any[];
    return (rows || []).map(accRow_);
  }

  /** Creates a customer login with a random unique 6-digit PIN (never the admin PIN). Returns the row with its PIN. */
  async addAccess(pin: Any, company: Any, label: Any, chosen?: Any) {
    await this.admin_(pin);
    const co = cleanText_(company);
    if (!co) throw new Error("Customer is required.");
    const lb = String(label == null ? "" : label).trim().slice(0, 120);
    const adminPin = (await this.getConf_("PIN")) || "1234";
    const want = String(chosen == null ? "" : chosen).trim();
    if (want) {
      if (!/^[A-Za-z0-9]{4,16}$/.test(want)) throw new Error("PIN must be 4 to 16 letters or digits, no spaces.");
      if (want === adminPin) throw new Error("That PIN is the admin PIN. Choose another.");
      const res = await this.sb.from("access").insert({ company: co, pin: want, role: "customer", label: lb, active: true }).select("id,company,pin,role,label,active,created").single();
      if (res.error) throw new Error(res.error.code === "23505" ? "That PIN is already used by another customer." : res.error.message);
      return accRow_(res.data);
    }
    for (let i = 0; i < 25; i++) {
      const np = randomPin_();
      if (np === adminPin) continue;
      const res = await this.sb.from("access").insert({ company: co, pin: np, role: "customer", label: lb, active: true }).select("id,company,pin,role,label,active,created").single();
      if (res.error) {
        if (res.error.code === "23505") continue; /* PIN already taken: draw again */
        throw new Error(res.error.message);
      }
      return accRow_(res.data);
    }
    throw new Error("Could not create a unique PIN. Try again.");
  }

  async setAccessPin(pin: Any, id: Any, newPin: Any) {
    await this.admin_(pin);
    const n = Number(id);
    if (!Number.isInteger(n)) throw new Error("Login not found.");
    const want = String(newPin == null ? "" : newPin).trim();
    if (!/^[A-Za-z0-9]{4,16}$/.test(want)) throw new Error("PIN must be 4 to 16 letters or digits, no spaces.");
    const adminPin = (await this.getConf_("PIN")) || "1234";
    if (want === adminPin) throw new Error("That PIN is the admin PIN. Choose another.");
    const res = await this.sb.from("access").update({ pin: want }).eq("id", n);
    if (res.error) throw new Error(res.error.code === "23505" ? "That PIN is already used by another customer." : res.error.message);
    return await this.listAccess(pin);
  }

  async setAccessActive(pin: Any, id: Any, active: boolean) {
    await this.admin_(pin);
    const n = Number(id);
    if (!Number.isInteger(n)) throw new Error("Login not found.");
    must(await this.sb.from("access").update({ active: !!active }).eq("id", n));
    return await this.listAccess(pin);
  }

  async deleteAccess(pin: Any, id: Any) {
    await this.admin_(pin);
    const n = Number(id);
    if (!Number.isInteger(n)) throw new Error("Login not found.");
    must(await this.sb.from("access").delete().eq("id", n));
    return await this.listAccess(pin);
  }

  /** Last n corrections, oldest of them first (same order as the last n rows of the Corrections tab). */
  async getCorrections_(n: number) {
    const rows = must(await this.sb.from("corrections").select("bin_id,stream,reason,ai_composition,corrected_composition").order("id", { ascending: false }).limit(n)) as Any[];
    return (rows || []).reverse().map((r) => ({ binId: String(r.bin_id ?? ""), stream: String(r.stream ?? ""), reason: String(r.reason ?? ""), ai: String(r.ai_composition ?? ""), corrected: String(r.corrected_composition ?? "") }));
  }

  /** Writes the AI columns. Missing values are cleared (as writeAi_ in Code.gs wrote empty cells). */
  async writeAi_(id: string, a: Any) {
    must(await this.sb.from("submissions").update({
      ai_status: a.status || "",
      contamination: a.contamination === undefined ? null : a.contamination,
      rating: a.rating || null,
      fill_ai: a.fillAi === undefined ? null : a.fillAi,
      confidence: a.confidence || null,
      materials: a.materials || null,
      ai_notes: a.notes || null,
      analysed_at: a.analysedAt || null,
      tokens_in: a.tokensIn === undefined ? 0 : a.tokensIn,
      tokens_out: a.tokensOut === undefined ? 0 : a.tokensOut,
      model: a.model || null,
    }).eq("id", id));
  }

  async imageBase64_(fileId: Any) {
    const path = String(fileId || "");
    if (!PHOTO_PATH_RE.test(path)) throw new Error("Photo not found: " + path);
    const blob = must(await this.sb.storage.from(BUCKET).download(path)) as Blob;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const t = blob.type && /^image\//.test(blob.type) ? blob.type : "image/jpeg";
    return { type: t, data: bytesToBase64_(bytes) };
  }
}

class UnknownAction extends Error {}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */
function json_(obj: Any): Response {
  return new Response(JSON.stringify(obj), { status: 200, headers: { ...CORS, "Content-Type": "application/json" } });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  let p: Any = {};
  if (req.method === "GET") {
    const u = new URL(req.url);
    p = Object.fromEntries(u.searchParams.entries());
    if (!p.action) {
      /* old web-app style links: redirect to the front end */
      const q = p.bin ? "#bin=" + encodeURIComponent(String(p.bin)) : (p.view === "qr" ? "#bins" : "");
      return new Response(null, { status: 302, headers: { ...CORS, Location: FRONTEND_URL + q } });
    }
  } else {
    /* body is JSON whatever the content type (the front end posts text/plain) */
    try {
      const raw = await req.text();
      p = JSON.parse(raw || "{}");
      if (!p || typeof p !== "object") p = {};
    } catch (_e) {
      return json_({ ok: false, error: "Bad JSON" });
    }
  }

  try {
    const data = await new Api().api_(p.action, p, { scheduleKey: req.headers.get("x-schedule-key") || "" });
    return json_({ ok: true, data: data });
  } catch (err) {
    if (err instanceof UnknownAction) return json_({ ok: false, error: "Unknown action" });
    return json_({ ok: false, error: String((err as Any)?.message || err) });
  }
});
