import { getStore } from "@netlify/blobs";
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";

// Réglages (Netlify > Project configuration > Environment variables)
const ADMIN_KEY = process.env.ADMIN_KEY || "";
const SECRET = process.env.QR_SECRET || ADMIN_KEY;
const DOMAINS = (process.env.ALLOWED_DOMAINS || "um6p.ma").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
const CAMPUS_LAT = Number(process.env.CAMPUS_LAT || 32.2185);
const CAMPUS_LNG = Number(process.env.CAMPUS_LNG || -7.9370);
const RADIUS_M = Number(process.env.CAMPUS_RADIUS_M || 1500);
const SLOT_MS = 10_000; // le QR change toutes les 10 secondes
const SLOTS_OK = 3; // un QR reste valable 30 secondes au plus
const PASS_MS = 4 * 60_000; // après le scan, 4 minutes pour remplir le formulaire

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const fail = (message, status = 400) => json({ ok: false, error: message }, status);
const store = () => getStore({ name: "pointage", consistency: "strong" });

function sameText(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
const isAdmin = (key) => ADMIN_KEY.length >= 6 && sameText(key || "", ADMIN_KEY);
const passFor = (id, device, ts) => createHmac("sha256", SECRET).update(`pass:${id}:${device}:${ts}`).digest("base64url").slice(0, 22);
const tokenFor = (id, slot) => createHmac("sha256", SECRET).update(`${id}:${slot}`).digest("base64url").slice(0, 16);
const clean = (s, n = 120) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const slug = (s) => clean(s, 80).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
const isTime = (t) => /^\d{2}:\d{2}$/.test(t || "");
const COURSE_ID = /^(\d{4}-\d{2}-\d{2})\.([A-Za-z0-9_-]{6,16})$/;

function mondayOf(date) {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
function distanceM(lat1, lng1, lat2, lng2) {
  const R = 6371000, r = (d) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
async function listJSON(prefix) {
  const s = store();
  const { blobs } = await s.list({ prefix });
  const out = await Promise.all(blobs.map((b) => s.get(b.key, { type: "json" })));
  return out.filter(Boolean);
}

// ---------- Séances : événements (sessions/) et cours du planning (weeks/) ----------
async function getWeek(monday) {
  return (await store().get(`weeks/${monday}`, { type: "json" })) || { monday, courses: [] };
}
async function getSession(id) {
  id = clean(id, 40);
  const m = id.match(COURSE_ID);
  if (!m) return await store().get(`sessions/${id}`, { type: "json" });
  const wk = await getWeek(m[1]);
  const c = wk.courses.find((x) => x.id === id);
  if (!c) return null;
  return { ...c, name: c.cours, type: "Cours", open: c.open !== false, course: true };
}
const toMin = (t) => { const [a, b] = String(t).split(":").map(Number); return a * 60 + (b || 0); };
const norm = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
// Conflits : même salle, même enseignant ou même promotion sur un créneau qui se chevauche
function conflicts(courses, c) {
  const w = [], s0 = toMin(c.debut), e0 = toMin(c.fin);
  for (const o of courses) {
    if (o.id === c.id || o.date !== c.date || o.cancelled) continue;
    if (!(toMin(o.debut) < e0 && s0 < toMin(o.fin))) continue;
    if (c.mode !== "distance" && o.mode !== "distance" && c.salle && o.salle && norm(o.salle) === norm(c.salle)) w.push(`Salle ${c.salle} déjà occupée par ${o.promotion} (${o.cours}, ${o.debut}–${o.fin}).`);
    if (c.enseignant && o.enseignant && norm(o.enseignant) === norm(c.enseignant)) w.push(`${c.enseignant} a déjà cours avec ${o.promotion} (${o.debut}–${o.fin}).`);
    if (o.promotion === c.promotion && (!o.groupe || !c.groupe || o.groupe === c.groupe)) w.push(`${c.promotion} a déjà un cours sur ce créneau : ${o.cours} (${o.debut}–${o.fin}).`);
  }
  return w;
}
const newId = (date) => `${mondayOf(date)}.${randomBytes(6).toString("base64url").slice(0, 8)}`;
const FIELDS = ["cours", "groupe", "date", "debut", "fin", "salle", "enseignant", "emailEns", "mode"];
// Comptes : l'ADMIN_KEY est l'administrateur principal ; les autres comptes ont un code personnel (seule son empreinte est stockée)
const codeHash = (code) => createHash("sha256").update(`${SECRET}:code:${code}`).digest("hex");
// Filières et promotions
const FILIERES = {
  "Médecine": [1, 2, 3, 4, 5].map((i) => "Médecine " + i),
  "Pharmacie": [1, 2, 3, 4, 5].map((i) => "Pharmacie " + i),
  "Soins infirmiers": [1, 2, 3].map((i) => "Soins infirmiers " + i),
  "Kinésithérapie": ["Kinésithérapie 1"],
};
const ROLES = ["admin", "scolarite", "responsable", "doyen"];
// Salles proposées tant que la liste n'a pas été enregistrée (reprises des plannings)
const DEFAULT_ROOMS = ["Amphi T3-1-02", "Amphi T3-1-03", "Amphi T3-1-05", "Amphi T3-1-06", "T3-1-03", "T3-1-05", "T3-1-06", "Amphi TC-1-03", "TC-F-02", "TC-F-03", "TC-F-16", "TC-H-13", "Amphi ASNI", "Salle ASNI", "Amphi A EMINES", "Modulaire Salle B01", "Modulaire Salle B02", "Modulaire Salle C14", "Test Room 1 LC", "Test Room 2 LC", "Language lab", "Lab work", "Salle de simulation", "Salle de 60 places"];
// Liens personnels (étudiant, enseignant) : jeton signé, impossible à deviner
const linkToken = (kind, email) => createHmac("sha256", SECRET).update(`link:${kind}:${String(email).toLowerCase()}`).digest("base64url").slice(0, 24);
const TITLES = /^(pr|prof|professeur|professor|dr|docteur|mr|mme|mlle|m)$/;
const nameTokens = (n) => norm(n).replace(/[.,]/g, " ").split(/[\s-]+/).filter((w) => w && !TITLES.test(w));
// Un nom du planning (« Pr MASKOUF », « Dr El Bairi ») désigne-t-il cet enseignant ?
function nameMatches(planName, teacher, all) {
  for (const n of String(planName || "").split(/\s*(?:\/|;|&|\bet\b)\s*/i).filter(Boolean)) {
    if (norm(n) === norm(teacher.nom)) return true;
    const tk = nameTokens(n);
    if (!tk.length) continue;
    const fits = (t) => { const tt = nameTokens(t.nom); return tk.every((w) => tt.includes(w)) || tt.join("").includes(tk.join("")); };
    const hits = all.filter(fits);
    if (hits.length === 1 && hits[0].email === teacher.email) return true;
    if (!hits.length && fits(teacher)) return true;
  }
  return false;
}
const yearStart = () => { const d = new Date(); const y = d.getUTCMonth() >= 8 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; return `${y}-09-01`; };
const startedAt = (c) => new Date(`${c.date}T${c.debut}:00${process.env.TZ_OFFSET || "+00:00"}`).getTime();
const EXT_RE = /externship|internship|stage/i;
async function* weeksBetween(from, to) {
  for (let m = mondayOf(from), n = 0; m <= to && n < 53; n++) {
    yield await getWeek(m);
    const d = new Date(m + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + 7); m = d.toISOString().slice(0, 10);
  }
}
// Code de présence à 4 chiffres : change chaque minute, valable de 10 min avant le début à 15 min après
const CODE_BEFORE_MS = 10 * 60000, CODE_AFTER_MS = Number(process.env.CODE_AFTER_MIN || 15) * 60000;
const codeFor = (id, slot) => String(parseInt(createHmac("sha256", SECRET).update(`code:${id}:${slot}`).digest("hex").slice(0, 8), 16) % 10000).padStart(4, "0");
const projKey = (promo) => linkToken("proj", promo);
const codeWindow = (c) => { const st = startedAt(c); return [st - CODE_BEFORE_MS, st + CODE_AFTER_MS]; };
const isoDay = (ms) => new Date(ms + (Number(String(process.env.TZ_OFFSET || "+00:00").replace(/:.*/, "")) * 3600000)).toISOString().slice(0, 10);
const LATE_MS = Number(process.env.LATE_MIN || 5) * 60000;
// Cours à distance : un code au début et un code à la fin ; la présence n'est validée qu'avec les deux
const isDist = (c) => c.mode === "distance";
const endAt = (c) => new Date(`${c.date}T${c.fin}:00${process.env.TZ_OFFSET || "+00:00"}`).getTime();
const endWindow = (c) => [endAt(c) - 10 * 60000, endAt(c) + 10 * 60000];
const codeKey = (c, phase) => (phase === "fin" ? `${c.id}:fin` : c.id);
function phasesOf(courses) { const out = []; for (const c of courses) { out.push([c, "debut", codeWindow(c)]); if (isDist(c)) out.push([c, "fin", endWindow(c)]); } return out; }
// marqueurs légers (lus par simple liste) : retard étudiant et démarrage de séance
async function listSet(prefix) { const { blobs } = await store().list({ prefix }); return blobs.map((b) => b.key.slice(prefix.length)); }
async function openedMap() { const m = {}; for (const k of await listSet("opened/")) { const [id, d] = k.split("/"); if (!(id in m)) m[id] = Number(d); } return m; }
async function promoCoursesOn(promo, day) {
  return (await getWeek(mondayOf(day))).courses.filter((c) => c.promotion === promo && c.date === day && c.status !== "draft" && !c.cancelled && !EXT_RE.test(c.cours));
}
async function getUsers() { return ((await store().get("settings/users", { type: "json" })) || {}).users || []; }
async function whoAmI(key) {
  if (isAdmin(key)) return { id: "main", name: "Administrateur principal", role: "super", all: true, promos: [] };
  if (!key || key.length < 8) return null;
  const h = codeHash(key);
  const u = (await getUsers()).find((x) => !x.disabled && x.codeHash && sameText(x.codeHash, h));
  if (!u) return null;
  const filieres = (u.filieres || []).filter((f) => FILIERES[f]);
  const promos = u.role === "scolarite" ? [...new Set(filieres.flatMap((f) => FILIERES[f]))] : u.promos || [];
  return { id: u.id, name: u.name, role: u.role, all: u.role === "admin" || u.role === "doyen", readonly: u.role === "doyen", promos, filieres };
}
const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email || "", role: u.role, promos: u.promos || [], filieres: u.filieres || [], disabled: !!u.disabled, createdAt: u.createdAt, lastCodeAt: u.lastCodeAt });
const ID_ROUTES = new Set(["admin/open", "admin/delete", "admin/remove-checkin", "admin/token", "admin/mark", "admin/course", "admin/course-delete", "admin/mailmark"]);
const PROMO_ROUTES = new Set(["admin/report", "admin/publish", "admin/publish-mailed", "admin/copy-week", "admin/course-create", "admin/promos"]);
async function rosterMap() {
  const out = {};
  for (const p of await listJSON("promos/")) out[p.name] = new Set(p.students.map((x) => x.email));
  return out;
}
const DEFAULT_SETTINGS = { scolariteEmail: "", doyenEmail: "", signature: "Service de scolarité\nFaculté des Sciences Médicales (FMS) – UM6P", templates: {} };
async function setOpen(id, open) {
  const m = id.match(COURSE_ID);
  if (!m) {
    const ses = await store().get(`sessions/${id}`, { type: "json" });
    if (!ses) return null;
    ses.open = open;
    await store().setJSON(`sessions/${id}`, ses);
    return ses;
  }
  const wk = await getWeek(m[1]);
  const c = wk.courses.find((x) => x.id === id);
  if (!c) return null;
  c.open = open;
  await store().setJSON(`weeks/${m[1]}`, wk);
  return c;
}
function courseId(c) {
  const h = createHash("sha1").update([c.promotion, c.date, c.debut, c.groupe || "", c.cours].join("|")).digest("base64url").slice(0, 8);
  return `${mondayOf(c.date)}.${h}`;
}
function normCourse(x) {
  const c = {
    date: clean(x.date, 10), debut: clean(x.debut, 5), fin: clean(x.fin, 5), promotion: clean(x.promotion, 60),
    cours: clean(x.cours, 200), groupe: clean(x.groupe, 30), salle: clean(x.salle, 60), enseignant: clean(x.enseignant, 120),
    emailEns: clean(x.emailEns, 200).toLowerCase(), mode: x.mode === "distance" ? "distance" : "",
  };
  if (!isDate(c.date) || !isTime(c.debut) || !isTime(c.fin) || !c.promotion || !c.cours) return null;
  return c;
}

// ---------- Enseignant : lien personnel ----------
async function teacherAuth(e, t) {
  const email = clean(e, 200).toLowerCase();
  if (!email || !sameText(t || "", linkToken("ens", email))) return null;
  const refs = (await store().get("settings/refs", { type: "json" })) || {};
  const all = refs.teachers || [];
  const teacher = all.find((x) => x.email === email) || { nom: email.split("@")[0].replace(/[._-]+/g, " "), email };
  const cache = new Map();
  const isMine = (c) => {
    if (c.emailEns && c.emailEns.toLowerCase() === email) return true;
    if (!c.enseignant) return false;
    if (!cache.has(c.enseignant)) cache.set(c.enseignant, nameMatches(c.enseignant, teacher, all));
    return cache.get(c.enseignant);
  };
  return { email, teacher, refs, isMine };
}
async function findStudent(email) {
  for (const p of await listJSON("promos/")) { const st = p.students.find((x) => x.email === email); if (st) return { promo: p.name, ...st }; }
  return null;
}
// ---------- Dossier étudiant : projet MD / PharmD / PhD, stages, documents, formations ----------
const STEPS = {
  MD: ["Sujet choisi et accepté", "Convention d'encadrement signée", "Protocole validé", "Avis du comité d'éthique", "Collecte des données", "Analyse des résultats", "Rédaction du manuscrit", "Dépôt de la thèse", "Soutenance"],
  PharmD: ["Sujet choisi et accepté", "Convention d'encadrement signée", "Protocole validé", "Avis du comité d'éthique", "Collecte des données", "Analyse des résultats", "Rédaction du manuscrit", "Dépôt de la thèse", "Soutenance"],
  PhD: ["Sujet choisi et accepté", "Convention d'encadrement signée", "Inscription en doctorat", "Plan de recherche validé", "Comité de suivi (année 1)", "Comité de suivi (année 2)", "Publication(s)", "Rédaction de la thèse", "Pré-soutenance", "Soutenance"],
};
const ETATS = ["a_faire", "soumis", "valide", "a_revoir"];
const DOC_MAX = 5_600_000; // environ 4 Mo par fichier
const emptyDossier = (email) => ({ email, projet: null, stages: [], docs: [], formations: [] });
async function getDossier(email) { return { ...emptyDossier(email), ...((await store().get(`dossiers/${email}`, { type: "json" })) || {}) }; }
const saveDossier = (d) => store().setJSON(`dossiers/${d.email}`, { ...d, updatedAt: new Date().toISOString() });
const isEmail = (x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x || "");
const shortId = () => randomBytes(6).toString("base64url").slice(0, 8);
function normProjet(b, prev) {
  if (!b || !b.type) return null;
  const type = STEPS[b.type] ? b.type : "MD";
  const old = Object.fromEntries(((prev && prev.etapes) || []).map((x) => [x.nom, x]));
  const names = (Array.isArray(b.etapes) && b.etapes.length ? b.etapes.map((x) => clean(typeof x === "string" ? x : x.nom, 120)) : STEPS[type]).filter(Boolean).slice(0, 30);
  const given = Object.fromEntries((Array.isArray(b.etapes) ? b.etapes : []).filter((x) => x && typeof x === "object").map((x) => [clean(x.nom, 120), x]));
  return {
    ...(prev?.sujetId ? { sujetId: prev.sujetId } : {}), type, sujet: clean(b.sujet, 300), encadrant: clean(b.encadrant, 120), emailEnc: clean(b.emailEnc, 200).toLowerCase(), debut: isDate(b.debut) ? b.debut : (prev?.debut || ""),
    etapes: names.map((n) => { const o = old[n] || { nom: n, etat: "a_faire" }, g = given[n]; return g && ETATS.includes(g.etat) && g.etat !== o.etat ? { ...o, etat: g.etat, commentaire: clean(g.commentaire, 400), date: new Date().toISOString() } : g && "commentaire" in g ? { ...o, commentaire: clean(g.commentaire, 400) } : o; }),
  };
}
const normStage = (x) => {
  const st = { id: clean(x.id, 12) || shortId(), service: clean(x.service, 160), lieu: clean(x.lieu, 160), debut: clean(x.debut, 10), fin: clean(x.fin, 10), hDebut: isTime(x.hDebut) ? x.hDebut : "08:30", hFin: isTime(x.hFin) ? x.hFin : "12:30", encadrant: clean(x.encadrant, 120), emailEnc: clean(x.emailEnc, 200).toLowerCase() };
  return st.service && isDate(st.debut) && isDate(st.fin) && st.debut <= st.fin ? st : null;
};
const normFormation = (x) => { const f = { id: clean(x.id, 12) || shortId(), titre: clean(x.titre, 200), lien: /^https?:\/\//.test(x.lien || "") ? clean(x.lien, 500) : "", echeance: isDate(x.echeance) ? x.echeance : "", done: !!x.done, doneAt: x.done ? (x.doneAt || new Date().toISOString()) : null }; return f.titre ? f : null; };
async function addDoc(d, b, by) {
  const name = clean(b.name, 140), data = String(b.data || "");
  if (!name || !data) throw new Error("Fichier manquant.");
  if (data.length > DOC_MAX) throw new Error("Fichier trop lourd : 4 Mo maximum (compressez le PDF ou réduisez les images).");
  const doc = { id: shortId(), name, type: clean(b.type, 80) || "application/octet-stream", size: Math.round(data.length * 0.75), at: new Date().toISOString(), by, etape: clean(b.etape, 120) };
  await store().setJSON(`docfile/${d.email}/${doc.id}`, { name: doc.name, type: doc.type, data });
  d.docs = [...(d.docs || []), doc].slice(-60);
  await saveDossier(d);
  return doc;
}
const readDoc = async (email, id) => store().get(`docfile/${email}/${clean(id, 12)}`, { type: "json" });
// Rendez-vous individuels (cours one to one, réunions d'encadrement)
// Sujets de recherche proposés par les enseignants, candidatures des étudiants
const TYPES = ["MD", "PharmD", "PhD"];
const allSujets = async () => (await listJSON("sujets/")).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
async function candList(prefix = "cand/") { const { blobs } = await store().list({ prefix }); return (await Promise.all(blobs.map((b) => store().get(b.key, { type: "json" })))).filter(Boolean); }
const acceptedCount = (cands, id) => cands.filter((c) => c.sujetId === id && c.statut === "acceptee").length;
const allRdv = async () => (await listJSON("rdv/")).filter((r) => !r.cancelled);
function weekItems(monday, stages, rdvs, who) {
  const end = new Date(monday + "T12:00:00Z"); end.setUTCDate(end.getUTCDate() + 6); const sunday = end.toISOString().slice(0, 10);
  const out = [];
  for (const st of stages || []) for (let i = 0; i < 6; i++) {
    const d = new Date(monday + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + i); const day = d.toISOString().slice(0, 10);
    if (day >= st.debut && day <= st.fin) out.push({ date: day, debut: st.hDebut || "08:30", fin: st.hFin || "12:30", cours: `Stage – ${st.service}`, salle: st.lieu, enseignant: st.encadrant, kind: "stage" });
  }
  for (const r of rdvs) if (r.date >= monday && r.date <= sunday) out.push({ date: r.date, debut: r.debut, fin: r.fin, cours: `${r.type === "encadrement" ? "Encadrement" : "Séance individuelle"} – ${r.titre}`, salle: r.teams ? "Teams" : r.lieu, enseignant: who === "teacher" ? r.studentName : r.teacherName, promotion: r.studentName, kind: "rdv", id: r.id });
  return out;
}
const dossierSummary = (d) => {
  const E = d.projet?.etapes || [], v = E.filter((x) => x.etat === "valide").length, cur = E.find((x) => x.etat !== "valide");
  const today = new Date().toISOString().slice(0, 10), st = (d.stages || []).find((x) => x.debut <= today && x.fin >= today);
  return { type: d.projet?.type || "", sujet: d.projet?.sujet || "", encadrant: d.projet?.encadrant || "", etapes: E.length, valides: v, enCours: cur?.nom || "", aValider: E.filter((x) => x.etat === "soumis").length, stages: (d.stages || []).length, stageActuel: st ? `${st.service}${st.lieu ? " · " + st.lieu : ""}` : "", docs: (d.docs || []).length, formations: (d.formations || []).length, formationsFaites: (d.formations || []).filter((x) => x.done).length };
};

export default async (req) => {
  if (!ADMIN_KEY) return fail("Configuration manquante : ajoutez la variable ADMIN_KEY dans Netlify.", 500);
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const key = body.key || req.headers.get("x-admin-key") || "";
  const s = store();

  try {
    // ---------- Étudiant ----------
    if (route === "claim" && req.method === "POST") {
      const id = clean(body.id, 40), device = clean(body.device, 64);
      const ses = await getSession(id);
      if (!ses) return fail("Séance introuvable.", 404);
      if (!ses.open) return fail("Le pointage de cette séance est fermé.");
      if (device.length < 10) return fail("Appareil non reconnu. Rechargez la page.");
      const slot = Math.floor(Date.now() / SLOT_MS);
      let fresh = false;
      for (let i = 0; i < SLOTS_OK; i++) if (sameText(body.t || "", tokenFor(id, slot - i))) fresh = true;
      if (!fresh) return fail("Ce QR code a expiré. Scannez le QR code affiché en ce moment dans la salle.", 410);
      const ts = Date.now();
      return json({ ok: true, pass: passFor(id, device, ts), ts, campus: { lat: CAMPUS_LAT, lng: CAMPUS_LNG, radius: RADIUS_M }, session: { name: ses.name, type: ses.type, date: ses.date, promotion: ses.promotion || "", debut: ses.debut || "", fin: ses.fin || "" } });
    }

    if (route === "checkin" && req.method === "POST") {
      const id = clean(body.id, 40);
      const ses = await getSession(id);
      if (!ses) return fail("Séance introuvable.", 404);
      if (!ses.open) return fail("Le pointage de cette séance est fermé.");
      const device = clean(body.device, 64);
      const ts = Number(body.ts);
      if (!Number.isFinite(ts) || Date.now() - ts > PASS_MS || ts > Date.now() + 5000 || !sameText(body.pass || "", passFor(id, device, ts)))
        return fail("Le délai de pointage est dépassé. Scannez à nouveau le QR code affiché dans la salle.", 410);

      const name = clean(body.name, 80);
      const email = clean(body.email, 120).toLowerCase();
      if (name.length < 3) return fail("Indiquez votre nom et prénom.");
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("Adresse email invalide.");
      const domain = email.split("@")[1];
      if (DOMAINS.length && !DOMAINS.includes(domain)) return fail(`Utilisez votre adresse email ${DOMAINS.map((d) => "@" + d).join(" ou ")}.`);

      const lat = Number(body.lat), lng = Number(body.lng), acc = Math.max(0, Number(body.acc) || 0);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return fail("Activez la localisation de votre téléphone pour pointer.");
      const dist = distanceM(lat, lng, CAMPUS_LAT, CAMPUS_LNG);
      if (dist - Math.min(acc, 300) > RADIUS_M) return fail("Vous devez être sur le campus UM6P de Benguerir pour pointer.", 403);

      const record = { session: id, name, email, at: new Date().toISOString(), distance_m: Math.round(dist), device };
      const byEmail = await s.setJSON(`checkins/${id}/${email}`, record, { onlyIfNew: true });
      if (!byEmail.modified) {
        const prev = await s.get(`checkins/${id}/${email}`, { type: "json" });
        return json({ ok: true, already: true, at: prev?.at, name: prev?.name || name, distance_m: prev?.distance_m, onCampus: prev?.distance_m != null, portal: { e: email, t: linkToken("etu", email) } });
      }
      const byDevice = await s.setJSON(`devices/${id}/${device}`, { email }, { onlyIfNew: true });
      if (!byDevice.modified) {
        const owner = await s.get(`devices/${id}/${device}`, { type: "json" });
        if (owner?.email !== email) {
          await s.delete(`checkins/${id}/${email}`);
          return fail("Ce téléphone a déjà servi à pointer une autre personne pour cette séance.", 409);
        }
      }
      if (ses.course && Date.now() > startedAt(ses) + LATE_MS) await s.setJSON(`late/${id}/${email}`, 1);
      return json({ ok: true, at: record.at, name, distance_m: record.distance_m, onCampus: true, portal: { e: email, t: linkToken("etu", email) } });
    }

    // ---------- Projecteur : code et QR de la séance (enseignant ou délégué, avec le lien de la promotion) ----------
    if (route === "public/projector" && req.method === "GET") {
      const promo = clean(url.searchParams.get("promo"), 60);
      if (!promo || !sameText(url.searchParams.get("k") || "", projKey(promo))) return fail("Lien de projection invalide. Demandez le lien de votre promotion à la scolarité.", 401);
      const now = Date.now(), day = isoDay(now);
      const today = (await promoCoursesOn(promo, day)).sort((a, b) => a.debut.localeCompare(b.debut));
      const pub = (c) => { const [o, e] = codeWindow(c); return { id: c.id, cours: c.cours, groupe: c.groupe, salle: c.salle, enseignant: c.enseignant, date: c.date, debut: c.debut, fin: c.fin, opensAt: o, closesAt: e }; };
      const ph = phasesOf(today).map(([c, p, [o, e]]) => ({ ...pub(c), phase: p, key: codeKey(c, p), distance: isDist(c), opensAt: o, closesAt: e })).sort((a, b) => a.opensAt - b.opensAt);
      const open = ph.filter((x) => now >= x.opensAt && now <= x.closesAt);
      // première ouverture de l'écran = démarrage de la séance (sert au suivi de la présence de l'enseignant)
      for (const x of open) if (x.phase === "debut" && !(await listSet(`opened/${x.id}/`)).length) await s.setJSON(`opened/${x.id}/${Math.max(0, Math.round((now - startedAt(x)) / 60000))}`, 1);
      // codes de toute la fenêtre envoyés d'avance : l'écran (ou le téléphone du délégué) continue de tourner sans réseau
      const withCodes = open.map((x) => { const out = []; for (let m = Math.floor(x.opensAt / 60000); m <= Math.floor(x.closesAt / 60000); m++) out.push([m, codeFor(x.key, m)]); return { ...x, codes: out }; });
      const later = ph.filter((x) => x.opensAt > now);
      return json({ ok: true, promo, now, open: withCodes, next: later[0] || null, later: later.slice(1, 4) });
    }
    // ---------- Pointage par code (tapé ou scanné), possible hors connexion puis envoyé plus tard ----------
    if (route === "checkin-code" && req.method === "POST") {
      const name = clean(body.name, 80);
      const email = clean(body.email, 120).toLowerCase();
      const code = clean(body.code, 8).replace(/\D/g, "");
      if (name.length < 3) return fail("Indiquez votre nom et prénom.");
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("Adresse email invalide.");
      const domain = email.split("@")[1];
      if (DOMAINS.length && !DOMAINS.includes(domain)) return fail(`Utilisez votre adresse email ${DOMAINS.map((d) => "@" + d).join(" ou ")}.`);
      if (code.length !== 4) return fail("Le code de présence a 4 chiffres.");
      const now = Date.now();
      // pointage saisi sans réseau : on retient l'heure de saisie sur le téléphone (48 h maximum)
      const offline = !!body.offline;
      let T = now;
      if (offline) { const at = Number(body.at); if (!Number.isFinite(at) || at > now + 120000 || now - at > 48 * 3600000) return fail("Pointage hors connexion trop ancien : il doit être envoyé dans les 48 heures."); T = at; }
      let promo = null;
      for (const p of await listJSON("promos/")) if (p.students.some((x) => x.email === email)) { promo = p.name; break; }
      if (!promo) return fail("Votre email ne figure dans aucune liste de promotion. Vérifiez-le ou contactez la scolarité.", 404);
      const tol = offline ? 3 : 1, slot = Math.floor(T / 60000);
      const cands = phasesOf(await promoCoursesOn(promo, isoDay(T))).filter(([, , [o, e]]) => T >= o - tol * 60000 && T <= e + 60000);
      if (!cands.length) return fail(`Aucun cours de ${promo} n'est ouvert au pointage en ce moment. Le code est accepté de 10 minutes avant le début jusqu'à 15 minutes après.`, 410);
      let hit = null;
      for (const [c, p] of cands) for (let d = -tol; d <= tol && !hit; d++) if (sameText(code, codeFor(codeKey(c, p), slot + d))) hit = [c, p];
      if (!hit) {
        const fk = `codefail/${cands[0][0].id}/${email}`, n = ((await s.get(fk, { type: "json" }))?.n || 0) + 1;
        await s.setJSON(fk, { n });
        if (n > 5) return fail("Trop de codes erronés pour ce cours. Signalez-vous à l'enseignant.", 429);
        return fail("Code incorrect ou expiré. Tapez le code affiché en ce moment.");
      }
      const [course, phase] = hit, remote = isDist(course);
      // sur le campus pour un cours en salle ; aucune localisation demandée pour un cours à distance
      const lat = Number(body.lat), lng = Number(body.lng), acc = Math.max(0, Number(body.acc) || 0);
      const hasPos = Number.isFinite(lat) && Number.isFinite(lng);
      const dist = hasPos ? distanceM(lat, lng, CAMPUS_LAT, CAMPUS_LNG) : null;
      if (!remote) {
        if (!hasPos) return fail("Activez la localisation de votre téléphone pour pointer.");
        if (dist - Math.min(acc, 300) > RADIUS_M) return fail("Vous devez être sur le campus UM6P de Benguerir pour pointer.", 403);
      }
      const id = course.id, device = clean(body.device, 64) || "inconnu";
      const out = { ok: true, name, cours: course.cours, promo, debut: course.debut, fin: course.fin, distance: remote, phase, portal: { e: email, t: linkToken("etu", email) } };
      const record = { session: id, name, email, at: new Date(T).toISOString(), distance_m: dist == null ? null : Math.round(dist), device, method: "code", ...(remote ? { remote: true } : {}), ...(offline ? { offline: true, receivedAt: new Date(now).toISOString() } : {}) };
      if (phase === "fin") {
        const pend = await s.get(`pending/${id}/${email}`, { type: "json" });
        if (!pend) {
          if (await s.get(`checkins/${id}/${email}`, { type: "json" })) return json({ ...out, already: true });
          return fail("Vous n'avez pas tapé le code du début de ce cours : votre présence ne peut pas être validée. Contactez l'enseignant.", 409);
        }
        const byEmail = await s.setJSON(`checkins/${id}/${email}`, { ...pend, endAt: record.at, remote: true }, { onlyIfNew: true });
        return json({ ...out, at: pend.at, already: !byEmail.modified, offline });
      }
      const target = remote ? `pending/${id}/${email}` : `checkins/${id}/${email}`;
      const byEmail = await s.setJSON(target, record, { onlyIfNew: true });
      if (!byEmail.modified) { const prev = await s.get(target, { type: "json" }); return json({ ...out, already: true, at: prev?.at }); }
      const byDevice = await s.setJSON(`devices/${id}/${device}`, { email }, { onlyIfNew: true });
      if (!byDevice.modified && device !== "inconnu") {
        const owner = await s.get(`devices/${id}/${device}`, { type: "json" });
        if (owner?.email !== email) { await s.delete(target); return fail("Ce téléphone a déjà servi à pointer une autre personne pour ce cours.", 409); }
      }
      if (T > startedAt(course) + LATE_MS) await s.setJSON(`late/${id}/${email}`, 1);
      return json({ ...out, at: record.at, offline });
    }

    // ---------- Planning publié (consultation libre, sans données d'étudiants) ----------
    if (route === "public/week" && req.method === "GET") {
      const promo = clean(url.searchParams.get("promo"), 60);
      const monday = mondayOf(clean(url.searchParams.get("monday"), 10) || new Date().toISOString().slice(0, 10));
      const courses = (await getWeek(monday)).courses
        .filter((c) => c.promotion === promo && c.status !== "draft")
        .map((c) => ({ date: c.date, debut: c.debut, fin: c.fin, cours: c.cours, groupe: c.groupe, salle: c.salle, enseignant: c.enseignant, mode: c.mode || "", cancelled: !!c.cancelled }));
      const colors = ((await s.get("settings/refs", { type: "json" })) || {}).colors || {};
      return json({ ok: true, monday, promo, courses, colors, at: new Date().toISOString() });
    }

    // ---------- Espace étudiant (lien personnel) ----------
    if (route === "me/student" && req.method === "GET") {
      const email = clean(url.searchParams.get("e"), 120).toLowerCase();
      if (!email || !sameText(url.searchParams.get("t") || "", linkToken("etu", email))) return fail("Lien personnel invalide. Utilisez le lien reçu après votre dernier pointage.", 401);
      let promo = null, student = null;
      for (const p of await listJSON("promos/")) { const st = p.students.find((x) => x.email === email); if (st) { promo = p.name; student = st; break; } }
      const { blobs } = await s.list({ prefix: "checkins/" });
      const mine = new Set(blobs.filter((b) => b.key.endsWith("/" + email)).map((b) => b.key.split("/")[1]));
      const monday = mondayOf(clean(url.searchParams.get("monday"), 10) || new Date().toISOString().slice(0, 10));
      const pub = (c) => ({ date: c.date, debut: c.debut, fin: c.fin, cours: c.cours, groupe: c.groupe, salle: c.salle, enseignant: c.enseignant, mode: c.mode || "", cancelled: !!c.cancelled });
      const week = promo ? (await getWeek(monday)).courses.filter((c) => c.promotion === promo && c.status !== "draft").map(pub) : [];
      const history = [], now = Date.now(), today = new Date().toISOString().slice(0, 10);
      if (promo) for await (const wk of weeksBetween(yearStart(), today)) for (const c of wk.courses) {
        if (c.promotion !== promo || c.status === "draft" || c.cancelled || EXT_RE.test(c.cours) || startedAt(c) > now) continue;
        history.push({ ...pub(c), id: c.id, present: mine.has(c.id) });
      }
      history.sort((a, b) => (b.date + b.debut).localeCompare(a.date + a.debut));
      const colors = ((await s.get("settings/refs", { type: "json" })) || {}).colors || {};
      const dossier = await getDossier(email), rdvs = (await allRdv()).filter((r) => r.studentEmail === email);
      const extra = weekItems(monday, dossier.stages, rdvs, "student");
      const lates = new Set((await listSet("late/")).filter((k) => k.endsWith("/" + email)).map((k) => k.split("/")[0]));
      return json({ ok: true, email, name: student ? `${student.prenom || ""} ${student.nom || ""}`.trim() : "", promo, monday, week: [...week, ...extra], history, colors, dossier, rdv: rdvs.sort((a, b) => (a.date + a.debut).localeCompare(b.date + b.debut)), lateIds: [...lates] });
    }
    // ---------- Espace enseignant (lien personnel) ----------
    if (route === "me/teacher" && req.method === "GET") {
      const T = await teacherAuth(url.searchParams.get("e"), url.searchParams.get("t"));
      if (!T) return fail("Lien personnel invalide. Demandez votre lien à la scolarité.", 401);
      const { email, teacher, refs, isMine } = T;
      const pub = (c) => ({ date: c.date, debut: c.debut, fin: c.fin, promotion: c.promotion, cours: c.cours, groupe: c.groupe, salle: c.salle, enseignant: c.enseignant, mode: c.mode || "", cancelled: !!c.cancelled });
      const monday = mondayOf(clean(url.searchParams.get("monday"), 10) || new Date().toISOString().slice(0, 10));
      const week = (await getWeek(monday)).courses.filter((c) => c.status !== "draft" && isMine(c)).map(pub);
      const { blobs } = await s.list({ prefix: "checkins/" });
      const count = {};
      for (const b of blobs) { const id = b.key.split("/")[1]; count[id] = (count[id] || 0) + 1; }
      const sessions = [], now = Date.now(), today = new Date().toISOString().slice(0, 10);
      const sizes = Object.fromEntries((await listJSON("promos/")).map((p) => [p.name, p.students.length]));
      const opened = await openedMap();
      for await (const wk of weeksBetween(yearStart(), today)) for (const c of wk.courses) {
        if (c.status === "draft" || c.cancelled || EXT_RE.test(c.cours) || startedAt(c) > now || !isMine(c)) continue;
        sessions.push({ ...pub(c), id: c.id, mode: c.mode || "", minutes: Math.max(0, toMin(c.fin) - toMin(c.debut)), pointages: count[c.id] || 0, expected: sizes[c.promotion] || 0, opened: c.id in opened ? opened[c.id] : null });
      }
      const rdvs = (await allRdv()).filter((r) => r.teacherEmail === email);
      for (const r of rdvs) if (r.date >= yearStart() && new Date(`${r.date}T${r.debut}:00${process.env.TZ_OFFSET || "+00:00"}`).getTime() <= now)
        sessions.push({ date: r.date, debut: r.debut, fin: r.fin, promotion: "Séance individuelle", cours: `${r.titre} (${r.studentName})`, salle: r.teams ? "Teams" : r.lieu, minutes: Math.max(0, toMin(r.fin) - toMin(r.debut)), pointages: 0, expected: 0, opened: null, rdv: true });
      sessions.sort((a, b) => (b.date + b.debut).localeCompare(a.date + a.debut));
      const proj = {};
      for (const c of week) proj[c.promotion] = projKey(c.promotion);
      const enc = [];
      for (const d of await listJSON("dossiers/")) {
        const roles = [];
        if (d.projet?.emailEnc === email) roles.push(`Projet ${d.projet.type}`);
        if ((d.stages || []).some((x) => x.emailEnc === email)) roles.push("Stage");
        if (!roles.length) continue;
        const st = await findStudent(d.email);
        enc.push({ email: d.email, nom: st ? `${st.nom} ${st.prenom}` : d.email, promo: st?.promo || "", roles, ...dossierSummary(d) });
      }
      const wkAll = [...week, ...weekItems(monday, [], rdvs, "teacher")];
      return json({ ok: true, name: teacher.nom, email, monday, week: wkAll, sessions, proj, from: yearStart(), colors: refs.colors || {}, encadres: enc, rdv: rdvs.sort((a, b) => (a.date + a.debut).localeCompare(b.date + b.debut)) });
    }
    // Sujets de recherche : l'enseignant propose, l'étudiant candidate, l'enseignant accepte
    if (route === "me/sujets" || route === "me/sujet" || route === "me/candidature") {
      const T = await teacherAuth(body.e || url.searchParams.get("e"), body.t || url.searchParams.get("t"));
      if (!T) return fail("Lien personnel invalide.", 401);
      if (route === "me/sujet" && req.method === "POST") {
        const prev = body.id ? await s.get(`sujets/${clean(body.id, 12)}`, { type: "json" }) : null;
        if (prev && prev.teacherEmail !== T.email) return fail("Ce sujet n'est pas à vous.", 403);
        const x = { ...(prev || { id: shortId(), teacherEmail: T.email, teacherName: T.teacher.nom, createdAt: new Date().toISOString() }) };
        if (!body.onlyClose) Object.assign(x, { type: TYPES.includes(body.type) ? body.type : "MD", titre: clean(body.titre, 300), description: String(body.description || "").slice(0, 3000), places: Math.max(1, Math.min(10, Number(body.places) || 1)), motsCles: clean(body.motsCles, 200) });
        if ("closed" in body) x.closed = !!body.closed;
        if (!x.titre) return fail("Indiquez le titre du sujet.");
        await s.setJSON(`sujets/${x.id}`, x);
      }
      if (route === "me/candidature" && req.method === "POST") {
        const sj = await s.get(`sujets/${clean(body.sujetId, 12)}`, { type: "json" });
        if (!sj || sj.teacherEmail !== T.email) return fail("Sujet introuvable.", 404);
        const em = clean(body.email, 120).toLowerCase(), ck = `cand/${sj.id}/${em}`, c = await s.get(ck, { type: "json" });
        if (!c) return fail("Candidature introuvable.", 404);
        if (body.decision === "acceptee") {
          if (acceptedCount(await candList(`cand/${sj.id}/`), sj.id) >= sj.places) return fail("Toutes les places de ce sujet sont prises.");
          const d = await getDossier(em);
          if (d.projet && d.projet.sujetId !== sj.id) return fail("Cet étudiant a déjà un projet en cours.");
          d.projet = normProjet({ type: sj.type, sujet: sj.titre, encadrant: T.teacher.nom, emailEnc: T.email, debut: new Date().toISOString().slice(0, 10) }, null);
          d.projet.sujetId = sj.id;
          Object.assign(d.projet.etapes[0], { etat: "valide", date: new Date().toISOString(), par: T.teacher.nom });
          await saveDossier(d);
          // les autres candidatures de l'étudiant sont retirées
          for (const o of await candList()) if (o.email === em && o.sujetId !== sj.id && o.statut === "attente") await s.setJSON(`cand/${o.sujetId}/${em}`, { ...o, statut: "retiree", decidedAt: new Date().toISOString() });
        }
        if (!["acceptee", "refusee"].includes(body.decision)) return fail("Décision invalide.");
        await s.setJSON(ck, { ...c, statut: body.decision, reponse: clean(body.message, 600), decidedAt: new Date().toISOString() });
      }
      const mine = (await allSujets()).filter((x) => x.teacherEmail === T.email), cands = await candList();
      return json({ ok: true, sujets: mine.map((x) => ({ ...x, candidatures: cands.filter((c) => c.sujetId === x.id && c.statut !== "retiree"), pris: acceptedCount(cands, x.id) })) });
    }
    // Agrément / convention d'encadrement à imprimer et signer
    if (route === "public/convention" && req.method === "GET") {
      const kind = url.searchParams.get("kind"), e0 = clean(url.searchParams.get("e"), 200).toLowerCase();
      let em = e0;
      if (kind === "ens") { const T = await teacherAuth(e0, url.searchParams.get("t")); if (!T) return fail("Lien invalide.", 401); em = clean(url.searchParams.get("email"), 120).toLowerCase(); const d = await getDossier(em); if (d.projet?.emailEnc !== T.email) return fail("Vous n'êtes pas l'encadrant de cet étudiant.", 403); }
      else if (!sameText(url.searchParams.get("t") || "", linkToken("etu", em))) return fail("Lien invalide.", 401);
      const d = await getDossier(em), st = await findStudent(em);
      if (!d.projet) return fail("Aucun projet accepté pour cet étudiant.", 404);
      const sj = d.projet.sujetId ? await s.get(`sujets/${d.projet.sujetId}`, { type: "json" }) : null;
      return json({ ok: true, student: { nom: st?.nom || "", prenom: st?.prenom || "", email: em, promo: st?.promo || "" }, projet: d.projet, sujet: sj ? { titre: sj.titre, description: sj.description } : null });
    }
    // Retardataires : l'enseignant ajoute un étudiant arrivé après la fermeture du code (le jour même)
    if (route === "me/late") {
      const T = await teacherAuth(body.e || url.searchParams.get("e"), body.t || url.searchParams.get("t"));
      if (!T) return fail("Lien personnel invalide.", 401);
      const c = await getSession(clean(body.id || url.searchParams.get("id"), 40));
      if (!c || !c.course || !T.isMine(c)) return fail("Ce cours n'est pas à votre nom.", 403);
      const now = Date.now();
      if (now < startedAt(c)) return fail("Le cours n'a pas encore commencé.");
      if (isoDay(now) !== c.date) return fail("Les retardataires s'ajoutent le jour même du cours. Ensuite, voyez avec la scolarité.");
      const roster = (await s.get(`promos/${slug(c.promotion)}`, { type: "json" }))?.students || [];
      if (req.method === "GET") {
        const here = new Set((await listSet(`checkins/${c.id}/`))), pend = new Set(await listSet(`pending/${c.id}/`)), late = new Set(await listSet(`late/${c.id}/`));
        return json({ ok: true, course: { id: c.id, cours: c.cours, promotion: c.promotion, debut: c.debut, fin: c.fin, mode: c.mode || "" }, students: roster.map((x) => ({ nom: x.nom, prenom: x.prenom, email: x.email, present: here.has(x.email), debutSeul: pend.has(x.email) && !here.has(x.email), late: late.has(x.email) })) });
      }
      const emails = (Array.isArray(body.emails) ? body.emails : []).map((x) => clean(x, 120).toLowerCase()).filter((x) => roster.some((r) => r.email === x)).slice(0, 200);
      for (const em of emails) {
        const st = roster.find((r) => r.email === em);
        await s.setJSON(`checkins/${c.id}/${em}`, { session: c.id, name: `${st.prenom || ""} ${st.nom || ""}`.trim(), email: em, at: new Date().toISOString(), manual: true, by: T.teacher.nom, note: "Retardataire ajouté par l'enseignant" }, { onlyIfNew: true });
        await s.setJSON(`late/${c.id}/${em}`, 1);
      }
      return json({ ok: true, added: emails.length });
    }
    // Liste des étudiants (pour programmer une séance individuelle)
    if (route === "me/students" && req.method === "GET") {
      const T = await teacherAuth(url.searchParams.get("e"), url.searchParams.get("t"));
      if (!T) return fail("Lien personnel invalide.", 401);
      const out = [];
      for (const p of await listJSON("promos/")) for (const x of p.students) out.push({ n: `${x.nom} ${x.prenom}`.trim(), e: x.email, p: p.name });
      return json({ ok: true, students: out });
    }
    // Séance individuelle / réunion d'encadrement programmée par l'enseignant
    if (route === "me/rdv" && req.method === "POST") {
      const T = await teacherAuth(body.e, body.t);
      if (!T) return fail("Lien personnel invalide.", 401);
      if (body.report) {
        const r = await s.get(`rdv/${clean(body.report, 12)}`, { type: "json" });
        if (!r || r.teacherEmail !== T.email) return fail("Séance introuvable.", 404);
        Object.assign(r, { compteRendu: String(body.compteRendu || "").slice(0, 3000), prochaines: clean(body.prochaines, 600), tenue: body.tenue !== false, crAt: new Date().toISOString() });
        await s.setJSON(`rdv/${r.id}`, r);
        return json({ ok: true, rdv: r });
      }
      if (body.cancel) {
        const r = await s.get(`rdv/${clean(body.cancel, 12)}`, { type: "json" });
        if (!r || r.teacherEmail !== T.email) return fail("Séance introuvable.", 404);
        r.cancelled = new Date().toISOString(); await s.setJSON(`rdv/${r.id}`, r);
        return json({ ok: true });
      }
      const st = await findStudent(clean(body.studentEmail, 120).toLowerCase());
      if (!st) return fail("Choisissez l'étudiant dans la liste.");
      const r = { id: shortId(), teacherEmail: T.email, teacherName: T.teacher.nom, studentEmail: st.email, studentName: `${st.prenom || ""} ${st.nom || ""}`.trim(), promo: st.promo,
        titre: clean(body.titre, 160), type: body.type === "encadrement" ? "encadrement" : "cours", date: clean(body.date, 10), debut: clean(body.debut, 5), fin: clean(body.fin, 5), lieu: clean(body.lieu, 120), teams: !!body.teams, note: clean(body.note, 600), createdAt: new Date().toISOString() };
      if (!r.titre) return fail("Indiquez l'objet de la séance.");
      if (!isDate(r.date) || !isTime(r.debut) || !isTime(r.fin) || r.debut >= r.fin) return fail("Vérifiez la date et l'horaire.");
      if (!r.teams && !r.lieu) return fail("Indiquez le lieu, ou choisissez Teams.");
      await s.setJSON(`rdv/${r.id}`, r);
      return json({ ok: true, rdv: r });
    }
    // Dossier d'un étudiant encadré (projet ou stage)
    if (route === "me/encadre") {
      const T = await teacherAuth(body.e || url.searchParams.get("e"), body.t || url.searchParams.get("t"));
      if (!T) return fail("Lien personnel invalide.", 401);
      const em = clean(body.email || url.searchParams.get("email"), 120).toLowerCase(), d = await getDossier(em);
      const isEnc = d.projet?.emailEnc === T.email, isStage = (d.stages || []).some((x) => x.emailEnc === T.email);
      if (!isEnc && !isStage) return fail("Vous n'êtes pas l'encadrant de cet étudiant.", 403);
      if (req.method === "GET" && url.searchParams.get("doc")) {
        const f = await readDoc(em, url.searchParams.get("doc"));
        return f ? json({ ok: true, file: f }) : fail("Document introuvable.", 404);
      }
      if (req.method === "POST") {
        if (!isEnc || !d.projet) return fail("Seul l'encadrant du projet valide les étapes.", 403);
        const e0 = d.projet.etapes.find((x) => x.nom === clean(body.etape, 120));
        if (!e0) return fail("Étape introuvable.", 404);
        if (!["valide", "a_revoir", "a_faire"].includes(body.etat)) return fail("État invalide.");
        Object.assign(e0, { etat: body.etat, commentaire: clean(body.commentaire, 400), date: new Date().toISOString(), par: T.teacher.nom });
        await saveDossier(d);
      }
      const st = await findStudent(em);
      return json({ ok: true, student: st ? { nom: st.nom, prenom: st.prenom, email: em, promo: st.promo } : { email: em }, dossier: d, encadrant: isEnc });
    }
    // Espace étudiant : dépôt de document, étape « prête pour validation », formation suivie
    if (route.startsWith("me/dossier")) {
      const em = clean(body.e || url.searchParams.get("e"), 120).toLowerCase();
      if (!em || !sameText(body.t || url.searchParams.get("t") || "", linkToken("etu", em))) return fail("Lien personnel invalide.", 401);
      const d = await getDossier(em);
      if (route === "me/dossier/doc" && req.method === "GET") { const f = await readDoc(em, url.searchParams.get("id")); return f ? json({ ok: true, file: f }) : fail("Document introuvable.", 404); }
      if (route === "me/dossier/upload" && req.method === "POST") { try { const doc = await addDoc(d, body, "étudiant"); return json({ ok: true, doc, dossier: d }); } catch (x) { return fail(x.message); } }
      if (route === "me/dossier/step" && req.method === "POST") {
        const e0 = d.projet?.etapes?.find((x) => x.nom === clean(body.etape, 120));
        if (!e0) return fail("Étape introuvable.", 404);
        if (e0.etat === "valide") return fail("Cette étape est déjà validée.");
        Object.assign(e0, { etat: body.undo ? "a_faire" : "soumis", note: clean(body.note, 400), date: new Date().toISOString(), par: "étudiant" });
        await saveDossier(d); return json({ ok: true, dossier: d });
      }
      if (route === "me/dossier/sujets" && req.method === "GET") {
        const cands = await candList(), mine = cands.filter((c) => c.email === em);
        const list = (await allSujets()).filter((x) => !x.closed || mine.some((c) => c.sujetId === x.id)).map((x) => ({ id: x.id, type: x.type, titre: x.titre, description: x.description, motsCles: x.motsCles || "", teacherName: x.teacherName, places: x.places, pris: acceptedCount(cands, x.id), closed: !!x.closed }));
        return json({ ok: true, sujets: list, candidatures: mine });
      }
      if (route === "me/dossier/candidater" && req.method === "POST") {
        if (d.projet) return fail("Vous avez déjà un projet accepté.");
        if (body.withdraw) { const k = `cand/${clean(body.withdraw, 12)}/${em}`, c = await s.get(k, { type: "json" }); if (c && c.statut === "attente") await s.setJSON(k, { ...c, statut: "retiree", decidedAt: new Date().toISOString() }); return json({ ok: true }); }
        const sj = await s.get(`sujets/${clean(body.sujetId, 12)}`, { type: "json" });
        if (!sj || sj.closed) return fail("Ce sujet n'est plus ouvert.");
        const cands = await candList();
        if (acceptedCount(cands, sj.id) >= sj.places) return fail("Toutes les places de ce sujet sont prises.");
        if (cands.some((c) => c.email === em && c.statut === "attente")) return fail("Vous avez déjà une candidature en attente : retirez-la pour en choisir une autre.");
        const st = await findStudent(em);
        await s.setJSON(`cand/${sj.id}/${em}`, { sujetId: sj.id, email: em, nom: st ? `${st.nom} ${st.prenom}` : em, promo: st?.promo || "", message: clean(body.message, 800), statut: "attente", at: new Date().toISOString() });
        return json({ ok: true });
      }
      if (route === "me/dossier/formation" && req.method === "POST") {
        const f = (d.formations || []).find((x) => x.id === clean(body.id, 12));
        if (!f) return fail("Formation introuvable.", 404);
        f.done = !!body.done; f.doneAt = f.done ? new Date().toISOString() : null;
        await saveDossier(d); return json({ ok: true, dossier: d });
      }
      return fail("Route inconnue.", 404);
    }

    // ---------- Administration ----------
    const me = await whoAmI(key);
    if (!me) return fail("Code d'accès incorrect.", 401);
    const can = (promo) => me.all || me.promos.includes(promo);
    if (route === "admin/check") return json({ ok: true, me: { name: me.name, role: me.role, readonly: !!me.readonly, filieres: me.filieres || [], promos: me.all ? null : me.promos } });
    // Le doyen consulte tout mais ne modifie rien
    if (me.readonly && (req.method === "POST" || ["admin/token", "admin/links"].includes(route) || route.startsWith("admin/users"))) return fail("Votre accès est en lecture seule.", 403);
    // Liens personnels à transmettre (enseignants, étudiants d'une promotion)
    if (route === "admin/links" && req.method === "GET") {
      if (url.searchParams.get("type") === "projector") {
        const promos = (await listJSON("promos/")).map((p) => p.name);
        const all = [...new Set([...Object.values(FILIERES).flat(), ...promos])].filter((p) => can(p));
        return json({ ok: true, links: all.map((p) => ({ promo: p, k: projKey(p) })) });
      }
      if (url.searchParams.get("type") === "student") {
        const promo = clean(url.searchParams.get("promo"), 60);
        if (!can(promo)) return fail(`Vous n'avez pas accès à la promotion ${promo}.`, 403);
        const students = (await s.get(`promos/${slug(promo)}`, { type: "json" }))?.students || [];
        return json({ ok: true, links: students.map((x) => ({ nom: x.nom, prenom: x.prenom, email: x.email, t: linkToken("etu", x.email) })) });
      }
      const teachers = ((await s.get("settings/refs", { type: "json" })) || {}).teachers || [];
      return json({ ok: true, links: teachers.filter((t) => t.email).map((t) => ({ nom: t.nom, email: t.email, t: linkToken("ens", t.email) })) });
    }
    // Chaque compte n'agit que sur les séances et promotions dont il est responsable
    if (ID_ROUTES.has(route) || (route === "admin/attendance" && url.searchParams.get("id"))) {
      const ses = await getSession(clean(body.id || url.searchParams.get("id"), 40));
      if (ses && !(ses.course ? can(ses.promotion) : me.all)) return fail("Vous n'avez pas accès à cette séance.", 403);
    }
    if (PROMO_ROUTES.has(route) && req.method === "POST" || route === "admin/report") {
      const p = clean(body.promotion || body.name || url.searchParams.get("promo"), 60);
      if (p && !can(p)) return fail(`Vous n'avez pas accès à la promotion ${p}.`, 403);
    }
    const ALL_ONLY = ["admin/sessions", "admin/settings"];
    if ((ALL_ONLY.includes(route) && req.method === "POST" && !me.all) || (route === "admin/sessions" && !me.all) || (route === "admin/attendance" && !url.searchParams.get("id") && !me.all))
      return fail("Réservé aux administrateurs.", 403);

    // Gestion des accès (administrateur principal uniquement)
    if (route.startsWith("admin/users")) {
      if (me.role !== "super") return fail("Réservé à l'administrateur principal.", 403);
      const users = await getUsers();
      const save = async (list) => s.setJSON("settings/users", { users: list });
      const normU = (b) => ({ name: clean(b.name, 80), email: clean(b.email, 120).toLowerCase(), role: ROLES.includes(b.role) ? b.role : "responsable",
        promos: b.role === "responsable" ? (Array.isArray(b.promos) ? b.promos : []).map((x) => clean(x, 60)).filter(Boolean) : [],
        filieres: b.role === "scolarite" ? (Array.isArray(b.filieres) ? b.filieres : []).filter((f) => FILIERES[f]) : [] });
      const check = (u) => !u.name ? "Indiquez le nom de la personne." : u.role === "responsable" && !u.promos.length ? "Choisissez au moins une promotion." : u.role === "scolarite" && !u.filieres.length ? "Choisissez au moins une filière." : "";
      if (route === "admin/users" && req.method === "GET") return json({ ok: true, users: users.map(publicUser) });
      if (route === "admin/users" && req.method === "POST") {
        const u = normU(body);
        if (check(u)) return fail(check(u));
        const code = randomBytes(9).toString("base64url");
        const now = new Date().toISOString();
        users.push({ id: randomBytes(6).toString("base64url"), ...u, codeHash: codeHash(code), createdAt: now, lastCodeAt: now });
        await save(users);
        return json({ ok: true, code, users: users.map(publicUser) });
      }
      if (route === "admin/users-update" && req.method === "POST") {
        const u = users.find((x) => x.id === clean(body.id, 20));
        if (!u) return fail("Compte introuvable.", 404);
        let code;
        if (body.resetCode) { code = randomBytes(9).toString("base64url"); u.codeHash = codeHash(code); u.lastCodeAt = new Date().toISOString(); }
        else if ("disabled" in body) u.disabled = !!body.disabled;
        else { const n = normU(body); if (check(n)) return fail(check(n)); Object.assign(u, n); }
        await save(users);
        return json({ ok: true, code, users: users.map(publicUser) });
      }
      if (route === "admin/users-delete" && req.method === "POST") {
        await save(users.filter((x) => x.id !== clean(body.id, 20)));
        return json({ ok: true, users: users.filter((x) => x.id !== clean(body.id, 20)).map(publicUser) });
      }
      return fail("Route inconnue.", 404);
    }

    // Événements ponctuels
    if (route === "admin/sessions" && req.method === "GET") {
      const list = await listJSON("sessions/");
      const counts = await Promise.all(list.map(async (x) => (await s.list({ prefix: `checkins/${x.id}/` })).blobs.length));
      list.forEach((x, i) => (x.count = counts[i]));
      list.sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt));
      return json({ ok: true, sessions: list });
    }
    if (route === "admin/sessions" && req.method === "POST") {
      const name = clean(body.name, 120), type = body.type === "Cours" ? "Cours" : "Événement", date = clean(body.date, 10);
      if (!name) return fail("Donnez un nom à la séance.");
      if (!isDate(date)) return fail("Date invalide.");
      const id = randomBytes(6).toString("base64url");
      const ses = { id, name, type, date, open: true, createdAt: new Date().toISOString() };
      await s.setJSON(`sessions/${id}`, ses);
      return json({ ok: true, session: ses });
    }
    if (route === "admin/open" && req.method === "POST") {
      const r = await setOpen(clean(body.id, 40), !!body.open);
      return r ? json({ ok: true }) : fail("Séance introuvable.", 404);
    }
    if (route === "admin/delete" && req.method === "POST") {
      const id = clean(body.id, 40);
      for (const p of [`checkins/${id}/`, `devices/${id}/`]) {
        const { blobs } = await s.list({ prefix: p });
        await Promise.all(blobs.map((b) => s.delete(b.key)));
      }
      const m = id.match(COURSE_ID);
      if (m) {
        const wk = await getWeek(m[1]);
        wk.courses = wk.courses.filter((x) => x.id !== id);
        await s.setJSON(`weeks/${m[1]}`, wk);
      } else await s.delete(`sessions/${id}`);
      return json({ ok: true });
    }
    if (route === "admin/remove-checkin" && req.method === "POST") {
      await s.delete(`checkins/${clean(body.id, 40)}/${clean(body.email, 120).toLowerCase()}`);
      return json({ ok: true });
    }
    if (route === "admin/token") {
      const id = clean(url.searchParams.get("id"), 40);
      const ses = await getSession(id);
      if (!ses) return fail("Séance introuvable.", 404);
      const now = Date.now(), slot = Math.floor(now / SLOT_MS);
      const count = (await s.list({ prefix: `checkins/${id}/` })).blobs.length;
      const sub = ses.course ? [ses.promotion, ses.groupe, `${ses.debut}–${ses.fin}`, ses.salle].filter(Boolean).join(" · ") : "";
      return json({ ok: true, token: tokenFor(id, slot), msLeft: SLOT_MS - (now % SLOT_MS), open: ses.open, name: ses.name, type: ses.type, date: ses.date, sub, count });
    }

    // Promotions et listes d'étudiants
    if (route === "admin/promos" && req.method === "GET") {
      const list = (await listJSON("promos/")).filter((p) => can(p.name));
      return json({ ok: true, promos: list.map((p) => ({ name: p.name, count: p.students.length, updatedAt: p.updatedAt, students: url.searchParams.get("full") ? p.students : undefined })) });
    }
    if (route === "admin/promos" && req.method === "POST") {
      const name = clean(body.name, 60);
      if (!name) return fail("Choisissez une promotion.");
      const seen = new Set();
      const students = (Array.isArray(body.students) ? body.students : []).map((x) => ({
        nom: clean(x.nom, 80), prenom: clean(x.prenom, 80), email: clean(x.email, 120).toLowerCase(), groupe: clean(x.groupe, 10),
      })).filter((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x.email) && !seen.has(x.email) && seen.add(x.email));
      if (!students.length) return fail("Aucun étudiant valide dans la liste.");
      await s.setJSON(`promos/${slug(name)}`, { name, students, updatedAt: new Date().toISOString() });
      return json({ ok: true, count: students.length });
    }

    // Planning
    if (route === "admin/import" && req.method === "POST") {
      const incoming = (Array.isArray(body.courses) ? body.courses : []).map(normCourse).filter((c) => c && can(c.promotion));
      if (!incoming.length) return fail("Aucun cours valide à importer.");
      const byWeek = new Map();
      const ids0 = new Set();
      for (const c of incoming) {
        c.id = courseId(c);
        if (ids0.has(c.id)) continue;
        ids0.add(c.id);
        const m = mondayOf(c.date);
        if (!byWeek.has(m)) byWeek.set(m, []);
        byWeek.get(m).push(c);
      }
      let created = 0, updated = 0, removed = 0;
      for (const [monday, list] of byWeek) {
        const wk = await getWeek(monday);
        const promos = new Set(list.map((c) => c.promotion));
        const old = new Map(wk.courses.map((c) => [c.id, c]));
        const keep = wk.courses.filter((c) => !promos.has(c.promotion) || c.manual);
        for (const c of list) {
          const prev = old.get(c.id);
          if (prev) {
            updated++;
            // les modifications faites à la main dans l'outil sont prioritaires sur le fichier
            const edited = new Set((prev.history || []).flatMap((h) => h.changes.map((x) => x.field)));
            const merged = { ...c, open: prev.open, history: prev.history, mails: prev.mails, status: prev.status, cancelled: prev.cancelled };
            for (const f of ["salle", "enseignant", "emailEns", "debut", "fin"]) if (edited.has(f) || !c[f]) merged[f] = prev[f] || c[f];
            keep.push(merged);
          } else { created++; keep.push({ ...c, open: true }); }
        }
        const ids = new Set(list.map((c) => c.id));
        removed += wk.courses.filter((c) => promos.has(c.promotion) && !c.manual && !ids.has(c.id)).length;
        keep.sort((a, b) => (a.date + a.debut + a.promotion).localeCompare(b.date + b.debut + b.promotion));
        await s.setJSON(`weeks/${monday}`, { monday, courses: keep, updatedAt: new Date().toISOString() });
      }
      return json({ ok: true, created, updated, removed, weeks: byWeek.size });
    }
    if (route === "admin/week" && req.method === "GET") {
      const monday = mondayOf(clean(url.searchParams.get("monday"), 10) || new Date().toISOString().slice(0, 10));
      const wk = await getWeek(monday);
      const { blobs } = await s.list({ prefix: `checkins/${monday}.` });
      const rosters = await rosterMap();
      const counts = {}, inList = {};
      for (const b of blobs) {
        const [, id, email] = b.key.split("/");
        counts[id] = (counts[id] || 0) + 1;
        inList[id] = inList[id] || [];
        inList[id].push(email);
      }
      wk.courses = wk.courses.filter((c) => can(c.promotion));
      wk.published = Object.fromEntries(Object.entries(wk.published || {}).filter(([p]) => can(p)));
      wk.courses.forEach((c) => {
        const r = rosters[c.promotion];
        c.count = counts[c.id] || 0;
        c.expected = r ? r.size : 0;
        c.present = r ? (inList[c.id] || []).filter((e) => r.has(e)).length : c.count;
      });
      return json({ ok: true, monday, courses: wk.courses, published: wk.published || {} });
    }
    if (route === "admin/course" && req.method === "POST") {
      const id = clean(body.id, 40), m = id.match(COURSE_ID);
      if (!m) return fail("Cours introuvable.", 404);
      const wk = await getWeek(m[1]);
      const c = wk.courses.find((x) => x.id === id);
      if (!c) return fail("Cours introuvable.", 404);
      const before = Object.fromEntries(FIELDS.map((f) => [f, c[f] || ""]));
      const next = { ...c };
      for (const f of FIELDS) if (f in body) next[f] = f === "mode" ? (body.mode === "distance" ? "distance" : "") : f === "emailEns" ? clean(body[f], 200).toLowerCase() : clean(body[f], f === "cours" ? 200 : 120);
      if (!isDate(next.date) || !isTime(next.debut) || !isTime(next.fin) || next.debut >= next.fin) return fail("Date ou horaire invalide (l'heure de fin doit suivre l'heure de début).");
      if (!next.cours) return fail("Indiquez le nom du cours.");
      const changes = FIELDS.filter((k) => before[k] !== (next[k] || "")).map((k) => ({ field: k, from: before[k], to: next[k] || "" }));
      if (!changes.length) return json({ ok: true, course: c, changes, warnings: [] });
      // l'historique (et donc l'email de changement) ne concerne que les séances déjà publiées
      if (c.status !== "draft") next.history = [...(c.history || []), { at: new Date().toISOString(), by: me.name, changes }].slice(-20);
      const newMonday = mondayOf(next.date);
      let target = wk;
      if (newMonday !== m[1]) {
        if ((await s.list({ prefix: `checkins/${id}/` })).blobs.length) return fail("Des étudiants ont déjà pointé à cette séance : elle ne peut plus changer de semaine.");
        next.id = newId(next.date);
        wk.courses = wk.courses.filter((x) => x.id !== id);
        await s.setJSON(`weeks/${m[1]}`, wk);
        target = await getWeek(newMonday);
        target.courses.push(next);
      } else wk.courses[wk.courses.indexOf(c)] = next;
      target.courses.sort((a, b) => (a.date + a.debut + a.promotion).localeCompare(b.date + b.debut + b.promotion));
      await s.setJSON(`weeks/${newMonday}`, target);
      return json({ ok: true, course: next, changes, warnings: conflicts(target.courses, next) });
    }
    // Saisie directe d'un cours sur la plateforme (brouillon jusqu'à la publication)
    if (route === "admin/course-create" && req.method === "POST") {
      const c = normCourse(body);
      if (!c) return fail("Renseignez au moins la promotion, le cours, la date et l'horaire.");
      if (c.debut >= c.fin) return fail("L'heure de fin doit suivre l'heure de début.");
      Object.assign(c, { id: newId(c.date), open: true, status: "draft", manual: true, createdAt: new Date().toISOString(), createdBy: me.name });
      const monday = mondayOf(c.date), wk = await getWeek(monday);
      wk.courses.push(c);
      wk.courses.sort((a, b) => (a.date + a.debut + a.promotion).localeCompare(b.date + b.debut + b.promotion));
      await s.setJSON(`weeks/${monday}`, wk);
      return json({ ok: true, course: c, warnings: conflicts(wk.courses, c) });
    }
    // Suppression : un brouillon disparaît, une séance publiée est marquée annulée (pour prévenir les étudiants)
    if (route === "admin/course-delete" && req.method === "POST") {
      const id = clean(body.id, 40), m = id.match(COURSE_ID);
      if (!m) return fail("Cours introuvable.", 404);
      const wk = await getWeek(m[1]);
      const c = wk.courses.find((x) => x.id === id);
      if (!c) return fail("Cours introuvable.", 404);
      if (c.status === "draft") wk.courses = wk.courses.filter((x) => x.id !== id);
      else if (body.restore) { c.cancelled = false; c.history = [...(c.history || []), { at: new Date().toISOString(), by: me.name, changes: [{ field: "statut", from: "annulée", to: "rétablie" }] }].slice(-20); }
      else { c.cancelled = true; c.open = false; c.history = [...(c.history || []), { at: new Date().toISOString(), by: me.name, changes: [{ field: "statut", from: "prévue", to: "annulée" }] }].slice(-20); }
      await s.setJSON(`weeks/${m[1]}`, wk);
      return json({ ok: true, removed: c.status === "draft" });
    }
    // Publication de la semaine d'une promotion
    if (route === "admin/publish" && req.method === "POST") {
      const promo = clean(body.promotion, 60), monday = mondayOf(clean(body.monday, 10));
      const wk = await getWeek(monday);
      const at = new Date().toISOString();
      let n = 0;
      for (const c of wk.courses) if (c.promotion === promo && c.status === "draft") { c.status = "published"; c.publishedAt = at; n++; }
      wk.published = { ...(wk.published || {}), [promo]: { at, by: me.name, mailed: null } };
      await s.setJSON(`weeks/${monday}`, wk);
      return json({ ok: true, published: n, at });
    }
    if (route === "admin/publish-mailed" && req.method === "POST") {
      const promo = clean(body.promotion, 60), monday = mondayOf(clean(body.monday, 10));
      const wk = await getWeek(monday);
      if (!wk.published?.[promo]) return fail("Ce planning n'a pas encore été publié.");
      wk.published[promo].mailed = body.undo ? null : new Date().toISOString();
      await s.setJSON(`weeks/${monday}`, wk);
      return json({ ok: true, published: wk.published });
    }
    // Copier la semaine précédente d'une promotion (en brouillon)
    if (route === "admin/copy-week" && req.method === "POST") {
      const promo = clean(body.promotion, 60), from = mondayOf(clean(body.from, 10)), to = mondayOf(clean(body.to, 10));
      const src = (await getWeek(from)).courses.filter((c) => c.promotion === promo && !c.cancelled);
      if (!src.length) return fail("Aucun cours à copier dans la semaine choisie.");
      const wk = await getWeek(to);
      const shift = Math.round((new Date(to) - new Date(from)) / 86400000);
      for (const o of src) {
        const d = new Date(o.date + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + shift);
        const c = { date: d.toISOString().slice(0, 10), debut: o.debut, fin: o.fin, promotion: o.promotion, cours: o.cours, groupe: o.groupe || "", salle: o.salle || "", enseignant: o.enseignant || "", emailEns: o.emailEns || "" };
        Object.assign(c, { id: newId(c.date), open: true, status: "draft", manual: true, createdAt: new Date().toISOString() });
        wk.courses.push(c);
      }
      wk.courses.sort((a, b) => (a.date + a.debut + a.promotion).localeCompare(b.date + b.debut + b.promotion));
      await s.setJSON(`weeks/${to}`, wk);
      return json({ ok: true, copied: src.length });
    }
    // Listes de référence : salles et enseignants
    if (route === "admin/refs" && req.method === "GET") {
      const cur = (await s.get("settings/refs", { type: "json" })) || {};
      return json({ ok: true, teachers: [], colors: {}, ...cur, rooms: cur.roomsSaved ? cur.rooms || [] : (cur.rooms && cur.rooms.length ? cur.rooms : DEFAULT_ROOMS), defaultRooms: !cur.roomsSaved });
    }
    if (route === "admin/refs" && req.method === "POST") {
      const cur = (await s.get("settings/refs", { type: "json" })) || { rooms: [], teachers: [] };
      if (Array.isArray(body.rooms)) {
        const seen = new Set();
        cur.rooms = body.rooms.map((r) => clean(r, 60)).filter((r) => r && !seen.has(norm(r)) && seen.add(norm(r)));
        cur.roomsSaved = true;
      }
      if (Array.isArray(body.teachers)) {
        const seen = new Set();
        cur.teachers = body.teachers.map((t) => ({ nom: clean(t.nom, 120), email: clean(t.email, 200).toLowerCase() }))
          .filter((t) => t.nom && !seen.has(norm(t.nom)) && seen.add(norm(t.nom)));
      }
      cur.updatedAt = new Date().toISOString();
      await s.setJSON("settings/refs", cur);
      return json({ ok: true, rooms: cur.rooms, teachers: cur.teachers, colors: cur.colors || {} });
    }
    // Couleur d'une matière sur le planning
    if (route === "admin/color" && req.method === "POST") {
      const key = clean(body.matiere, 120), color = clean(body.color, 7);
      if (!key) return fail("Matière manquante.");
      if (color && !/^#[0-9a-f]{6}$/i.test(color)) return fail("Couleur invalide.");
      const cur = (await s.get("settings/refs", { type: "json" })) || { rooms: [], teachers: [] };
      cur.colors = { ...(cur.colors || {}) };
      if (color) cur.colors[key] = color.toLowerCase(); else delete cur.colors[key];
      await s.setJSON("settings/refs", cur);
      return json({ ok: true, colors: cur.colors });
    }

    // Présences
    if (route === "admin/attendance") {
      const id = url.searchParams.get("id");
      if (id) {
        const rows = await listJSON(`checkins/${clean(id, 40)}/`);
        rows.sort((a, b) => a.at.localeCompare(b.at));
        const ses = await getSession(id);
        let roster = null;
        if (ses?.course) roster = (await s.get(`promos/${slug(ses.promotion)}`, { type: "json" }))?.students || null;
        return json({ ok: true, rows, roster });
      }
      const sessions = await listJSON("sessions/");
      const all = [];
      for (const x of sessions) for (const r of await listJSON(`checkins/${x.id}/`)) all.push({ ...r, sessionName: x.name, type: x.type, date: x.date });
      return json({ ok: true, rows: all, sessions });
    }

    // Pointage manuel par l'administration (étudiant sans téléphone, oubli, justificatif)
    if (route === "admin/mark" && req.method === "POST") {
      const id = clean(body.id, 40), email = clean(body.email, 120).toLowerCase();
      if (!(await getSession(id))) return fail("Séance introuvable.", 404);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("Adresse email invalide.");
      const record = { session: id, name: clean(body.name, 80) || email, email, at: new Date().toISOString(), manual: true, note: clean(body.note, 120) };
      await s.setJSON(`checkins/${id}/${email}`, record, { onlyIfNew: true });
      return json({ ok: true });
    }
    // Rapport de présence d'une promotion sur une semaine
    if (route === "admin/report" && req.method === "GET") {
      const promo = clean(url.searchParams.get("promo"), 60);
      const monday = mondayOf(clean(url.searchParams.get("monday"), 10) || new Date().toISOString().slice(0, 10));
      const courses = (await getWeek(monday)).courses.filter((c) => c.promotion === promo);
      const roster = (await s.get(`promos/${slug(promo)}`, { type: "json" }))?.students || [];
      const att = {};
      await Promise.all(courses.map(async (c) => {
        att[c.id] = (await listJSON(`checkins/${c.id}/`)).map((r) => ({ email: r.email, name: r.name, at: r.at, manual: !!r.manual }));
      }));
      return json({ ok: true, monday, promo, courses, roster, att });
    }

    // Paramètres des emails (adresse de la scolarité, signature, modèles)
    if (route === "admin/settings" && req.method === "GET") {
      return json({ ok: true, settings: { ...DEFAULT_SETTINGS, ...((await s.get("settings/main", { type: "json" })) || {}) } });
    }
    if (route === "admin/settings" && req.method === "POST") {
      const cur = { ...DEFAULT_SETTINGS, ...((await s.get("settings/main", { type: "json" })) || {}) };
      if ("scolariteEmail" in body) cur.scolariteEmail = clean(body.scolariteEmail, 300).toLowerCase();
      if ("doyenEmail" in body) cur.doyenEmail = clean(body.doyenEmail, 300).toLowerCase();
      if ("signature" in body) cur.signature = String(body.signature || "").slice(0, 600);
      if (body.templates && typeof body.templates === "object") {
        for (const k of ["change", "changeDean", "absence", "report", "publish", "teacher", "hours"]) {
          const t = body.templates[k];
          if (t) cur.templates[k] = { subject: String(t.subject || "").slice(0, 300), body: String(t.body || "").slice(0, 6000) };
        }
      }
      await s.setJSON("settings/main", cur);
      return json({ ok: true, settings: cur });
    }
    // Suivi des emails envoyés pour un cours (changement, justificatifs, rapport)
    if (route === "admin/mailmark" && req.method === "POST") {
      const id = clean(body.id, 40), m = id.match(COURSE_ID), type = clean(body.type, 20);
      if (!m || !["change", "absence", "report"].includes(type)) return fail("Requête invalide.");
      const wk = await getWeek(m[1]);
      const c = wk.courses.find((x) => x.id === id);
      if (!c) return fail("Cours introuvable.", 404);
      c.mails = { ...(c.mails || {}), [type]: body.undo ? null : new Date().toISOString() };
      await s.setJSON(`weeks/${m[1]}`, wk);
      return json({ ok: true, mails: c.mails });
    }
    // Indicateurs pour la scolarité, sur une période
    // Détail d'un étudiant : chaque séance de sa promotion, présent ou absent
    if (route === "admin/student" && req.method === "GET") {
      const email = clean(url.searchParams.get("email"), 120).toLowerCase();
      const from = clean(url.searchParams.get("from"), 10), to = clean(url.searchParams.get("to"), 10);
      if (!isDate(from) || !isDate(to) || from > to) return fail("Période invalide.");
      let promo = null, st = null;
      for (const p of await listJSON("promos/")) { const x = p.students.find((y) => y.email === email); if (x) { promo = p.name; st = x; break; } }
      if (!promo) return fail("Étudiant introuvable.", 404);
      if (!can(promo)) return fail(`Vous n'avez pas accès à la promotion ${promo}.`, 403);
      const mine = new Set((await listSet("checkins/")).filter((k) => k.endsWith("/" + email)).map((k) => k.split("/")[0]));
      const lates = new Set((await listSet("late/")).filter((k) => k.endsWith("/" + email)).map((k) => k.split("/")[0]));
      const rows = [], now = Date.now();
      for await (const wk of weeksBetween(from, to)) for (const c of wk.courses) {
        if (c.promotion !== promo || c.date < from || c.date > to || c.status === "draft" || c.cancelled || EXT_RE.test(c.cours) || startedAt(c) > now) continue;
        rows.push({ date: c.date, debut: c.debut, fin: c.fin, cours: c.cours, groupe: c.groupe, salle: c.salle, enseignant: c.enseignant, present: mine.has(c.id), late: lates.has(c.id) });
      }
      rows.sort((a, b) => (b.date + b.debut).localeCompare(a.date + a.debut));
      return json({ ok: true, student: { nom: st.nom, prenom: st.prenom, email, promotion: promo }, rows });
    }
    // Fiche étudiant : projet, stages, documents, formations, séances individuelles
    if (route === "admin/dossier" || route === "admin/doc" || route === "admin/doc-upload") {
      const em = clean(body.email || url.searchParams.get("email"), 120).toLowerCase(), st = await findStudent(em);
      if (!st) return fail("Étudiant introuvable dans les listes de promotion.", 404);
      if (!can(st.promo)) return fail(`Vous n'avez pas accès à la promotion ${st.promo}.`, 403);
      const d = await getDossier(em);
      if (route === "admin/doc") { const f = await readDoc(em, url.searchParams.get("id")); return f ? json({ ok: true, file: f }) : fail("Document introuvable.", 404); }
      if (route === "admin/doc-upload" && req.method === "POST") { try { const doc = await addDoc(d, body, me.name); return json({ ok: true, doc, dossier: d }); } catch (x) { return fail(x.message); } }
      if (req.method === "POST") {
        if ("projet" in body) d.projet = normProjet(body.projet, d.projet);
        if (Array.isArray(body.stages)) d.stages = body.stages.map(normStage).filter(Boolean).slice(0, 40);
        if (Array.isArray(body.formations)) d.formations = body.formations.map(normFormation).filter(Boolean).slice(0, 40);
        if (body.removeDoc) { d.docs = (d.docs || []).filter((x) => x.id !== body.removeDoc); await s.delete(`docfile/${em}/${clean(body.removeDoc, 12)}`); }
        await saveDossier(d);
      }
      const rdvs = (await allRdv()).filter((r) => r.studentEmail === em);
      return json({ ok: true, student: { nom: st.nom, prenom: st.prenom, email: em, promotion: st.promo }, dossier: d, rdv: rdvs, steps: STEPS });
    }
    if (route === "admin/sujets" && req.method === "GET") {
      const cands = await candList();
      return json({ ok: true, sujets: (await allSujets()).map((x) => ({ ...x, candidatures: cands.filter((c) => c.sujetId === x.id && c.statut !== "retiree" && (me.all || can(c.promo))).map((c) => ({ nom: c.nom, promo: c.promo, email: c.email, statut: c.statut, at: c.at })), pris: acceptedCount(cands, x.id) })) });
    }
    if (route === "admin/dossiers" && req.method === "GET") {
      const promo = clean(url.searchParams.get("promo"), 60);
      if (!can(promo)) return fail(`Vous n'avez pas accès à la promotion ${promo}.`, 403);
      const roster = (await s.get(`promos/${slug(promo)}`, { type: "json" }))?.students || [];
      const rows = await Promise.all(roster.map(async (x) => ({ nom: x.nom, prenom: x.prenom, email: x.email, ...dossierSummary(await getDossier(x.email)) })));
      return json({ ok: true, promo, rows, steps: STEPS });
    }
    // Import des stages (fichier Excel ou copier-coller)
    if (route === "admin/stages-import" && req.method === "POST") {
      const rows = Array.isArray(body.rows) ? body.rows.slice(0, 2000) : [];
      const roster = {};
      for (const p of await listJSON("promos/")) for (const x of p.students) roster[x.email] = p.name;
      const errors = [], byEmail = new Map();
      rows.forEach((r, i) => {
        const em = clean(r.email, 120).toLowerCase(), st = normStage(r);
        if (!roster[em]) return errors.push(`Ligne ${i + 2} : ${em || "email manquant"} n'est dans aucune liste de promotion.`);
        if (!can(roster[em])) return errors.push(`Ligne ${i + 2} : pas d'accès à ${roster[em]}.`);
        if (!st) return errors.push(`Ligne ${i + 2} : service, date de début et date de fin obligatoires.`);
        byEmail.set(em, [...(byEmail.get(em) || []), st]);
      });
      if (body.dryRun) return json({ ok: true, count: rows.length - errors.length, students: byEmail.size, errors });
      for (const [em, list] of byEmail) {
        const d = await getDossier(em), key = (x) => [x.service, x.debut, x.fin].join("|"), seen = new Set((d.stages || []).map(key));
        d.stages = [...(d.stages || []), ...list.filter((x) => !seen.has(key(x)))].sort((a, b) => a.debut.localeCompare(b.debut)).slice(-40);
        await saveDossier(d);
      }
      return json({ ok: true, count: rows.length - errors.length, students: byEmail.size, errors });
    }
    if (route === "admin/kpis" && req.method === "GET") {
      const from = clean(url.searchParams.get("from"), 10), to = clean(url.searchParams.get("to"), 10);
      if (!isDate(from) || !isDate(to) || from > to) return fail("Période invalide.");
      const now = Date.now();
      const rosters = (await listJSON("promos/")).filter((p) => can(p.name));
      const byPromo = Object.fromEntries(rosters.map((p) => [p.name, p]));
      const { blobs } = await s.list({ prefix: "checkins/" });
      const present = {};
      for (const b of blobs) { const [, id, email] = b.key.split("/"); (present[id] = present[id] || new Set()).add(email); }
      const late = {}, lateSet = new Set();
      for (const k of await listSet("late/")) { const id = k.split("/")[0]; late[id] = (late[id] || 0) + 1; lateSet.add(k); }
      const opened = await openedMap();
      const sessions = [];
      const teaching = [];
      const studentAbs = {};
      const cancelled = [];
      let held = 0;
      for (let m = mondayOf(from), n = 0; m <= to && n < 40; n++) {
        for (const c of (await getWeek(m)).courses) {
          if (can(c.promotion) && c.cancelled && c.status !== "draft" && c.date >= from && c.date <= to) cancelled.push({ date: c.date, promotion: c.promotion, cours: c.cours, enseignant: c.enseignant });
          if (!can(c.promotion) || c.date < from || c.date > to || c.cancelled || c.status === "draft" || /externship|internship|stage/i.test(c.cours)) continue;
          // séance déjà commencée (heure du Maroc)
          if (new Date(`${c.date}T${c.debut}:00${process.env.TZ_OFFSET || "+00:00"}`).getTime() > now) continue;
          held++;
          // heures enseignées : toutes les séances publiées, non annulées, déjà commencées
          if (c.enseignant) teaching.push({ date: c.date, debut: c.debut, fin: c.fin, promotion: c.promotion, groupe: c.groupe, cours: c.cours, salle: c.salle, enseignant: c.enseignant, minutes: Math.max(0, toMin(c.fin) - toMin(c.debut)), pointages: (present[c.id] || new Set()).size, opened: c.id in opened ? opened[c.id] : null });
          const roster = byPromo[c.promotion];
          if (!roster || !roster.students.length) continue;
          const got = present[c.id] || new Set();
          let p = 0;
          for (const st of roster.students) {
            const k = `${c.promotion}|${st.email}`;
            studentAbs[k] = studentAbs[k] || { nom: st.nom, prenom: st.prenom, email: st.email, promotion: c.promotion, seances: 0, absences: 0, retards: 0 };
            studentAbs[k].seances++;
            if (got.has(st.email)) { p++; if (lateSet.has(`${c.id}/${st.email}`)) studentAbs[k].retards++; } else studentAbs[k].absences++;
          }
          sessions.push({ id: c.id, date: c.date, debut: c.debut, fin: c.fin, promotion: c.promotion, groupe: c.groupe, cours: c.cours, salle: c.salle, enseignant: c.enseignant, expected: roster.students.length, present: p, late: late[c.id] || 0, opened: c.id in opened ? opened[c.id] : null });
        }
        const d = new Date(m + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + 7); m = d.toISOString().slice(0, 10);
      }
      for (const r of await allRdv()) if (r.date >= from && r.date <= to && new Date(`${r.date}T${r.debut}:00${process.env.TZ_OFFSET || "+00:00"}`).getTime() <= now && (me.all || can(r.promo)))
        teaching.push({ date: r.date, debut: r.debut, fin: r.fin, promotion: "Séance individuelle", groupe: "", cours: `${r.titre} (${r.studentName})`, salle: r.teams ? "Teams" : r.lieu, enseignant: r.teacherName, minutes: Math.max(0, toMin(r.fin) - toMin(r.debut)), pointages: 0, opened: null, rdv: true });
      const students = Object.values(studentAbs).sort((a, b) => b.absences / b.seances - a.absences / a.seances || b.absences - a.absences);
      return json({ ok: true, from, to, held, sessions, students, teaching, cancelled, promos: rosters.map((p) => ({ name: p.name, count: p.students.length })) });
    }

    return fail("Route inconnue.", 404);
  } catch (e) {
    console.error(e);
    return fail("Erreur serveur. Réessayez dans un instant.", 500);
  }
};

export const config = { path: "/api/*" };
