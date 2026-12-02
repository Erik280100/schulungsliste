import { initializeApp } from "firebase/app";
import {
  connectFirestoreEmulator, doc, getDocFromServer, initializeFirestore, onSnapshot, runTransaction, terminate,
} from "firebase/firestore";
import { firebaseConfig } from "./firebaseConfig.js";

const MAX_OPS = 300; // so viele zuletzt angewendete Aktions-IDs merkt sich das Dokument (Schutz vor Doppelanwendung)

// Gemeinsamer Stand: ein Firestore-Dokument, der ganze State als JSON-String
// (vermeidet Probleme mit Sonderzeichen in Feldnamen wie "Thema|fkId").
export function createCloud(config, { name, emulator } = {}) {
  const enabled = Boolean(config.apiKey && config.projectId);
  if (!enabled) {
    return {
      enabled,
      subscribe: () => () => {},
      apply: async () => ({ applied: false }),
      read: async () => null,
      terminate: async () => {},
    };
  }
  const app = initializeApp(config, name);
  // Long-Polling-Autoerkennung: funktioniert auch hinter Proxys/Firewalls, die WebChannel-Streams blockieren
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  if (emulator) connectFirestoreEmulator(db, emulator.host, emulator.port);
  const ref = doc(db, "schulung", "state");

  return {
    enabled,
    // callback(jsonString | null, { fromCache }) – null = Dokument existiert noch nicht
    subscribe(callback, onError) {
      return onSnapshot(
        ref,
        (snap) => callback(snap.exists() ? snap.data().json : null, { fromCache: snap.metadata.fromCache }),
        onError,
      );
    },
    // Einmal frisch vom Server lesen (nie aus dem Cache)
    async read() {
      const snap = await getDocFromServer(ref);
      return snap.exists() ? snap.data().json : null;
    },
    // Wendet eine Aktion in einer Transaktion auf den aktuellen Server-Stand an (statt den lokalen
    // Gesamtstand hochzuladen) – Änderungen verschiedener Personen werden so zusammengeführt.
    // - action.opId: schon angewendete Aktionen werden übersprungen (Retry nach verlorener Antwort)
    // - { type: "seed", state }: legt das Dokument nur an, wenn es noch nicht existiert
    // Läuft nur online: ein veralteter/offline Tab kann nichts überschreiben, sondern bekommt einen Fehler.
    // Rückgabe { applied }: false, wenn nichts geändert wurde.
    apply(action, reducer, normalize, defaultState) {
      return runTransaction(
        db,
        async (tx) => {
          const snap = await tx.get(ref);
          if (action.type === "seed") {
            if (snap.exists()) return { applied: false };
            tx.set(ref, { json: JSON.stringify({ ...action.state, ops: [] }), updatedAt: Date.now() });
            return { applied: true };
          }
          const cur = snap.exists() ? normalize(JSON.parse(snap.data().json)) : defaultState();
          const ops = cur.ops || [];
          if (action.opId && ops.includes(action.opId)) return { applied: false };
          const next = reducer(cur, action);
          if (next === cur) return { applied: false }; // Aktion ohne Wirkung
          const nextOps = action.opId ? [...ops, action.opId].slice(-MAX_OPS) : ops;
          tx.set(ref, { json: JSON.stringify({ ...next, ops: nextOps }), updatedAt: Date.now() });
          return { applied: true };
        },
        { maxAttempts: 40 }, // viele gleichzeitige Nutzer: bei Konflikten genug Wiederholungen
      );
    },
    terminate: () => terminate(db),
  };
}

const main = createCloud(firebaseConfig);
export const cloudEnabled = main.enabled;
export const cloud = main;
