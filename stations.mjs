// Flashback FA — Données publiées de la webmap (stations + grades) et connexion joueur
// -------------------------------------------------------------------------------------
// Netlify Function + Netlify Blobs (plan gratuit, sans carte).
//
// 1) Publication directe des modifications pour tous les visiteurs :
//    - admin connecté (header x-admin-token = ADMIN_TOKEN) : publication complète,
//      protégée par un numéro de version (anti-écrasement entre appareils) ;
//    - joueur connecté (header x-player-token, session ci-dessous) : publication
//      LIMITÉE aux stations sur lesquelles son grade lui donne les droits
//      (prix / déplacer / supprimer / accès / ajout). Le serveur recalcule les
//      changements réels (base -> envoyé) et les applique sur les données
//      publiées actuelles, sans jamais écraser le reste.
//
// 2) Connexion joueur (pseudo + mot de passe) :
//    - POST /.netlify/functions/stations/auth        {pseudo, password} -> session
//      (1re connexion : le mot de passe est créé, seulement si le pseudo a un
//       accès dans les données publiées ; ensuite vérification)
//    - GET  /.netlify/functions/stations/auth/me     (header x-player-token)
//    - POST /.netlify/functions/stations/auth/logout (header x-player-token)
//
// Endpoints données :
//    - GET /.netlify/functions/stations -> données publiées (public)
//    - PUT /.netlify/functions/stations -> publie (admin ou joueur autorisé)
//
// Configuration Netlify : variable d'environnement ADMIN_TOKEN (secrète).
// -------------------------------------------------------------------------------------
import { getStore, connectLambda } from "@netlify/blobs";
import crypto from "node:crypto";

// Ouverture d'un store Blobs à la demande (dans le runtime actuel,
// connectLambda(event) est nécessaire quand le contexte est dans event.blobs).
function openNamedStore(event, name) {
  try {
    if (event && typeof event.blobs === "string" && event.blobs) connectLambda(event);
  } catch (e) { /* contexte déjà présent ou runtime classique : on continue */ }
  return getStore(name);
}
const openDataStore = e => openNamedStore(e, "fbfa-data");
const openPlayerStore = e => openNamedStore(e, "fbfa-players");

const STORE_KEY = "published";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-admin-token, x-player-token"
};
const ZONES = ["Los Santos", "Blaine County", "Cayo Perico", "Roxwood"];
const PERMISSIONS = ["prix", "deplacer", "supprimer", "suggestions", "ajout", "export", "acces"];

function resp(status, obj) {
  return {
    statusCode: status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    body: JSON.stringify(obj)
  };
}
function cleanStr(v, max = 300) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}
function pseudoKey(p) {
  return String(p || "").trim().toLowerCase();
}
function numOrNull(v) {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}
function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function slugGrade(nom) {
  return (nom || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "grade";
}

/* ---------------- validation des données ---------------- */
function sanitizeStation(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = cleanStr(raw.id, 120);
  const nom = cleanStr(raw.nom, 200);
  const x = Number(raw.x), y = Number(raw.y);
  if (!id || !nom || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  const prixRaw = (raw.prix && typeof raw.prix === "object") ? raw.prix : {};
  const prix = {};
  for (const k of ["essence", "diesel", "gpl", "kwh"]) {
    const v = numOrNull(prixRaw[k]);
    prix[k] = (v !== null && v < 0) ? null : v;
  }
  const acces = Array.isArray(raw.acces)
    ? raw.acces
        .filter(a => a && typeof a.pseudo === "string" && a.pseudo.trim() && a.gradeId)
        .slice(0, 200)
        .map(a => ({ pseudo: a.pseudo.trim().slice(0, 80), gradeId: String(a.gradeId).slice(0, 120) }))
    : [];
  const z = Number(raw.z);
  return {
    id,
    nom,
    marque: cleanStr(raw.marque, 100) || "Autre",
    secteur: cleanStr(raw.secteur, 200) || cleanStr(raw.zone, 100) || "Los Santos",
    zone: ZONES.includes(raw.zone) ? raw.zone : "Los Santos",
    x, y,
    z: Number.isFinite(z) ? z : 0,
    type: raw.type === "electrique" ? "electrique" : "essence",
    prix,
    note: cleanStr(raw.note, 500),
    acces
  };
}
function sanitizeStations(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 500) return null;
  const out = [];
  const seen = new Set();
  for (const r of raw) {
    const s = sanitizeStation(r);
    if (!s || seen.has(s.id)) return null;
    seen.add(s.id);
    out.push(s);
  }
  return out;
}
function sanitizeGrade(raw) {
  if (!raw || typeof raw.nom !== "string" || !raw.nom.trim()) return null;
  return {
    id: cleanStr(raw.id, 120) || slugGrade(raw.nom),
    nom: raw.nom.trim().slice(0, 120),
    portee: ["station", "toutes", "serveur"].includes(raw.portee) ? raw.portee : "station",
    permissions: Array.isArray(raw.permissions) ? raw.permissions.filter(p => PERMISSIONS.includes(p)) : [],
    verrouille: !!raw.verrouille
  };
}
function sanitizeData(body) {
  const stations = sanitizeStations(body && body.stations);
  if (!stations) return null;
  const grades = Array.isArray(body.grades)
    ? body.grades.slice(0, 200).map(sanitizeGrade).filter(Boolean)
    : [];
  return { stations, grades };
}
function parseBody(event) {
  if (!event.body || String(event.body).length > 2000000) return null;
  try { return JSON.parse(event.body); } catch (e) { return null; }
}
function tokenHeader(event, name) {
  const headers = event.headers || {};
  const titled = name.split("-").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join("-");
  return headers[name] || headers[titled] || "";
}
async function getPublished(event) {
  const store = openDataStore(event);
  const rec = await store.get(STORE_KEY, { type: "json" });
  return (rec && Array.isArray(rec.stations) && rec.stations.length) ? rec : null;
}

/* ---------------- connexion joueur ---------------- */
function sha256Hex(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}
function verifyPassword(password, account) {
  try {
    const a = Buffer.from(hashPassword(password, account.salt), "hex");
    const b = Buffer.from(account.hash || "", "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}
async function getSession(event) {
  const token = tokenHeader(event, "x-player-token");
  if (!token) return null;
  const store = openPlayerStore(event);
  const sess = await store.get("session:" + sha256Hex(token), { type: "json" });
  if (!sess || !sess.pseudoKey || !sess.expiresAt || sess.expiresAt < Date.now()) return null;
  return sess;
}
function pseudoHasAccess(record, pk) {
  return !!record && (record.stations || []).some(s =>
    (s.acces || []).some(a => pseudoKey(a.pseudo) === pk));
}
async function handleLogin(event) {
  const body = parseBody(event);
  const pseudo = cleanStr(body && body.pseudo, 40);
  const password = body && typeof body.password === "string" ? body.password : "";
  const pk = pseudoKey(pseudo);
  if (!pk || password.length < 1 || password.length > 128) {
    return resp(400, { error: "données invalides" });
  }
  const players = openPlayerStore(event);
  let account = await players.get("player:" + pk, { type: "json" });
  let registered = false;
  if (!account) {
    if (password.length < 4) return resp(400, { error: "mot de passe trop court" });
    const record = await getPublished(event);
    if (!record) return resp(409, { error: "no published data" });
    if (!pseudoHasAccess(record, pk)) return resp(403, { error: "no access" });
    const salt = crypto.randomBytes(16).toString("hex");
    account = {
      pseudo,
      salt,
      hash: hashPassword(password, salt),
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    await players.setJSON("player:" + pk, account);
    registered = true;
  } else if (!verifyPassword(password, account)) {
    return resp(401, { error: "unauthorized" });
  }
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await players.setJSON("session:" + sha256Hex(token), {
    pseudoKey: pk, pseudo: account.pseudo, expiresAt
  });
  return resp(200, { ok: true, pseudo: account.pseudo, token, expiresAt, registered });
}
async function handleMe(event) {
  const sess = await getSession(event);
  if (!sess) return resp(401, { error: "unauthorized" });
  return resp(200, { ok: true, pseudo: sess.pseudo, expiresAt: sess.expiresAt });
}
async function handleLogout(event) {
  const token = tokenHeader(event, "x-player-token");
  if (token) {
    const store = openPlayerStore(event);
    const key = "session:" + sha256Hex(token);
    try {
      if (store.delete) await store.delete(key);
      else await store.setJSON(key, null);
    } catch (e) { /* déjà absente : on répond ok */ }
  }
  return resp(200, { ok: true });
}

/* ---------------- publication joueur (droits limités) ---------------- */
function buildAccessHelpers(current, pk) {
  const gradesById = {};
  for (const g of (current.grades || [])) gradesById[g.id] = g;
  const entryFor = st => (st && (st.acces || []).find(a => pseudoKey(a.pseudo) === pk)) || null;
  const gradeFor = st => {
    const e = entryFor(st);
    return e ? (gradesById[e.gradeId] || null) : null;
  };
  let global = null;
  for (const st of (current.stations || [])) {
    const g = gradeFor(st);
    if (g && (g.portee === "toutes" || g.portee === "serveur")) { global = g; break; }
  }
  const gradeAllows = (g, perm) => !!g && (g.portee === "serveur" || (g.permissions || []).includes(perm));
  const can = (station, perm) => {
    if (gradeAllows(global, perm)) return true;
    return gradeAllows(gradeFor(station), perm);
  };
  const canAny = perm =>
    gradeAllows(global, perm) || (current.stations || []).some(st => gradeAllows(gradeFor(st), perm));
  return { gradeFor, global, can, canAny };
}
async function publishScoped(event, sess, incoming, base) {
  const current = await getPublished(event);
  if (!current) return resp(409, { error: "no published data", version: 0 });
  const currentVersion = Number.isInteger(current.version) ? current.version : 0;
  const { global, can, canAny } = buildAccessHelpers(current, sess.pseudoKey);
  const isServerGrade = !!global && global.portee === "serveur";

  const byId = arr => {
    const m = new Map();
    for (const s of arr) m.set(s.id, s);
    return m;
  };
  const baseById = byId(base), currById = byId(current.stations), incById = byId(incoming);
  const result = clone(current.stations);
  const resultById = byId(result);
  let changed = false;
  const forbidden = id => resp(403, { error: "forbidden", stationId: id });

  const ids = new Set([...baseById.keys(), ...currById.keys(), ...incById.keys()]);
  for (const id of ids) {
    const b = baseById.get(id), c = currById.get(id), i = incById.get(id);

    if (c && !i) {
      if (!b) continue; // station apparue après le chargement du joueur : on n'y touche pas
      if (!can(c, "supprimer")) return forbidden(id);
      const idx = result.findIndex(s => s.id === id);
      if (idx >= 0) result.splice(idx, 1);
      changed = true;
      continue;
    }

    if (i && !c) {
      if (!canAny("ajout")) return forbidden(id);
      if (i.acces.length && !canAny("acces") && !isServerGrade) return forbidden(id);
      result.push(clone(i));
      changed = true;
      continue;
    }

    if (c && i) {
      if (!b) continue; // station ajoutée côté serveur après le chargement : inchangée ici
      const priceKeys = ["essence", "diesel", "gpl", "kwh"].filter(k => !same(i.prix[k], b.prix[k]));
      const moveKeys = ["x", "y", "z"].filter(k => !same(i[k], b[k]));
      const accesChanged = !same(i.acces, b.acces);
      const otherChanged = ["nom", "marque", "secteur", "zone", "type", "note"].some(k => !same(i[k], b[k]));
      if (!priceKeys.length && !moveKeys.length && !accesChanged && !otherChanged) continue;
      if (otherChanged && !isServerGrade) return forbidden(id);
      if (priceKeys.length && !can(c, "prix") && !can(c, "suggestions")) return forbidden(id);
      if (moveKeys.length && !can(c, "deplacer")) return forbidden(id);
      if (accesChanged && !can(c, "acces")) return forbidden(id);
      const out = resultById.get(id);
      if (!out) continue;
      priceKeys.forEach(k => { out.prix[k] = clone(i.prix[k]); });
      moveKeys.forEach(k => { out[k] = i[k]; });
      if (accesChanged) out.acces = clone(i.acces);
      if (otherChanged) ["nom", "marque", "secteur", "zone", "type", "note"].forEach(k => { out[k] = i[k]; });
      changed = true;
    }
  }

  if (!changed) {
    return resp(200, { ok: true, version: currentVersion, updatedAt: current.updatedAt || null, scoped: true, unchanged: true });
  }
  const record = {
    stations: result,
    grades: clone(current.grades || []),
    version: currentVersion + 1,
    updatedAt: Date.now()
  };
  const store = openDataStore(event);
  await store.setJSON(STORE_KEY, record);
  return resp(200, { ok: true, version: record.version, updatedAt: record.updatedAt, scoped: true });
}

/* ---------------- handler principal ---------------- */
export async function handler(event) {
  try {
    const method = event.httpMethod || "GET";
    const path = event.path || "";

    if (method === "OPTIONS") {
      return { statusCode: 204, headers: CORS, body: "" };
    }

    // --- connexion joueur ---
    if (method === "POST" && path.endsWith("/stations/auth")) return await handleLogin(event);
    if (method === "GET" && path.endsWith("/stations/auth/me")) return await handleMe(event);
    if (method === "POST" && path.endsWith("/stations/auth/logout")) return await handleLogout(event);

    // --- lecture publique des données publiées ---
    if (method === "GET") {
      const rec = await getPublished(event);
      if (!rec) return resp(404, { error: "no published data", version: 0 });
      return resp(200, rec);
    }

    // --- publication ---
    if (method === "PUT") {
      const adminTok = tokenHeader(event, "x-admin-token");
      const playerTok = tokenHeader(event, "x-player-token");

      if (adminTok) {
        if (!process.env.ADMIN_TOKEN || adminTok !== process.env.ADMIN_TOKEN) {
          return resp(401, { error: "unauthorized" });
        }
        const body = parseBody(event);
        const baseVersion = body && Number.isInteger(body.baseVersion) && body.baseVersion >= 0 ? body.baseVersion : null;
        const data = sanitizeData(body);
        if (baseVersion === null || !data) return resp(400, { error: "données invalides" });
        const store = openDataStore(event);
        const existing = await store.get(STORE_KEY, { type: "json" });
        const currentVersion = existing && Number.isInteger(existing.version) ? existing.version : 0;
        if (baseVersion !== currentVersion) {
          return resp(409, { error: "conflict", version: currentVersion });
        }
        const record = {
          stations: data.stations,
          grades: data.grades,
          version: currentVersion + 1,
          updatedAt: Date.now()
        };
        await store.setJSON(STORE_KEY, record);
        return resp(200, { ok: true, version: record.version, updatedAt: record.updatedAt });
      }

      if (!playerTok) return resp(401, { error: "unauthorized" });
      const body = parseBody(event);
      const incoming = sanitizeStations(body && body.stations);
      const base = sanitizeStations(body && body.baseStations);
      if (!incoming || !base) return resp(400, { error: "données invalides" });
      const sess = await getSession(event);
      if (!sess) return resp(401, { error: "unauthorized" });
      return await publishScoped(event, sess, incoming, base);
    }

    return resp(405, { error: "method not allowed" });
  } catch (e) {
    return resp(500, { error: "server error" });
  }
}
