"use strict";
// L'appli refuse de s'afficher dans le cadre (iframe) d'un autre site.
if (window.top !== window.self) { document.documentElement.innerHTML = ""; throw new Error("Affichage dans un cadre refusé"); }
/* ---------- Données ---------- */
const KEY = "pretsEpargne.v1";
const blank = () => ({ loans: [], projects: [], accounts: [], settings: {
  currency: "EUR", lastBackup: null, pin: null, lockDelay: 60,
  reminders: { enabled: false, daysBefore: 3, hide: false } } });
let db = blank(); // chargé au démarrage, une fois toutes les fonctions définies

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return blank();
    return sanitize(JSON.parse(raw));
  } catch (e) { return blank(); }
}
function save() { localStorage.setItem(KEY, JSON.stringify(db)); syncReminders(); }

// Anciennes versions : enveloppes sans projet -> rangées dans un projet « Mon épargne »
function migrate(d) {
  const orphans = d.accounts.filter(a => !a.projectId || !d.projects.some(p => p.id === a.projectId));
  if (orphans.length) {
    const p = { id: uid(), name: "Mon épargne", emoji: DEFAULT_ICON, notes: "", created: new Date().toISOString() };
    d.projects.push(p); orphans.forEach(a => { a.projectId = p.id; });
  }
  d.accounts.forEach(a => { if (!a.start) a.start = (a.created || new Date().toISOString()).slice(0, 10); });
  [...d.accounts, ...d.projects].forEach(x => { if (!x.emoji || x.emoji === "🐷") x.emoji = DEFAULT_ICON; });
  return d;
}

/* Toute donnée lue (stockage local ou fichier importé) est revérifiée champ par champ :
   un fichier de sauvegarde piégé ne peut pas injecter de code dans la page. */
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/, DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCIES = ["EUR", "CHF", "CAD", "USD", "GBP", "XOF", "XAF", "MAD", "DZD", "TND"];
function sanitize(d) {
  const isObj = v => v && typeof v === "object" && !Array.isArray(v);
  const arr = v => Array.isArray(v) ? v.filter(isObj) : [];
  const str = (v, max) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "").slice(0, max);
  const amount = v => { const x = Number(v); return Number.isFinite(x) && x >= 0 && x < 1e12 ? Math.round(x * 100) / 100 : 0; };
  const date = v => typeof v === "string" && DATE_RE.test(v) && !isNaN(Date.parse(v)) ? v : "";
  const iso = v => typeof v === "string" && v.length <= 40 && !isNaN(Date.parse(v)) ? v : "";
  const seen = new Set();
  const id = v => { let x = typeof v === "string" && ID_RE.test(v) && !seen.has(v) ? v : uid(); seen.add(x); return x; };
  if (!isObj(d)) d = {};
  const out = {
    projects: arr(d.projects).slice(0, 500).map(p => ({ id: id(p.id), name: str(p.name, 120) || "Projet", emoji: str(p.emoji, 16), notes: str(p.notes, 3000), created: iso(p.created) })),
    accounts: arr(d.accounts).slice(0, 2000).map(a => ({
      id: id(a.id), projectId: typeof a.projectId === "string" && ID_RE.test(a.projectId) ? a.projectId : "",
      name: str(a.name, 120) || "Enveloppe", emoji: str(a.emoji, 16), start: date(a.start), goal: amount(a.goal), goalDate: date(a.goalDate),
      notes: str(a.notes, 3000), created: iso(a.created),
      moves: arr(a.moves).slice(0, 20000).map(m => ({ id: id(m.id), type: m.type === "out" ? "out" : "in", amount: amount(m.amount), date: date(m.date) || today(), label: str(m.label, 200) }))
    })),
    loans: arr(d.loans).slice(0, 5000).map(l => ({
      id: id(l.id), dir: l.dir === "in" ? "in" : "out", kind: l.kind === "item" ? "item" : "money",
      person: str(l.person, 120).trim() || "?", item: str(l.item, 200), amount: amount(l.amount), value: amount(l.value),
      date: date(l.date) || today(), due: date(l.due), notes: str(l.notes, 3000), closed: l.closed === true, closedDate: date(l.closedDate),
      created: iso(l.created),
      photos: (Array.isArray(l.photos) ? l.photos : []).filter(x => typeof x === "string" && ID_RE.test(x)).slice(0, MAX_PHOTOS),
      payments: arr(l.payments).slice(0, 5000).map(x => ({ id: id(x.id), amount: amount(x.amount), date: date(x.date) || today() }))
    }))
  };
  const st = isObj(d.settings) ? d.settings : {}, r = isObj(st.reminders) ? st.reminders : {};
  out.settings = {
    currency: CURRENCIES.includes(st.currency) ? st.currency : "EUR",
    lastBackup: iso(st.lastBackup) || null,
    pin: validPin(st.pin),
    lockDelay: [0, 60, 300, 900].includes(st.lockDelay) ? st.lockDelay : 60,
    reminders: { enabled: r.enabled === true, daysBefore: [0, 1, 2, 3, 7].includes(r.daysBefore) ? r.daysBefore : 3, hide: r.hide === true }
  };
  return migrate(out);
}
function validPin(p) {
  if (!p || typeof p !== "object" || typeof p.salt !== "string" || typeof p.hash !== "string") return null;
  if (!ID_RE.test(p.salt) || !/^x?[0-9a-f]{1,128}$/.test(p.hash)) return null;
  return { salt: p.salt, hash: p.hash, algo: p.algo === "pbkdf2" ? "pbkdf2" : "sha256", iter: Math.min(Math.max(Number(p.iter) || PIN_ITER, 10000), 5e6), len: [4, 5, 6].includes(p.len) ? p.len : 4 };
}
const safeFileName = s => String(s).replace(/[^\p{L}\p{N} _-]/gu, "").trim().replace(/\s+/g, "-").slice(0, 40) || "fichier";

/* ---------- IndexedDB : réglages partagés avec le service worker + photos ---------- */
let idbPromise = null;
function idb() {
  if (!idbPromise) idbPromise = new Promise((res, rej) => {
    const r = indexedDB.open("prets-epargne", 2);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains("kv")) r.result.createObjectStore("kv");
      if (!r.result.objectStoreNames.contains("photos")) r.result.createObjectStore("photos");
    };
    r.onsuccess = () => res(r.result); r.onerror = () => { idbPromise = null; rej(r.error); };
  });
  return idbPromise;
}
async function store(name, mode, fn) {
  const d = await idb();
  return new Promise((res, rej) => {
    const t = d.transaction(name, mode); const req = fn(t.objectStore(name));
    t.oncomplete = () => res(req && req.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}
const kvSet = (k, v) => store("kv", "readwrite", s => s.put(v, k));
const photoPut = (id, blob) => store("photos", "readwrite", s => s.put(blob, id));
const photoGet = id => store("photos", "readonly", s => s.get(id));
const photoDel = ids => store("photos", "readwrite", s => { ids.forEach(i => s.delete(i)); });
const photoClear = () => store("photos", "readwrite", s => s.clear());

function reminderText(l) {
  const what = l.kind === "money" ? money(remaining(l)) : l.item;
  return l.dir === "out" ? `${l.person} doit vous rendre ${what}` : `À rendre à ${l.person} : ${what}`;
}
function reminderItems() {
  const items = db.loans.filter(l => !isClosed(l) && l.due).map(l => ({ id: l.id, due: l.due, text: reminderText(l) }));
  db.accounts.filter(a => a.goalDate && a.goal > 0 && balance(a) < a.goal)
    .forEach(a => items.push({ id: a.id, due: a.goalDate, text: `Objectif « ${a.name} » : il manque ${money(a.goal - balance(a))}` }));
  return items;
}
function syncReminders() {
  if (!("indexedDB" in window)) return;
  const r = db.settings.reminders;
  kvSet("reminders", { enabled: r.enabled, daysBefore: r.daysBefore, hide: r.hide, items: reminderItems() }).catch(() => {});
}
const hasSW = () => "serviceWorker" in navigator && location.protocol.startsWith("http");
async function registerPeriodic() {
  try {
    if (!hasSW()) return "unsupported";
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg || !("periodicSync" in reg)) return "unsupported";
    const st = await navigator.permissions.query({ name: "periodic-background-sync" });
    if (st.state !== "granted") return "notinstalled";
    await reg.periodicSync.register("rappels", { minInterval: 12 * 3600e3 });
    return "ok";
  } catch (e) { return "unsupported"; }
}
async function unregisterPeriodic() {
  try { const reg = hasSW() && await navigator.serviceWorker.getRegistration(); if (reg && reg.periodicSync) await reg.periodicSync.unregister("rappels"); } catch (e) {}
}

/* ---------- Agenda (.ics) ---------- */
function icsEsc(s) { return String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n"); }
function icsEvent(id, date, summary, desc) {
  const n = db.settings.reminders.daysBefore;
  const end = new Date(date + "T12:00:00"); end.setDate(end.getDate() + 1);
  const d2 = end.getFullYear() + String(end.getMonth() + 1).padStart(2, "0") + String(end.getDate()).padStart(2, "0");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const alarm = t => ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${icsEsc(summary)}`, `TRIGGER:${t}`, "END:VALARM"];
  return ["BEGIN:VEVENT", `UID:${id}-${date}@prets-epargne`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${date.replace(/-/g, "")}`,
    `DTEND;VALUE=DATE:${d2}`, `SUMMARY:${icsEsc(summary)}`, `DESCRIPTION:${icsEsc(desc)}`,
    ...alarm("PT9H"), ...(n > 0 ? alarm(`-PT${n * 24 - 9}H`) : []), "END:VEVENT"];
}
function downloadIcs(name, events) {
  if (!events.length) return toast("Aucune échéance à ajouter");
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Prets Epargne//FR", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", ...events.flat(), "END:VCALENDAR"].join("\r\n");
  download(name, ics, "text/calendar", true);
}
function loanIcs(l) { return icsEvent(l.id, l.due, reminderText(l), (l.dir === "out" ? "Prêté" : "Emprunté") + " le " + fdate(l.date) + (l.notes ? "\n" + l.notes : "")); }
function accountIcs(a) { const p = db.projects.find(x => x.id === a.projectId); return icsEvent(a.id, a.goalDate, `Épargne : ${a.name}${p ? " (" + p.name + ")" : ""}`, `Objectif ${money(a.goal)}`); }

/* ---------- Code PIN ---------- */
const FAIL_KEY = "pretsEpargne.fail";
const PIN_ITER = 150000;
const hasCrypto = () => !!(window.crypto && crypto.subtle);
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function pinHash(pin, salt, algo = "pbkdf2", iter = PIN_ITER) {
  const enc = new TextEncoder();
  if (algo === "pbkdf2") {
    const key = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveBits"]);
    return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: iter }, key, 256));
  }
  // ancien format (version précédente de l'appli), uniquement pour vérifier puis convertir
  const txt = salt + ":" + pin;
  if (hasCrypto()) return hex(await crypto.subtle.digest("SHA-256", enc.encode(txt)));
  let h = 5381; for (const c of txt) h = (Math.imul(h, 33) ^ c.charCodeAt(0)) >>> 0;
  return "x" + h.toString(16);
}
function sameText(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
async function checkPin(v) {
  let f; try { f = JSON.parse(localStorage.getItem(FAIL_KEY)) || {}; } catch (e) { f = {}; }
  f.n = Number(f.n) || 0; f.until = Number(f.until) || 0;
  if (Date.now() < f.until) return `Trop d'essais. Réessayez dans ${Math.ceil((f.until - Date.now()) / 1000)} s`;
  const p = db.settings.pin;
  if (sameText(await pinHash(v, p.salt, p.algo, p.iter), p.hash)) {
    localStorage.removeItem(FAIL_KEY);
    if (p.algo !== "pbkdf2" && hasCrypto()) { const salt = uid() + uid(); db.settings.pin = { salt, hash: await pinHash(v, salt), algo: "pbkdf2", iter: PIN_ITER, len: v.length }; save(); }
    return true;
  }
  f.n++;
  if (f.n >= 5) f.until = Date.now() + 30000 * Math.pow(2, Math.min(f.n - 5, 6));
  localStorage.setItem(FAIL_KEY, JSON.stringify(f));
  return f.n >= 5 ? `Code incorrect. Appli bloquée ${Math.round((f.until - Date.now()) / 1000)} s` : `Code incorrect (${5 - f.n} essai${5 - f.n > 1 ? "s" : ""} avant blocage)`;
}
function weakPin(v) {
  if (/^(\d)\1+$/.test(v)) return true;                       // 0000, 111111
  const up = "01234567890", down = "09876543210";
  if (up.includes(v) || down.includes(v)) return true;        // 1234, 987654
  if (v.length % 2 === 0 && v.slice(0, v.length / 2).repeat(2) === v) return true; // 1212, 123123
  if (v.length === 6 && /^(\d\d)\1\1$/.test(v)) return true;  // 121212
  return ["2580", "0852", "1004", "2000", "1122", "112233", "696969", "1313"].includes(v);
}
let pinBusy = false;
/* o.len : longueur connue -> validation automatique ; sinon saisie libre de 4 à 6 chiffres + bouton Valider */
function pinPrompt(o) {
  return new Promise(resolve => {
    const L = $("#lock"); let v = "";
    const max = o.len || 6, min = o.len || 4;
    $("#lockTitle").textContent = o.title;
    const msg = (t, err) => { $("#lockMsg").textContent = t || ""; $("#lockMsg").classList.toggle("err", !!err); };
    msg(o.sub);
    $("#dots").innerHTML = "<span></span>".repeat(max);
    const dots = () => {
      document.querySelectorAll("#dots span").forEach((s, i) => s.classList.toggle("f", i < v.length));
      const ok = $("#pinOk"); if (ok) ok.disabled = v.length < min;
    };
    const alt = o.cancel ? "Annuler" : o.onForgot ? "Code oublié" : "";
    $("#pad").innerHTML = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(k => `<button data-k="${k}">${k}</button>`).join("") +
      `<button class="ghost" data-k="alt">${alt}</button><button data-k="0">0</button><button class="ghost" data-k="del" aria-label="Effacer">⌫</button>` +
      (o.len ? "" : `<button class="btn" id="pinOk" data-k="ok" style="grid-column:1/-1;margin-top:4px" disabled>Valider</button>`);
    const finish = r => { L.classList.remove("open"); document.removeEventListener("keydown", kd); resolve(r); };
    const submit = async () => {
      pinBusy = true;
      await new Promise(r => setTimeout(r, 100));
      const ok = await o.check(v);
      pinBusy = false;
      if (ok === true) return finish(v);
      msg(ok, true); v = ""; dots();
      const d = $("#dots"); d.classList.remove("shake"); void d.offsetWidth; d.classList.add("shake");
      if (navigator.vibrate) navigator.vibrate(120);
    };
    const press = k => {
      if (pinBusy) return;
      if (k === "del") { v = v.slice(0, -1); return dots(); }
      if (k === "alt") { if (o.cancel) finish(null); else if (o.onForgot && o.onForgot()) finish(null); return; }
      if (k === "ok") { if (v.length >= min) submit(); return; }
      if (v.length >= max) return;
      v += k; dots();
      if (o.len && v.length === o.len) submit();
    };
    const kd = e => {
      if (/^[0-9]$/.test(e.key)) press(e.key);
      else if (e.key === "Backspace") press("del");
      else if (e.key === "Enter") press("ok");
      else if (e.key === "Escape" && o.cancel) finish(null);
    };
    $("#pad").onclick = e => { const b = e.target.closest("button"); if (b) press(b.dataset.k); };
    document.addEventListener("keydown", kd);
    dots(); L.classList.add("open");
  });
}
let locked = false;
async function lockNow() {
  if (locked || !db.settings.pin) return;
  locked = true;
  $("#view").innerHTML = ""; $("#sheet").innerHTML = ""; closeSheet(); closeViewer();
  await pinPrompt({ title: "Prêts & Épargne", sub: "Entrez votre code", len: db.settings.pin.len, check: checkPin, onForgot: forgotPin });
  locked = false; render();
}
function forgotPin() {
  if (!confirm("Sans le code, la seule solution est d'effacer toutes les données de l'appli. Vous pourrez ensuite restaurer une sauvegarde depuis les Réglages.\n\nTout effacer ?")) return false;
  if (!confirm("Confirmer l'effacement de tous les prêts, de l'épargne et des photos ?")) return false;
  const cur = db.settings.currency; db = blank(); db.settings.currency = cur;
  localStorage.removeItem(FAIL_KEY); save(); photoClear().catch(() => {}); toast("Données effacées, code supprimé");
  return true;
}
async function setPin() {
  if (!hasCrypto()) { alert("Le code PIN demande une connexion sécurisée (adresse en https). Ouvrez l'appli depuis son adresse GitHub Pages."); return false; }
  const first = await pinPrompt({ title: "Nouveau code", sub: "De 4 à 6 chiffres, puis Valider", cancel: true,
    check: v => weakPin(v) ? "Code trop facile à deviner, choisissez-en un autre" : true });
  if (first === null) return false;
  const again = await pinPrompt({ title: "Confirmez le code", sub: "Saisissez-le une deuxième fois", len: first.length, cancel: true, check: v => v === first || "Les deux codes ne correspondent pas" });
  if (again === null) return false;
  const salt = uid() + uid();
  db.settings.pin = { salt, hash: await pinHash(first, salt), algo: "pbkdf2", iter: PIN_ITER, len: first.length };
  save(); return true;
}
const askCurrentPin = () => pinPrompt({ title: "Code actuel", sub: "Pour confirmer, entrez votre code", len: db.settings.pin.len, cancel: true, check: checkPin });

/* ---------- Chiffrement des sauvegardes (AES-256-GCM, clé dérivée du mot de passe) ---------- */
const BK_ITER = 310000;
function toB64(buf) { const b = new Uint8Array(buf); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); }
function fromB64(s) { const bin = atob(s); const b = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i); return b; }
async function pwKey(pw, salt, iter) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, k, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function encryptBackup(obj, pw) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await pwKey(pw, salt, BK_ITER), new TextEncoder().encode(JSON.stringify(obj)));
  return { app: "prets-epargne", version: 2, encrypted: { alg: "AES-256-GCM", kdf: "PBKDF2-SHA256", iter: BK_ITER, salt: toB64(salt), iv: toB64(iv) }, data: toB64(ct) };
}
async function decryptBackup(file, pw) {
  const e = file.encrypted;
  const iter = Math.min(Math.max(Number(e.iter) || 0, 100000), 5e6);
  const key = await pwKey(pw, fromB64(e.salt), iter);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(e.iv) }, key, fromB64(file.data));
  return JSON.parse(new TextDecoder().decode(pt));
}

function uid() { const b = new Uint8Array(8); crypto.getRandomValues(b); return Date.now().toString(36) + hex(b).slice(0, 8); }

/* ---------- Utilitaires ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const money = n => new Intl.NumberFormat("fr-FR", { style: "currency", currency: db.settings.currency }).format(n || 0);
const num = v => { const n = parseFloat(String(v).replace(",", ".").replace(/\s/g, "")); return isNaN(n) ? 0 : Math.round(n * 100) / 100; };
const curSymbol = () => (new Intl.NumberFormat("fr-FR", { style: "currency", currency: db.settings.currency }).formatToParts(0).find(x => x.type === "currency") || {}).value || "¤";
const fdate = s => s ? new Date(s + "T12:00:00").toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" }) : "—";
const daysUntil = s => Math.round((new Date(s + "T12:00:00") - new Date(today() + "T12:00:00")) / 864e5);
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 2200); }

/* ---------- Calculs prêts ---------- */
const paid = l => (l.payments || []).reduce((a, p) => a + p.amount, 0);
const remaining = l => Math.max(0, Math.round((l.amount - paid(l)) * 100) / 100);
const isClosed = l => l.closed || (l.kind === "money" && l.amount > 0 && remaining(l) === 0);
function loanStatus(l) {
  if (isClosed(l)) return { cls: "b-green", txt: l.kind === "money" ? "Remboursé" : "Rendu" };
  if (l.due) {
    const d = daysUntil(l.due);
    if (d < 0) return { cls: "b-red", txt: `En retard de ${-d} j` };
    if (d <= 7) return { cls: "b-amber", txt: d === 0 ? "Aujourd'hui" : `Dans ${d} j` };
  }
  return { cls: "b-blue", txt: "En cours" };
}
/* ---------- Calculs épargne ---------- */
const balance = a => Math.round((a.moves || []).reduce((s, m) => s + (m.type === "in" ? m.amount : -m.amount), 0) * 100) / 100;

/* ---------- Navigation ---------- */
let tab = "home", loanFilter = "open", loanDir = "all", loanView = "list", search = "";
document.querySelectorAll("nav.tabs button").forEach(b => b.onclick = () => { tab = b.dataset.tab; render(); window.scrollTo(0, 0); });
$("#fab").onclick = () => tab === "savings" ? projectForm() : loanForm();

function render() {
  document.querySelectorAll("nav.tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));
  $("#fab").style.display = tab === "settings" ? "none" : "";
  const titles = { home: "Accueil", loans: "Prêts", savings: "Épargne", settings: "Réglages" };
  $("#title").textContent = titles[tab];
  ({ home: renderHome, loans: renderLoans, savings: renderSavings, settings: renderSettings })[tab]();
  hydratePhotos($("#view"));
}

/* ---------- Rendu : éléments ---------- */
function loanRow(l) {
  const st = loanStatus(l);
  const icon = l.kind === "money" ? curSymbol() : "📦";
  const val = l.kind === "money"
    ? `<div class="r ${l.dir === "out" ? "pos" : "neg"}">${money(isClosed(l) ? l.amount : remaining(l))}${!isClosed(l) && paid(l) > 0 ? `<small class="muted">sur ${money(l.amount)}</small>` : ""}</div>`
    : (l.value ? `<div class="r muted">${money(l.value)}</div>` : "");
  return `<div class="card item" data-loan="${esc(l.id)}">
    <div class="ic ${l.dir === "in" ? "in" : "out"}${l.photos && l.photos.length ? " ph" : ""}">${l.photos && l.photos.length ? `<img data-photo="${esc(l.photos[0])}" alt="">` : icon}</div>
    <div class="body">
      <div class="t">${esc(l.person)}${l.kind === "item" ? " · " + esc(l.item) : ""}</div>
      <div class="s">${l.dir === "out" ? "Prêté" : "Emprunté"} le ${fdate(l.date)} <span class="badge ${st.cls}">${st.txt}</span></div>
    </div>${val}</div>`;
}
function accountRow(a) {
  const b = balance(a);
  const pct = a.goal > 0 ? Math.min(100, Math.round(b / a.goal * 100)) : null;
  const line1 = a.goal > 0 ? `${pct} % de ${money(a.goal)}` : `${(a.moves || []).length} mouvement(s)`;
  const dates = [];
  if (a.start) dates.push("Depuis le " + fdate(a.start));
  if (a.goalDate) dates.push("Échéance " + fdate(a.goalDate));
  let badge = "";
  if (a.goal > 0 && b >= a.goal) badge = `<span class="badge b-green">Atteint</span>`;
  else if (a.goalDate) {
    const d = daysUntil(a.goalDate);
    if (d < 0) badge = `<span class="badge b-red">Échéance dépassée</span>`;
    else if (d <= 30) badge = `<span class="badge b-amber">Dans ${d} j</span>`;
  }
  return `<div class="card" data-acc="${esc(a.id)}" style="cursor:pointer">
    <div class="item"><div class="ic sav">${esc(a.emoji || DEFAULT_ICON)}</div>
      <div class="body"><div class="t">${esc(a.name)}</div><div class="s">${line1} ${badge}</div>${dates.length ? `<div class="s">${dates.join(" · ")}</div>` : ""}</div>
      <div class="r">${money(b)}</div></div>
    ${pct !== null ? `<div class="bar"><div style="width:${pct}%"></div></div>` : ""}</div>`;
}
function projectRow(p) {
  const accs = projAccounts(p), total = projTotal(p), goal = projGoal(p);
  const pct = goal > 0 ? Math.min(100, Math.round(total / goal * 100)) : null;
  const next = accs.filter(a => a.goalDate && !(a.goal > 0 && balance(a) >= a.goal) && daysUntil(a.goalDate) >= 0).map(a => a.goalDate).sort()[0];
  const sub = `${accs.length} enveloppe${accs.length > 1 ? "s" : ""}` + (pct !== null ? ` · ${pct} % de ${money(goal)}` : "");
  return `<div class="card" data-proj="${esc(p.id)}" style="cursor:pointer">
    <div class="item"><div class="ic sav">${esc(p.emoji || DEFAULT_ICON)}</div>
      <div class="body"><div class="t">${esc(p.name)}</div><div class="s">${sub}</div>${next ? `<div class="s">Prochaine échéance : ${fdate(next)}</div>` : ""}</div>
      <div class="r">${money(total)}</div></div>
    ${pct !== null ? `<div class="bar"><div style="width:${pct}%"></div></div>` : ""}</div>`;
}
function personRow(p) {
  const bits = [];
  const nOpen = p.open.length;
  if (nOpen) bits.push(`${nOpen} en cours`);
  if (p.itemsOut) bits.push(`${p.itemsOut} objet${p.itemsOut > 1 ? "s" : ""} prêté${p.itemsOut > 1 ? "s" : ""}`);
  if (p.itemsIn) bits.push(`${p.itemsIn} objet${p.itemsIn > 1 ? "s" : ""} emprunté${p.itemsIn > 1 ? "s" : ""}`);
  if (!nOpen) bits.push("Tout est réglé");
  let r = "";
  if (p.net > 0) r = `<div class="r pos">${money(p.net)}<small class="muted">vous doit</small></div>`;
  else if (p.net < 0) r = `<div class="r neg">${money(-p.net)}<small class="muted">vous lui devez</small></div>`;
  else if (!nOpen) r = `<div class="r"><span class="badge b-green">À jour</span></div>`;
  return `<div class="card item" data-person="${esc(p.key)}">
    <div class="ic person">${esc(p.name.charAt(0).toUpperCase())}</div>
    <div class="body"><div class="t">${esc(p.name)} ${p.late ? `<span class="badge b-red">Retard</span>` : ""}</div><div class="s">${bits.join(" · ")}</div></div>${r}</div>`;
}
function bindRows(root = document, back) {
  root.querySelectorAll("[data-loan]").forEach(e => e.onclick = () => loanDetail(e.dataset.loan, back));
  root.querySelectorAll("[data-acc]").forEach(e => e.onclick = () => accountDetail(e.dataset.acc));
  root.querySelectorAll("[data-proj]").forEach(e => e.onclick = () => projectDetail(e.dataset.proj));
  root.querySelectorAll("[data-person]").forEach(e => e.onclick = () => personDetail(e.dataset.person));
}

/* ---------- Accueil ---------- */
function renderHome() {
  const open = db.loans.filter(l => !isClosed(l));
  const lent = open.filter(l => l.dir === "out" && l.kind === "money").reduce((s, l) => s + remaining(l), 0);
  const borrowed = open.filter(l => l.dir === "in" && l.kind === "money").reduce((s, l) => s + remaining(l), 0);
  const saved = db.accounts.reduce((s, a) => s + balance(a), 0);
  const itemsOut = open.filter(l => l.kind === "item" && l.dir === "out").length;
  const itemsIn = open.filter(l => l.kind === "item" && l.dir === "in").length;
  const urgent = open.filter(l => l.due && daysUntil(l.due) <= 7).sort((a, b) => a.due.localeCompare(b.due));

  let h = `<div class="stats">
    <div class="stat wide"><div class="l">Total épargné</div><div class="v pos">${money(saved)}</div></div>
    <div class="stat"><div class="l">On me doit</div><div class="v">${money(lent)}</div></div>
    <div class="stat"><div class="l">Je dois</div><div class="v ${borrowed > 0 ? "neg" : ""}">${money(borrowed)}</div></div>
    <div class="stat"><div class="l">Objets prêtés</div><div class="v">${itemsOut}</div></div>
    <div class="stat"><div class="l">Objets empruntés</div><div class="v">${itemsIn}</div></div>
  </div>`;
  h += `<h2>À surveiller</h2>` + (urgent.length ? urgent.map(loanRow).join("") : `<div class="card muted">Aucune échéance dans les 7 prochains jours.</div>`);
  if (db.projects.length) h += `<h2>Épargne</h2>` + db.projects.map(projectRow).join("");
  if (!db.loans.length && !db.accounts.length)
    h += `<div class="empty">Rien pour l'instant.<br>Touchez <b>+</b> pour noter un premier prêt.</div>`;
  const lb = db.settings.lastBackup;
  if ((db.loans.length || db.accounts.length) && (!lb || daysUntil(lb.slice(0, 10)) < -30))
    h += `<div class="card" style="border-color:var(--amber)"><b>Pensez à sauvegarder</b><div class="muted">Les données ne sont que sur ce téléphone. ${lb ? "Dernière sauvegarde : " + fdate(lb.slice(0, 10)) : "Aucune sauvegarde faite."}</div><button class="btn small sec" style="margin-top:8px" id="homeBackup">Sauvegarder maintenant</button></div>`;
  $("#view").innerHTML = h; bindRows();
  if ($("#homeBackup")) $("#homeBackup").onclick = exportSheet;
}

/* ---------- Prêts ---------- */
function people(dir) {
  const m = new Map();
  db.loans.filter(l => !dir || dir === "all" || l.dir === dir).forEach(l => {
    const k = personKey(l.person);
    if (!m.has(k)) m.set(k, { key: k, name: l.person.trim(), loans: [] });
    m.get(k).loans.push(l);
  });
  return [...m.values()].map(p => {
    const open = p.loans.filter(l => !isClosed(l));
    const owed = open.filter(l => l.dir === "out" && l.kind === "money").reduce((s, l) => s + remaining(l), 0);
    const owe = open.filter(l => l.dir === "in" && l.kind === "money").reduce((s, l) => s + remaining(l), 0);
    return Object.assign(p, {
      open, owed, owe, net: Math.round((owed - owe) * 100) / 100,
      itemsOut: open.filter(l => l.kind === "item" && l.dir === "out").length,
      itemsIn: open.filter(l => l.kind === "item" && l.dir === "in").length,
      late: open.some(l => l.due && daysUntil(l.due) < 0)
    });
  });
}
const personKey = n => String(n || "").trim().toLowerCase();

function renderLoans() {
  const seg = (name, cur, opts) => `<div class="seg">${opts.map(([v, t]) => `<button data-${name}="${v}" class="${cur === v ? "on" : ""}">${t}</button>`).join("")}</div>`;
  let body;
  if (loanView === "people") {
    let list = people(loanDir);
    if (search) { const q = search.toLowerCase(); list = list.filter(p => p.name.toLowerCase().includes(q)); }
    list.sort((a, b) => (b.late - a.late) || ((b.open.length > 0) - (a.open.length > 0)) || (Math.abs(b.net) - Math.abs(a.net)) || a.name.localeCompare(b.name, "fr"));
    body = seg("d", loanDir, [["all", "Tous"], ["out", "Mes emprunteurs"], ["in", "Mes prêteurs"]]) +
      `<input class="search" type="search" placeholder="Rechercher une personne…" value="${esc(search)}" id="q">` +
      `<div id="list">${list.length ? list.map(personRow).join("") : `<div class="empty">Personne ici.</div>`}</div>`;
  } else {
    let list = db.loans.filter(l => loanFilter === "all" || (loanFilter === "open" ? !isClosed(l) : isClosed(l)));
    if (loanDir !== "all") list = list.filter(l => l.dir === loanDir);
    if (search) { const q = search.toLowerCase(); list = list.filter(l => (l.person + " " + (l.item || "") + " " + (l.notes || "")).toLowerCase().includes(q)); }
    list.sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || b.date.localeCompare(a.date));
    body = seg("f", loanFilter, [["open", "En cours"], ["closed", "Terminés"], ["all", "Tous"]]) +
      seg("d", loanDir, [["all", "Tout"], ["out", "J'ai prêté"], ["in", "J'ai emprunté"]]) +
      `<input class="search" type="search" placeholder="Rechercher une personne, un objet…" value="${esc(search)}" id="q">` +
      `<div id="list">${list.length ? list.map(loanRow).join("") : `<div class="empty">Aucun prêt ici.</div>`}</div>`;
  }
  $("#view").innerHTML = seg("lv", loanView, [["list", "Par prêt"], ["people", "Par personne"]]) + body;
  $("#view").querySelectorAll("[data-lv]").forEach(b => b.onclick = () => { loanView = b.dataset.lv; renderLoans(); });
  document.querySelectorAll("[data-f]").forEach(b => b.onclick = () => { loanFilter = b.dataset.f; renderLoans(); });
  document.querySelectorAll("[data-d]").forEach(b => b.onclick = () => { loanDir = b.dataset.d; renderLoans(); });
  $("#q").oninput = e => { search = e.target.value; const pos = e.target.selectionStart; renderLoans(); const q = $("#q"); q.focus(); q.setSelectionRange(pos, pos); };
  bindRows();
}

function personDetail(key) {
  const p = people().find(x => x.key === key);
  if (!p) { closeSheet(); return render(); }
  const back = () => personDetail(key);
  const closed = p.loans.filter(isClosed).sort((a, b) => b.date.localeCompare(a.date));
  const open = p.open.slice().sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999"));
  let h = `<div class="stats">
    <div class="stat"><div class="l">${esc(p.name)} vous doit</div><div class="v ${p.owed ? "pos" : ""}">${money(p.owed)}</div></div>
    <div class="stat"><div class="l">Vous lui devez</div><div class="v ${p.owe ? "neg" : ""}">${money(p.owe)}</div></div>`;
  if (p.owed && p.owe) h += `<div class="stat wide"><div class="l">Solde net</div><div class="v ${p.net >= 0 ? "pos" : "neg"}">${p.net >= 0 ? "On vous doit " + money(p.net) : "Vous devez " + money(-p.net)}</div></div>`;
  if (p.itemsOut || p.itemsIn) h += `<div class="stat"><div class="l">Objets prêtés</div><div class="v">${p.itemsOut}</div></div><div class="stat"><div class="l">Objets empruntés</div><div class="v">${p.itemsIn}</div></div>`;
  h += `</div><button class="add-line" id="newLoanFor">+ Nouveau prêt avec ${esc(p.name)}</button>`;
  h += `<h2>En cours</h2>` + (open.length ? open.map(loanRow).join("") : `<div class="card muted">Rien en cours.</div>`);
  if (closed.length) h += `<h2>Terminés</h2>` + closed.map(loanRow).join("");
  h += `<button class="btn sec" id="renamePerson">Renommer</button>`;
  openSheet(esc(p.name), h, () => {
    bindRows($("#sheet"), back);
    $("#newLoanFor").onclick = () => loanForm(null, { person: p.name });
    $("#renamePerson").onclick = () => {
      const n = (prompt(`Nouveau nom pour ${p.name} (sur ses ${p.loans.length} prêt(s)) :`, p.name) || "").trim();
      if (!n || n === p.name) return;
      p.loans.forEach(l => { l.person = n; }); save(); render(); personDetail(personKey(n)); toast("Renommé");
    };
  });
}

/* ---------- Photos ---------- */
const MAX_PHOTOS = 6;
const photoUrls = new Map();
/* Réduit la photo (1280 px max) et la réencode en JPEG : fichier léger,
   et les métadonnées (position GPS, modèle du téléphone…) disparaissent. */
async function resizeImage(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("image")); i.src = url; });
    const r = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth * r)); c.height = Math.max(1, Math.round(img.naturalHeight * r));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    const out = await new Promise(res => c.toBlob(res, "image/jpeg", 0.8));
    if (!out) throw new Error("image");
    return out;
  } finally { URL.revokeObjectURL(url); }
}
async function photoUrl(id) {
  if (photoUrls.has(id)) return photoUrls.get(id);
  const b = await photoGet(id).catch(() => null);
  if (!b) return null;
  const u = URL.createObjectURL(b); photoUrls.set(id, u); return u;
}
function hydratePhotos(root) {
  root.querySelectorAll("img[data-photo]").forEach(async img => {
    const u = await photoUrl(img.dataset.photo);
    if (u) img.src = u; else img.closest(".thumb") ? img.closest(".thumb").remove() : img.remove();
  });
}
function openViewer(src) { $("#viewerImg").src = src; $("#viewer").classList.add("open"); }
function closeViewer() { const v = $("#viewer"); if (v) { v.classList.remove("open"); $("#viewerImg").removeAttribute("src"); } }
$("#viewer").onclick = closeViewer;
async function deletePhotos(ids) {
  if (!ids || !ids.length) return;
  ids.forEach(i => { if (photoUrls.has(i)) { URL.revokeObjectURL(photoUrls.get(i)); photoUrls.delete(i); } });
  await photoDel(ids).catch(() => {});
}

/* ---------- Feuille modale ---------- */
function openSheet(title, html, onReady, onBack) {
  $("#sheet").innerHTML = `<div class="sheet-head">${onBack ? `<button class="x" id="backSheet" aria-label="Retour">‹</button>` : ""}<h3>${title}</h3><button class="x" id="closeSheet">✕</button></div>${html}`;
  $("#overlay").classList.add("open");
  $("#sheet").scrollTop = 0;
  $("#closeSheet").onclick = closeSheet;
  if (onBack) $("#backSheet").onclick = onBack;
  hydratePhotos($("#sheet"));
  onReady && onReady();
}
function closeSheet() { $("#overlay").classList.remove("open"); }
$("#overlay").onclick = e => { if (e.target.id === "overlay") closeSheet(); };

function loanForm(id, preset) {
  const l = id ? db.loans.find(x => x.id === id) : Object.assign({ dir: "out", kind: "money", date: today() }, preset);
  const people = [...new Set(db.loans.map(x => x.person))].map(p => `<option value="${esc(p)}">`).join("");
  openSheet(id ? "Modifier le prêt" : "Nouveau prêt", `
    <div class="seg" id="dirSeg"><button data-v="out">J'ai prêté</button><button data-v="in">J'ai emprunté</button></div>
    <div class="seg" id="kindSeg"><button data-v="money">De l'argent</button><button data-v="item">Un objet</button></div>
    <label id="personLbl">Personne</label><input id="fPerson" list="people" value="${esc(l.person)}" autocomplete="off"><datalist id="people">${people}</datalist>
    <div id="itemBox"><label>Objet</label><input id="fItem" value="${esc(l.item)}" placeholder="ex. perceuse, livre…">
      <label>Valeur estimée (facultatif)</label><input id="fValue" inputmode="decimal" value="${l.value || ""}"></div>
    <div id="moneyBox"><label>Montant</label><input id="fAmount" inputmode="decimal" value="${l.amount || ""}" placeholder="0,00"></div>
    <div class="row"><div><label>Date du prêt</label><input type="date" id="fDate" value="${l.date || today()}"></div>
      <div><label>Retour prévu</label><input type="date" id="fDue" value="${l.due || ""}"></div></div>
    <label id="photoLbl">Photos (facultatif)</label>
    <div class="thumbs" id="thumbs"></div>
    <input type="file" id="photoInput" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/*" multiple hidden>
    <label>Notes</label><textarea id="fNotes" placeholder="Conditions, état de l'objet…">${esc(l.notes)}</textarea>
    <button class="btn" id="saveLoan">Enregistrer</button>`, () => {
    let dir = l.dir, kind = l.kind;
    // photos : existantes (ids) + nouvelles (en mémoire jusqu'à l'enregistrement)
    let keep = (l.photos || []).slice(), added = [];
    const drawThumbs = () => {
      $("#thumbs").innerHTML = keep.map(id => `<div class="thumb"><img data-photo="${esc(id)}" alt=""><button type="button" class="tdel" data-keep="${esc(id)}" aria-label="Retirer">✕</button></div>`).join("") +
        added.map((a, i) => `<div class="thumb"><img src="${a.url}" alt=""><button type="button" class="tdel" data-added="${i}" aria-label="Retirer">✕</button></div>`).join("") +
        (keep.length + added.length < MAX_PHOTOS ? `<button type="button" class="thumb add" id="addPhoto">＋<span>Photo</span></button>` : "");
      hydratePhotos($("#thumbs"));
      document.querySelectorAll("[data-keep]").forEach(b => b.onclick = () => { keep = keep.filter(x => x !== b.dataset.keep); drawThumbs(); });
      document.querySelectorAll("[data-added]").forEach(b => b.onclick = () => { const [r] = added.splice(+b.dataset.added, 1); URL.revokeObjectURL(r.url); drawThumbs(); });
      if ($("#addPhoto")) $("#addPhoto").onclick = () => $("#photoInput").click();
    };
    $("#photoInput").onchange = async e => {
      const files = [...e.target.files].slice(0, MAX_PHOTOS - keep.length - added.length); e.target.value = "";
      for (const f of files) {
        if (f.size > 40 * 1024 * 1024) { toast("Photo trop lourde"); continue; }
        try { const blob = await resizeImage(f); added.push({ blob, url: URL.createObjectURL(blob) }); }
        catch (err) { toast("Ce fichier n'est pas une image lisible"); }
      }
      drawThumbs();
    };
    drawThumbs();
    const sync = () => {
      document.querySelectorAll("#dirSeg button").forEach(b => b.classList.toggle("on", b.dataset.v === dir));
      document.querySelectorAll("#kindSeg button").forEach(b => b.classList.toggle("on", b.dataset.v === kind));
      $("#itemBox").style.display = kind === "item" ? "" : "none";
      $("#moneyBox").style.display = kind === "money" ? "" : "none";
      $("#personLbl").textContent = dir === "out" ? "Prêté à" : "Emprunté à";
      $("#photoLbl").textContent = kind === "item" ? "Photos de l'objet (facultatif)" : "Photos : reçu, reconnaissance de dette… (facultatif)";
    };
    document.querySelectorAll("#dirSeg button").forEach(b => b.onclick = () => { dir = b.dataset.v; sync(); });
    document.querySelectorAll("#kindSeg button").forEach(b => b.onclick = () => { kind = b.dataset.v; sync(); });
    sync();
    $("#saveLoan").onclick = async () => {
      let person = $("#fPerson").value.trim();
      if (!person) return toast("Indiquez la personne");
      const known = db.loans.find(x => x.id !== id && personKey(x.person) === personKey(person));
      if (known) person = known.person.trim();
      const data = { dir, kind, person, date: $("#fDate").value || today(), due: $("#fDue").value || "", notes: $("#fNotes").value.trim() };
      if (kind === "money") {
        data.amount = num($("#fAmount").value);
        if (data.amount <= 0) return toast("Indiquez un montant");
        data.item = ""; data.value = 0;
      } else {
        data.item = $("#fItem").value.trim();
        if (!data.item) return toast("Indiquez l'objet");
        data.value = num($("#fValue").value); data.amount = 0;
      }
      $("#saveLoan").disabled = true;
      const newIds = [];
      for (const a of added) { const pid = uid(); try { await photoPut(pid, a.blob); newIds.push(pid); } catch (err) { toast("Photo non enregistrée (mémoire pleine ?)"); } URL.revokeObjectURL(a.url); }
      await deletePhotos((l.photos || []).filter(x => !keep.includes(x)));
      data.photos = keep.concat(newIds);
      if (id) Object.assign(l, data);
      else db.loans.push(Object.assign({ id: uid(), payments: [], closed: false, created: new Date().toISOString() }, data));
      save(); closeSheet(); render(); toast("Enregistré");
      if (id) loanDetail(id);
      else if (preset && preset.person) personDetail(personKey(data.person));
    };
  });
}

function loanDetail(id, back) {
  const l = db.loans.find(x => x.id === id); if (!l) return;
  const st = loanStatus(l);
  const pays = (l.payments || []).slice().sort((a, b) => b.date.localeCompare(a.date));
  let h = `<div class="card">
    <div class="kv"><span>Sens</span><span>${l.dir === "out" ? "J'ai prêté à" : "J'ai emprunté à"} <b>${esc(l.person)}</b></span></div>
    ${l.kind === "item" ? `<div class="kv"><span>Objet</span><span>${esc(l.item)}</span></div>${l.value ? `<div class="kv"><span>Valeur</span><span>${money(l.value)}</span></div>` : ""}`
      : `<div class="kv"><span>Montant</span><span>${money(l.amount)}</span></div>
         <div class="kv"><span>Déjà ${l.dir === "out" ? "rendu" : "remboursé"}</span><span>${money(paid(l))}</span></div>
         <div class="kv"><span>Reste</span><span><b>${money(remaining(l))}</b></span></div>`}
    <div class="kv"><span>Date</span><span>${fdate(l.date)}</span></div>
    <div class="kv"><span>Retour prévu</span><span>${l.due ? fdate(l.due) : "—"}</span></div>
    <div class="kv"><span>Statut</span><span class="badge ${st.cls}">${st.txt}</span></div>
    ${l.closed && l.closedDate ? `<div class="kv"><span>Clôturé le</span><span>${fdate(l.closedDate)}</span></div>` : ""}
  </div>`;
  if (l.notes) h += `<div class="card" style="white-space:pre-wrap">${esc(l.notes)}</div>`;
  if (l.photos && l.photos.length) h += `<h2>Photos</h2><div class="thumbs big">${l.photos.map(id => `<div class="thumb"><img data-photo="${esc(id)}" data-zoom="1" alt=""></div>`).join("")}</div>`;
  if (l.kind === "money") {
    h += `<h2>Remboursements</h2>`;
    if (!isClosed(l)) h += `<div class="card"><div class="row"><div><label>Montant</label><input id="pAmt" inputmode="decimal" placeholder="${remaining(l).toFixed(2).replace(".", ",")}"></div>
      <div><label>Date</label><input type="date" id="pDate" value="${today()}"></div></div>
      <button class="btn" id="addPay">Ajouter un remboursement</button></div>`;
    h += pays.length ? `<div class="card hist">${pays.map(p => `<div class="h"><span>${fdate(p.date)}</span><span><b>${money(p.amount)}</b><button class="del" data-pay="${esc(p.id)}">✕</button></span></div>`).join("")}</div>`
      : `<div class="card muted">Aucun remboursement noté.</div>`;
  }
  h += isClosed(l)
    ? `<button class="btn sec" id="reopen">Rouvrir</button>`
    : `<button class="btn" id="close">${l.kind === "money" ? "Marquer comme entièrement remboursé" : "Marquer comme rendu"}</button>`;
  if (l.due && !isClosed(l)) h += `<button class="btn sec" id="icsLoan">📅 Ajouter un rappel à l'agenda</button>`;
  h += `<button class="btn sec" id="edit">Modifier</button><button class="btn danger" id="delete">Supprimer</button>`;

  openSheet(l.kind === "money" ? money(l.amount) + " · " + esc(l.person) : esc(l.item), h, () => {
    document.querySelectorAll("#sheet img[data-zoom]").forEach(img => img.onclick = () => img.src && openViewer(img.src));
    const addPay = $("#addPay");
    if (addPay) addPay.onclick = () => {
      const a = num($("#pAmt").value) || remaining(l);
      if (a <= 0) return toast("Montant invalide");
      l.payments.push({ id: uid(), amount: a, date: $("#pDate").value || today() });
      save(); render(); loanDetail(id, back); toast("Remboursement ajouté");
    };
    document.querySelectorAll("[data-pay]").forEach(b => b.onclick = () => {
      if (!confirm("Supprimer ce remboursement ?")) return;
      l.payments = l.payments.filter(p => p.id !== b.dataset.pay); l.closed = false;
      save(); render(); loanDetail(id, back);
    });
    const c = $("#close");
    if (c) c.onclick = () => {
      if (l.kind === "money" && remaining(l) > 0) l.payments.push({ id: uid(), amount: remaining(l), date: today() });
      l.closed = true; l.closedDate = today(); save(); render(); loanDetail(id, back); toast("Clôturé");
    };
    const r = $("#reopen");
    if (r) r.onclick = () => {
      if (l.kind === "money" && remaining(l) === 0 && !confirm("Le prêt est soldé par les remboursements. Rouvrir quand même ? Supprimez un remboursement si besoin.")) return;
      l.closed = false; delete l.closedDate; save(); render(); loanDetail(id, back);
    };
    if ($("#icsLoan")) $("#icsLoan").onclick = () => downloadIcs(`rappel-${safeFileName(l.person)}.ics`, [loanIcs(l)]);
    $("#edit").onclick = () => loanForm(id);
    $("#delete").onclick = () => {
      if (!confirm("Supprimer définitivement ce prêt ?")) return;
      deletePhotos(l.photos); db.loans = db.loans.filter(x => x.id !== id); save(); render(); toast("Supprimé"); back ? back() : closeSheet();
    };
  }, back);
}

/* ---------- Épargne : projets > enveloppes ---------- */
const DEFAULT_ICON = "🇩🇿";
const ICONS = ["🇩🇿", "💰", "🏠", "🚗", "✈️", "🕋", "💍", "🎓", "👶", "🎁", "🛠️", "🏥", "📱"];
const projAccounts = p => db.accounts.filter(a => a.projectId === p.id);
const projTotal = p => projAccounts(p).reduce((s, a) => s + balance(a), 0);
const projGoal = p => projAccounts(p).reduce((s, a) => s + (a.goal || 0), 0);
function iconField(cur) {
  return `<label>Icône</label><div class="row"><div style="flex:0 0 72px"><input id="fIcon" value="${esc(cur)}" maxlength="8" style="text-align:center;font-size:22px;padding:6px"></div>
    <div class="muted" style="align-self:center">Choisissez ci-dessous ou tapez un emoji</div></div>
    <div class="icons" id="iconPick">${ICONS.map(i => `<button type="button" data-ic="${i}" class="${i === cur ? "on" : ""}">${i}</button>`).join("")}</div>`;
}
function bindIconField() {
  document.querySelectorAll("#iconPick button").forEach(b => b.onclick = () => {
    $("#fIcon").value = b.dataset.ic;
    document.querySelectorAll("#iconPick button").forEach(x => x.classList.toggle("on", x === b));
  });
}

function renderSavings() {
  const total = db.accounts.reduce((s, a) => s + balance(a), 0);
  $("#view").innerHTML = `<div class="stats"><div class="stat wide"><div class="l">Total de côté</div><div class="v pos">${money(total)}</div></div></div>` +
    (db.projects.length ? db.projects.map(projectRow).join("")
      : `<div class="empty">Aucun projet d'épargne.<br>Touchez <b>+</b> pour en créer un (voyage, mariage, maison…),<br>puis ajoutez-y des enveloppes.</div>`);
  bindRows();
}

function projectForm(id) {
  const p = id ? db.projects.find(x => x.id === id) : { emoji: DEFAULT_ICON };
  openSheet(id ? "Modifier le projet" : "Nouveau projet", `
    <label>Nom du projet</label><input id="pName" value="${esc(p.name)}" placeholder="ex. Voyage en Algérie 2027">
    ${iconField(p.emoji || DEFAULT_ICON)}
    <label>Notes</label><textarea id="pNotes" placeholder="Le but, les dépenses prévues…">${esc(p.notes)}</textarea>
    <button class="btn" id="saveProj">${id ? "Enregistrer" : "Créer le projet"}</button>`, () => {
    bindIconField();
    $("#saveProj").onclick = () => {
      const name = $("#pName").value.trim();
      if (!name) return toast("Donnez un nom au projet");
      const data = { name, emoji: $("#fIcon").value.trim() || DEFAULT_ICON, notes: $("#pNotes").value.trim() };
      let pid = id;
      if (id) Object.assign(p, data);
      else { pid = uid(); db.projects.push(Object.assign({ id: pid, created: new Date().toISOString() }, data)); }
      save(); render(); toast(id ? "Enregistré" : "Projet créé");
      projectDetail(pid);
    };
  }, id ? () => projectDetail(id) : null);
}

function projectDetail(id) {
  const p = db.projects.find(x => x.id === id);
  if (!p) { closeSheet(); return render(); }
  const accs = projAccounts(p), total = projTotal(p), goal = projGoal(p);
  let h = `<div class="stats"><div class="stat wide"><div class="l">Total du projet</div><div class="v pos">${money(total)}</div>`;
  if (goal > 0) {
    const pct = Math.min(100, Math.round(total / goal * 100));
    h += `<div class="bar"><div style="width:${pct}%"></div></div><div class="muted" style="margin-top:6px">${pct} % de ${money(goal)}${total < goal ? ", reste " + money(goal - total) : " — objectif atteint"}</div>`;
  }
  h += `</div></div>`;
  if (p.notes) h += `<div class="card" style="white-space:pre-wrap">${esc(p.notes)}</div>`;
  h += `<h2>Enveloppes</h2><button class="add-line" id="newAcc">+ Ajouter une enveloppe</button>`;
  h += accs.length ? accs.map(accountRow).join("") : `<div class="card muted">Aucune enveloppe dans ce projet.</div>`;
  h += `<button class="btn sec" id="editProj">Modifier le projet</button><button class="btn danger" id="delProj">Supprimer le projet</button>`;
  openSheet(`${esc(p.emoji || DEFAULT_ICON)} ${esc(p.name)}`, h, () => {
    bindRows($("#sheet"));
    $("#newAcc").onclick = () => accountForm(null, id);
    $("#editProj").onclick = () => projectForm(id);
    $("#delProj").onclick = () => {
      const n = accs.length;
      if (!confirm(n ? `Supprimer « ${p.name} » et ses ${n} enveloppe(s), avec tout leur historique ?` : `Supprimer le projet « ${p.name} » ?`)) return;
      db.accounts = db.accounts.filter(a => a.projectId !== id);
      db.projects = db.projects.filter(x => x.id !== id);
      save(); closeSheet(); render(); toast("Projet supprimé");
    };
  });
}

function accountForm(id, projectId) {
  const a = id ? db.accounts.find(x => x.id === id) : { emoji: DEFAULT_ICON, projectId, start: today() };
  const projOpts = db.projects.map(p => `<option value="${esc(p.id)}" ${p.id === a.projectId ? "selected" : ""}>${esc(p.emoji || "")} ${esc(p.name)}</option>`).join("");
  openSheet(id ? "Modifier l'enveloppe" : "Nouvelle enveloppe", `
    <label>Nom de l'enveloppe</label><input id="aName" value="${esc(a.name)}" placeholder="ex. Billets d'avion">
    ${db.projects.length > 1 ? `<label>Projet</label><select id="aProj">${projOpts}</select>` : ""}
    ${iconField(a.emoji || DEFAULT_ICON)}
    <div class="row"><div><label>Date de début</label><input type="date" id="aStart" value="${a.start || ""}"></div>
      <div><label>Date objectif</label><input type="date" id="aGoalDate" value="${a.goalDate || ""}"></div></div>
    <label>Montant visé (facultatif)</label><input id="aGoal" inputmode="decimal" value="${a.goal || ""}" placeholder="0,00">
    ${id ? "" : `<label>Montant déjà mis de côté (facultatif)</label><input id="aInit" inputmode="decimal" placeholder="0,00">`}
    <label>Notes</label><textarea id="aNotes" placeholder="Où est l'argent : livret A, enveloppe, tirelire…">${esc(a.notes)}</textarea>
    <button class="btn" id="saveAcc">Enregistrer</button>`, () => {
    bindIconField();
    $("#saveAcc").onclick = () => {
      const name = $("#aName").value.trim();
      if (!name) return toast("Donnez un nom");
      const start = $("#aStart").value || today(), goalDate = $("#aGoalDate").value || "";
      if (goalDate && goalDate < start) return toast("La date objectif est avant la date de début");
      const data = { name, emoji: $("#fIcon").value.trim() || DEFAULT_ICON, start, goal: num($("#aGoal").value), goalDate,
        notes: $("#aNotes").value.trim(), projectId: $("#aProj") ? $("#aProj").value : a.projectId };
      if (id) Object.assign(a, data);
      else {
        const acc = Object.assign({ id: uid(), moves: [], created: new Date().toISOString() }, data);
        const init = num($("#aInit").value);
        if (init > 0) acc.moves.push({ id: uid(), type: "in", amount: init, date: start, label: "Solde de départ" });
        db.accounts.push(acc);
      }
      save(); render(); toast("Enregistré");
      id ? accountDetail(id) : projectDetail(data.projectId);
    };
  }, () => id ? accountDetail(id) : projectDetail(a.projectId));
}

function accountDetail(id) {
  const a = db.accounts.find(x => x.id === id); if (!a) return;
  const proj = db.projects.find(p => p.id === a.projectId);
  const back = () => projectDetail(a.projectId);
  const b = balance(a);
  const moves = (a.moves || []).slice().sort((x, y) => y.date.localeCompare(x.date));
  let h = `<div class="stats"><div class="stat wide"><div class="l">Solde</div><div class="v pos">${money(b)}</div>`;
  if (a.goal > 0) {
    const pct = Math.min(100, Math.round(b / a.goal * 100));
    let extra = "";
    if (a.goalDate && b < a.goal) {
      const d = daysUntil(a.goalDate);
      if (d > 0) { const months = Math.max(1, Math.ceil(d / 30.44)); extra = ` · environ ${money((a.goal - b) / months)} / mois d'ici le ${fdate(a.goalDate)}`; }
      else extra = ` · échéance dépassée`;
    }
    h += `<div class="bar"><div style="width:${pct}%"></div></div><div class="muted" style="margin-top:6px">${pct} % de ${money(a.goal)}${b < a.goal ? ", reste " + money(a.goal - b) : " — objectif atteint"}${extra}</div>`;
  }
  h += `</div></div>`;
  h += `<div class="card">
    <div class="kv"><span>Projet</span><span>${proj ? esc(proj.emoji || "") + " " + esc(proj.name) : "—"}</span></div>
    <div class="kv"><span>Date de début</span><span>${fdate(a.start)}</span></div>
    <div class="kv"><span>Date objectif</span><span>${a.goalDate ? fdate(a.goalDate) : "—"}</span></div></div>`;
  if (a.notes) h += `<div class="card" style="white-space:pre-wrap">${esc(a.notes)}</div>`;
  h += `<div class="card"><div class="seg" id="mvSeg" style="margin-bottom:4px"><button data-v="in" class="on">Ajouter</button><button data-v="out">Retirer</button></div>
    <div class="row"><div><label>Montant</label><input id="mAmt" inputmode="decimal" placeholder="0,00"></div>
    <div><label>Date</label><input type="date" id="mDate" value="${today()}"></div></div>
    <label>Libellé (facultatif)</label><input id="mLabel" placeholder="ex. virement de juin">
    <button class="btn" id="addMove">Valider</button></div>`;
  h += `<h2>Historique</h2>` + (moves.length ? `<div class="card hist">${moves.map(m => `<div class="h"><span>${fdate(m.date)}<br><span class="muted">${esc(m.label || (m.type === "in" ? "Dépôt" : "Retrait"))}</span></span><span><b class="${m.type === "in" ? "pos" : "neg"}">${m.type === "in" ? "+" : "−"}${money(m.amount)}</b><button class="del" data-mv="${esc(m.id)}">✕</button></span></div>`).join("")}</div>`
    : `<div class="card muted">Aucun mouvement.</div>`);
  if (a.goalDate && a.goal > 0 && b < a.goal) h += `<button class="btn sec" id="icsAcc">📅 Ajouter l'échéance à l'agenda</button>`;
  h += `<button class="btn sec" id="editAcc">Modifier</button><button class="btn danger" id="delAcc">Supprimer l'enveloppe</button>`;

  openSheet(`${esc(a.emoji || DEFAULT_ICON)} ${esc(a.name)}`, h, () => {
    let type = "in";
    document.querySelectorAll("#mvSeg button").forEach(btn => btn.onclick = () => {
      type = btn.dataset.v; document.querySelectorAll("#mvSeg button").forEach(x => x.classList.toggle("on", x === btn));
    });
    $("#addMove").onclick = () => {
      const amt = num($("#mAmt").value);
      if (amt <= 0) return toast("Indiquez un montant");
      if (type === "out" && amt > b && !confirm("Le retrait dépasse le solde. Continuer ?")) return;
      a.moves.push({ id: uid(), type, amount: amt, date: $("#mDate").value || today(), label: $("#mLabel").value.trim() });
      save(); render(); accountDetail(id); toast(type === "in" ? "Ajouté" : "Retiré");
    };
    document.querySelectorAll("[data-mv]").forEach(btn => btn.onclick = () => {
      if (!confirm("Supprimer ce mouvement ?")) return;
      a.moves = a.moves.filter(m => m.id !== btn.dataset.mv); save(); render(); accountDetail(id);
    });
    if ($("#icsAcc")) $("#icsAcc").onclick = () => downloadIcs(`echeance-${safeFileName(a.name)}.ics`, [accountIcs(a)]);
    $("#editAcc").onclick = () => accountForm(id);
    $("#delAcc").onclick = () => {
      if (!confirm(`Supprimer « ${a.name} » et tout son historique ?`)) return;
      db.accounts = db.accounts.filter(x => x.id !== id); save(); render(); toast("Supprimé"); back();
    };
  }, back);
}

/* ---------- Réglages / sauvegarde ---------- */
function renderSettings() {
  const cur = db.settings.currency;
  const lb = db.settings.lastBackup;
  const rem = db.settings.reminders;
  $("#view").innerHTML = `
    <h2>Sauvegarde</h2>
    <div class="card"><div class="muted">Tout est enregistré uniquement sur ce téléphone, rien n'est envoyé sur internet. Si vous videz les données du navigateur ou changez de téléphone, seule une sauvegarde permet de tout récupérer.</div>
      <div class="muted" style="margin-top:8px">Dernière sauvegarde : <b>${lb ? fdate(lb.slice(0, 10)) : "jamais"}</b></div>
      <button class="btn" id="btnExport">Exporter une sauvegarde</button>
      <button class="btn sec" id="btnImport">Restaurer une sauvegarde</button>
      <button class="btn sec" id="btnCsv">Exporter en tableur (CSV)</button></div>
    <h2>Rappels</h2>
    <div class="card">
      <div class="switch"><span><b>Notifications de rappel</b></span><input type="checkbox" id="remOn" ${rem.enabled ? "checked" : ""}></div>
      <div id="remOpts" style="display:${rem.enabled ? "" : "none"}">
        <label>Prévenir</label>
        <select id="remDays">${[[0, "Le jour même"], [1, "1 jour avant"], [2, "2 jours avant"], [3, "3 jours avant"], [7, "1 semaine avant"]].map(([v, t]) => `<option value="${v}" ${rem.daysBefore === v ? "selected" : ""}>${t}</option>`).join("")}</select>
        <div class="switch" style="margin-top:12px"><span>Masquer noms et montants dans les notifications</span><input type="checkbox" id="remHide" ${rem.hide ? "checked" : ""}></div>
        <div class="muted" id="bgStatus" style="margin-top:10px"></div>
        <button class="btn sec" id="remTest">Envoyer une notification de test</button>
      </div>
      <button class="btn sec" id="icsAll">📅 Ajouter toutes les échéances à l'agenda</button>
      <div class="muted" style="margin-top:8px">L'agenda du téléphone vous préviendra à 9 h le jour J${rem.daysBefore ? " et " + rem.daysBefore + " jour(s) avant" : ""}, même si l'appli n'est jamais ouverte.</div>
    </div>
    <h2>Code PIN</h2>
    <div class="card">${db.settings.pin ? `
      <div class="switch"><span><b>Code PIN activé</b></span><span class="badge b-green">Actif</span></div>
      <label>Verrouiller l'appli</label>
      <select id="lockDelay">${[[0, "Dès qu'on la quitte"], [60, "Après 1 minute"], [300, "Après 5 minutes"], [900, "Après 15 minutes"]].map(([v, t]) => `<option value="${v}" ${db.settings.lockDelay === v ? "selected" : ""}>${t}</option>`).join("")}</select>
      <button class="btn sec" id="pinChange">Changer le code</button>
      <button class="btn danger" id="pinOff">Désactiver le code</button>` : `
      <div class="muted">Demande un code à 4 chiffres à l'ouverture de l'appli. En cas d'oubli, il faudra tout effacer puis restaurer une sauvegarde.</div>
      <button class="btn" id="pinOn">Activer un code PIN</button>`}
    </div>
    <h2>Préférences</h2>
    <div class="card"><label style="margin-top:0">Devise</label>
      <select id="cur">${["EUR", "CHF", "CAD", "USD", "GBP", "XOF", "XAF", "MAD", "DZD", "TND"].map(c => `<option ${c === cur ? "selected" : ""}>${c}</option>`).join("")}</select></div>
    <h2>Données</h2>
    <div class="card muted">${db.loans.length} prêt(s), ${db.projects.length} projet(s) d'épargne, ${db.accounts.length} enveloppe(s).
      <button class="btn danger" id="wipe">Tout effacer</button></div>
    <p class="muted" style="text-align:center;margin-top:20px">Prêts & Épargne · fonctionne hors connexion</p>`;
  $("#btnExport").onclick = exportSheet;
  $("#btnImport").onclick = () => $("#importFile").click();
  $("#btnCsv").onclick = () => { if (confirm("Le fichier tableur n'est pas protégé par mot de passe : toute personne qui le récupère pourra le lire. Continuer ?")) exportCSV(); };
  $("#cur").onchange = e => { db.settings.currency = e.target.value; save(); toast("Devise modifiée"); };
  // Rappels
  $("#remOn").onchange = async e => {
    if (e.target.checked) {
      if (!("Notification" in window)) { alert("Ce navigateur ne gère pas les notifications. Utilisez plutôt l'ajout à l'agenda."); return renderSettings(); }
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { alert("Les notifications ont été refusées. Autorisez-les dans les réglages du téléphone pour cette appli, puis réessayez."); return renderSettings(); }
      rem.enabled = true;
    } else { rem.enabled = false; unregisterPeriodic(); }
    save(); renderSettings();
  };
  $("#remDays").onchange = e => { rem.daysBefore = +e.target.value; save(); renderSettings(); };
  $("#remHide").onchange = e => { rem.hide = e.target.checked; save(); };
  $("#remTest").onclick = async () => {
    const reg = hasSW() && await navigator.serviceWorker.getRegistration();
    if (reg && reg.active) reg.active.postMessage({ type: "check", force: true, test: true });
    else if ("Notification" in window && Notification.permission === "granted") new Notification("Prêts & Épargne", { body: "Les rappels fonctionnent.", icon: "icon-192.png" });
    toast("Notification envoyée");
  };
  $("#icsAll").onclick = () => downloadIcs("echeances.ics", [
    ...db.loans.filter(l => !isClosed(l) && l.due).map(loanIcs),
    ...db.accounts.filter(a => a.goalDate && a.goal > 0 && balance(a) < a.goal).map(accountIcs)]);
  if (rem.enabled) registerPeriodic().then(st => {
    const el = $("#bgStatus"); if (!el) return;
    el.innerHTML = {
      ok: "✅ Rappels actifs appli fermée : le téléphone vérifie les échéances environ une fois par jour (c'est Android qui choisit l'heure).",
      notinstalled: "⚠️ Pour recevoir les rappels appli fermée, installez l'appli sur l'écran d'accueil (menu ⋮ > Installer l'application), puis revenez ici.",
      unsupported: "⚠️ Ce téléphone ne permet pas les rappels appli fermée sans serveur (c'est le cas sur iPhone). Utilisez l'ajout à l'agenda ci-dessous : c'est le moyen fiable."
    }[st];
  });
  // PIN
  if ($("#pinOn")) $("#pinOn").onclick = async () => {
    if (await setPin()) { if (!rem.hide) { rem.hide = true; save(); } toast("Code PIN activé"); }
    renderSettings();
  };
  if ($("#pinChange")) $("#pinChange").onclick = async () => {
    if (await askCurrentPin() !== null && await setPin()) toast("Code modifié");
    renderSettings();
  };
  if ($("#pinOff")) $("#pinOff").onclick = async () => {
    if (await askCurrentPin() !== null) { db.settings.pin = null; save(); toast("Code PIN désactivé"); }
    renderSettings();
  };
  if ($("#lockDelay")) $("#lockDelay").onchange = e => { db.settings.lockDelay = +e.target.value; save(); };
  $("#wipe").onclick = () => {
    if (!confirm("Effacer TOUS les prêts et l'épargne ? Faites une sauvegarde avant si besoin.")) return;
    if (!confirm("Vraiment tout effacer ? Ce n'est pas réversible.")) return;
    const s = db.settings; db = blank(); db.settings = s; save(); photoClear().catch(() => {}); render(); toast("Données effacées");
  };
}

function download(name, content, type, noShare) {
  const blob = new Blob([content], { type });
  const file = new File([blob], name, { type });
  if (!noShare && navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: name }).catch(() => {});
  } else {
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
}
function blobToDataUrl(b) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(b); }); }
async function backupPayload() {
  const photos = {};
  for (const id of db.loans.flatMap(l => l.photos || [])) {
    const b = await photoGet(id).catch(() => null);
    if (b) photos[id] = await blobToDataUrl(b);
  }
  return Object.assign({ app: "prets-epargne", version: 2 }, JSON.parse(JSON.stringify(db)), { settings: Object.assign({}, db.settings, { pin: null }), photos });
}
function exportSheet() {
  openSheet("Exporter une sauvegarde", `
    <div class="muted">Le fichier contient tous vos prêts, votre épargne et les photos. Protégez-le par un mot de passe : sinon, n'importe qui qui récupère le fichier (mail, Drive, clé USB) peut tout lire.</div>
    <label>Mot de passe (10 caractères minimum)</label><input type="password" id="bkPw" autocomplete="new-password">
    <label>Confirmer le mot de passe</label><input type="password" id="bkPw2" autocomplete="new-password">
    <button class="btn" id="bkGo">Exporter la sauvegarde chiffrée</button>
    <div class="muted" style="margin-top:10px">Notez ce mot de passe ailleurs que sur le téléphone : s'il est perdu, personne ne pourra ouvrir la sauvegarde, pas même vous.</div>
    <button class="btn sec" id="bkPlain">Exporter sans mot de passe</button>`, () => {
    $("#bkGo").onclick = async () => {
      const pw = $("#bkPw").value;
      if (!hasCrypto()) return alert("Le chiffrement demande une connexion sécurisée (adresse en https).");
      if (pw.length < 10) return toast("10 caractères minimum");
      if (pw !== $("#bkPw2").value) return toast("Les deux mots de passe sont différents");
      $("#bkGo").disabled = true; $("#bkGo").textContent = "Chiffrement…";
      try { finishExport(JSON.stringify(await encryptBackup(await backupPayload(), pw)), "-chiffree"); }
      catch (e) { alert("L'export a échoué."); $("#bkGo").disabled = false; }
    };
    $("#bkPlain").onclick = async () => {
      if (!confirm("Sans mot de passe, le fichier sera lisible par toute personne qui le récupère. Continuer ?")) return;
      finishExport(JSON.stringify(await backupPayload()), "");
    };
  });
}
function finishExport(json, suffix) {
  db.settings.lastBackup = new Date().toISOString(); save();
  closeSheet(); render();
  download(`prets-epargne-${today()}${suffix}.json`, json, "application/json");
}
function exportCSV() {
  // une cellule qui commence par = + - @ serait lue comme une formule par Excel : on la neutralise
  const q = v => { let t = String(v ?? ""); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return `"${t.replace(/"/g, '""')}"`; };
  const n = v => String(v || 0).replace(".", ",");
  let rows = [["Type", "Sens", "Personne / Projet › Enveloppe", "Objet / Libellé", "Montant", "Reste", "Date", "Échéance", "Statut", "Notes"].map(q).join(";")];
  db.loans.forEach(l => rows.push([l.kind === "money" ? "Prêt argent" : "Prêt objet", l.dir === "out" ? "Prêté" : "Emprunté", l.person, l.item,
    n(l.kind === "money" ? l.amount : l.value), n(l.kind === "money" ? remaining(l) : ""), l.date, l.due, loanStatus(l).txt, l.notes].map(q).join(";")));
  db.accounts.forEach(a => (a.moves || []).forEach(m => rows.push(["Épargne", m.type === "in" ? "Dépôt" : "Retrait", ((db.projects.find(p => p.id === a.projectId) || {}).name || "") + " › " + a.name, m.label, n(m.amount), "", m.date, a.goalDate, "", ""].map(q).join(";"))));
  download(`prets-epargne-${today()}.csv`, "﻿" + rows.join("\r\n"), "text/csv");
}
$("#importFile").onchange = async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  if (f.size > 200 * 1024 * 1024) return alert("Fichier trop volumineux pour être une sauvegarde de l'appli.");
  let d;
  try { d = JSON.parse(await f.text()); } catch (err) { return alert("Ce fichier n'est pas une sauvegarde valide."); }
  if (d && d.encrypted && typeof d.data === "string") {
    if (!hasCrypto()) return alert("Le déchiffrement demande une connexion sécurisée (adresse en https).");
    openSheet("Sauvegarde protégée", `<div class="muted">Entrez le mot de passe choisi lors de l'export.</div>
      <label>Mot de passe</label><input type="password" id="rsPw" autocomplete="current-password">
      <button class="btn" id="rsGo">Déverrouiller</button>`, () => {
      $("#rsGo").onclick = async () => {
        $("#rsGo").disabled = true;
        try { const plain = await decryptBackup(d, $("#rsPw").value); closeSheet(); restore(plain); }
        catch (err) { toast("Mot de passe incorrect"); $("#rsGo").disabled = false; }
      };
    });
  } else restore(d);
};
async function restore(d) {
  if (!d || !Array.isArray(d.loans) || !Array.isArray(d.accounts)) return alert("Ce fichier n'est pas une sauvegarde valide.");
  const clean = sanitize(d);
  if (!confirm(`Restaurer ${clean.loans.length} prêt(s), ${clean.projects.length} projet(s) et ${clean.accounts.length} enveloppe(s) ? Les données actuelles seront remplacées.`)) return;
  // photos : seulement des images JPEG/PNG/WebP, réencodées (ce qui élimine tout contenu caché)
  const wanted = new Set(clean.loans.flatMap(l => l.photos));
  const photos = d.photos && typeof d.photos === "object" ? d.photos : {};
  await photoClear().catch(() => {});
  const okIds = new Set();
  for (const id of wanted) {
    const u = photos[id];
    if (typeof u !== "string" || u.length > 15e6 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(u)) continue;
    try {
      const type = u.slice(5, u.indexOf(";"));
      const blob = await resizeImage(new Blob([fromB64(u.slice(u.indexOf(",") + 1))], { type }));
      await photoPut(id, blob); okIds.add(id);
    } catch (err) {}
  }
  clean.loans.forEach(l => { l.photos = l.photos.filter(x => okIds.has(x)); });
  clean.settings.pin = db.settings.pin; clean.settings.lockDelay = db.settings.lockDelay;
  db = clean; photoUrls.forEach(u => URL.revokeObjectURL(u)); photoUrls.clear();
  save(); render(); toast("Sauvegarde restaurée");
}

/* ---------- Démarrage ---------- */
let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (!db.settings.pin) return;
  if (document.hidden) { hiddenAt = Date.now(); if (!db.settings.lockDelay) lockNow(); }
  else if (Date.now() - hiddenAt >= db.settings.lockDelay * 1000) lockNow();
});
db = load();
if (db.settings.pin) lockNow(); else render();
syncReminders();
if (db.settings.reminders.enabled) registerPeriodic();
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) navigator.serviceWorker.register("sw.js").catch(() => {});
