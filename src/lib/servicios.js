import { collection, getDocs, query, where, writeBatch } from "firebase/firestore";
import { db } from "./firebase";

const esPendiente = (i) => i.protocolo !== "Si" && i.protocolo !== "No";

// Una vaca que preña en una ronda no participa de las siguientes: los
// registros de rondas que todavía no ocurrieron (programadas de antemano) se
// borran. Su historial no pierde nada — la preñez queda en la ronda donde
// preñó, y nunca estuvo realmente en la siguiente.
export async function cerrarRondasPendientes({ caravana, campania, excluirId }) {
  const snap = await getDocs(query(collection(db, "iatf"), where("caravana", "==", caravana)));
  const batch = writeBatch(db);
  let n = 0;
  snap.forEach((d) => {
    const i = d.data();
    if (d.id === excluirId || (i.campania || "") !== (campania || "") || !esPendiente(i)) return;
    batch.delete(d.ref);
    n++;
  });
  if (n) await batch.commit();
  return n;
}

// Pasar una vaca directo al toro: las rondas solo programadas se borran, y
// las que ya empezó (dispositivo puesto) pero todavía no llegaron a la
// inseminación / transferencia quedan como "no realizado — pasó al toro",
// para que su historial muestre que entró al protocolo y salió.
export async function pasarAlToro({ caravana, campania, fecha }) {
  const snap = await getDocs(query(collection(db, "iatf"), where("caravana", "==", caravana)));
  const batch = writeBatch(db);
  let n = 0;
  snap.forEach((d) => {
    const i = d.data();
    if ((i.campania || "") !== (campania || "") || i.tipoServicio === "Repaso Toro" || i.resultado !== "⏳") return;
    const fechaServicio = i.tipoServicio === "TE" ? i.fechaTransferencia : i.dia10;
    if (esPendiente(i)) { batch.delete(d.ref); n++; return; }
    if (i.protocolo === "Si" && fechaServicio && fechaServicio >= fecha) {
      batch.update(d.ref, { protocolo: "No", motivoNoIatf: "Pasó directo al toro" });
      n++;
    }
  });
  if (n) await batch.commit();
  return n;
}

export function origenSegunTipo(tipoServicio) {
  if (tipoServicio === "TE") return "TE";
  if (tipoServicio === "Repaso Toro") return "Repaso";
  return "IATF";
}
