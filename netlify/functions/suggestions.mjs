// Flashback FA — Backend suggestions de la webmap, hébergé PAR le site (Netlify)
// ---------------------------------------------------------------------------
// Netlify Function + Netlify Blobs (plan gratuit, sans carte). Aucun service tiers :
// les suggestions sont stockées par le site et gérées dans le mode admin de la webmap.
//
// Endpoints (appelés par la page via SUGGESTIONS_API = "/.netlify/functions") :
//   POST  /.netlify/functions/suggestions          -> crée une suggestion (public, validée)
//   GET   /.netlify/functions/suggestions          -> liste (admin, ou joueur connecté
//                                                      limité à ses stations)
//   PATCH /.netlify/functions/suggestions?id=…     -> statut (admin, ou joueur connecté
//                                                      avec le droit « suggestions » sur la station)
//
// Configuration Netlify : variable d'environnement ADMIN_TOKEN (secrète).
// ---------------------------------------------------------------------------
import { getStore, connectLambda } from "@netlify/blobs";
import crypto from "node:crypto";

// Ouverture du store Blobs, initialisée à la demande.
// Sur l'environnement Netlify actuel (mode compatibilité Lambda), le contexte
// Blobs n'est PAS injecté automatiquement : getStore() lève alors
// MissingBlobsEnvironmentError (d'où des 500 sur toutes les requêtes).
// connectLambda(event) décode le contexte fourni dans event.blobs quand il est présent.
function openNamedStore(event, name) {
  try {
    if (event && typeof event.blobs === "string" && event.blobs) connectLambda(event);
  } catch (e) { /* contexte déjà présent ou runtime classique : on continue */ }
  return getStore(name);
}
function openStore(event) {
  return openNamedStore(event, "fbfa-suggestions");
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-admin-token, x-player-token"
};

function resp(status, obj) {
  return {
    statusCode: status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(obj)
  };
}

function cleanStr(v, max = 300) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function sanitizeSuggestion(raw) {
  if (!raw || typeof raw !== "object") return null;
  const kind = raw.kind === "ajout" ? "ajout" : raw.kind === "modif" ? "modif" : null;
  if (!kind) return null;
  const id = cleanStr(raw.id, 80);
  const newPrice = Number(raw.newPrice);
  if (!id || !Number.isFinite(newPrice) || newPrice < 0) return null;
  const sug = {
    id,
    kind,
    date: cleanStr(raw.date, 40) || new Date().toISOString(),
    pseudo: cleanStr(raw.pseudo, 60),
    motif: cleanStr(raw.motif, 500),
    newPrice,
    status: "en_attente"
  };
  if (kind === "ajout") {
    sug.type = raw.type === "electrique" ? "electrique" : "essence";
    sug.marque = cleanStr(raw.marque, 60) || "Autre";
    sug.nom = cleanStr(raw.nom, 120) || "Station proposée";
    sug.secteur = cleanStr(raw.secteur, 120);
    sug.zone = cleanStr(raw.zone, 60) || "Los Santos";
    sug.region = (raw.region === "cayo" || raw.region === "roxwood") ? raw.region : "sa";
    const x = Number(raw.x), y = Number(raw.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    sug.x = x; sug.y = y;
  } else {
    sug.stationId = cleanStr(raw.stationId, 80);
    sug.stationNom = cleanStr(raw.stationNom, 120);
    sug.fuel = ["essence", "diesel", "gpl", "kwh"].includes(raw.fuel) ? raw.fuel : "essence";
    sug.oldPrice = (raw.oldPrice !== null && raw.oldPrice !== "" && Number.isFinite(Number(raw.oldPrice))) ? Number(raw.oldPrice) : null;
    sug.type = raw.type === "electrique" ? "electrique" : "essence";
    if (!sug.stationId) return null;
  }
  return sug;
}

function sha256Hex(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}
async function sessionPlayer(event) {
  const headers = event.headers || {};
  const token = headers["x-player-token"] || headers["X-Player-Token"];
  if (!token) return null;
  const store = openNamedStore(event, "fbfa-players");
  const sess = await store.get("session:" + sha256Hex(token), { type: "json" });
  if (!sess || !sess.pseudoKey || !sess.expiresAt || sess.expiresAt < Date.now()) return null;
  return sess;
}
async function playerCanSuggestion(event, sug, sessIn) {
  const sess = sessIn || await sessionPlayer(event);
  if (!sess) return false;
  const ds = openNamedStore(event, "fbfa-data");
  const rec = await ds.get("published", { type: "json" });
  if (!rec || !Array.isArray(rec.stations)) return false;
  const grades = {};
  for (const g of (rec.grades || [])) grades[g.id] = g;
  const pk = sess.pseudoKey;
  const gradeFor = st => {
    const e = (st.acces || []).find(a => String(a.pseudo || "").trim().toLowerCase() === pk);
    return e ? (grades[e.gradeId] || null) : null;
  };
  let global = null;
  for (const st of rec.stations) {
    const g = gradeFor(st);
    if (g && (g.portee === "toutes" || g.portee === "serveur")) { global = g; break; }
  }
  const hasSug = g => !!g && (g.portee === "serveur" || (g.permissions || []).includes("suggestions"));
  if (sug.kind === "ajout") return hasSug(global);
  const st = rec.stations.find(s => s.id === sug.stationId);
  if (!st) return hasSug(global);
  return hasSug(gradeFor(st)) || hasSug(global);
}

export async function handler(event) {
  const method = event.httpMethod || "GET";
  if (method === "OPTIONS") {
    return { statusCode: 204, headers: CORS, body: "" };
  }
  try {
    if (method === "POST") {
      let body = null;
      try { body = JSON.parse(event.body || "{}"); } catch (e) { /* invalide */ }
      const sug = sanitizeSuggestion(body && body.suggestion);
      if (!sug) return resp(400, { error: "suggestion invalide" });
      const store = openStore(event);
      await store.setJSON("sug:" + sug.id, sug);
      return resp(201, { ok: true, id: sug.id });
    }

    const headers = event.headers || {};
    const adminTok = headers["x-admin-token"] || headers["X-Admin-Token"];
    const playerTok = headers["x-player-token"] || headers["X-Player-Token"];
    const isAdmin = !!process.env.ADMIN_TOKEN && adminTok === process.env.ADMIN_TOKEN;

    if (method === "GET") {
      let sess = null;
      if (!isAdmin) {
        sess = await sessionPlayer(event);
        if (!sess) return resp(401, { error: "unauthorized" });
      }
      const store = openStore(event);
      const { blobs } = await store.list({ prefix: "sug:" });
      const out = [];
      for (const b of blobs || []) {
        const s = await store.get(b.key, { type: "json" });
        if (s) out.push(s);
      }
      out.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
      if (isAdmin) return resp(200, { suggestions: out });
      const filtered = [];
      for (const s of out) {
        if (await playerCanSuggestion(event, s, sess)) filtered.push(s);
      }
      return resp(200, { suggestions: filtered });
    }

    if (method === "PATCH") {
      const q = event.queryStringParameters || {};
      const fallbackId = decodeURIComponent(String(event.path || "").split("/").pop() || "");
      const id = q.id || fallbackId;
      let body = null;
      try { body = JSON.parse(event.body || "{}"); } catch (e) { /* invalide */ }
      const status = body && body.status;
      if (!id || !["en_attente", "acceptee", "refusee"].includes(status)) {
        return resp(400, { error: "paramètres invalides" });
      }
      if (!isAdmin && !playerTok) return resp(401, { error: "unauthorized" });
      const store = openStore(event);
      const sug = await store.get("sug:" + id, { type: "json" });
      if (!sug) return resp(404, { error: "introuvable" });
      if (!isAdmin) {
        const sess = await sessionPlayer(event);
        if (!sess || !(await playerCanSuggestion(event, sug, sess))) {
          return resp(401, { error: "unauthorized" });
        }
      }
      sug.status = status;
      await store.setJSON("sug:" + id, sug);
      return resp(200, { ok: true, id, status });
    }

    return resp(405, { error: "method not allowed" });
    return resp(404, { error: "not found" });
  } catch (e) {
    return resp(500, { error: "server error" });
  }
}
