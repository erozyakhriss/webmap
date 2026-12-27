// Flashback FA — Backend suggestions de la webmap, hébergé PAR le site (Netlify)
// ---------------------------------------------------------------------------
// Netlify Function + Netlify Blobs (plan gratuit, sans carte). Aucun service tiers :
// les suggestions sont stockées par le site et gérées dans le mode admin de la webmap.
//
// Endpoints (appelés par la page via SUGGESTIONS_API = "/.netlify/functions") :
//   POST  /.netlify/functions/suggestions          -> crée une suggestion (public, validée)
//   GET   /.netlify/functions/suggestions          -> liste (header x-admin-token requis)
//   PATCH /.netlify/functions/suggestions?id=…     -> statut (header x-admin-token requis)
//
// Configuration Netlify : variable d'environnement ADMIN_TOKEN (secrète).
// ---------------------------------------------------------------------------
import { getStore, connectLambda } from "@netlify/blobs";

// Ouverture du store Blobs, initialisée à la demande.
// Sur l'environnement Netlify actuel (mode compatibilité Lambda), le contexte
// Blobs n'est PAS injecté automatiquement : getStore() lève alors
// MissingBlobsEnvironmentError (d'où des 500 sur toutes les requêtes).
// connectLambda(event) décode le contexte fourni dans event.blobs quand il est présent.
function openStore(event) {
  try {
    if (event && typeof event.blobs === "string" && event.blobs) connectLambda(event);
  } catch (e) { /* contexte déjà présent ou runtime classique : on continue */ }
  return getStore("fbfa-suggestions");
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-admin-token"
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
    const token = headers["x-admin-token"] || headers["X-Admin-Token"];
    if (!process.env.ADMIN_TOKEN || token !== process.env.ADMIN_TOKEN) {
      return resp(401, { error: "unauthorized" });
    }

    if (method === "GET") {
      const store = openStore(event);
      const { blobs } = await store.list({ prefix: "sug:" });
      const out = [];
      for (const b of blobs || []) {
        const s = await store.get(b.key, { type: "json" });
        if (s) out.push(s);
      }
      out.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
      return resp(200, { suggestions: out });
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
      const store = openStore(event);
      const sug = await store.get("sug:" + id, { type: "json" });
      if (!sug) return resp(404, { error: "introuvable" });
      sug.status = status;
      await store.setJSON("sug:" + id, sug);
      return resp(200, { ok: true, id, status });
    }

    if (method === "GET" || method === "POST" || method === "PATCH") {
      return resp(405, { error: "method not allowed" });
    }
    return resp(404, { error: "not found" });
  } catch (e) {
    return resp(500, { error: "server error" });
  }
}
