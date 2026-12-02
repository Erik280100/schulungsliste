// Sync-Logik ohne React (damit sie ohne Browser testbar ist).
//
// Prinzip:
//  - `server` = zuletzt bekannter gemeinsamer Stand (kommt per Live-Snapshot)
//  - `pending` = eigene Änderungen, die noch nicht vom Server bestätigt sind
//  - Anzeige = server + pending (eigene Änderungen verschwinden nie kurz, wenn Fremde gleichzeitig speichern)
//  - Jede Änderung wird als Aktion in einer Transaktion auf den aktuellen Server-Stand angewendet
//    (cloud.apply) – es wird nie ein ganzer lokaler Stand hochgeladen, also kann nichts überschrieben werden.
//  - Schlägt eine Änderung endgültig fehl, wird das deutlich gemeldet (Status "fehler") und der Stand
//    frisch vom Server geholt (die nicht gespeicherte Änderung verschwindet sichtbar, statt zu täuschen).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createSyncClient({
  cloud,
  initialState,
  reducer,
  normalize,
  defaultState,
  newId,
  retries = 3, // Wiederholungen bei Netz-/Serverfehlern
  retryDelayMs = 400,
  confirmTimeoutMs = 6000, // Notausgang: bestätigte Änderung nach X ms aus "pending" nehmen, auch ohne Snapshot
  loadTimeoutMs = 8000,
  readTimeoutMs = 8000,
  attemptTimeoutMs = 12000,
}) {
  let server = initialState;
  let pending = []; // { action, applied }
  let state = initialState;
  let inflight = 0;
  let loaded = !cloud.enabled;
  let loadTimedOut = false;
  let connError = null; // "regeln" | "fehler"
  let saveError = false; // sticky, bis der Nutzer es wegklickt
  let needResync = false;
  let queue = Promise.resolve();
  let unsub = null;
  let loadTimer = null;
  let idleWaiters = [];
  const listeners = new Set();

  const status = () => {
    if (!cloud.enabled) return "lokal";
    if (saveError) return "fehler";
    if (connError) return connError;
    if (!loaded) return loadTimedOut ? "offline" : "laden";
    return inflight > 0 ? "speichern" : "ok";
  };
  let lastStatus = status();
  const emit = () => {
    lastStatus = status();
    listeners.forEach((l) => l());
  };
  const recompute = () => {
    state = pending.reduce((s, p) => reducer(s, p.action), server);
    emit();
  };
  const settle = () => {
    if (inflight === 0) {
      idleWaiters.forEach((r) => r());
      idleWaiters = [];
    }
  };
  const drop = (p) => {
    pending = pending.filter((x) => x !== p);
    clearTimeout(p.timer);
  };

  function onServer(json) {
    server = normalize(JSON.parse(json));
    const ops = server.ops || [];
    // eigene Änderungen, die der Server schon enthält, sind nicht mehr "pending"
    pending = pending.filter((p) => {
      const done = p.applied && ops.includes(p.action.opId);
      if (done) clearTimeout(p.timer);
      return !done;
    });
    recompute();
  }

  async function run(action) {
    for (let attempt = 0; ; attempt++) {
      try {
        // Zeitlimit pro Versuch: Firestore wiederholt bei Verbindungsproblemen intern sehr lange.
        // Kommt die Antwort später doch noch, ist das unkritisch: die Aktions-ID verhindert doppeltes Anwenden.
        let timer;
        const limit = new Promise((_, rej) => {
          timer = setTimeout(() => rej(Object.assign(new Error("Zeitüberschreitung beim Speichern"), { code: "deadline-exceeded" })), attemptTimeoutMs);
        });
        try {
          return await Promise.race([cloud.apply(action, reducer, normalize, defaultState), limit]);
        } finally {
          clearTimeout(timer);
        }
      } catch (e) {
        if (attempt >= retries || e?.code === "permission-denied") throw e;
        await sleep(retryDelayMs * (attempt + 1));
      }
    }
  }

  function enqueue(action, p) {
    inflight += 1;
    emit();
    queue = queue
      .then(() => run(action))
      .then((r) => {
        if (!p) return;
        if (!r?.applied) return drop(p); // nichts zu bestätigen (z. B. schon angewendet / ohne Wirkung)
        p.applied = true;
        if ((server.ops || []).includes(action.opId)) drop(p);
        else p.timer = setTimeout(() => (drop(p), recompute()), confirmTimeoutMs);
      })
      .catch((e) => {
        console.error("Speichern fehlgeschlagen:", e);
        if (p) drop(p);
        saveError = true;
        needResync = true;
      })
      .finally(async () => {
        inflight -= 1;
        recompute();
        settle();
        if (inflight === 0 && needResync) {
          needResync = false;
          resync(); // bewusst nicht abgewartet: ein hängender Server darf nichts blockieren
        }
      });
  }

  async function resync() {
    if (!cloud.enabled || inflight > 0) return;
    try {
      const json = await Promise.race([
        cloud.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("Timeout beim Neu-Laden")), readTimeoutMs)),
      ]);
      if (json !== null && inflight === 0) onServer(json);
    } catch (e) {
      console.error("Neu laden fehlgeschlagen:", e);
    }
  }

  const onVisible = () => {
    if (typeof document === "undefined" || document.visibilityState === "visible") resync();
  };

  return {
    getState: () => state,
    getStatus: () => lastStatus,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    dispatch(action) {
      // IDs für neue Einträge und eine Aktions-ID (Schutz vor Doppelanwendung) vorab vergeben
      const a = { ...action, opId: newId("op") };
      if (a.type === "fkAdd") a.id = newId("f");
      if (a.type === "trAdd") a.id = newId("t");
      if (!cloud.enabled) {
        server = reducer(server, a);
        return recompute();
      }
      const p = { action: a, applied: false, timer: null };
      pending = [...pending, p];
      recompute(); // sofort sichtbar
      enqueue(a, p);
    },
    start() {
      if (!cloud.enabled) return;
      loadTimer = setTimeout(() => {
        if (!loaded) {
          loadTimedOut = true;
          emit();
        }
      }, loadTimeoutMs);
      let first = true;
      unsub = cloud.subscribe(
        (json, { fromCache }) => {
          // Antwort nur aus dem Cache (Server nicht erreicht) nicht als "leer" werten
          if (fromCache && json === null) return;
          clearTimeout(loadTimer);
          connError = null;
          if (json !== null) onServer(json);
          else if (first) enqueue({ type: "seed", state: server }, null); // Dokument noch nicht da: nur anlegen, nie überschreiben
          first = false;
          loaded = true;
          emit();
        },
        (err) => {
          clearTimeout(loadTimer);
          console.error("Firestore:", err);
          connError = err?.code === "permission-denied" ? "regeln" : "fehler";
          emit();
        },
      );
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
      if (typeof window !== "undefined") window.addEventListener("online", onVisible);
    },
    stop() {
      clearTimeout(loadTimer);
      unsub?.();
      pending.forEach((p) => clearTimeout(p.timer));
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
      if (typeof window !== "undefined") window.removeEventListener("online", onVisible);
    },
    resync,
    clearError() {
      saveError = false;
      emit();
    },
    // Für Tests: wartet, bis alle gesendeten Änderungen abgeschlossen sind
    whenIdle: () => (inflight === 0 ? Promise.resolve() : new Promise((r) => idleWaiters.push(r))),
    pendingCount: () => pending.length,
  };
}
