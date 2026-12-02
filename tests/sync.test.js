// Sync-Tests gegen den Firestore-Emulator (nie gegen die echte Datenbank).
// Start: npm test   (startet den Emulator und führt vitest aus)
// Getestet wird der ECHTE Code (syncClient.js + cloud.js + reducer.js), nicht eine Nachbildung.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initializeApp } from "firebase/app";
import { connectFirestoreEmulator, deleteDoc, doc, getDoc, getFirestore, setDoc } from "firebase/firestore";
import { createCloud } from "../src/cloud.js";
import { defaultState, newId, normalize } from "../src/data.js";
import { reducer } from "../src/reducer.js";
import { createSyncClient } from "../src/syncClient.js";

const hostPort = process.env.FIRESTORE_EMULATOR_HOST;
if (!hostPort) throw new Error("FIRESTORE_EMULATOR_HOST fehlt – Tests nur über `npm test` starten");
const [host, port] = [hostPort.split(":")[0], Number(hostPort.split(":")[1])];
const config = { apiKey: "test-key", projectId: "demo-schulung-test" };

let n = 0;
const live = [];

const adminDb = (() => {
  const db = getFirestore(initializeApp(config, "admin"));
  connectFirestoreEmulator(db, host, port);
  return db;
})();
const stateRef = doc(adminDb, "schulung", "state");
const seed = (state = defaultState()) => setDoc(stateRef, { json: JSON.stringify({ ...state, ops: [] }), updatedAt: Date.now() });
const serverState = async () => normalize(JSON.parse((await getDoc(stateRef)).data().json));
// Vergleich ohne die Aktions-Liste (interne Verwaltung)
const strip = ({ ops, ...rest }) => rest;

const waitFor = async (fn, ms = 10000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor: Timeout");
};

async function makeClient(label, { initialState = defaultState(), emulatorPort = port, retries = 2, start = true, attemptTimeoutMs = 20000 } = {}) {
  const cloud = createCloud(config, { name: `${label}-${++n}`, emulator: { host, port: emulatorPort } });
  const client = createSyncClient({
    cloud, initialState, reducer, normalize, defaultState, newId, retries, retryDelayMs: 50, confirmTimeoutMs: 3000,
    attemptTimeoutMs,
  });
  live.push({ client, cloud });
  if (start) {
    client.start();
    await waitFor(() => client.getStatus() === "ok");
  }
  return client;
}

const thema = (s, i) => s.trainees[i].thema;
const setThema = (s, i, value) => ({ type: "setValue", list: "trainees", id: s.trainees[i].id, value });

beforeEach(() => seed());
afterEach(async () => {
  while (live.length) {
    const { client, cloud } = live.pop();
    client.stop();
    await cloud.terminate().catch(() => {});
  }
});

describe("gemeinsamer Stand (echte Datenbank-Semantik)", () => {
  it("gleichzeitige Änderungen an verschiedenen Personen gehen nicht verloren", async () => {
    const a = await makeClient("A");
    const b = await makeClient("B");
    a.dispatch(setThema(a.getState(), 0, "Telefonieren"));
    b.dispatch(setThema(b.getState(), 1, "Produktschulung"));
    await Promise.all([a.whenIdle(), b.whenIdle()]);
    const s = await serverState();
    expect(thema(s, 0)).toBe("Telefonieren");
    expect(thema(s, 1)).toBe("Produktschulung");
    expect(a.getStatus()).toBe("ok");
    expect(b.getStatus()).toBe("ok");
  });

  it("STRESS: 8 Clients gleichzeitig, je 7 Änderungen – nichts geht verloren, alle Clients konvergieren", async () => {
    const clients = [];
    for (let i = 0; i < 8; i++) clients.push(await makeClient(`C${i}`));
    const expected = {};
    clients.forEach((c, ci) => {
      for (let k = 0; k < 7; k++) {
        const idx = ci * 7 + k;
        const value = ["Telefonieren", "Finanzierung", "Produktschulung", "Analyse neu"][(ci + k) % 4];
        expected[idx] = value;
        c.dispatch(setThema(c.getState(), idx, value));
      }
    });
    await Promise.all(clients.map((c) => c.whenIdle()));
    const s = await serverState();
    for (const [idx, value] of Object.entries(expected)) expect(thema(s, Number(idx))).toBe(value);
    clients.forEach((c) => expect(c.getStatus()).toBe("ok"));
    // alle Clients zeigen am Ende exakt den Server-Stand
    for (const c of clients) await waitFor(() => JSON.stringify(strip(c.getState())) === JSON.stringify(strip(s)));
  }, 60000);

  it("TEAMGRÖSSE: 20 Clients gleichzeitig, je 3 Änderungen – nichts geht verloren, kein Fehlerstatus", async () => {
    const clients = [];
    for (let i = 0; i < 20; i++) clients.push(await makeClient(`T${i}`));
    const expected = {};
    clients.forEach((c, ci) => {
      for (let k = 0; k < 3; k++) {
        const idx = ci * 3 + k;
        expected[idx] = ["Telefonieren", "Finanzierung", "Analyse neu"][k];
        c.dispatch(setThema(c.getState(), idx, expected[idx]));
      }
    });
    await Promise.all(clients.map((c) => c.whenIdle()));
    const s = await serverState();
    for (const [idx, value] of Object.entries(expected)) expect(thema(s, Number(idx))).toBe(value);
    clients.forEach((c) => expect(c.getStatus()).toBe("ok"));
    for (const c of clients) await waitFor(() => JSON.stringify(strip(c.getState())) === JSON.stringify(strip(s)));
  }, 120000);

  it("STRESS: gleiche Person von mehreren Clients gleichzeitig geändert – kein Absturz, alle Clients zeigen am Ende denselben Stand", async () => {
    const clients = [await makeClient("X1"), await makeClient("X2"), await makeClient("X3")];
    clients.forEach((c, i) => c.dispatch(setThema(c.getState(), 0, ["Telefonieren", "Finanzierung", "Analyse neu"][i])));
    await Promise.all(clients.map((c) => c.whenIdle()));
    const s = await serverState();
    expect(["Telefonieren", "Finanzierung", "Analyse neu"]).toContain(thema(s, 0));
    for (const c of clients) await waitFor(() => thema(c.getState(), 0) === thema(s, 0));
  });

  it("veralteter Tab (bekommt keine Updates mehr) überschreibt fremde Änderungen nicht", async () => {
    const a = await makeClient("A");
    const stale = await makeClient("STALE");
    stale.stop(); // Tab hängt (Standby / tote Verbindung): keine Live-Updates mehr
    expect(thema(stale.getState(), 0)).not.toBe("Telefonieren");

    a.dispatch(setThema(a.getState(), 0, "Telefonieren"));
    a.dispatch(setThema(a.getState(), 1, "Telefonieren"));
    a.dispatch(setThema(a.getState(), 2, "Telefonieren"));
    await a.whenIdle();

    stale.dispatch(setThema(stale.getState(), 5, "Finanzierung")); // alter Tab ändert etwas anderes
    await stale.whenIdle();

    const s = await serverState();
    expect([0, 1, 2].map((i) => thema(s, i))).toEqual(["Telefonieren", "Telefonieren", "Telefonieren"]);
    expect(thema(s, 5)).toBe("Finanzierung");
  });

  it("Tab ohne Verbindung: Änderung wird als Fehler gemeldet, zurückgesetzt und überschreibt nichts", async () => {
    const a = await makeClient("A");
    const off = await makeClient("OFF", { emulatorPort: 1, start: false, retries: 0, attemptTimeoutMs: 2000 }); // Server nicht erreichbar
    a.dispatch(setThema(a.getState(), 0, "Telefonieren"));
    await a.whenIdle();

    off.dispatch(setThema(off.getState(), 7, "Finanzierung"));
    expect(thema(off.getState(), 7)).toBe("Finanzierung"); // sofort sichtbar
    await off.whenIdle();

    expect(off.getStatus()).toBe("fehler"); // laut gemeldet
    expect(thema(off.getState(), 7)).not.toBe("Finanzierung"); // nicht vorgetäuscht
    expect(off.pendingCount()).toBe(0);
    const s = await serverState();
    expect(thema(s, 0)).toBe("Telefonieren");
    expect(thema(s, 7)).not.toBe("Finanzierung");
    off.clearError();
    expect(off.getStatus()).not.toBe("fehler");
  }, 40000);

  it("Live-Sync: Änderung von A erscheint bei B", async () => {
    const a = await makeClient("A");
    const b = await makeClient("B");
    a.dispatch(setThema(a.getState(), 3, "Analyse neu"));
    await waitFor(() => thema(b.getState(), 3) === "Analyse neu");
  });

  it("Neustart eines Clients zeigt den gemeinsamen Stand, nicht den alten lokalen", async () => {
    const a = await makeClient("A");
    a.dispatch(setThema(a.getState(), 4, "Finanzierung"));
    await a.whenIdle();
    const fresh = await makeClient("FRESH", { initialState: defaultState() }); // alter Browser-Cache = Standarddaten
    await waitFor(() => thema(fresh.getState(), 4) === "Finanzierung");
  });

  it("gleichzeitig neu angelegte Personen/Themen bleiben alle erhalten, ohne Duplikate", async () => {
    const a = await makeClient("A");
    const b = await makeClient("B");
    a.dispatch({ type: "trAdd", gruppe: "Erik Bindar" });
    b.dispatch({ type: "trAdd", gruppe: "Erik Bindar" });
    a.dispatch({ type: "fkAdd" });
    b.dispatch({ type: "fkAdd" });
    a.dispatch({ type: "themaAdd" });
    b.dispatch({ type: "themaAdd" });
    await Promise.all([a.whenIdle(), b.whenIdle()]);
    const s = await serverState();
    const base = defaultState();
    expect(s.trainees.length).toBe(base.trainees.length + 2);
    expect(s.fks.length).toBe(base.fks.length + 2);
    expect(s.themen.length).toBe(base.themen.length + 2);
    expect(new Set(s.trainees.map((t) => t.id)).size).toBe(s.trainees.length);
    expect(new Set(s.fks.map((t) => t.id)).size).toBe(s.fks.length);
    expect(new Set(s.themen).size).toBe(s.themen.length);
    // lokal dieselbe ID wie am Server
    await waitFor(() => JSON.stringify(strip(a.getState())) === JSON.stringify(strip(s)));
  });

  it("dieselbe Aktion zweimal gesendet (Retry nach verlorener Antwort) wirkt nur einmal", async () => {
    const cloud = createCloud(config, { name: `dup-${++n}`, emulator: { host, port } });
    live.push({ client: { stop() {} }, cloud });
    const action = { type: "themaAdd", opId: "op-test-1" };
    const r1 = await cloud.apply(action, reducer, normalize, defaultState);
    const r2 = await cloud.apply(action, reducer, normalize, defaultState);
    expect(r1.applied).toBe(true);
    expect(r2.applied).toBe(false);
    expect((await serverState()).themen.length).toBe(defaultState().themen.length + 1);
  });

  it("Erstanlage: zwei Clients starten gleichzeitig ohne Dokument – es entsteht genau EIN konsistenter Stand", async () => {
    await deleteDoc(stateRef);
    const initA = defaultState();
    initA.trainees[0].thema = "Telefonieren";
    const initB = defaultState();
    initB.trainees[0].thema = "Finanzierung";
    const [a, b] = await Promise.all([makeClient("A", { initialState: initA }), makeClient("B", { initialState: initB })]);
    const s = await serverState();
    expect(["Telefonieren", "Finanzierung"]).toContain(thema(s, 0));
    await waitFor(() => thema(a.getState(), 0) === thema(s, 0) && thema(b.getState(), 0) === thema(s, 0)); // beide sehen denselben
  });

  it("Erstanlage überschreibt nie ein bestehendes Dokument", async () => {
    const existing = defaultState();
    existing.trainees[0].thema = "Finanzierung";
    await seed(existing);
    const other = defaultState();
    other.trainees[0].thema = "Telefonieren"; // anderer lokaler Cache
    await makeClient("LATE", { initialState: other });
    expect(thema(await serverState(), 0)).toBe("Finanzierung");
  });

  it("Import/Reset durch einen Client ersetzt den Stand für alle (gewollt) und andere Clients folgen", async () => {
    const a = await makeClient("A");
    const b = await makeClient("B");
    a.dispatch({ type: "resetDay" });
    await a.whenIdle();
    await waitFor(() => b.getState().trainees.every((t) => t.thema === null));
  });

  it("KONTROLLE: das alte Verfahren (ganzen Stand hochladen) verliert tatsächlich Daten", async () => {
    // beweist, dass diese Tests den ursprünglichen Fehler erkennen würden
    const staleLocal = await serverState(); // veralteter Tab hat diesen Stand
    const a = await makeClient("A");
    a.dispatch(setThema(a.getState(), 0, "Telefonieren"));
    await a.whenIdle();
    const staleNext = reducer(staleLocal, setThema(staleLocal, 5, "Finanzierung"));
    await setDoc(stateRef, { json: JSON.stringify(staleNext), updatedAt: Date.now() }); // altes saveCloud
    expect(thema(await serverState(), 0)).not.toBe("Telefonieren"); // Änderung von A wurde überschrieben
  });
});
