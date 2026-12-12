const CACHE = "prets-epargne-v4";
const FILES = ["./", "index.html", "app.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"];

self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== self.location.origin) return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(r => r || fetch(e.request)));
});

/* ---------- Rappels ---------- */
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("prets-epargne", 2);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains("kv")) r.result.createObjectStore("kv");
      if (!r.result.objectStoreNames.contains("photos")) r.result.createObjectStore("photos");
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function kvGet(k) {
  const d = await idb();
  return new Promise((res, rej) => { const q = d.transaction("kv").objectStore("kv").get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
}
async function kvSet(k, v) {
  const d = await idb();
  return new Promise((res, rej) => { const t = d.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
}
function todayStr() { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); }
const days = (a, b) => Math.round((Date.parse(b + "T12:00:00") - Date.parse(a + "T12:00:00")) / 864e5);
const when = d => d < 0 ? `en retard de ${-d} j` : d === 0 ? "aujourd'hui" : d === 1 ? "demain" : `dans ${d} j`;

async function checkReminders(force) {
  const cfg = await kvGet("reminders");
  if (!cfg || !cfg.enabled) return 0;
  const notified = (await kvGet("notified")) || {};
  const t = todayStr();
  const due = [];
  for (const it of cfg.items || []) {
    const d = days(t, it.due);
    if (d > cfg.daysBefore) continue;
    const last = notified[it.id];
    // Échéance à venir : une fois par jour. En retard : tous les 3 jours, pour ne pas harceler.
    const wait = d < 0 ? 3 : 1;
    if (!force && last && days(last, t) < wait) continue;
    due.push(Object.assign({ d }, it));
  }
  if (!due.length) return 0;
  due.sort((a, b) => a.d - b.d);
  let title, body;
  if (cfg.hide) {
    title = "Prêts & Épargne";
    body = due.length === 1 ? "Une échéance est à vérifier." : `${due.length} échéances sont à vérifier.`;
  } else if (due.length === 1) {
    title = "Échéance " + when(due[0].d);
    body = due[0].text;
  } else {
    title = `${due.length} échéances à surveiller`;
    body = due.slice(0, 6).map(x => `• ${x.text} (${when(x.d)})`).join("\n");
  }
  await self.registration.showNotification(title, { body, icon: "icon-192.png", badge: "icon-192.png", tag: "rappels" });
  due.forEach(x => { notified[x.id] = t; });
  await kvSet("notified", notified);
  return due.length;
}

self.addEventListener("periodicsync", e => { if (e.tag === "rappels") e.waitUntil(checkReminders(false)); });

self.addEventListener("message", e => {
  if (!e.data || e.data.type !== "check") return;
  e.waitUntil(checkReminders(e.data.force).then(n => {
    if (!n && e.data.test) return self.registration.showNotification("Prêts & Épargne", {
      body: "Les rappels fonctionnent. Aucune échéance proche pour l'instant.", icon: "icon-192.png", tag: "rappels" });
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    for (const c of list) if ("focus" in c) return c.focus();
    return self.clients.openWindow("./");
  }));
});
