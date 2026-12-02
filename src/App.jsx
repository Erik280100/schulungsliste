import { useEffect, useState, useSyncExternalStore } from "react";
import { defaultState, loadState, newId, normalize, saveState } from "./data.js";
import { cloud } from "./cloud.js";
import { reducer } from "./reducer.js";
import { createSyncClient } from "./syncClient.js";
import Header from "./components/Header.jsx";
import LeaderBar from "./components/LeaderBar.jsx";
import TopicCards from "./components/TopicCards.jsx";
import TraineeGroups from "./components/TraineeGroups.jsx";
import { Absent, Unassigned } from "./components/Pools.jsx";
import Stammdaten from "./components/Stammdaten.jsx";
import { unassignedFks, unledTrainees } from "./components/common.jsx";

// Gemeinsamer Stand über Firestore (Logik und Erklärung: syncClient.js)
const client = createSyncClient({ cloud, initialState: loadState(), reducer, normalize, defaultState, newId });

export default function App() {
  const state = useSyncExternalStore(client.subscribe, client.getState);
  const sync = useSyncExternalStore(client.subscribe, client.getStatus);
  const dispatch = client.dispatch;
  useEffect(() => saveState(state), [state]); // lokaler Cache
  useEffect(() => {
    client.start();
    return () => client.stop();
  }, []);
  const [checked, setChecked] = useState(false); // erst nach "Planung abschließen" prüfen
  const unled = unledTrainees(state);
  const fkOpen = unassignedFks(state);
  const problem = unled.length > 0 || fkOpen.length > 0;

  return (
    // Solange der gemeinsame Stand nicht geladen ist, keine Eingaben (sonst würde man auf veralteten lokalen Daten arbeiten)
    <main inert={sync === "laden" ? "" : undefined}>
      <div
        className={`sync sync-${sync}`}
        title={sync === "fehler" ? "Zum Schließen klicken" : "Speicherstatus"}
        onClick={sync === "fehler" ? client.clearError : undefined}
        style={sync === "fehler" ? { cursor: "pointer" } : undefined}
      >
        {{ lokal: "Nur lokal gespeichert", laden: "Lade gemeinsamen Stand …", speichern: "Speichere …", ok: "Gemeinsam gespeichert", fehler: "Eine Änderung konnte NICHT bestätigt werden – Stand wurde neu geladen, bitte prüfen und ggf. wiederholen (Klick schließt die Meldung)", offline: "Keine Verbindung zu Firestore (Datenbank angelegt? Netz/Adblocker?)", regeln: "Zugriff verweigert – Firestore-Regeln prüfen" }[sync]}
      </div>
      {checked && (
        <div className={problem ? "attention" : "attention ok"} role="alert">
          <span>
            {problem ? (
              <>
                {fkOpen.length > 0 && (
                  <div>
                    <b>Achtung:</b> {fkOpen.length} {fkOpen.length === 1 ? "Führungskraft hat" : "Führungskräfte haben"}{" "}
                    noch kein Thema: {fkOpen.map((f) => f.name).join(", ")}
                  </div>
                )}
                {unled.length > 0 && (
                  <div>
                    <b>Achtung:</b> Nicht alle Trainees sind zugeteilt – für ihr Thema ist keine Führungskraft
                    eingeteilt: {unled.map((t) => `${t.name} (${t.thema})`).join(", ")}
                  </div>
                )}
              </>
            ) : (
              <>
                <b>Alles in Ordnung:</b> Alle Führungskräfte haben ein Thema, und jedes Thema mit Trainees hat eine
                Führungskraft.
              </>
            )}
          </span>
          <button onClick={() => setChecked(false)} aria-label="Schließen">
            ✕
          </button>
        </div>
      )}
      <Header state={state} dispatch={dispatch} onFinish={() => setChecked(true)} checked={checked} />

      <h2>1 · Führungskräfte: Thema zuteilen</h2>
      <LeaderBar state={state} dispatch={dispatch} checked={checked} />

      <h2>2 · Trainees: Thema zuteilen</h2>
      <TraineeGroups state={state} dispatch={dispatch} checked={checked} />

      <h2>3 · Ergebnis: Wer wird von wem in welchem Thema trainiert</h2>
      <TopicCards state={state} dispatch={dispatch} checked={checked} />

      <h2>Noch nicht eingeteilt</h2>
      <Unassigned state={state} />

      <h2>Abwesend (nicht in den Summen)</h2>
      <Absent state={state} />

      <Stammdaten state={state} dispatch={dispatch} />
    </main>
  );
}
