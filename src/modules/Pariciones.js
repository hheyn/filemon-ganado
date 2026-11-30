import { useState } from "react";
import { Icono } from "../components/Icon";
import { useCollection } from "../hooks/useCollection";
import { useYearFilter } from "../hooks/useYearFilter";
import { useSorter } from "../hooks/useSorter";
import { YearPills } from "../components/YearPills";
import { Modal } from "../components/Modal";
import { Field, Input, Select, Button, Badge } from "../components/Field";
import { canEdit } from "../lib/permissions";
import { today, daysBetween, formatDisplay } from "../lib/dateUtils";
import { renombrarCaravana } from "../lib/vinculos";
import { categoriaReproTrasParto } from "../lib/constants";

const TIPOS_PARTO = ["Normal", "Distócico", "Cesárea", "Gemelar", "Mortinato"];

const blank = {
  madreCaravana: "",
  fecha: today(),
  tipo: "Normal",
  terneroCar: "",
  terneroSexo: "H",
  pesoNac: "",
  estado: "OK",
  obs: "",
};

// Pariciones: registra partos y automatiza el alta del ternero en Hacienda +
// el cambio de estado de la madre. La eliminación es un soft-delete (queda
// para siempre en el historial, ver plan "Historial permanente") y sólo se
// ofrece, aparte, borrar de verdad al ternero de Hacienda (para corregir
// duplicados de carga, no relacionado con el historial de partos).
export function Pariciones({ animales, addAnimal, removeAnimal, updateAnimal, rol, abrirFicha, user }) {
  const [pariciones, addPar, updatePar, removePar] = useCollection("pariciones", { softDelete: true, auditar: true, user });
  const [, addPesaje] = useCollection("pesajes");

  // --- Destete en bloque ---
  // El destete cierra el ciclo de la cría: queda la fecha y el peso en su
  // ficha (y como pesada, para el historial de peso), y pasa a desmamante.
  const [showDestete, setShowDestete] = useState(false);
  const [desteteFecha, setDesteteFecha] = useState(today());
  const [destetePesos, setDestetePesos] = useState({});
  const [desteteIncluir, setDesteteIncluir] = useState(new Set());
  const [desteteGuardando, setDesteteGuardando] = useState(false);
  const criasSinDestete = animales
    .filter((a) => ["Ternero", "Ternera"].includes(a.categoria) && !a.fechaDestete)
    .sort((a, b) => (a.fechaNac || "").localeCompare(b.fechaNac || ""));
  const abrirDestete = () => {
    setDesteteFecha(today());
    setDestetePesos({});
    setDesteteIncluir(new Set(criasSinDestete.filter((a) => a.fechaNac && daysBetween(today(), a.fechaNac) >= 150).map((a) => a.id)));
    setShowDestete(true);
  };
  const guardarDestete = async () => {
    setDesteteGuardando(true);
    for (const cria of criasSinDestete) {
      if (!desteteIncluir.has(cria.id)) continue;
      const peso = +destetePesos[cria.id] || "";
      await updateAnimal(cria.id, {
        ...cria,
        fechaDestete: desteteFecha,
        pesoDestete: peso,
        categoria: cria.categoria === "Ternera" ? "Desmamante Hembra" : "Desmamante Macho",
      });
      if (peso) await addPesaje({ animalId: cria.id, caravana: cria.caravana, fecha: desteteFecha, peso, tipo: "destete" });
    }
    setDesteteGuardando(false);
    setShowDestete(false);
  };
  const puedeEditar = canEdit(rol, "pariciones");

  const [form, setForm] = useState(blank);
  const [editId, setEditId] = useState(null);
  const [showForm, setShowForm] = useState(false);

  const { anio, setAnio, anos, filtered: parFiltradas } = useYearFilter(pariciones, "fecha");
  const { sortFn, toggleSort, icon, thStyle } = useSorter("fecha");
  const parRows = sortFn(parFiltradas);

  const cerrar = () => {
    setForm(blank);
    setEditId(null);
    setShowForm(false);
  };

  // El parto es la fuente de verdad del origen de la cría: si se corrige la
  // fecha, el peso, la madre o la caravana del ternero en el parto, la ficha
  // de la cría tiene que reflejarlo (antes quedaban dos versiones distintas).
  const sincronizarCria = async (previo, nuevo) => {
    const carVieja = (previo?.terneroCar || "").trim();
    const carNueva = nuevo.terneroCar;
    const cria =
      animales.find((a) => a.caravana === carVieja && (!a.madreCaravana || a.madreCaravana === previo.madreCaravana)) ||
      animales.find((a) => a.caravana === carNueva);
    if (!cria) return;
    const renombra = carNueva && carNueva !== "—" && carNueva !== cria.caravana;
    if (renombra && animales.some((a) => a.id !== cria.id && a.caravana.trim().toLowerCase() === carNueva.toLowerCase())) {
      window.alert(`Ya existe otro animal con caravana "${carNueva}" — la ficha de la cría no se renombró.`);
      return;
    }
    const patch = {
      ...cria,
      caravana: renombra ? carNueva : cria.caravana,
      madreCaravana: nuevo.madreCaravana,
      fechaNac: nuevo.fecha,
      pesoInicial: +nuevo.pesoNac || cria.pesoInicial || "",
    };
    if (["Ternero", "Ternera"].includes(cria.categoria)) patch.categoria = nuevo.terneroSexo === "H" ? "Ternera" : "Ternero";
    await updateAnimal(cria.id, patch);
    if (renombra) await renombrarCaravana(cria.caravana, carNueva, { madre: nuevo.madreCaravana });
  };

  const guardar = async () => {
    if (!form.madreCaravana) return;
    const carCria = (form.terneroCar || "").trim();
    if (editId) {
      const previo = pariciones.find((p) => p.id === editId);
      await updatePar(editId, { ...form, terneroCar: carCria, pesoNac: +form.pesoNac || 0 });
      await sincronizarCria(previo, { ...form, terneroCar: carCria });
      cerrar();
      return;
    }
    // Una caravana de cría repetida (ej. dos partos con la misma provisoria)
    // dejaba al segundo ternero sin ficha propia y al parto apuntando a otro
    // animal — se bloquea acá en vez de descubrirlo después.
    if (carCria && carCria !== "—" && animales.some((a) => a.caravana.trim().toLowerCase() === carCria.toLowerCase())) {
      window.alert(`Ya existe un animal con caravana "${carCria}". Usá otra caravana para la cría.`);
      return;
    }

    await addPar({ ...form, pesoNac: +form.pesoNac || 0 });

    // Auto-agregar ternero a Hacienda si tiene caravana y no es mortinato.
    if (form.tipo !== "Mortinato" && form.terneroCar && form.terneroCar.trim() !== "" && form.terneroCar !== "—") {
      const yaExiste = animales.find(
        (a) => a.caravana.trim().toLowerCase() === form.terneroCar.trim().toLowerCase()
      );
      if (!yaExiste) {
        const madre = animales.find((a) => a.caravana === form.madreCaravana);
        await addAnimal({
          caravana: form.terneroCar.trim(),
          nombre: "",
          categoria: form.terneroSexo === "H" ? "Ternera" : "Ternero",
          lote: "Cbo7",
          ubicacion: madre?.ubicacion || "",
          estado: "OK",
          toroPreñez: "",
          fechaNac: form.fecha,
          madreCaravana: form.madreCaravana,
          padreCaravana: madre?.toroPreñez || "",
          pesoInicial: form.pesoNac || "",
          obs: "Nació " + form.fecha,
        });
      }
    }

    // Auto-cambiar estado de la madre a "Vacía".
    const madre = animales.find((a) => a.caravana === form.madreCaravana);
    if (madre) {
      const patch = { ...madre, categoriaRepro: categoriaReproTrasParto(madre.categoriaRepro), categoria: madre.categoria === "Vaquilla" ? "Vaca" : madre.categoria };
      if (madre.estado === "Preñada" || madre.estado === "Pendiente") Object.assign(patch, { estado: "Vacía", toroPreñez: "" });
      await updateAnimal(madre.id, patch);
    }

    cerrar();
  };

  const abrirEditar = (p) => {
    setForm({ ...blank, ...p, pesoNac: p.pesoNac || "" });
    setEditId(p.id);
    setShowForm(true);
  };

  const eliminar = async (id) => {
    if (!window.confirm("¿Eliminar este parto? Quedará en el historial permanente (no se borra de verdad).")) return;
    const parto = pariciones.find((p) => p.id === id);
    await removePar(id);
    const ternero = animales.find(
      (a) =>
        (parto?.terneroCar && a.caravana === parto.terneroCar) ||
        (a.madreCaravana === parto?.madreCaravana && a.fechaNac === parto?.fecha)
    );
    if (ternero && window.confirm(`¿También eliminar al ternero Car. ${ternero.caravana} de Hacienda? (esto sí lo borra definitivamente, es para corregir una carga duplicada)`)) {
      await removeAnimal(ternero.id);
    }
  };

  const vivos = parFiltradas.filter((p) => p.estado !== "Baja").length;

  return (
    <div>
      <div className="section-hdr">
        <h2><Icono nombre="partos" size={18} /> Pariciones</h2>
        {puedeEditar && (
          <div className="flex" style={{ gap: 6 }}>
          <Button variant="ghost" sm onClick={abrirDestete}><Icono nombre="hembra" size={14} /> Destete</Button>
          <Button variant="prim" sm onClick={() => (showForm ? cerrar() : setShowForm(true))}>
            {showForm ? <Icono nombre="cerrar" size={16} /> : <Icono nombre="agregar" size={16} />}
          </Button>
          </div>
        )}
      </div>
      {showDestete && (
        <Modal onClose={() => setShowDestete(false)} title={<><Icono nombre="hembra" size={14} /> Destete</>} wide>
          <div className="txt-muted mb" style={{ fontSize: 12 }}>
            Vienen tildados los terneros de 5 meses o más. Pesarlos ahora te da el peso al destete y la ganancia diaria de cada uno.
          </div>
          <Field label={<><Icono nombre="fecha" size={14} /> Fecha del destete</>}>
            <Input type="date" value={desteteFecha} onChange={(e) => setDesteteFecha(e.target.value)} />
          </Field>
          {criasSinDestete.length === 0 ? <div className="txt-muted mt">No hay terneros sin destetar.</div> : (
            <div className="tbl-wrap mt" style={{ maxHeight: 380, overflowY: "auto" }}>
              <table>
                <thead><tr><th></th><th>Caravana</th><th>Madre</th><th>Edad</th><th>Peso nac.</th><th>Peso destete (kg)</th></tr></thead>
                <tbody>
                  {criasSinDestete.map((a) => {
                    const incluido = desteteIncluir.has(a.id);
                    const dias = a.fechaNac ? daysBetween(desteteFecha, a.fechaNac) : null;
                    return (
                      <tr key={a.id} style={{ opacity: incluido ? 1 : 0.5 }}>
                        <td><input type="checkbox" checked={incluido} onChange={() => setDesteteIncluir((prev) => { const n = new Set(prev); if (n.has(a.id)) n.delete(a.id); else n.add(a.id); return n; })} /></td>
                        <td><strong>{a.caravana}</strong> <span className="txt-muted">{a.categoria === "Ternera" ? "H" : "M"}</span></td>
                        <td>{a.madreCaravana || "—"}</td>
                        <td>{dias !== null ? `${Math.round(dias / 30.4)} m` : "—"}</td>
                        <td>{a.pesoInicial ? `${a.pesoInicial} kg` : "—"}</td>
                        <td><Input type="number" min="0" style={{ maxWidth: 90 }} disabled={!incluido} value={destetePesos[a.id] || ""} onChange={(e) => setDestetePesos((prev) => ({ ...prev, [a.id]: e.target.value }))} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex mt">
            <Button variant="verde" onClick={guardarDestete} disabled={desteteGuardando || desteteIncluir.size === 0}>
              <Icono nombre="guardar" size={14} /> {desteteGuardando ? "Guardando…" : `Destetar ${desteteIncluir.size} terneros`}
            </Button>
            <Button variant="ghost" sm onClick={() => setShowDestete(false)}>Cancelar</Button>
          </div>
          <div className="tb-meta mt">{formatDisplay(desteteFecha)} · los que no tildes siguen como terneros.</div>
        </Modal>
      )}
      <YearPills anos={anos} anio={anio} setAnio={setAnio} />
      <div className="grid3 mb">
        <div className="statbox" data-icon="🐣">
          <div className="statbox-num">{parFiltradas.length}</div>
          <div className="statbox-lbl">Total partos</div>
        </div>
        <div className="statbox verde" data-icon="✅">
          <div className="statbox-num">{vivos}</div>
          <div className="statbox-lbl">Terneros vivos</div>
        </div>
        <div className="statbox rojo" data-icon="💀">
          <div className="statbox-num">{parFiltradas.length - vivos}</div>
          <div className="statbox-lbl">Bajas neon.</div>
        </div>
      </div>

      {showForm && (
        <Modal onClose={cerrar} title={<><Icono nombre="partos" size={18} /> Registrar Parto</>}>
          <div className="form-row">
            <Field label="Madre car.">
              <Input value={form.madreCaravana} onChange={(e) => setForm({ ...form, madreCaravana: e.target.value })} />
            </Field>
            <Field label="Fecha">
              <Input type="date" value={form.fecha} onChange={(e) => setForm({ ...form, fecha: e.target.value })} />
            </Field>
          </div>
          <div className="form-row">
            <Field label="Tipo">
              <Select options={TIPOS_PARTO} value={form.tipo} onChange={(e) => setForm({ ...form, tipo: e.target.value })} />
            </Field>
            <Field label="Ternero car.">
              <Input value={form.terneroCar} onChange={(e) => setForm({ ...form, terneroCar: e.target.value })} />
            </Field>
          </div>
          <div className="form-row">
            <Field label="Sexo">
              <Select
                options={[{ value: "H", label: "Hembra" }, { value: "M", label: "Macho" }]}
                value={form.terneroSexo}
                onChange={(e) => setForm({ ...form, terneroSexo: e.target.value })}
              />
            </Field>
            <Field label="Peso nac. kg">
              <Input type="number" value={form.pesoNac} onChange={(e) => setForm({ ...form, pesoNac: e.target.value })} />
            </Field>
          </div>
          <div className="form-row">
            <Field label="Estado ternero">
              <Select options={["OK", "Baja"]} value={form.estado} onChange={(e) => setForm({ ...form, estado: e.target.value })} />
            </Field>
            <Field label="Obs.">
              <Input value={form.obs} onChange={(e) => setForm({ ...form, obs: e.target.value })} />
            </Field>
          </div>
          <div className="flex mt">
            <Button variant="verde" onClick={guardar}><Icono nombre="guardar" size={16} /> {editId ? "Guardar cambios" : "Guardar"}</Button>
            <Button variant="ghost" sm onClick={cerrar}>Cancelar</Button>
          </div>
        </Modal>
      )}

      <div className="card">
        <div className="tbl-wrap">
          <table>
            <thead>
              <tr>
                <th style={thStyle("madreCaravana")} onClick={() => toggleSort("madreCaravana")}>Madre{icon("madreCaravana")}</th>
                <th style={thStyle("fecha")} onClick={() => toggleSort("fecha")}>Fecha{icon("fecha")}</th>
                <th>Tipo</th>
                <th style={thStyle("terneroSexo")} onClick={() => toggleSort("terneroSexo")}>Sex.{icon("terneroSexo")}</th>
                <th>Kg</th>
                <th>Ternero</th>
                <th style={thStyle("estado")} onClick={() => toggleSort("estado")}>Est.{icon("estado")}</th>
                {puedeEditar && <th></th>}
              </tr>
            </thead>
            <tbody>
              {parRows.map((p) => {
                const madre = animales.find((a) => a.caravana === p.madreCaravana);
                const ternero = animales.find((a) => a.madreCaravana === p.madreCaravana && a.fechaNac === p.fecha);
                return (
                  <tr key={p.id}>
                    <td>
                      {madre ? (
                        <button
                          className="btn btn-ghost btn-sm"
                          style={{ padding: "2px 8px", fontWeight: 700, fontSize: 12 }}
                          onClick={() => abrirFicha(madre.caravana)}
                        >
                          {p.madreCaravana}
                        </button>
                      ) : (
                        <strong>{p.madreCaravana}</strong>
                      )}
                    </td>
                    <td style={{ fontSize: 11 }}>{p.fecha}</td>
                    <td>
                      <Badge tone={p.tipo === "Normal" ? "verde" : p.tipo === "Mortinato" ? "rojo" : "paja"} style={{ fontSize: 9 }}>
                        {p.tipo}
                      </Badge>
                    </td>
                    <td>{p.terneroSexo === "H" ? <Icono nombre="hembra" size={14} /> : <Icono nombre="macho" size={14} />}</td>
                    <td>{p.pesoNac > 0 ? p.pesoNac : <span className="txt-muted">—</span>}</td>
                    <td style={{ fontSize: 11, fontWeight: 600 }}>
                      {ternero ? (
                        <button
                          className="btn btn-ghost btn-sm"
                          style={{ padding: "2px 6px", fontSize: 11, fontWeight: 700 }}
                          onClick={() => abrirFicha(ternero.caravana)}
                        >
                          <Icono nombre="hacienda" size={12} /> {ternero.caravana}
                        </button>
                      ) : p.terneroCar && p.terneroCar !== "—" && p.terneroCar.trim() !== "" ? (
                        <span><Icono nombre="hacienda" size={12} /> {p.terneroCar}</span>
                      ) : (
                        <span className="txt-muted">—</span>
                      )}
                    </td>
                    <td>
                      <Badge tone={p.estado === "Baja" ? "rojo" : "verde"} style={{ fontSize: 9 }}>{p.estado}</Badge>
                    </td>
                    {puedeEditar && (
                      <td style={{ display: "flex", gap: 4 }}>
                        <button className="btn btn-ghost btn-sm" style={{ fontSize: 12, padding: "3px 8px" }} onClick={() => abrirEditar(p)}><Icono nombre="editar" size={14} /></button>
                        <button className="btn btn-rojo btn-sm" onClick={() => eliminar(p.id)}><Icono nombre="eliminar" size={14} /></button>
                      </td>
                    )}
                  </tr>
                );
              })}
              {!parRows.length && (
                <tr>
                  <td colSpan={puedeEditar ? 8 : 7} className="txt-muted" style={{ textAlign: "center", padding: 12 }}>
                    Sin partos registrados para {anio}.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
