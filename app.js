// TB Planlegging v1.3.0 – Trimble Connect 3D-viewer extension (Total Betong)
// Leser og endrer prosjektets egne egenskapssett (f.eks. «Fremdrift»: Konstruksjons del, Milepels dato,
// Planlagt støpt, Støpe dato) via Trimble Connect sin Property Set-tjeneste (pset-api).
// Virker i alle prosjekter: egenskapssettene finnes automatisk ut fra objektene i modellen.
// All behandling skjer i nettleseren med brukerens egen innlogging. Ingen data sendes til andre servere.

const PROJECT_FILE = "Planlegging";
const CACHE_VER = "tcp1"; // eget prefiks – alle TB-panelene deler samme github.io-adresse
const BATCH = 500;

// IFC-egenskaper (sammenlignes uten mellomrom/understrek/punktum, små bokstaver)
const P = {
  vol: ["Volume", "GrossVolume", "NetVolume", "Volum"],
  area: ["Area", "NetArea", "GrossArea", "NetSideArea", "Areal"],
  type: ["Type Name", "Type", "ObjectType"],
  name: ["Name", "Product Name"],
  ref: ["RefCompClass"],                                   // bygningsdelkode (Jåtun: AHE, AVA, ADA …)
  mat: ["Material", "Materiale", "Structural Material"],   // for å holde stål utenfor betongtallene i dashbordet
};
const SKIP_CLASS = /^Ifc(Project|Site|Building|BuildingStorey|Space|OpeningElement|Grid|Zone|Annotation)$/i;

// Roller gjenkjennes på egenskapsnavnet
const ROLES = [
  ["del", /konstr|bygn+ingsdel|byggningsdel/i],
  ["milestone", /milep/i],
  ["planStart", /planlagt\s*start/i],   // temp-TB Planlegging (lappeplan per etasje)
  ["planEnd", /planlagt\s*slutt/i],
  ["planned", /planlagt/i],
  ["cast", /st(ø|o)pe\s*dato|st(ø|o)pedato/i],
  ["pk", /\bpk\b|pk[\s_-]*(kode|koder)|produksjons\s*kode/i],
  ["billing", /avregning/i],            // Jåtun «Fremdrift»: nedtrekk med måned («Feb 26», «27 Januar» …)
];
// Sett opprettet av TB Oppsett (tomme sett finnes ikke ved å prøve objekter, så de legges til herfra)
const EXTRA_DEFS_KEY = "tb:extraDefs";

const COLORS = {
  stopt: { r: 46, g: 160, b: 67, a: 255 },
  planlagt: { r: 218, g: 33, b: 44, a: 255 },
  gjenstar: { r: 0, g: 99, b: 163, a: 255 },
};
const STATUS_NAME = { stopt: "Støpt", planlagt: "Planlagt", gjenstar: "Gjenstår" };
const HEXS = { stopt: "#2ea043", planlagt: "#da212c", gjenstar: "#0063a3" };
const EMPTY = "(tom)";

const el = (id) => document.getElementById(id);
const ui = {
  infoBtn: el("infoBtn"), infoBox: el("infoBox"),
  pField: el("pField"), pFrom: el("pFrom"), pTo: el("pTo"), pSum: el("pSum"),
  filters: el("filters"), clearFilter: el("clearFilter"), filterSum: el("filterSum"),
  fSelect: el("fSelect"), fIsolate: el("fIsolate"), fCsv: el("fCsv"),
  colorStatus: el("colorStatus"), colorDel: el("colorDel"), resetColors: el("resetColors"), legend: el("legend"),
  selSum: el("selSum"), editProp: el("editProp"), editValue: el("editValue"), editClear: el("editClear"),
  editSave: el("editSave"), editConfirm: el("editConfirm"), editInfo: el("editInfo"),
  weekProp: el("weekProp"), weeks: el("weeks"),
  dataInfo: el("dataInfo"), refresh: el("refresh"), rescan: el("rescan"),
  discoverSel: el("discoverSel"), diagBtn: el("diagBtn"), diagOut: el("diagOut"),
  status: el("status"),
};

let api = null;
let items = [];             // { modelId, id, name, type, vol, area, vals: { fk: raw } }
let itemIndex = new Map();  // "modelId|id" -> item
let allObjects = [];
let guidOf = new Map();     // "modelId|id" -> IFC GUID
let fields = [];            // { fk, libId, defId, propKey, label, pset, kind, enumVals, role, dateStyle }
let cfg = null;             // { host, vIdx, defs: [{libId, defId}] }
let flt = {};               // fk -> { set:Set } | { from, to, mode }
let onlyVol = true, search = "";
let period = { fk: "", from: "", to: "" }; // Periode-rubrikken øverst
const periodOn = () => !!(period.fk && (period.from || period.to));
let currentSel = [];
let scanning = false, saving = false;
let log = [];
const clog = (s) => { log.push(s); console.log("[TB Planlegging]", s); };

// ---------- hjelpere ----------
const norm = (v) => String(v ?? "").trim().toLowerCase();
const normName = (v) => norm(v).replace(/[\s_.\-]/g, "");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const natural = (a, b) => String(a).localeCompare(String(b), "no", { numeric: true });
const nf1 = new Intl.NumberFormat("no-NO", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const key = (o) => o.modelId + "|" + o.id;
const pad = (n) => String(n).padStart(2, "0");

function setStatus(text, isError = false) { ui.status.textContent = text; ui.status.classList.toggle("error", isError); }
async function safe(fn, msg) { try { await fn(); } catch (err) { console.error(err); setStatus(msg + ": " + (err?.message || err), true); } }
function pick(flat, names) {
  for (const n of names) {
    const v = flat.get(normName(n));
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s !== "" && s !== "--") return v;
  }
  return null;
}
function num(v) {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}
function groupBy(objs, fn) {
  const m = new Map();
  for (const o of objs) { const k = fn(o); if (!m.has(k)) m.set(k, []); m.get(k).push(o); }
  return m;
}
function toSelector(objs) {
  const byModel = new Map();
  for (const o of objs) { if (!byModel.has(o.modelId)) byModel.set(o.modelId, []); byModel.get(o.modelId).push(o.id); }
  return { modelObjectIds: [...byModel].map(([modelId, ids]) => ({ modelId, objectRuntimeIds: ids })) };
}
const isEmpty = (v) => v === undefined || v === null || String(v).trim() === "" || String(v).trim() === "--";

// Datoer: tåler ms/s-tall, BigInt, «dd.mm.åååå», «åååå-mm-dd», ISO og «Jan 04, 2027»
function parseDate(v) {
  if (isEmpty(v)) return null;
  if (typeof v === "bigint") v = Number(v);
  if (typeof v === "number" || /^\d{9,}$/.test(String(v))) {
    let n = Number(v);
    if (n < 1e11) n *= 1000;
    const d = new Date(n);
    return isNaN(d) ? null : d;
  }
  const s = String(v).trim();
  let m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(s);
  if (m) return new Date(+m[3], +m[2] - 1, +m[1]);
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]); // ren dato = lokal dato
  const t = Date.parse(s);
  return isNaN(t) ? null : new Date(t);
}
const dayKey = (d) => d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : "";
const fmtDate = (d) => d ? `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}` : "";
const fmtTime = (t) => { const d = new Date(t); return `${fmtDate(d)} kl. ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = t.getUTCFullYear();
  const w = Math.ceil(((t - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7);
  return { y, w };
}
function mondayOf(d) { const m = new Date(d.getFullYear(), d.getMonth(), d.getDate()); m.setDate(m.getDate() - ((m.getDay() || 7) - 1)); return m; }

// Visningstekst for en verdi
function show(f, raw) {
  if (isEmpty(raw)) return EMPTY;
  if (f.kind === "date") { const d = parseDate(raw); return d ? fmtDate(d) : String(raw); }
  if (f.kind === "bool") return raw === true || /^(true|ja|yes|1)$/i.test(String(raw)) ? "Ja" : "Nei";
  return String(raw).trim();
}

// ---------- hurtigminne ----------
function cacheGet(k) { try { const s = localStorage.getItem(k); return s ? JSON.parse(s) : null; } catch (_) { return null; } }
function cacheSet(k, v) {
  try { localStorage.setItem(k, JSON.stringify(v, (kk, x) => (typeof x === "bigint" ? Number(x) : x))); return true; }
  catch (e) {
    try { Object.keys(localStorage).filter((x) => x.startsWith(CACHE_VER + ":")).forEach((x) => localStorage.removeItem(x)); localStorage.setItem(k, JSON.stringify(v)); return true; }
    catch (_) { console.warn("Hurtigminne fullt", e); return false; }
  }
}

// ---------- 1) modellen ----------
async function scanModel(full) {
  setStatus("Henter objekter fra modellene …");
  try { Object.keys(localStorage).filter((k) => k.startsWith(`${CACHE_VER}:ifc:`)).forEach((k) => localStorage.removeItem(k)); } catch (_) { /* gammelt format */ }
  const modelObjects = await api.viewer.getObjects();
  allObjects = (modelObjects || []).map((mo) => ({ modelId: mo.modelId, ids: (mo.objects || []).map((o) => o.id) }));
  const found = [];
  for (const mo of modelObjects || []) {
    const ids = (mo.objects || []).map((o) => o.id);
    const ck = `${CACHE_VER}:ifc2:${mo.modelId}`; // ifc2: med IFC-klasse, RefCompClass og materiale
    const cached = full ? null : cacheGet(ck);
    if (cached && cached.n === ids.length && Array.isArray(cached.raws)) {
      for (const r of cached.raws) found.push({ ...r, modelId: mo.modelId, vals: {} });
      clog(`Modell ${mo.modelId}: fra hurtigminne (${fmtTime(cached.savedAt)})`);
      continue;
    }
    const raws = [];
    for (let i = 0; i < ids.length; i += BATCH) {
      setStatus(`Leser modellen … ${Math.min(i + BATCH, ids.length)} / ${ids.length} objekter`);
      const props = await api.viewer.getObjectProperties(mo.modelId, ids.slice(i, i + BATCH));
      for (const op of props || []) {
        if (SKIP_CLASS.test(op.class || "")) continue;
        const flat = new Map();
        for (const ps of op.properties || []) for (const p of ps.properties || []) {
          const k = normName(p.name);
          if (!flat.has(k)) flat.set(k, p.value);
        }
        const name = String((op.product && op.product.name) || pick(flat, P.name) || "").trim();
        const type = String(pick(flat, P.type) ?? "").trim();
        if (!name && !type) continue;
        raws.push({
          id: op.id, name, type, vol: num(pick(flat, P.vol)) || 0, area: num(pick(flat, P.area)) || 0,
          cls: String(op.class || ""), ref: String(pick(flat, P.ref) ?? "").trim(), mat: String(pick(flat, P.mat) ?? "").trim(),
        });
      }
    }
    cacheSet(ck, { n: ids.length, savedAt: Date.now(), raws });
    for (const r of raws) found.push({ ...r, modelId: mo.modelId, vals: {} });
  }
  items = found;
  itemIndex = new Map(items.map((o) => [key(o), o]));
}

// ---------- 2) GUID ----------
const IFC64 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$";
function toIfcGuid(g) {
  const s = String(g || "").trim();
  const hex = s.replace(/[-{}]/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) return s;
  let n = BigInt("0x" + hex), out = "";
  for (let i = 0; i < 22; i++) { out = IFC64[Number(n & 63n)] + out; n >>= 6n; }
  return out;
}
async function loadGuids(force) {
  guidOf = new Map();
  for (const [modelId, os] of groupBy(items, (o) => o.modelId)) {
    const ck = `${CACHE_VER}:guid:${modelId}`;
    const cached = force ? null : cacheGet(ck);
    const known = (cached && cached.map) || {};
    const missing = [];
    for (const o of os) { const g = known[o.id]; if (g) guidOf.set(key(o), g); else missing.push(o.id); }
    if (!missing.length) continue;
    const conv = async (chunk) => {
      try {
        const ext = await api.viewer.convertToObjectIds(modelId, chunk);
        chunk.forEach((id, i) => { if (ext && ext[i]) { const g = toIfcGuid(ext[i]); guidOf.set(modelId + "|" + id, g); known[id] = g; } });
      } catch (e) {
        if (chunk.length > 1) { const h = Math.ceil(chunk.length / 2); await conv(chunk.slice(0, h)); await conv(chunk.slice(h)); }
      }
    };
    for (let i = 0; i < missing.length; i += 500) {
      setStatus(`Henter GUID … ${Math.min(i + 500, missing.length)} / ${missing.length} (lagres for neste gang)`);
      await conv(missing.slice(i, i + 500));
    }
    cacheSet(ck, { savedAt: Date.now(), map: known });
  }
  clog(`GUID for ${guidOf.size} av ${items.length} objekter`);
}

// ---------- 3) pset-api ----------
const PSET_HOSTS = [
  "https://pset-api.eu-west-1.connect.trimble.com/v1",
  "https://pset-api.us-east-1.connect.trimble.com/v1",
  "https://pset-api.eu-west-2.connect.trimble.com/v1",
  "https://pset-api.ap-southeast-1.connect.trimble.com/v1",
  "https://pset-api.ap-southeast-2.connect.trimble.com/v1",
];
const LINKV = [
  (g) => encodeURIComponent("frn:entity:" + g),
  (g) => "frn:entity:" + encodeURIComponent(g),
];
let accessToken = null, tokenWaiters = [];

async function getToken() {
  if (accessToken) return accessToken;
  const r = await api.extension.requestPermission("accesstoken");
  if (r && r !== "pending" && r !== "denied") { accessToken = r; return r; }
  if (r === "denied") throw new Error("Tilgang avslått i Trimble. Godkjenn tilgang for extensionen og prøv igjen.");
  setStatus("Godkjenn tilgang i Trimble-dialogen for å lese egenskapene …");
  return new Promise((resolve, reject) => {
    tokenWaiters.push(resolve);
    setTimeout(() => reject(new Error("Fikk ikke tilgangstoken innen 90 sekunder.")), 90000);
  });
}
async function psetFetch(host, path, opts = {}) {
  const res = await fetch(host + path, {
    method: opts.method || "GET",
    headers: { Authorization: "Bearer " + (await getToken()), Accept: "application/json", ...(opts.body ? { "Content-Type": "application/json" } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) accessToken = null; // fornyes ved neste kall
  if (!res.ok) {
    let txt = ""; try { txt = (await res.text()).slice(0, 200); } catch (_) { /* tom */ }
    const e = new Error(`HTTP ${res.status}${txt ? " – " + txt : ""}`); e.status = res.status; throw e;
  }
  const t = await res.text();
  return t ? JSON.parse(t) : {};
}
async function pool(list, n, fn) {
  let i = 0;
  const run = async () => { while (i < list.length) { const k = i++; await fn(list[k], k); } };
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, run));
}

// Finn region, lenkeformat og egenskapssett-definisjoner ut fra prøve-objekter
async function discover(preferred = []) {
  const withGuid = items.filter((o) => guidOf.has(key(o)));
  if (!withGuid.length) throw new Error("Fant ingen GUID i modellen.");
  // Prøveutvalg: valgte objekter først, deretter spredt over modellen (objekter med volum først)
  const spread = [...withGuid].sort((a, b) => (b.vol > 0) - (a.vol > 0));
  const step = Math.max(1, Math.floor(spread.length / 150));
  const samples = [...preferred.filter((o) => guidOf.has(key(o))), ...spread.filter((_, i) => i % step === 0)].slice(0, 160);

  let host = cfg && cfg.host, vIdx = cfg ? cfg.vIdx : null;
  if (!host) {
    const g = guidOf.get(key(samples[0]));
    for (const h of PSET_HOSTS) {
      try { await psetFetch(h, "/psets/" + LINKV[0](g)); host = h; break; }
      catch (e) { clog(`${h.split("//")[1].split("/")[0]}: ${e.message}`); }
    }
    if (!host) throw new Error("Fikk ikke kontakt med Trimble sin egenskapstjeneste (se logg).");
    clog("Region: " + host.split("//")[1].split("/")[0]);
  }
  const defs = new Map();
  let checked = 0, firstHit = -1;
  await pool(samples, 8, async (o) => {
    if (defs.size && checked - firstHit > 60) return;
    const g = guidOf.get(key(o));
    for (const vi of vIdx !== null ? [vIdx] : [0, 1]) {
      try {
        const page = await psetFetch(host, "/psets/" + LINKV[vi](g));
        const its = page.items || [];
        if (its.length) {
          if (vIdx === null) { vIdx = vi; clog(`Lenkeformat ${vi + 1}`); }
          its.forEach((p) => defs.set(p.libId + "|" + p.defId, { libId: p.libId, defId: p.defId }));
          if (firstHit < 0) firstHit = checked;
          break;
        }
      } catch (e) { if (checked < 5) clog(`Prøve ${g}: ${e.message}`); }
    }
    checked++;
    if (checked % 10 === 0) setStatus(`Leter etter egenskapssett … ${checked} objekter sjekket, ${defs.size} funnet`);
  });
  clog(`Sjekket ${checked} objekter, fant ${defs.size} egenskapssett`);
  if (!defs.size) return false;
  // Slå sammen med tidligere funne sett
  const all = new Map((cfg && cfg.defs ? cfg.defs : []).map((d) => [d.libId + "|" + d.defId, d]));
  defs.forEach((v, k) => all.set(k, v));
  cfg = { host, vIdx: vIdx ?? 0, defs: [...all.values()] };
  cacheSet(`${CACHE_VER}:psetcfg`, cfg);
  return true;
}

// Sett som TB Oppsett har opprettet i dette prosjektet (lagret i nettleseren på samme github.io-adresse)
function extraDefs() {
  const pid = projectInfo && projectInfo.id;
  const list = cacheGet(EXTRA_DEFS_KEY);
  return (Array.isArray(list) ? list : []).filter((d) => d && d.libId && d.defId && (!pid || !d.projectId || d.projectId === pid));
}
function mergeExtraDefs() {
  const ex = extraDefs();
  if (!ex.length) return;
  if (!cfg) cfg = { host: ex[0].host || PSET_HOSTS[0], vIdx: 0, defs: [] };
  if (!cfg.host) cfg.host = ex[0].host || PSET_HOSTS[0];
  if (cfg.vIdx === null || cfg.vIdx === undefined) cfg.vIdx = 0;
  for (const d of ex) {
    if (cfg.defs.some((x) => x.libId === d.libId && x.defId === d.defId)) continue;
    cfg.defs.push({ libId: d.libId, defId: d.defId });
    clog(`La til sett fra TB Oppsett: «${d.name || d.defId}»`);
  }
  cacheSet(`${CACHE_VER}:psetcfg`, cfg);
}

// Les definisjonene og bygg feltlisten
async function loadDefs() {
  fields = [];
  for (const { libId, defId } of cfg.defs) {
    let def;
    try { def = await psetFetch(cfg.host, `/libs/${encodeURIComponent(libId)}/defs/${encodeURIComponent(defId)}`); }
    catch (e) { clog(`Definisjon ${defId}: ${e.message}`); continue; }
    const props = (def.schema && def.schema.props) || {};
    const i18nText = JSON.stringify(def.i18n || {});
    clog(`Sett «${def.name ?? defId}»: ${Object.keys(props).join(", ")}`);
    for (const [k, s] of Object.entries(props)) {
      let label = s.title || s.description || k;
      // Visningsnavn: i18n[språk].props[nøkkel] (ikke «__prop-order__» o.l.), ellers søk i teksten
      const loc = Object.entries(def.i18n || {}).find(([l, v]) => !l.startsWith("__") && v && v.props && v.props[k]);
      const m = loc ? null : new RegExp(`"[^"]*${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^"]*"\\s*:\\s*"([^"]+)"`).exec(i18nText);
      if (loc) label = loc[1].props[k]; else if (m && !/^\d+$/.test(m[1])) label = m[1];
      const t = String(s.type || "").toLowerCase(), fmt = String(s.format || "").toLowerCase();
      const kind = /date/.test(fmt) || /dato|date/i.test(label) ? "date"
        : Array.isArray(s.enum) ? "enum"
        : t === "boolean" ? "bool"
        : t === "number" || t === "integer" ? "number" : "text";
      const role = (ROLES.find(([, re]) => re.test(label)) || [null])[0];
      fields.push({
        fk: `${libId}|${defId}|${k}`, libId, defId, propKey: k, label, pset: def.name || defId,
        kind, enumVals: Array.isArray(s.enum) ? s.enum : null, schemaType: t, format: fmt, role, dateStyle: null,
      });
    }
  }
  // Rekkefølge: kjente roller først (Konstr. del, Milepels, Planlagt, Støpe), så resten
  const order = ["del", "milestone", "planStart", "planEnd", "planned", "cast", "billing", "pk"];
  fields.sort((a, b) => ((order.indexOf(a.role) + 1 || 99) - (order.indexOf(b.role) + 1 || 99)) || natural(a.label, b.label));
}

// Hent alle verdier per definisjon og flett inn på objektene
async function loadValues() {
  const byLink = new Map(); // link -> item
  for (const o of items) { const g = guidOf.get(key(o)); if (g) byLink.set("frn:entity:" + g, o); }
  for (const o of items) o.vals = {};
  let n = 0;
  for (const [dk, fs] of groupBy(fields, (f) => f.libId + "|" + f.defId)) {
    const { libId, defId } = fs[0];
    let path = `/libs/${encodeURIComponent(libId)}/defs/${encodeURIComponent(defId)}/psets?top=500`, pages = 0;
    while (path && pages < 400) {
      const page = await psetFetch(cfg.host, path);
      for (const ps of page.items || []) {
        if (ps.deleted) continue;
        const o = byLink.get(ps.link) || byLink.get(decodeURIComponent(ps.link || ""));
        if (!o) continue;
        for (const f of fs) { const v = ps.props ? ps.props[f.propKey] : undefined; if (!isEmpty(v)) o.vals[f.fk] = v; }
        n++;
      }
      pages++;
      setStatus(`Henter verdier … ${n}`);
      path = page.next ? (page.next.startsWith("http") ? page.next.replace(cfg.host, "") : page.next) : null;
    }
  }
  // Datoformat per felt: samme form som verdiene som ligger der fra før
  setDateStyles(true);
  const savedAt = Date.now();
  cacheSet(`${CACHE_VER}:vals`, { savedAt, v: Object.fromEntries(items.filter((o) => Object.keys(o.vals).length).map((o) => [key(o), o.vals])) });
  ui.dataInfo.textContent = `Egenskaper hentet ${fmtTime(savedAt)} · ${items.filter((o) => Object.keys(o.vals).length).length} objekter har verdier`;
}
// Datoformat per felt. Et tomt felt (f.eks. nytt temp-sett) låner formatet fra et datofelt med samme skjema som har verdier.
function setDateStyles(logIt = false) {
  const ds = fields.filter((x) => x.kind === "date");
  const fromSample = new Map();
  for (const f of ds) {
    const sample = items.map((o) => o.vals[f.fk]).find((v) => !isEmpty(v));
    f.dateStyle = dateStyleOf(sample, f);
    if (sample !== undefined) fromSample.set(f, true);
    if (logIt) clog(`«${f.label}»: datoformat ${f.dateStyle}${sample !== undefined ? ` (eksempel ${String(sample)})` : ""}`);
  }
  for (const f of ds) {
    if (fromSample.has(f)) continue;
    const twin = ds.find((x) => fromSample.has(x) && x.schemaType === f.schemaType && x.format === f.format);
    if (twin) { f.dateStyle = twin.dateStyle; if (logIt) clog(`«${f.label}»: tomt felt, bruker formatet til «${twin.label}» (${f.dateStyle})`); }
  }
}
function dateStyleOf(sample, f) {
  if (sample !== undefined && sample !== null) {
    if (typeof sample === "number" || typeof sample === "bigint" || /^\d{9,}$/.test(String(sample))) return Number(sample) < 1e11 ? "s" : "ms";
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(sample))) return "day";
    if (/^\d{4}-\d{2}-\d{2}T/.test(String(sample))) return "iso";
  }
  if (f.format === "date") return "day";
  if (f.schemaType === "number" || f.schemaType === "integer") return "ms";
  return "iso";
}
// «åååå-mm-dd» fra datovelgeren -> verdi i feltets format (lokal midnatt)
function encodeDate(ymd, style) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  if (style === "ms") return dt.getTime();
  if (style === "s") return Math.round(dt.getTime() / 1000);
  if (style === "day") return ymd;
  return dt.toISOString();
}

// ---------- status ----------
const roleField = (r) => fields.find((f) => f.role === r);
function statusOf(o) {
  const end = new Date(); end.setHours(23, 59, 59, 999);
  const fc = roleField("cast"), fp = roleField("planned");
  const c = fc ? parseDate(o.vals[fc.fk]) : null;
  const p = fp ? parseDate(o.vals[fp.fk]) : null;
  if (c && c <= end) return "stopt";
  const pOther = fp && fp.kind !== "date" && !isEmpty(o.vals[fp.fk]) && !/^(false|nei|no|0)$/i.test(String(o.vals[fp.fk]));
  if (c || (p && fp.kind === "date") || pOther) return "planlagt";
  return "gjenstar";
}

// ---------- filter ----------
function filtered() {
  const s = norm(search);
  return items.filter((o) => {
    if (onlyVol && !(o.vol > 0) && !Object.keys(o.vals).length) return false;
    if (s && !norm(o.name + " " + o.type).includes(s)) return false;
    if (periodOn()) {
      const d = parseDate(o.vals[period.fk]);
      if (!d) return false;
      const k = dayKey(d);
      if (period.from && k < period.from) return false;
      if (period.to && k > period.to) return false;
    }
    for (const f of fields) {
      const st = flt[f.fk]; if (!st) continue;
      const raw = o.vals[f.fk];
      if (f.kind === "date") {
        const d = parseDate(raw);
        if (st.mode === "has" && !d) return false;
        if (st.mode === "missing" && d) return false;
        if (st.from && (!d || dayKey(d) < st.from)) return false;
        if (st.to && (!d || dayKey(d) > st.to)) return false;
      } else if (st.set && st.set.size) {
        if (!st.set.has(show(f, raw))) return false;
      }
    }
    return true;
  });
}
function stats(objs) { let vol = 0, area = 0; for (const o of objs) { vol += o.vol; area += o.area; } return { n: objs.length, vol, area }; }

// Farger for Konstruksjons del (stabil rekkefølge)
function delPalette() {
  const f = roleField("del"); if (!f) return new Map();
  const vals = [...new Set(items.map((o) => show(f, o.vals[f.fk])))].filter((v) => v !== EMPTY).sort(natural);
  const m = new Map(vals.map((v, i) => [v, hsl((i * 137.5) % 360, 65, 48)]));
  m.set(EMPTY, { r: 200, g: 200, b: 200, a: 255 });
  return m;
}
function hsl(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return { r: f(0), g: f(8), b: f(4), a: 255 };
}
const rgbCss = (c) => `rgb(${c.r},${c.g},${c.b})`;

function renderFilters() {
  ui.filters.innerHTML = "";
  const top = document.createElement("div");
  top.className = "frow";
  top.innerHTML = `<input class="inp" id="fSearch" placeholder="Søk i navn/type" style="width:100%">` +
    `<label class="hint" style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="fOnlyVol" ${onlyVol ? "checked" : ""}> Bare objekter med volum eller verdier (skjuler symboler o.l.)</label>`;
  ui.filters.appendChild(top);
  top.querySelector("#fSearch").value = search;
  top.querySelector("#fSearch").addEventListener("input", (e) => { search = e.target.value; update(); });
  top.querySelector("#fOnlyVol").addEventListener("change", (e) => { onlyVol = e.target.checked; renderFilters(); update(); });
  if (!fields.length) {
    ui.filters.insertAdjacentHTML("beforeend", `<div class="hint">Fant ingen egne egenskapssett. Se «Diagnose».</div>`);
    return;
  }
  const pal = delPalette();
  const base = items.filter((o) => !onlyVol || o.vol > 0 || Object.keys(o.vals).length);
  // Datofilter ligger sammenfoldet under «Flere filter» – Periode-rubrikken øverst er hovedvalget
  const more = document.createElement("details");
  more.innerHTML = `<summary>Flere filter (hver dato for seg)</summary>`;
  for (const f of fields) {
    const row = document.createElement("div");
    row.className = "frow";
    const st = flt[f.fk] || (flt[f.fk] = f.kind === "date" ? { from: "", to: "", mode: "all" } : { set: new Set() });
    if (f.kind === "date") {
      const has = base.filter((o) => parseDate(o.vals[f.fk])).length;
      row.innerHTML = `<div class="fl">${esc(f.label)} <span class="n">${has} med dato</span></div>` +
        `<div class="dates"><input type="date" class="inp" data-k="from" value="${st.from}" title="Fra">–<input type="date" class="inp" data-k="to" value="${st.to}" title="Til">` +
        `<select class="inp" data-k="mode"><option value="all">Alle</option><option value="has">Har dato</option><option value="missing">Mangler dato</option></select></div>`;
      row.querySelector("select").value = st.mode;
      row.querySelectorAll("[data-k]").forEach((inp) => inp.addEventListener("change", () => { st[inp.dataset.k] = inp.value; update(); }));
    } else {
      const counts = groupBy(base, (o) => show(f, o.vals[f.fk]));
      const vals = [...counts.keys()].sort((a, b) => (a === EMPTY) - (b === EMPTY) || natural(a, b));
      row.innerHTML = `<div class="fl">${esc(f.label)}</div><div class="chips"></div>`;
      const chips = row.querySelector(".chips");
      for (const v of vals.slice(0, 60)) {
        const b = document.createElement("button");
        b.className = "chip" + (st.set.has(v) ? " on" : "");
        const sw = f.role === "del" && pal.has(v) ? `<i class="sw" style="background:${rgbCss(pal.get(v))}"></i>` : "";
        b.innerHTML = `${sw}${esc(v)} <span style="opacity:.7">${counts.get(v).length}</span>`;
        b.addEventListener("click", () => { if (st.set.has(v)) st.set.delete(v); else st.set.add(v); b.classList.toggle("on"); update(); });
        chips.appendChild(b);
      }
      if (vals.length > 60) chips.insertAdjacentHTML("beforeend", `<span class="hint">+${vals.length - 60} til</span>`);
    }
    if (f.kind === "date") more.appendChild(row); else ui.filters.appendChild(row);
  }
  if (more.children.length > 1) {
    if (fields.some((f) => f.kind === "date" && flt[f.fk] && (flt[f.fk].from || flt[f.fk].to || flt[f.fk].mode !== "all"))) more.open = true;
    ui.filters.appendChild(more);
  }
}

// ---------- periode ----------
function renderPeriodField() {
  const ds = fields.filter((f) => f.kind === "date");
  ui.pField.innerHTML = ds.map((f) => `<option value="${esc(f.fk)}">${esc(f.label)}</option>`).join("");
  ui.pField.disabled = !ds.length;
  const def = ds.find((f) => f.fk === period.fk) || roleField("cast") || ds[0];
  if (def) { ui.pField.value = def.fk; period.fk = def.fk; }
}
let periodTimer = null;
function periodChanged() {
  period = { fk: ui.pField.value, from: ui.pFrom.value, to: ui.pTo.value };
  if (period.from && period.to && period.from > period.to) [period.from, period.to] = [period.to, period.from];
  update();
  clearTimeout(periodTimer);
  periodTimer = setTimeout(applyPeriod, 400); // vent til du er ferdig med å skrive datoen
}
async function applyPeriod() {
  const f = fields.find((x) => x.fk === period.fk);
  if (!periodOn()) {
    ui.pSum.textContent = "Velg Fra og/eller Til. Modellen viser da bare objektene i perioden.";
    if (api) await safe(() => api.viewer.setObjectState(undefined, { visible: "reset" }), "Kunne ikke vise alt");
    return;
  }
  const objs = filtered();
  const s = stats(objs);
  const txt = `${period.from ? fmtDate(parseDate(period.from)) : "…"} – ${period.to ? fmtDate(parseDate(period.to)) : "…"}`;
  ui.pSum.innerHTML = `<b>${s.n} objekter · ${nf1.format(s.vol)} m³</b><br>${esc(f ? f.label : "")} ${txt}` +
    (objs.length ? "" : `<br>Ingen objekter har ${esc(f ? f.label : "dato")} i perioden – modellen vises uendret.`);
  if (!api) return;
  if (objs.length) await isolate(objs);
  else await safe(() => api.viewer.setObjectState(undefined, { visible: "reset" }), "Kunne ikke vise alt");
}
function quickPeriod(kind) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const add = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  if (kind === "clear") { ui.pFrom.value = ""; ui.pTo.value = ""; }
  else if (kind === "this") { const m = mondayOf(today); ui.pFrom.value = dayKey(m); ui.pTo.value = dayKey(add(m, 6)); }
  else if (kind === "next") { const m = add(mondayOf(today), 7); ui.pFrom.value = dayKey(m); ui.pTo.value = dayKey(add(m, 6)); }
  else if (kind === "4w") { ui.pFrom.value = dayKey(today); ui.pTo.value = dayKey(add(today, 28)); }
  periodChanged();
}
function clearFilter() { flt = {}; search = ""; renderFilters(); update(); }

function update() {
  const objs = filtered();
  const s = stats(objs);
  const sc = groupBy(objs, statusOf);
  const part = (k) => { const os = sc.get(k) || []; return `<span class="st"><i class="sw" style="background:${HEXS[k]}"></i>${STATUS_NAME[k]} ${nf1.format(stats(os).vol)}</span>`; };
  ui.filterSum.innerHTML = `<b>${s.n} objekter</b> · <b>${nf1.format(s.vol)} m³</b> · ${nf1.format(s.area)} m²` +
    (fields.length ? `<br>${part("stopt")}${part("planlagt")}${part("gjenstar")} m³` : "");
  [ui.fSelect, ui.fIsolate, ui.fCsv, ui.colorStatus, ui.colorDel].forEach((b) => (b.disabled = !objs.length));
  ui.colorDel.hidden = !roleField("del");
  renderWeeks(objs);
}

// ---------- ukeoversikt ----------
function renderWeeks(objs) {
  const f = fields.find((x) => x.fk === ui.weekProp.value);
  if (!f) { ui.weeks.innerHTML = `<div class="hint">Ingen datofelt funnet.</div>`; return; }
  const byWeek = new Map(); const none = [];
  for (const o of objs) {
    const d = parseDate(o.vals[f.fk]);
    if (!d) { none.push(o); continue; }
    const { y, w } = isoWeek(d), k = `${y}-${pad(w)}`;
    if (!byWeek.has(k)) byWeek.set(k, { y, w, mon: mondayOf(d), objs: [] });
    byWeek.get(k).objs.push(o);
  }
  const rows = [...byWeek.entries()].sort((a, b) => natural(a[0], b[0]));
  if (!rows.length) { ui.weeks.innerHTML = `<div class="hint">Ingen av filtertreffene har «${esc(f.label)}». ${none.length} uten dato.</div>`; return; }
  const max = Math.max(...rows.map(([, r]) => stats(r.objs).vol), 1);
  const nowW = isoWeek(new Date()), nowK = `${nowW.y}-${pad(nowW.w)}`;
  const tbl = document.createElement("table");
  tbl.className = "wk";
  tbl.innerHTML = `<tr><th>Uke</th><th>Fra</th><th class="num">Stk</th><th class="num">m³</th><th></th></tr>`;
  const addRow = (label, from, os, cls, vol) => {
    const tr = document.createElement("tr");
    tr.className = "click" + (cls ? " " + cls : "");
    const sc = groupBy(os, statusOf);
    const pct = (k) => vol > 0 ? (stats(sc.get(k) || []).vol / max) * 100 : 0;
    tr.innerHTML = `<td>${label}</td><td>${from}</td><td class="num">${os.length}</td><td class="num">${nf1.format(stats(os).vol)}</td>` +
      `<td><span class="bar">${["stopt", "planlagt", "gjenstar"].map((k) => `<i style="width:${pct(k)}%;background:${HEXS[k]}"></i>`).join("")}</span></td>`;
    tr.title = "Klikk for å velge objektene i modellen";
    tr.addEventListener("click", () => select(os));
    tbl.appendChild(tr);
  };
  for (const [k, r] of rows) addRow(`Uke ${r.w} (${r.y})`, `${pad(r.mon.getDate())}.${pad(r.mon.getMonth() + 1)}`, r.objs, k === nowK ? "now" : "", 1);
  if (none.length) addRow("Uten dato", "", none, "", 0);
  ui.weeks.innerHTML = "";
  ui.weeks.appendChild(tbl);
}

// ---------- handlinger i modellen ----------
async function select(objs, zoom = true) {
  await safe(async () => {
    const sel = toSelector(objs);
    await api.viewer.setSelection(sel, "set");
    if (zoom) { try { await api.viewer.setCamera(sel, { animationTime: 400 }); } catch (_) { /* valgfritt */ } }
  }, "Kunne ikke velge objekter");
}
async function isolate(objs) {
  await safe(async () => {
    const sel = toSelector(objs).modelObjectIds;
    await api.viewer.setObjectState(undefined, { visible: "reset" });
    let ok = false;
    try { ok = await api.viewer.isolateEntities(sel.map((m) => ({ modelId: m.modelId, entityIds: m.objectRuntimeIds }))); } catch (_) { ok = false; }
    if (ok === false) {
      const keep = new Set(objs.map(key));
      for (const m of sel) {
        try { (await api.viewer.getHierarchyParents(m.modelId, m.objectRuntimeIds, undefined, true) || []).forEach((p) => keep.add(m.modelId + "|" + p.id)); }
        catch (_) { /* ingen hierarki */ }
      }
      const hide = allObjects.map((m) => ({ modelId: m.modelId, objectRuntimeIds: m.ids.filter((id) => !keep.has(m.modelId + "|" + id)) })).filter((m) => m.objectRuntimeIds.length);
      if (hide.length) await api.viewer.setObjectState({ modelObjectIds: hide }, { visible: false });
      await api.viewer.setObjectState({ modelObjectIds: sel }, { visible: true });
    }
    setStatus(`Viser ${objs.length} objekter. Trykk «Nullstill» for å vise alt.`);
  }, "Kunne ikke isolere");
}
async function paint(groups) { // groups: [[rgba, objs]]
  for (const [c, os] of groups) for (let i = 0; i < os.length; i += 1000) {
    await api.viewer.setObjectState(toSelector(os.slice(i, i + 1000)), { color: c });
  }
}
async function colorStatus() {
  const objs = filtered();
  await safe(async () => {
    await api.viewer.setObjectState(undefined, { color: "reset" });
    const by = groupBy(objs, statusOf);
    await paint([...by].map(([k, os]) => [COLORS[k], os]));
    ui.legend.innerHTML = ["stopt", "planlagt", "gjenstar"].map((k) => `<span><i class="sw" style="background:${HEXS[k]}"></i>${STATUS_NAME[k]} ${(by.get(k) || []).length}</span>`).join("");
    setStatus(`Fargelagt ${objs.length} objekter etter status.`);
  }, "Kunne ikke fargelegge");
}
async function colorDel() {
  const f = roleField("del"); if (!f) return;
  const objs = filtered(), pal = delPalette();
  await safe(async () => {
    await api.viewer.setObjectState(undefined, { color: "reset" });
    const by = groupBy(objs, (o) => show(f, o.vals[f.fk]));
    await paint([...by].map(([v, os]) => [pal.get(v) || pal.get(EMPTY), os]));
    ui.legend.innerHTML = [...by.keys()].sort((a, b) => (a === EMPTY) - (b === EMPTY) || natural(a, b))
      .map((v) => `<span><i class="sw" style="background:${rgbCss(pal.get(v) || pal.get(EMPTY))}"></i>${esc(v)} (${by.get(v).length})</span>`).join("");
    setStatus(`Fargelagt ${objs.length} objekter etter ${f.label}.`);
  }, "Kunne ikke fargelegge");
}
async function resetAll() {
  await safe(async () => {
    await api.viewer.setObjectState(undefined, { color: "reset", visible: "reset" });
    ui.legend.innerHTML = "";
    setStatus("Farger og synlighet er nullstilt.");
  }, "Kunne ikke nullstille");
}
function exportCsv(objs, label) {
  if (!objs.length) return;
  const n3 = (v) => (Math.round(v * 1000) / 1000).toString().replace(".", ",");
  const head = ["Navn", "Type", "Status", "Volum (m³)", "Areal (m²)", ...fields.map((f) => f.label), "GUID"];
  const rows = objs.map((o) => [o.name, o.type, STATUS_NAME[statusOf(o)], n3(o.vol), n3(o.area), ...fields.map((f) => { const s = show(f, o.vals[f.fk]); return s === EMPTY ? "" : s; }), guidOf.get(key(o)) || ""]);
  const cell = (v) => { const s = String(v ?? ""); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = "﻿" + [head, ...rows].map((r) => r.map(cell).join(";")).join("\r\n");
  const d = new Date();
  const file = `${PROJECT_FILE}_${label}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.csv`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = file;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  setStatus(`Eksportert ${objs.length} rader: ${file}`);
}

// ---------- utvalg ----------
async function updateSelection() {
  if (!api) return;
  try {
    const sel = await api.viewer.getSelection();
    const objs = [];
    for (const m of sel || []) for (const id of m.objectRuntimeIds || []) { const it = itemIndex.get(m.modelId + "|" + id); if (it) objs.push(it); }
    currentSel = objs;
    const s = stats(objs);
    ui.selSum.innerHTML = objs.length ? `<b>${s.n} objekter</b> · ${nf1.format(s.vol)} m³` + currentValueHtml(objs) : "Ingenting valgt. Velg i modellen, eller trykk «Velg» under Filter / en uke.";
    updateEditUi();
  } catch (err) { console.error(err); }
}
function currentValueHtml(objs) {
  const f = fields.find((x) => x.fk === ui.editProp.value);
  if (!f) return "";
  const vals = [...groupBy(objs, (o) => show(f, o.vals[f.fk]))].sort((a, b) => b[1].length - a[1].length);
  const txt = vals.slice(0, 4).map(([v, os]) => `${esc(v)} (${os.length})`).join(", ") + (vals.length > 4 ? " …" : "");
  return `<br>Nå: ${esc(f.label)} = ${txt}`;
}

// ---------- endre ----------
function renderEditProp() {
  ui.editProp.innerHTML = fields.map((f) => `<option value="${esc(f.fk)}">${esc(f.label)}${fields.some((x) => x !== f && x.label === f.label) ? " (" + esc(f.pset) + ")" : ""}</option>`).join("");
  ui.editProp.disabled = !fields.length;
  renderEditValue();
}
function renderEditValue() {
  const f = fields.find((x) => x.fk === ui.editProp.value);
  ui.editConfirm.hidden = true;
  if (!f) { ui.editValue.innerHTML = `<input class="inp" disabled>`; return; }
  const existing = [...new Set(items.map((o) => o.vals[f.fk]).filter((v) => !isEmpty(v)).map((v) => String(v).trim()))].sort(natural);
  let h;
  if (f.kind === "date") h = `<input type="date" class="inp" id="ev" style="width:100%">`;
  else if (f.kind === "number") h = `<input type="number" class="inp" id="ev" style="width:100%">`;
  else if (f.kind === "bool") h = `<select class="inp" id="ev" style="width:100%"><option value="true">Ja</option><option value="false">Nei</option></select>`;
  else if (f.kind === "enum") h = `<select class="inp" id="ev" style="width:100%">${f.enumVals.map((v) => `<option>${esc(v)}</option>`).join("")}</select>`;
  else h = `<input class="inp" id="ev" list="evList" style="width:100%" placeholder="Skriv eller velg"><datalist id="evList">${existing.slice(0, 200).map((v) => `<option value="${esc(v)}">`).join("")}</datalist>`;
  ui.editValue.innerHTML = h;
  el("ev").addEventListener("input", () => { ui.editConfirm.hidden = true; updateEditUi(); });
  updateSelection();
}
function editInput() {
  const f = fields.find((x) => x.fk === ui.editProp.value);
  if (!f) return { ok: false };
  if (ui.editClear.checked) return { ok: true, f, value: null, text: "(tom)" };
  const v = (el("ev") || {}).value ?? "";
  if (v === "") return { ok: false, f };
  if (f.kind === "date") return { ok: true, f, value: encodeDate(v, f.dateStyle || "iso"), text: fmtDate(parseDate(v)) };
  if (f.kind === "number") return { ok: Number.isFinite(Number(v)), f, value: Number(v), text: v };
  if (f.kind === "bool") return { ok: true, f, value: v === "true", text: v === "true" ? "Ja" : "Nei" };
  return { ok: true, f, value: v, text: v };
}
function updateEditUi() {
  const inp = editInput();
  const n = currentSel.filter((o) => guidOf.has(key(o))).length;
  ui.editSave.disabled = saving || !inp.ok || !n;
  ui.editSave.textContent = n ? `Lagre på ${n} valgte` : "Lagre på valgte";
}
function askSave() {
  const inp = editInput();
  const objs = currentSel.filter((o) => guidOf.has(key(o)));
  if (!inp.ok || !objs.length) return;
  const skip = currentSel.length - objs.length;
  ui.editConfirm.hidden = false;
  ui.editConfirm.innerHTML = `Sett <b>${esc(inp.f.label)}</b> = <b>${esc(inp.text)}</b> på <b>${objs.length}</b> objekter (${nf1.format(stats(objs).vol)} m³)?` +
    (skip ? `<br>${skip} objekter uten GUID hoppes over.` : "") +
    `<br>Endringen lagres i Trimble Connect og blir synlig for alle i prosjektet.` +
    `<div class="leaf-actions"><button class="primary" id="cYes">Ja, lagre</button><button id="cNo">Avbryt</button></div>`;
  el("cNo").addEventListener("click", () => { ui.editConfirm.hidden = true; });
  el("cYes").addEventListener("click", () => { ui.editConfirm.hidden = true; doSave(inp, objs); });
}
async function doSave(inp, objs) {
  if (saving) return;
  saving = true; updateEditUi();
  const { f, value } = inp;
  let ok = 0; const fails = [];
  try {
    await getToken();
    await pool(objs, 6, async (o) => {
      const g = guidOf.get(key(o));
      const linkPath = LINKV[cfg.vIdx](g);
      try {
        // Hent ferske verdier for settet, så andre egenskaper i samme sett beholdes
        let existing = {};
        try {
          const page = await psetFetch(cfg.host, "/psets/" + linkPath);
          const it = (page.items || []).find((p) => p.libId === f.libId && p.defId === f.defId);
          if (it && it.props) existing = it.props;
        } catch (e) { if (e.status !== 404) throw e; }
        const props = { ...existing, [f.propKey]: value };
        await psetFetch(cfg.host, `/psets/${linkPath}/${encodeURIComponent(f.libId)}/${encodeURIComponent(f.defId)}`, { method: "PATCH", body: { props } });
        if (value === null) delete o.vals[f.fk]; else o.vals[f.fk] = value;
        ok++;
      } catch (e) { fails.push(`${o.name || o.id}: ${e.message}`); }
      if ((ok + fails.length) % 5 === 0) setStatus(`Lagrer … ${ok + fails.length} / ${objs.length}`);
    });
    clog(`Lagret «${f.label}» = ${inp.text} på ${ok} objekter${fails.length ? `, ${fails.length} feilet` : ""}`);
    fails.slice(0, 10).forEach((s) => clog("  Feil: " + s));
    ui.editInfo.textContent = `Lagret på ${ok} av ${objs.length} objekter${fails.length ? ` – ${fails.length} feilet (se Diagnose → Vis logg)` : ""}.`;
    setStatus(fails.length ? `Lagring delvis feilet: ${fails[0]}` : `Lagret ${f.label} = ${inp.text} på ${ok} objekter.`, fails.length > 0);
    // Oppdater hurtigminne og visning
    cacheSet(`${CACHE_VER}:vals`, { savedAt: Date.now(), v: Object.fromEntries(items.filter((o) => Object.keys(o.vals).length).map((o) => [key(o), o.vals])) });
    renderFilters(); update(); updateSelection();
    saveSnapshot();
  } catch (err) {
    console.error(err);
    setStatus("Kunne ikke lagre: " + (err?.message || err), true);
  } finally {
    saving = false; updateEditUi();
  }
}

// ---------- øyeblikksbilde for TB Dashbord ----------
// Dashbordet (egen fane i prosjektmenyen) ligger på samme github.io-adresse og leser dette fra nettleseren.
let projectInfo = null;
// v3 = kompakt: feltene får korte nøkler ("0", "1" …) i stedet for lange «lib|def|prop_…», og bare elementer med volum tas med.
function saveSnapshot() {
  let msg;
  try {
    const pid = (projectInfo && projectInfo.id) || "";
    const idx = new Map(fields.map((f, i) => [f.fk, String(i)]));
    const snap = {
      v: 3, savedAt: Date.now(),
      projectId: pid, projectName: (projectInfo && projectInfo.name) || "",
      fields: fields.map((f, i) => ({ fk: String(i), label: f.label, kind: f.kind, role: f.role })),
      // c = IFC-klasse, r = RefCompClass, t = type, m = materiale (for konstruksjonstype og for å holde stål utenfor)
      rows: items.filter((o) => o.vol > 0).map((o) => {
        const r = { vol: Math.round(o.vol * 1000) / 1000 };
        const v = {};
        for (const [fk, val] of Object.entries(o.vals || {})) if (idx.has(fk) && !isEmpty(val)) v[idx.get(fk)] = typeof val === "bigint" ? Number(val) : val;
        if (Object.keys(v).length) r.v = v;
        if (o.cls) r.c = o.cls;
        if (o.ref) r.r = o.ref;
        if (o.type) r.t = String(o.type).slice(0, 60);
        if (o.mat) r.m = String(o.mat).slice(0, 40);
        return r;
      }),
    };
    const key = pid ? `${CACHE_VER}:snapshot:${pid}` : `${CACHE_VER}:snapshot`;
    const txt = JSON.stringify(snap);
    const put = () => { localStorage.setItem(key, txt); return true; };
    let ok = false;
    try { ok = put(); } catch (_) {
      // Fullt: fjern andre prosjekters øyeblikksbilder og verdi-hurtigminnet (lages på nytt), prøv igjen
      try {
        Object.keys(localStorage).filter((k) => (k.startsWith(`${CACHE_VER}:snapshot`) && k !== key) || k === `${CACHE_VER}:vals`).forEach((k) => localStorage.removeItem(k));
        ok = put();
      } catch (e2) { ok = false; }
    }
    if (pid) try { localStorage.removeItem(`${CACHE_VER}:snapshot`); } catch (_) { /* ignorer */ }
    const kb = Math.round(txt.length / 1024);
    msg = ok ? `Dashbord-tall lagret (${snap.rows.length} elementer, ${kb} kB${pid ? "" : ", uten prosjekt-id"})` : `Dashbord-tall kunne IKKE lagres – nettleserlageret er fullt (${kb} kB). Se Diagnose.`;
    clog(msg + (pid ? ` · prosjekt ${pid}` : ""));
  } catch (e) { msg = "Dashbord-tall kunne ikke lagres: " + (e.message || e); console.warn(msg, e); }
  ui.dataInfo.textContent = ui.dataInfo.textContent.replace(/\s·\sDashbord-tall.*$/, "") + " · " + msg;
}

// ---------- oppstart / lesing ----------
function renderWeekProp() {
  const ds = fields.filter((f) => f.kind === "date");
  const def = (roleField("planned") && roleField("planned").kind === "date" ? roleField("planned") : null) || roleField("cast") || ds[0];
  ui.weekProp.innerHTML = ds.map((f) => `<option value="${esc(f.fk)}">${esc(f.label)}</option>`).join("");
  if (def) ui.weekProp.value = def.fk;
}
function renderAll() {
  renderPeriodField(); renderFilters(); renderEditProp(); renderWeekProp(); update();
  ui.clearFilter.disabled = false; ui.resetColors.disabled = false;
}

// mode: "cache" (raskt), "refresh" (nye verdier), "full" (alt på nytt)
async function load(mode = "cache") {
  if (scanning) return;
  scanning = true;
  [ui.refresh, ui.rescan, ui.discoverSel].forEach((b) => (b.disabled = true));
  const t0 = Date.now();
  try {
    if (mode === "full" || !items.length) await scanModel(mode === "full");
    await loadGuids(mode === "full");
    cfg = mode === "full" ? null : cacheGet(`${CACHE_VER}:psetcfg`);
    await getToken();
    if (!cfg || !cfg.defs || !cfg.defs.length) {
      if (!(await discover()) && !extraDefs().length) { fields = []; renderAll(); setStatus("Fant ingen egne egenskapssett på objektene. Velg et objekt med verdier og trykk «Søk fra valgt objekt» under Diagnose.", true); return; }
    }
    mergeExtraDefs();
    await loadDefs();
    // Hurtigminne for verdier ved vanlig åpning, ellers hent fra Trimble
    const cv = mode === "cache" ? cacheGet(`${CACHE_VER}:vals`) : null;
    if (cv && cv.v) {
      for (const o of items) o.vals = cv.v[key(o)] || {};
      setDateStyles();
      ui.dataInfo.textContent = `Egenskaper fra hurtigminne (${fmtTime(cv.savedAt)}). Trykk «Oppdater verdier» for nyeste.`;
    } else await loadValues();
    renderAll();
    saveSnapshot();
    setStatus(`Klar på ${((Date.now() - t0) / 1000).toFixed(1)} s. ${items.length} objekter, ${fields.length} egenskaper i ${new Set(fields.map((f) => f.pset)).size} sett.`);
  } catch (err) {
    console.error(err);
    clog("Feil: " + (err?.message || err));
    setStatus("Feil ved lesing: " + (err?.message || err), true);
  } finally {
    scanning = false;
    [ui.refresh, ui.rescan, ui.discoverSel].forEach((b) => (b.disabled = false));
  }
}
async function discoverFromSelection() {
  await updateSelection();
  if (!currentSel.length) { setStatus("Velg et objekt som har verdier i Trimble først."); return; }
  await safe(async () => {
    if (!(await discover(currentSel))) { setStatus("Fant ingen egne egenskapssett på det valgte objektet.", true); return; }
    await loadDefs(); await loadValues(); renderAll();
    setStatus(`Fant ${fields.length} egenskaper.`);
  }, "Søket feilet");
}
function showLog() {
  ui.diagOut.hidden = false;
  ui.diagOut.textContent = [
    `Region: ${cfg && cfg.host ? cfg.host.split("//")[1].split("/")[0] : "–"} · lenkeformat ${cfg ? cfg.vIdx + 1 : "–"}`,
    "Felt:", ...fields.map((f) => `  ${f.label} [${f.pset}] – ${f.kind}${f.role ? ", rolle " + f.role : ""}${f.dateStyle ? ", format " + f.dateStyle : ""}`),
    "", "Logg:", ...log.slice(-80).map((s) => "  " + s),
  ].join("\n");
}

function onEvent(event, args) {
  if (event === "extension.accessToken") {
    const t = args && (args.data ?? args);
    if (typeof t === "string" && t !== "pending" && t !== "denied") { accessToken = t; tokenWaiters.forEach((r) => r(t)); tokenWaiters = []; }
    return;
  }
  if (/onSelectionChanged/i.test(event)) { clearTimeout(onEvent.t); onEvent.t = setTimeout(updateSelection, 300); return; }
  if (/onModel/i.test(event)) { items = []; itemIndex = new Map(); setStatus("Modellene er endret – trykk «Les modellen på nytt»."); }
}

async function init() {
  if (typeof TrimbleConnectWorkspace === "undefined") { setStatus("Fant ikke Trimble Connect Workspace API. Åpne panelet inne i Trimble Connect.", true); return; }
  try { api = await TrimbleConnectWorkspace.connect(window.parent, onEvent, 30000); }
  catch (err) { setStatus("Fikk ikke kontakt med Trimble Connect. Åpne extensionen fra 3D-visningen.", true); return; }
  try { projectInfo = await api.project.getProject(); } catch (_) { /* valgfritt */ }
  ui.refresh.addEventListener("click", () => load("refresh"));
  ui.rescan.addEventListener("click", () => load("full"));
  ui.discoverSel.addEventListener("click", discoverFromSelection);
  ui.clearFilter.addEventListener("click", clearFilter);
  ui.fSelect.addEventListener("click", () => select(filtered()));
  ui.fIsolate.addEventListener("click", () => isolate(filtered()));
  ui.fCsv.addEventListener("click", () => exportCsv(filtered(), "filter"));
  ui.colorStatus.addEventListener("click", colorStatus);
  ui.colorDel.addEventListener("click", colorDel);
  ui.resetColors.addEventListener("click", resetAll);
  ui.editProp.addEventListener("change", renderEditValue);
  ui.editClear.addEventListener("change", () => { ui.editConfirm.hidden = true; updateEditUi(); });
  ui.editSave.addEventListener("click", askSave);
  ui.weekProp.addEventListener("change", update);
  [ui.pField, ui.pFrom, ui.pTo].forEach((x) => x.addEventListener("change", periodChanged));
  document.querySelectorAll("[data-p]").forEach((b) => b.addEventListener("click", () => quickPeriod(b.dataset.p)));
  await load("cache");
}

ui.infoBtn.addEventListener("click", () => { ui.infoBox.hidden = !ui.infoBox.hidden; });
ui.diagBtn.addEventListener("click", showLog);
init();
