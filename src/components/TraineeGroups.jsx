import { Avatar, Masonry, ThemaSelect, colorOf, unledTrainees } from "./common.jsx";

// Schritt 2: Jeder Trainee bekommt in seiner Gruppe ein Thema (oder Fehlt / Nicht bearbeitet / Anwesend)
export default function TraineeGroups({ state, dispatch, checked }) {
  const unled = new Set((checked ? unledTrainees(state) : []).map((t) => t.id));
  const gruppen = [...new Set(state.trainees.map((t) => t.gruppe))];
  return (
    <Masonry
      className="groups"
      items={gruppen}
      weight={(g) => 2 + state.trainees.filter((t) => t.gruppe === g).length}
      minWidth={340}
      gap={12}
      render={(g) => {
        const members = state.trainees.filter((t) => t.gruppe === g);
        const done = members.filter((t) => t.status === "fehlt" || t.thema).length;
        return (
          <div className="gcard" key={g}>
            <h3>
              Gruppe von {g}
              <span className="gcount">
                {done}/{members.length}
              </span>
            </h3>
            {members.map((t) => (
              <div className={"grow" + (t.status === "fehlt" ? " off" : "") + (unled.has(t.id) ? " alert" : "")} key={t.id}>
                <Avatar
                  name={t.name}
                  color={t.thema ? colorOf(state.themen, t.thema) : "var(--muted)"}
                />
                <span className="gname">{t.name}</span>
                <ThemaSelect short themen={state.themen} person={t} list="trainees" dispatch={dispatch} />
              </div>
            ))}
          </div>
        );
      }}
    />
  );
}
