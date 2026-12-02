// Gezielte Race-Conditions und Fehlerfälle mit einer steuerbaren Fake-Cloud (kein Emulator nötig).
import { describe, expect, it } from "vitest";
import { defaultState, newId, normalize } from "../src/data.js";
import { reducer } from "../src/reducer.js";
import { createSyncClient } from "../src/syncClient.js";

const thema = (s, i) => s.trainees[i].thema;
const setThema = (s, i, value) => ({ type: "setValue", list: "trainees", id: s.trainees[i].id, value });
const waitFor = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("waitFor: Timeout");
};

// Fake-Server mit denselben Regeln wie cloud.apply (Aktions-IDs, no-op), aber von Hand steuerbar
function fakeCloud({ enabled = true } = {}) {
  let doc = enabled ? JSON.stringify({ ...defaultState(), ops: [] }) : null;
  const subs = new Set();
  const f = {
    enabled,
    gate: null, // Promise, auf die apply wartet (Latenz steuern)
    failures: 0, // so viele apply-Aufrufe schlagen fehl
    failCode: "unavailable",
    applyCalls: 0,
    reads: 0,
    readFails: false,
    push: () => subs.forEach((cb) => cb(doc, { fromCache: false })),
    write(mutate) {
      const cur = JSON.parse(doc);
      doc = JSON.stringify({ ...mutate(cur) });
      f.push();
    },
    subscribe(cb) {
      subs.add(cb);
      if (f.autoEmit !== false) setTimeout(() => cb(doc, { fromCache: false }), 0);
      return () => subs.delete(cb);
    },
    async read() {
      f.reads++;
      if (f.readFails) throw new Error("offline");
      return doc;
    },
    async apply(action) {
      f.applyCalls++;
      if (f.gate) await f.gate;
      if (f.failures > 0) {
        f.failures--;
        throw Object.assign(new Error("fail"), { code: f.failCode });
      }
      const cur = normalize(JSON.parse(doc));
      const ops = cur.ops || [];
      if (action.opId && ops.includes(action.opId)) return { applied: false };
      const next = reducer(cur, action);
      if (next === cur) return { applied: false };
      doc = JSON.stringify({ ...next, ops: [...ops, action.opId] });
      f.push();
      return { applied: true };
    },
    terminate: async () => {},
  };
  return f;
}

const make = (cloud, opts = {}) =>
  createSyncClient({
    cloud, initialState: defaultState(), reducer, normalize, defaultState, newId,
    retries: 2, retryDelayMs: 5, confirmTimeoutMs: 150, loadTimeoutMs: 100, ...opts,
  });

const gate = () => {
  let open;
  const p = new Promise((r) => (open = r));
  return { p, open };
};

describe("syncClient (Fake-Cloud)", () => {
  it("eigene unbestätigte Änderung verschwindet nicht, wenn gleichzeitig eine fremde Änderung eintrifft", async () => {
    const cloud = fakeCloud();
    const c = make(cloud);
    c.start();
    await waitFor(() => c.getStatus() === "ok");

    const g = gate();
    cloud.gate = g.p; // eigener Speichervorgang hängt
    c.dispatch(setThema(c.getState(), 0, "Telefonieren"));
    expect(thema(c.getState(), 0)).toBe("Telefonieren");

    cloud.write((s) => ({ ...s, trainees: s.trainees.map((t, i) => (i === 1 ? { ...t, thema: "Finanzierung" } : t)) })); // fremde Änderung
    expect(thema(c.getState(), 1)).toBe("Finanzierung"); // fremde sichtbar
    expect(thema(c.getState(), 0)).toBe("Telefonieren"); // eigene NICHT verdrängt

    cloud.gate = null;
    g.open();
    await c.whenIdle();
    expect(thema(c.getState(), 0)).toBe("Telefonieren");
    expect(thema(c.getState(), 1)).toBe("Finanzierung");
    await waitFor(() => c.pendingCount() === 0);
    expect(thema(c.getState(), 0)).toBe("Telefonieren"); // jetzt vom Server bestätigt
  });

  it("mehrere schnelle Änderungen hintereinander werden in Reihenfolge angewendet", async () => {
    const cloud = fakeCloud();
    const c = make(cloud);
    c.start();
    await waitFor(() => c.getStatus() === "ok");
    c.dispatch(setThema(c.getState(), 0, "Telefonieren"));
    c.dispatch(setThema(c.getState(), 0, "Finanzierung"));
    c.dispatch(setThema(c.getState(), 0, "Analyse neu"));
    await c.whenIdle();
    expect(thema(JSON.parse(await cloud.read()), 0)).toBe("Analyse neu");
    await waitFor(() => thema(c.getState(), 0) === "Analyse neu");
  });

  it("kurzer Netzfehler: Änderung wird automatisch wiederholt und kommt an", async () => {
    const cloud = fakeCloud();
    const c = make(cloud);
    c.start();
    await waitFor(() => c.getStatus() === "ok");
    cloud.failures = 2; // zwei Fehlversuche, retries = 2 -> 3. Versuch klappt
    c.dispatch(setThema(c.getState(), 0, "Telefonieren"));
    await c.whenIdle();
    expect(thema(JSON.parse(await cloud.read()), 0)).toBe("Telefonieren");
    expect(c.getStatus()).toBe("ok");
    expect(cloud.applyCalls).toBe(3);
  });

  it("dauerhafter Fehler: laut gemeldet, Änderung sichtbar zurückgesetzt, Server-Stand frisch geladen", async () => {
    const cloud = fakeCloud();
    const c = make(cloud);
    c.start();
    await waitFor(() => c.getStatus() === "ok");
    cloud.failures = 99;
    c.dispatch(setThema(c.getState(), 0, "Telefonieren"));
    await c.whenIdle();
    expect(c.getStatus()).toBe("fehler");
    expect(c.pendingCount()).toBe(0);
    expect(thema(c.getState(), 0)).not.toBe("Telefonieren");
    await waitFor(() => cloud.reads > 0); // Resync vom Server
    expect(thema(JSON.parse(await cloud.read()), 0)).not.toBe("Telefonieren");
    // Fehler bleibt sichtbar, auch wenn danach etwas klappt
    cloud.failures = 0;
    c.dispatch(setThema(c.getState(), 1, "Telefonieren"));
    await c.whenIdle();
    expect(c.getStatus()).toBe("fehler");
    c.clearError();
    expect(c.getStatus()).toBe("ok");
  });

  it("Server antwortet nie (hängt): nach Zeitlimit Fehler statt ewig 'Speichere …'; späte Antwort wendet nichts doppelt an", async () => {
    const cloud = fakeCloud();
    const c = make(cloud, { retries: 1, attemptTimeoutMs: 60 });
    c.start();
    await waitFor(() => c.getStatus() === "ok");
    const g = gate();
    cloud.gate = g.p;
    c.dispatch({ type: "themaAdd" });
    await c.whenIdle();
    expect(c.getStatus()).toBe("fehler");
    expect(cloud.applyCalls).toBe(2); // 1 Versuch + 1 Wiederholung
    cloud.gate = null;
    g.open(); // beide hängenden Versuche kommen nachträglich durch
    await new Promise((r) => setTimeout(r, 50));
    const themen = JSON.parse(await cloud.read()).themen;
    expect(themen.length).toBe(defaultState().themen.length + 1); // trotzdem nur einmal angelegt
    await c.resync();
    expect(c.getState().themen.length).toBe(themen.length); // Anzeige entspricht dem Server
  });

  it("Zugriff verweigert wird nicht endlos wiederholt", async () => {
    const cloud = fakeCloud();
    const c = make(cloud, { retries: 5 });
    c.start();
    await waitFor(() => c.getStatus() === "ok");
    cloud.failures = 99;
    cloud.failCode = "permission-denied";
    c.dispatch(setThema(c.getState(), 0, "Telefonieren"));
    await c.whenIdle();
    expect(cloud.applyCalls).toBe(1);
    expect(c.getStatus()).toBe("fehler");
  });

  it("eine fehlgeschlagene Änderung blockiert spätere nicht", async () => {
    const cloud = fakeCloud();
    const c = make(cloud, { retries: 0 });
    c.start();
    await waitFor(() => c.getStatus() === "ok");
    cloud.failures = 1;
    c.dispatch(setThema(c.getState(), 0, "Telefonieren")); // scheitert
    c.dispatch(setThema(c.getState(), 1, "Finanzierung")); // klappt
    await c.whenIdle();
    const s = JSON.parse(await cloud.read());
    expect(thema(s, 0)).not.toBe("Telefonieren");
    expect(thema(s, 1)).toBe("Finanzierung");
  });

  it("Eingaben erst nach dem Laden: Status 'laden', dann 'offline' bei Timeout, dann 'ok' sobald der Server antwortet", async () => {
    const cloud = fakeCloud();
    cloud.autoEmit = false;
    const c = make(cloud);
    expect(c.getStatus()).toBe("laden");
    c.start();
    expect(c.getStatus()).toBe("laden");
    await waitFor(() => c.getStatus() === "offline");
    cloud.push();
    expect(c.getStatus()).toBe("ok");
  });

  it("Änderung ohne Wirkung bleibt nicht als 'pending' hängen", async () => {
    const cloud = fakeCloud();
    const c = make(cloud);
    c.start();
    await waitFor(() => c.getStatus() === "ok");
    c.dispatch({ type: "split", thema: "Telefonieren" }); // weniger als 2 Trainer -> keine Wirkung
    await c.whenIdle();
    expect(c.pendingCount()).toBe(0);
  });

  it("bestätigte Änderung wird auch ohne Snapshot nach Timeout aus 'pending' genommen (kein Hängenbleiben)", async () => {
    const cloud = fakeCloud();
    const c = make(cloud);
    c.start();
    await waitFor(() => c.getStatus() === "ok");
    cloud.push = () => {}; // Snapshots fallen komplett aus
    c.dispatch(setThema(c.getState(), 0, "Telefonieren"));
    await c.whenIdle();
    await waitFor(() => c.pendingCount() === 0);
  });

  it("Resync (z. B. Tab wird wieder sichtbar) holt verpassten Stand, aber nie während Änderungen laufen", async () => {
    const cloud = fakeCloud();
    const c = make(cloud);
    c.start();
    await waitFor(() => c.getStatus() === "ok");
    const missed = cloud.push; // Snapshots verpasst (Standby)
    cloud.push = () => {};
    cloud.write((s) => ({ ...s, trainees: s.trainees.map((t, i) => (i === 2 ? { ...t, thema: "Finanzierung" } : t)) }));
    expect(thema(c.getState(), 2)).not.toBe("Finanzierung");
    await c.resync();
    expect(thema(c.getState(), 2)).toBe("Finanzierung");
    cloud.push = missed;
  });

  it("lokaler Modus (ohne Cloud) funktioniert weiter", async () => {
    const c = make(fakeCloud({ enabled: false }));
    c.start();
    expect(c.getStatus()).toBe("lokal");
    c.dispatch(setThema(c.getState(), 0, "Telefonieren"));
    expect(thema(c.getState(), 0)).toBe("Telefonieren");
  });
});

describe("Reducer", () => {
  it("themaAdd erzeugt nie doppelte Namen", () => {
    let s = defaultState();
    s = reducer(s, { type: "themaAdd" });
    s = { ...s, themen: s.themen.filter((t) => t !== "Keynote + Hot Chair") }; // Länge ändert sich -> Namenskollision möglich
    s = reducer(s, { type: "themaAdd" });
    s = reducer(s, { type: "themaAdd" });
    expect(new Set(s.themen).size).toBe(s.themen.length);
  });
});
