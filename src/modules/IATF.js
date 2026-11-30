import { useState, useEffect } from "react";
import { serverTimestamp } from "firebase/firestore";
import { useCollection } from "../hooks/useCollection";
import { useSorter } from "../hooks/useSorter";
import { Modal } from "../components/Modal";
import { Icono } from "../components/Icon";
import { Field, Input, Select, Button, Badge } from "../components/Field";
import { LOTES, TIPOS_SERVICIO, RONDAS_SUGERIDAS, ESTADOS_SERVICIO, MOTIVOS_NO_SERVICIO, CATEGORIAS_REPRO, categoriaReproDe, C } from "../lib/constants";
import { canEdit } from "../lib/permissions";
import { formatDisplay, addDays, today } from "../lib/dateUtils";
import { cerrarRondasPendientes, pasarAlToro, origenSegunTipo } from "../lib/servicios";

// Protocolo estándar de sincronización (dispositivo 8 días): día8 = retiro
// del dispositivo, día10 = IATF a tiempo fijo (48-56h post-retiro). Para TE
// el dispositivo se maneja igual (día8), pero la transferencia del embrión
// se hace 7 días post-ovulación fija (~día17), no en el día10 de la IATF —
// por eso el campo que se completa cambia según tipoServicio.
function autocompletarProtocolo(dia0, tipoServicio) {
  // Al cambiar el tipo de servicio hay que borrar los campos del tipo
  // anterior, no solo completar los nuevos — si una vaca pasa de TE a IATF
  // (o viceversa) sin esto, quedan fechaTransferencia/donante o día10
  // pegados de la asignación vieja, y el reporte los sigue mostrando como
  // si fueran válidos para el tipo de servicio actual.
  const limpiar = tipoServicio === "TE" ? { dia10: "" } : { fechaTransferencia: "", donante: "" };
  if (!dia0) return limpiar;
  return tipoServicio === "TE"
    ? { ...limpiar, dia8: addDays(dia0, 8), fechaTransferencia: addDays(dia0, 17) }
    : { ...limpiar, dia8: addDays(dia0, 8), dia10: addDays(dia0, 10) };
}

// Toros de partida — coinciden con los que ya se usan en la estancia.
// El catálogo real vive en la colección Firestore `toros`; esta lista es el
// fallback/base que siempre está disponible aunque la colección esté vacía.
const TOROS_DEFAULT = ["Nando", "Fokker", "Eficaz", "Campero", "Tabasco", "Toro propio"];

// Motivo de "vacía" — separado de Obs. para que quede como dato estructurado
// (filtrable/reportable) y no como texto libre que cada uno escribe distinto.
const MOTIVOS_VACIA = [
  "No repitió celo (vacía real)",
  "Repitió celo",
  "Reabsorción embrionaria",
  "Aborto",
  "Eco/tacto tardío impreciso",
];

const NUEVA_RONDA = "__nueva__";
const anioActual = new Date().getFullYear();
const CAMPANIA_DEFAULT = `${anioActual}-${anioActual + 1}`;

// Campos de protocolo compartidos por "Candidatas" y "Cargar por lote" — el
// mismo bloque (toro/día0/día8 + lo específico de TE) aparece en ambos flujos
// de alta masiva, la única diferencia es de dónde sale la lista de animales.
function CamposServicio({ shared, setShared, toros }) {
  return (
    <>
      <div className="form-row">
        <Field label="Tipo de servicio">
          <Select options={TIPOS_SERVICIO} value={shared.tipoServicio} onChange={(e) => setShared({ ...shared, tipoServicio: e.target.value, ...autocompletarProtocolo(shared.dia0, e.target.value) })} />
        </Field>
        <Field label={shared.tipoServicio === "TE" ? <><Icono nombre="servicios" size={14} /> Toro/pajuela del embrión</> : <><Icono nombre="toro" size={14} /> Toro</>}>
          <Select options={toros} value={shared.toro} onChange={(e) => setShared({ ...shared, toro: e.target.value })} />
        </Field>
      </div>
      <div className="form-row">
        <Field label={<><Icono nombre="fecha" size={14} /> {shared.tipoServicio === "TE" ? "Día 0 (sincronización receptora)" : "Día 0"}</>}>
          <Input type="date" value={shared.dia0} onChange={(e) => setShared({ ...shared, dia0: e.target.value, ...autocompletarProtocolo(e.target.value, shared.tipoServicio) })} />
        </Field>
        <Field label={<><Icono nombre="fecha" size={14} /> {shared.tipoServicio === "TE" ? "Día 8 (retiro receptora)" : "Día 8"}</>}>
          <Input type="date" value={shared.dia8} onChange={(e) => setShared({ ...shared, dia8: e.target.value })} />
        </Field>
      </div>
      {shared.tipoServicio === "TE" ? (
        <div className="form-row">
          <Field label="Vaca donante (genética de origen)">
            <Input value={shared.donante} onChange={(e) => setShared({ ...shared, donante: e.target.value })} />
          </Field>
          <Field label={<><Icono nombre="fecha" size={14} /> Fecha de transferencia</>}>
            <Input type="date" value={shared.fechaTransferencia} onChange={(e) => setShared({ ...shared, fechaTransferencia: e.target.value })} />
          </Field>
        </div>
      ) : (
        <div className="form-row">
          <Field label={<><Icono nombre="fecha" size={14} /> Día 10 (inseminación)</>}>
            <Input type="date" value={shared.dia10} onChange={(e) => setShared({ ...shared, dia10: e.target.value })} />
          </Field>
          <div />
        </div>
      )}
    </>
  );
}

// Un registro `iatf` viejo (pre-rondas) no tiene el campo `ronda` — se trata
// como "IATF-1" (primera/única ronda de esa campaña) en vez de mostrarlo
// vacío o romper la UI (ver plan: "todo campo nuevo... con fallback").
function rondaDe(i) {
  return i.ronda || "IATF-1";
}

function tipoDe(i) {
  return i.tipoServicio || "IATF";
}

// Normaliza para elegir color de badge — tolera la casing vieja "Repaso toro".
function tipoTone(tipo) {
  const t = (tipo || "IATF").toLowerCase();
  if (t === "te") return "badge-rojo";
  if (t.includes("repaso")) return "badge-paja";
  return "badge-cielo";
}

export function IATF({ animales, updateAnimal, rol, abrirFicha, user }) {
  const puedeEditar = canEdit(rol, "iatf");

  const [iatfD, addIatfDoc, updateIatfDoc, removeIatf] = useCollection("iatf", { auditar: true, user });
  // Cada servicio guarda la categoría reproductiva que la vaca tenía en esa
  // campaña: si después pare y pasa de categoría, los números de esta
  // campaña no se mueven.
  const addIatf = (data) => addIatfDoc({ categoriaRepro: categoriaReproDe(animales.find((a) => a.caravana === data.caravana)), ...data });
  const iatf = iatfD || [];
  const [torosD, addToroD, , removeToroD] = useCollection("toros");
  const torosDB = torosD || [];

  const torosExtra = torosDB.map((t) => t.nombre).filter((n) => !TOROS_DEFAULT.includes(n));
  const toros = [...TOROS_DEFAULT, ...torosExtra];

  const blank = {
    caravana: "", lote: "General", campania: "", ronda: "IATF-1",
    apta: "Apta", protocolo: "Pendiente", motivoNoIatf: "", tipoServicio: "IATF", toro: "",
    dia0: "", dia8: "", dia10: "",
    donante: "", fechaTransferencia: "",
    resultado: "⏳", origenPreniez: "", motivoVacia: "", obs: "",
  };

  const [showForm, setShowForm] = useState(false);
  const [editandoId, setEditandoId] = useState(null);
  const [form, setForm] = useState(blank);
  const [rondaEsNueva, setRondaEsNueva] = useState(false);
  const [nuevoToro, setNuevoToro] = useState("");
  const [showAddToro, setShowAddToro] = useState(false);
  // Gestión de toros como su propia pantalla — antes solo se podía agregar
  // un toro nuevo abriendo el formulario de servicio y tocando un "+"
  // escondido ahí adentro; ahora también hay una entrada directa y visible.
  const [showToros, setShowToros] = useState(false);
  const [nuevoToroModal, setNuevoToroModal] = useState("");

  const [loteF, setLoteF] = useState("Todos");
  const campanias = [...new Set(iatf.map((i) => i.campania || "2025"))].sort((a, b) => b.localeCompare(a));
  const [campaniaF, setCampaniaF] = useState("Todas");
  useEffect(() => {
    // Recién cuando llegan los datos de Firestore elegimos la campaña más
    // reciente como default (antes de eso `campanias` está vacío).
    if (campaniaF === "Todas" && campanias.length > 0) setCampaniaF(campanias[0]);
  }, [campanias.join(",")]);

  const { sortFn, toggleSort, icon, thStyle } = useSorter("caravana");

  const rowsF = (loteF === "Todos" ? iatf : iatf.filter((i) => i.lote === loteF))
    .filter((i) => campaniaF === "Todas" || (i.campania || "2025") === campaniaF);
  const rows = sortFn(rowsF);

  // --- Resumen por VACA (no por registro: cada ronda es un registro aparte,
  // así que una vaca en IATF-1 e IATF-2 aparece dos veces en la tabla) ---
  const vacasRows = [...new Set(rows.map((r) => r.caravana))];
  const regsDe = (c) => rows.filter((r) => r.caravana === c);
  const entoradasRows = vacasRows.filter((c) => regsDe(c).some((r) => r.protocolo !== "No" || r.resultado === "✅"));
  const prenadasRows = entoradasRows.filter((c) => regsDe(c).some((r) => r.resultado === "✅"));
  const resumenVacas = {
    total: vacasRows.length,
    entoradas: entoradasRows.length,
    fuera: vacasRows.length - entoradasRows.length,
    prenadas: prenadasRows.length,
    porcentaje: entoradasRows.length ? Math.round((prenadasRows.length / entoradasRows.length) * 100) : 0,
    sinResultado: entoradasRows.filter((c) => !prenadasRows.includes(c) && regsDe(c).some((r) => r.protocolo !== "No" && r.resultado === "⏳")).length,
  };
  const resumenRondas = [...new Set(rows.map((r) => `${r.campania || "2025"}|${rondaDe(r)}`))]
    .map((k) => {
      const [camp, ronda] = k.split("|");
      const rs = rows.filter((r) => (r.campania || "2025") === camp && rondaDe(r) === ronda);
      const servidas = rs.filter((r) => r.protocolo === "Si");
      return {
        ronda: campaniaF === "Todas" ? `${camp} · ${ronda}` : ronda,
        tipo: tipoDe(rs[0]),
        inicio: rs.map((r) => r.dia0).filter(Boolean).sort()[0] || "",
        vacas: new Set(rs.map((r) => r.caravana)).size,
        salieron: rs.filter((r) => r.protocolo === "No").length,
        servidas: servidas.length,
        porServir: rs.filter((r) => r.protocolo !== "Si" && r.protocolo !== "No").length,
        diagnosticadas: servidas.filter((r) => r.resultado !== "⏳").length,
        prenadas: servidas.filter((r) => r.resultado === "✅").length,
        perdidas: servidas.filter((r) => r.resultado === "❌" && ["Aborto", "Reabsorción embrionaria"].includes(r.motivoVacia)).length,
        porCat: Object.fromEntries(CATEGORIAS_REPRO.map((cat) => {
          const d = servidas.filter((r) => r.resultado !== "⏳" && (r.categoriaRepro || categoriaReproDe(animales.find((a) => a.caravana === r.caravana))) === cat);
          return [cat, { diag: d.length, pren: d.filter((r) => r.resultado === "✅").length }];
        })),
      };
    })
    .sort((a, b) => (a.inicio || "9").localeCompare(b.inicio || "9"));

  // --- Catálogo de toros ---
  const agregarToro = async () => {
    const t = nuevoToro.trim();
    if (!t || toros.includes(t)) return;
    await addToroD({ nombre: t });
    setForm((f) => ({ ...f, toro: t }));
    setNuevoToro("");
    setShowAddToro(false);
  };
  const eliminarToro = async (nombre) => {
    if (TOROS_DEFAULT.includes(nombre)) return;
    const doc = torosDB.find((t) => t.nombre === nombre);
    if (doc) await removeToroD(doc.id);
  };
  const agregarToroModal = async () => {
    const t = nuevoToroModal.trim();
    if (!t || toros.includes(t)) return;
    await addToroD({ nombre: t });
    setNuevoToroModal("");
  };

  // --- Sync del estado del animal en Hacienda (comportamiento legacy 1:1) ---
  const sincronizarAnimal = async (f) => {
    const animal = animales.find((a) => a.caravana === f.caravana);
    if (!animal) return;
    if (f.resultado === "✅") {
      await updateAnimal(animal.id, { ...animal, estado: "Preñada", toroPreñez: f.toro });
    } else if (f.resultado === "❌") {
      await updateAnimal(animal.id, { ...animal, estado: "Vacía", toroPreñez: "" });
    }
    // ⏳ = sin cambio
  };

  const cancelar = () => {
    setForm(blank);
    setEditandoId(null);
    setShowForm(false);
    setRondaEsNueva(false);
  };

  const guardar = async () => {
    if (!form.caravana) return;
    const data = { ...form, ronda: form.ronda || "IATF-1" };
    let id = editandoId;
    if (editandoId) {
      await updateIatfDoc(editandoId, data);
    } else {
      id = (await addIatf({ ...data, creadoEn: serverTimestamp() })).id;
    }
    await sincronizarAnimal(data);
    if (data.resultado === "✅") {
      await cerrarRondasPendientes({ caravana: data.caravana, campania: data.campania, rondaPrenez: data.ronda, excluirId: id });
    }
    cancelar();
  };

  // --- Diagnóstico de preñez en bloque (ecografía en la manga) ---
  const [showDiag, setShowDiag] = useState(false);
  const [diagRonda, setDiagRonda] = useState("");
  const [diagFecha, setDiagFecha] = useState(today());
  const [diagMarcas, setDiagMarcas] = useState({});
  const [diagGuardando, setDiagGuardando] = useState(false);

  const campaniaDiag = campaniaF !== "Todas" ? campaniaF : campanias[0];
  // Solo vacas efectivamente servidas en la ronda y sin diagnóstico todavía.
  const porDiagnosticar = iatf.filter((i) => (i.campania || "") === campaniaDiag && i.protocolo === "Si" && i.resultado === "⏳");
  const rondasDiag = [...new Set(porDiagnosticar.map(rondaDe))];
  const filasDiag = sortFn(porDiagnosticar.filter((i) => rondaDe(i) === diagRonda));

  const abrirDiagnostico = () => {
    setDiagRonda(rondasDiag[0] || "");
    setDiagFecha(today());
    setDiagMarcas({});
    setShowDiag(true);
  };

  const marcar = (id, cambios) => setDiagMarcas((prev) => ({ ...prev, [id]: { ...prev[id], ...cambios } }));

  const guardarDiagnostico = async () => {
    setDiagGuardando(true);
    for (const reg of filasDiag) {
      const m = diagMarcas[reg.id];
      if (!m?.resultado) continue;
      const cambios = {
        resultado: m.resultado,
        origenPreniez: m.resultado === "✅" ? origenSegunTipo(reg.tipoServicio) : "",
        motivoVacia: m.resultado === "❌" ? (m.motivoVacia || "") : "",
        fechaDiagnostico: diagFecha,
      };
      await updateIatfDoc(reg.id, cambios);
      await sincronizarAnimal({ ...reg, ...cambios });
      if (m.resultado === "✅") {
        await cerrarRondasPendientes({ caravana: reg.caravana, campania: reg.campania, rondaPrenez: rondaDe(reg), excluirId: reg.id });
      }
    }
    setDiagGuardando(false);
    setShowDiag(false);
  };
  const marcadas = filasDiag.filter((r) => diagMarcas[r.id]?.resultado);

  // --- Fechas de una ronda entera (cambios de calendario) ---
  // Mover el día 0 recalcula el protocolo de las vacas todavía no servidas;
  // las ya servidas conservan sus fechas reales (son historia), y a todas se
  // les puede fijar la fecha de ecografía que decida el veterinario.
  const [showFechas, setShowFechas] = useState(false);
  const [fRonda, setFRonda] = useState("");
  const [fDia0, setFDia0] = useState("");
  const [fEco, setFEco] = useState("");
  const [fGuardando, setFGuardando] = useState(false);
  const rondasCamp = [...new Set(iatf.filter((i) => (i.campania || "") === campaniaDiag).map(rondaDe))];
  const regsRonda = iatf.filter((i) => (i.campania || "") === campaniaDiag && rondaDe(i) === fRonda);
  const pendRonda = regsRonda.filter((i) => i.protocolo !== "Si" && i.protocolo !== "No");
  const tipoRonda = regsRonda[0]?.tipoServicio || "IATF";
  const elegirRondaFechas = (r) => {
    const rs = iatf.filter((i) => (i.campania || "") === campaniaDiag && rondaDe(i) === r);
    setFRonda(r);
    setFDia0(rs.map((i) => i.dia0).filter(Boolean).sort()[0] || "");
    setFEco(rs.map((i) => i.fechaEcografiaPrevista).filter(Boolean).sort()[0] || "");
  };
  const abrirFechas = () => { elegirRondaFechas(rondasCamp[0] || ""); setShowFechas(true); };
  const guardarFechas = async () => {
    setFGuardando(true);
    const protocoloNuevo = { dia0: fDia0, ...autocompletarProtocolo(fDia0, tipoRonda) };
    delete protocoloNuevo.donante;
    for (const r of regsRonda) {
      const esPend = r.protocolo !== "Si" && r.protocolo !== "No";
      const cambios = { fechaEcografiaPrevista: fEco || "" };
      if (esPend && fDia0 && tipoRonda !== "Repaso Toro") Object.assign(cambios, protocoloNuevo);
      await updateIatfDoc(r.id, cambios);
    }
    setFGuardando(false);
    setShowFechas(false);
  };

  // --- Entrada al toro (repaso) ---
  // Una vaca ya preñada en la campaña no entra al repaso (va con el toro pero
  // no se la está sirviendo); tampoco se duplica si ya tiene su repaso cargado.
  const torosRodeo = animales.filter((a) => a.categoria === "Toro").map((a) => a.caravana);
  const [showToro, setShowToro] = useState(false);
  const [toroFecha, setToroFecha] = useState(today());
  const [toroNombre, setToroNombre] = useState("");
  const [toroMarcadas, setToroMarcadas] = useState(new Set());
  const [toroGuardando, setToroGuardando] = useState(false);
  const regsCamp = iatf.filter((i) => (i.campania || "") === campaniaDiag);
  const loteDe = (car) => animales.find((a) => a.caravana === car)?.lote || regsCamp.find((i) => i.caravana === car)?.lote || "";
  const porCaravana = (a, b) => a.caravana.localeCompare(b.caravana, undefined, { numeric: true });
  // Tres grupos, para no sacar a nadie de un protocolo por error:
  //  - "libres": en la campaña, sin preñar, sin rondas pendientes (vacías de
  //    la eco, reabsorciones, no aptas) → van tildadas.
  //  - "enProtocolo": tienen una ronda todavía sin inseminar/transferir →
  //    destildadas; si se tildan, esa ronda se cancela ("pasó al toro").
  //  - "sinServicio": vientres que no entraron a ningún protocolo de la
  //    campaña (ej. no aptas por estado corporal) → destildadas.
  const toroGrupos = (() => {
    const libres = [], enProtocolo = [];
    const cars = [...new Set(regsCamp.filter((i) => i.protocolo !== "No" || i.resultado === "✅").map((i) => i.caravana))];
    for (const car of cars) {
      const rs = regsCamp.filter((i) => i.caravana === car);
      if (rs.some((i) => i.resultado === "✅") || rs.some((i) => i.tipoServicio === "Repaso Toro")) continue;
      const pend = rs.filter((i) => i.tipoServicio !== "Repaso Toro" && i.resultado === "⏳" && i.protocolo !== "No" && (i.protocolo !== "Si" || ((i.tipoServicio === "TE" ? i.fechaTransferencia : i.dia10) || "") >= toroFecha));
      const ult = [...rs].filter((i) => i.resultado === "❌").pop();
      const v = { caravana: car, lote: loteDe(car), detalle: pend.length ? pend.map(rondaDe).join(", ") : ult ? `${rondaDe(ult)}: ${ult.motivoVacia || "vacía"}` : "Sin diagnóstico" };
      (pend.length ? enProtocolo : libres).push(v);
    }
    // También las que solo tienen registros "No" (no aptas en todas sus rondas).
    const conRegistro = new Set(regsCamp.map((i) => i.caravana));
    const soloNoFilas = [];
    const soloNo = [...conRegistro].filter((car) => !cars.includes(car));
    for (const car of soloNo) {
      if (regsCamp.some((i) => i.caravana === car && i.tipoServicio === "Repaso Toro")) continue;
      const r = regsCamp.find((i) => i.caravana === car);
      soloNoFilas.push({ caravana: car, lote: loteDe(car), detalle: `No entró: ${r.motivoNoIatf || "no apta"}`, sinServicio: true });
    }
    const sinServicio = animales
      .filter((a) => ["Vaca", "Vaquilla"].includes(a.categoria) && a.estado !== "Preñada" && !conRegistro.has(a.caravana))
      .map((a) => ({ caravana: a.caravana, lote: a.lote || "", detalle: categoriaReproDe(a), sinServicio: true }));
    return { libres: libres.sort(porCaravana), enProtocolo: enProtocolo.sort(porCaravana), sinServicio: [...soloNoFilas, ...sinServicio].sort(porCaravana) };
  })();
  const candidatasToro = [...toroGrupos.libres, ...toroGrupos.enProtocolo, ...toroGrupos.sinServicio];
  const abrirToro = () => {
    setToroFecha(today());
    setToroNombre(torosRodeo[0] || "");
    setToroMarcadas(new Set(toroGrupos.libres.map((v) => v.caravana)));
    setShowToro(true);
  };
  const toggleToro = (car) => setToroMarcadas((prev) => { const n = new Set(prev); if (n.has(car)) n.delete(car); else n.add(car); return n; });
  const guardarToro = async () => {
    setToroGuardando(true);
    for (const v of candidatasToro) {
      if (!toroMarcadas.has(v.caravana)) continue;
      await addIatf({
        creadoEn: serverTimestamp(), caravana: v.caravana, lote: v.lote, campania: campaniaDiag,
        ronda: "Repaso Toro", tipoServicio: "Repaso Toro", toro: toroNombre,
        dia0: toroFecha, dia8: "", dia10: "", donante: "", fechaTransferencia: "",
        apta: "Apta", protocolo: "Si", motivoNoIatf: "", resultado: "⏳", origenPreniez: "", motivoVacia: "",
        obs: `Entrada al toro ${toroNombre} el ${formatDisplay(toroFecha)}${v.sinServicio ? " — no entró a ningún protocolo (IATF/TE) en la campaña" : ""}`,
      });
      if (!v.sinServicio) await pasarAlToro({ caravana: v.caravana, campania: campaniaDiag, fecha: toroFecha });
    }
    setToroGuardando(false);
    setShowToro(false);
  };

  // --- Servicio realizado en bloque (día de la IATF / de la transferencia) ---
  const [showReal, setShowReal] = useState(false);
  const [realRonda, setRealRonda] = useState("");
  const [realExcluidas, setRealExcluidas] = useState(new Set());
  const [realGuardando, setRealGuardando] = useState(false);
  const pendientesServicio = iatf.filter((i) => (i.campania || "") === campaniaDiag && (i.protocolo === "Pendiente" || !i.protocolo) && i.apta === "Apta");
  const rondasReal = [...new Set(pendientesServicio.map(rondaDe))];
  const filasReal = sortFn(pendientesServicio.filter((i) => rondaDe(i) === realRonda));
  const abrirRealizado = () => {
    setRealRonda(rondasReal[0] || "");
    setRealExcluidas(new Set());
    setShowReal(true);
  };
  const guardarRealizado = async () => {
    setRealGuardando(true);
    for (const r of filasReal) {
      if (!realExcluidas.has(r.id)) await updateIatfDoc(r.id, { protocolo: "Si" });
    }
    setRealGuardando(false);
    setShowReal(false);
  };

  const eliminar = async (id) => {
    if (window.confirm("¿Eliminar este registro?")) await removeIatf(id);
  };

  const abrirEditar = (i) => {
    setForm({ ...blank, ...i, ronda: rondaDe(i), tipoServicio: tipoDe(i) });
    setEditandoId(i.id);
    setRondaEsNueva(false);
    setShowForm(true);
  };

  // Opciones de ronda para el formulario: sugeridas + las ya usadas en esta
  // campaña + la actual del registro en edición (si no estuviera en ninguna
  // de las anteriores) — así el usuario puede reusar el nombre de una ronda
  // anterior sin volver a tipearlo.
  const rondasDeLaCampania = [...new Set(
    iatf.filter((i) => (i.campania || "") === (form.campania || "")).map(rondaDe)
  )];
  const rondaOptions = [...new Set([...RONDAS_SUGERIDAS, ...rondasDeLaCampania, form.ronda].filter(Boolean))];

  const esTE = form.tipoServicio === "TE";

  // --- Candidatas a repaso/resincronización ---
  const [showCandidatas, setShowCandidatas] = useState(false);
  const [candCampania, setCandCampania] = useState("");
  const [candRonda, setCandRonda] = useState("Resincro-TE");
  const [candRondaNuevaTxt, setCandRondaNuevaTxt] = useState("");
  const [candExcluidos, setCandExcluidos] = useState(new Set());
  const [candShared, setCandShared] = useState({
    tipoServicio: "IATF", toro: "", dia0: "", dia8: "", dia10: "",
    donante: "", fechaTransferencia: "", obs: "",
  });

  const abrirCandidatas = () => {
    const camp = campaniaF !== "Todas" ? campaniaF : (campanias[0] || "");
    setCandCampania(camp);
    const usadasEnCamp = new Set(iatf.filter((i) => (i.campania || "2025") === camp).map(rondaDe));
    const sugeridaLibre = RONDAS_SUGERIDAS.find((r) => !usadasEnCamp.has(r)) || "Resincro-TE";
    setCandRonda(sugeridaLibre);
    setCandRondaNuevaTxt("");
    setCandExcluidos(new Set());
    setCandShared({ tipoServicio: "IATF", toro: "", dia0: "", dia8: "", dia10: "", donante: "", fechaTransferencia: "", obs: "" });
    setShowCandidatas(true);
  };

  const rondaFinalCandidatas = candRonda === NUEVA_RONDA ? candRondaNuevaTxt.trim() : candRonda;

  // --- Cargar servicio inicial por lote(s) ---
  // A diferencia de "Candidatas" (que parte de registros iatf previos), esto
  // arma los primeros registros de una campaña a partir de Hacienda: elegís
  // uno o más lotes, se listan las vacas/vaquillas de esos lotes, y se puede
  // destildar animales puntuales antes de crear el servicio (para no incluir
  // una vaca que no corresponde este año, sin tener que armar un lote aparte).
  const [showPorLote, setShowPorLote] = useState(false);
  const [porLoteLotes, setPorLoteLotes] = useState(new Set());
  const [porLoteExcluidos, setPorLoteExcluidos] = useState(new Set());
  const [porLoteRondaTxt, setPorLoteRondaTxt] = useState("IATF-1");
  const [porLoteShared, setPorLoteShared] = useState({
    campania: CAMPANIA_DEFAULT, tipoServicio: "IATF", toro: "",
    dia0: "", dia8: "", dia10: "", donante: "", fechaTransferencia: "",
  });

  const abrirPorLote = () => {
    setPorLoteLotes(new Set());
    setPorLoteExcluidos(new Set());
    setPorLoteRondaTxt("IATF-1");
    setPorLoteShared({ campania: CAMPANIA_DEFAULT, tipoServicio: "IATF", toro: "", dia0: "", dia8: "", dia10: "", donante: "", fechaTransferencia: "" });
    setShowPorLote(true);
  };

  const toggleLotePorLote = (lote) => {
    setPorLoteLotes((prev) => {
      const next = new Set(prev);
      if (next.has(lote)) next.delete(lote); else next.add(lote);
      return next;
    });
  };

  const animalesPorLote = animales.filter((a) => ["Vaca", "Vaquilla"].includes(a.categoria) && porLoteLotes.has(a.lote));

  const toggleExcluidoPorLote = (caravana) => {
    setPorLoteExcluidos((prev) => {
      const next = new Set(prev);
      if (next.has(caravana)) next.delete(caravana); else next.add(caravana);
      return next;
    });
  };

  const seleccionadosPorLote = animalesPorLote.filter((a) => !porLoteExcluidos.has(a.caravana));

  const crearServicioPorLote = async () => {
    const ronda = porLoteRondaTxt.trim();
    if (!ronda || seleccionadosPorLote.length === 0) return;
    await Promise.all(seleccionadosPorLote.map((a) => addIatf({
      creadoEn: serverTimestamp(),
      caravana: a.caravana,
      lote: a.lote,
      campania: porLoteShared.campania,
      ronda,
      apta: "Apta",
      protocolo: porLoteShared.tipoServicio === "Repaso Toro" ? "Si" : "Pendiente",
      tipoServicio: porLoteShared.tipoServicio,
      toro: porLoteShared.toro,
      dia0: porLoteShared.dia0,
      dia8: porLoteShared.dia8,
      dia10: porLoteShared.dia10,
      donante: porLoteShared.donante,
      fechaTransferencia: porLoteShared.fechaTransferencia,
      resultado: "⏳",
      origenPreniez: "",
      obs: `Carga inicial por lote — ${[...porLoteLotes].join(", ")}`,
    })));
    setShowPorLote(false);
  };

  // Candidatas = registros de la campaña elegida, de CUALQUIER ronda distinta
  // a la ronda nueva que se va a crear, con resultado ❌ o ⏳ (no preñada
  // todavía). Si un animal aparece en más de un registro anterior, se
  // conserva el más reciente por `creadoEn` real (no por orden de array,
  // que Firestore no garantiza) — los registros viejos sin `creadoEn` se
  // tratan como los más antiguos posibles, nunca ganan un desempate.
  const millisDe = (i) => i?.creadoEn?.seconds ? i.creadoEn.seconds * 1000 : 0;
  const candidatosRaw = iatf.filter(
    (i) => (i.campania || "2025") === candCampania && rondaDe(i) !== rondaFinalCandidatas &&
      (i.resultado === "❌" || i.resultado === "⏳")
  ).sort((a, b) => millisDe(a) - millisDe(b));
  const candMap = new Map();
  candidatosRaw.forEach((i) => candMap.set(i.caravana, i));
  const candidatos = [...candMap.values()];
  const candSeleccionados = candidatos.filter((c) => !candExcluidos.has(c.id));

  const rondasEnCandCampania = [...new Set(iatf.filter((i) => (i.campania || "2025") === candCampania).map(rondaDe))];
  const candRondaOptions = [...new Set([...RONDAS_SUGERIDAS, ...rondasEnCandCampania])];

  const toggleCand = (id) => {
    setCandExcluidos((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const crearRondaSiguiente = async () => {
    const ronda = rondaFinalCandidatas;
    if (!ronda || candSeleccionados.length === 0) return;
    await Promise.all(candSeleccionados.map((c) => addIatf({
      creadoEn: serverTimestamp(),
      caravana: c.caravana,
      lote: c.lote || "General",
      campania: candCampania,
      ronda,
      apta: "Apta",
      protocolo: candShared.tipoServicio === "Repaso Toro" ? "Si" : "Pendiente",
      tipoServicio: candShared.tipoServicio,
      toro: candShared.toro,
      dia0: candShared.dia0,
      dia8: candShared.dia8,
      dia10: candShared.dia10,
      donante: candShared.donante,
      fechaTransferencia: candShared.fechaTransferencia,
      resultado: "⏳",
      origenPreniez: "",
      obs: `Generado desde "Candidatas" — ronda anterior: ${rondaDe(c)} (resultado: ${c.resultado})`,
    })));
    setShowCandidatas(false);
  };

  return (
    <div>
      {showForm && (
        <Modal onClose={cancelar} title={editandoId ? <><Icono nombre="editar" size={14} /> Editando servicio</> : <><Icono nombre="agregar" size={14} /> Nuevo servicio</>}>
          <div className="form-row">
            <Field label="Caravana">
              <Input value={form.caravana} onChange={(e) => setForm({ ...form, caravana: e.target.value })} />
            </Field>
            <Field label="Lote">
              <Select options={LOTES} value={form.lote} onChange={(e) => setForm({ ...form, lote: e.target.value })} />
            </Field>
          </div>
          <div className="form-row">
            <Field label={<><Icono nombre="fecha" size={14} /> Campaña</>}>
              <Input value={form.campania || ""} onChange={(e) => setForm({ ...form, campania: e.target.value })} placeholder="ej: 2026-2027" />
            </Field>
            <Field label={<><Icono nombre="repasoResincro" size={14} /> Ronda</>}>
              {rondaEsNueva ? (
                <div style={{ display: "flex", gap: 6 }}>
                  <Input
                    value={form.ronda}
                    onChange={(e) => setForm({ ...form, ronda: e.target.value })}
                    placeholder="ej: Resincro-TE"
                    autoFocus
                  />
                  <Button variant="ghost" sm type="button" onClick={() => { setRondaEsNueva(false); setForm((f) => ({ ...f, ronda: rondaOptions[0] || "IATF-1" })); }}><Icono nombre="cerrar" size={14} /></Button>
                </div>
              ) : (
                <Select
                  value={form.ronda}
                  onChange={(e) => {
                    if (e.target.value === NUEVA_RONDA) { setRondaEsNueva(true); setForm({ ...form, ronda: "" }); }
                    else setForm({ ...form, ronda: e.target.value });
                  }}
                  options={[...rondaOptions.map((r) => ({ value: r, label: r })), { value: NUEVA_RONDA, label: "+ Nueva ronda…" }]}
                />
              )}
            </Field>
          </div>
          <div className="form-row">
            <Field label="GDR">
              <Select
                options={["Apta", "No Apta"]}
                value={form.apta}
                onChange={(e) => setForm({ ...form, apta: e.target.value, protocolo: e.target.value === "No Apta" ? "No" : form.protocolo, motivoNoIatf: e.target.value === "No Apta" ? (form.motivoNoIatf || "No apta (estado corporal)") : form.motivoNoIatf })}
              />
            </Field>
            <Field label={esTE ? "¿Ya se transfirió el embrión?" : form.tipoServicio === "Repaso Toro" ? "¿Entró con el toro?" : <><Icono nombre="sanidad" size={14} /> ¿Ya se inseminó?</>}>
              <Select
                value={form.protocolo || "Pendiente"}
                onChange={(e) => setForm({ ...form, protocolo: e.target.value, ...(e.target.value !== "Si" ? { resultado: "⏳", origenPreniez: "" } : {}) })}
                options={ESTADOS_SERVICIO}
              />
            </Field>
          </div>
          {form.protocolo === "No" && (
            <div className="form-row">
              <Field label="Motivo">
                <Select
                  value={form.motivoNoIatf || ""}
                  onChange={(e) => setForm({ ...form, motivoNoIatf: e.target.value })}
                  placeholder="Elegí el motivo"
                  options={[...new Set([...MOTIVOS_NO_SERVICIO, ...(form.motivoNoIatf ? [form.motivoNoIatf] : [])])]}
                />
              </Field>
              <div />
            </div>
          )}
          <div className="form-row">
            <Field label={<><Icono nombre="fecha" size={14} /> {esTE ? "Día 0 (sincronización receptora)" : "Día 0 (dispositivo)"}</>}>
              <Input type="date" value={form.dia0 || ""} onChange={(e) => setForm({ ...form, dia0: e.target.value, ...autocompletarProtocolo(e.target.value, form.tipoServicio) })} />
            </Field>
            <Field label={<><Icono nombre="fecha" size={14} /> {esTE ? "Día 8 (retiro receptora)" : "Día 8 (retiro)"}</>}>
              <Input type="date" value={form.dia8 || ""} onChange={(e) => setForm({ ...form, dia8: e.target.value })} />
            </Field>
          </div>
          {!esTE && (
            <div className="form-row">
              <Field label={<><Icono nombre="fecha" size={14} /> Día 10 (inseminación)</>}>
                <Input type="date" value={form.dia10 || ""} onChange={(e) => setForm({ ...form, dia10: e.target.value })} />
              </Field>
              <Field label="Tipo de servicio">
                <Select options={TIPOS_SERVICIO} value={form.tipoServicio} onChange={(e) => setForm({ ...form, tipoServicio: e.target.value, ...autocompletarProtocolo(form.dia0, e.target.value) })} />
              </Field>
            </div>
          )}
          {esTE && (
            <div className="form-row">
              <Field label="Vaca donante (genética de origen)">
                <Input value={form.donante || ""} onChange={(e) => setForm({ ...form, donante: e.target.value })} placeholder="caravana propia o genética comprada" />
              </Field>
              <Field label={<><Icono nombre="fecha" size={14} /> Fecha de transferencia</>}>
                <Input type="date" value={form.fechaTransferencia || ""} onChange={(e) => setForm({ ...form, fechaTransferencia: e.target.value })} />
              </Field>
            </div>
          )}
          {esTE && (
            <div className="form-row">
              <Field label="Tipo de servicio">
                <Select options={TIPOS_SERVICIO} value={form.tipoServicio} onChange={(e) => setForm({ ...form, tipoServicio: e.target.value, ...autocompletarProtocolo(form.dia0, e.target.value) })} />
              </Field>
              <div />
            </div>
          )}
          <div className="form-row">
            <Field label={esTE ? <><Icono nombre="servicios" size={14} /> Toro/pajuela del embrión</> : <><Icono nombre="toro" size={14} /> Toro</>}>
              <div style={{ display: "flex", gap: 6, flexDirection: "column" }}>
                <div style={{ display: "flex", gap: 6 }}>
                  <Select style={{ flex: 1 }} options={toros} value={form.toro} onChange={(e) => setForm({ ...form, toro: e.target.value })} />
                  <Button variant="ghost" sm type="button" onClick={() => setShowAddToro((v) => !v)} title="Agregar toro"><Icono nombre="agregar" size={14} /></Button>
                </div>
                {showAddToro && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <Input
                      style={{ flex: 1, minWidth: 120 }}
                      placeholder="Nombre del toro / semen"
                      value={nuevoToro}
                      onChange={(e) => setNuevoToro(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && agregarToro()}
                    />
                    <Button variant="verde" sm type="button" onClick={agregarToro}>Agregar</Button>
                    <Button variant="ghost" sm type="button" onClick={() => setShowAddToro(false)}><Icono nombre="cerrar" size={14} /></Button>
                  </div>
                )}
                {showAddToro && toros.filter((t) => !TOROS_DEFAULT.includes(t)).length > 0 && (
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                    {toros.filter((t) => !TOROS_DEFAULT.includes(t)).map((t) => (
                      <span key={t} style={{ background: "rgba(21,21,15,.1)", borderRadius: 20, padding: "2px 8px", fontSize: 11, display: "flex", gap: 4, alignItems: "center" }}>
                        {t}
                        <button type="button" onClick={() => eliminarToro(t)} style={{ background: "none", border: "none", cursor: "pointer", color: C.urgente, fontSize: 12, padding: 0, lineHeight: 1 }}><Icono nombre="cerrar" size={12} /></button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </Field>
          </div>
          <div className="form-row">
            <Field label="Resultado">
              <Select
                value={form.resultado}
                disabled={form.protocolo !== "Si"}
                onChange={(e) => setForm({ ...form, resultado: e.target.value, origenPreniez: e.target.value === "✅" ? (form.origenPreniez || (esTE ? "TE" : "IATF")) : "" })}
                options={[{ value: "⏳", label: "⏳ Pendiente" }, { value: "✅", label: "✅ Preñada" }, { value: "❌", label: "❌ Vacía" }]}
              />
            </Field>
            <Field label="Origen preñez">
              <Select
                value={form.origenPreniez || ""}
                onChange={(e) => setForm({ ...form, origenPreniez: e.target.value })}
                disabled={form.resultado !== "✅"}
                placeholder="—"
                options={[{ value: "IATF", label: "✅ IATF" }, { value: "TE", label: "🧬 TE" }, { value: "Repaso", label: "🐂 Repaso" }]}
              />
            </Field>
          </div>
          {form.resultado === "❌" && (
            <div className="form-row">
              <Field label="Motivo (vacía)">
                <Select
                  value={form.motivoVacia || ""}
                  onChange={(e) => setForm({ ...form, motivoVacia: e.target.value })}
                  placeholder="Sin especificar"
                  options={MOTIVOS_VACIA.map((m) => ({ value: m, label: m }))}
                />
              </Field>
            </div>
          )}
          <div className="form-row">
            <Field label="Obs.">
              <Input value={form.obs || ""} onChange={(e) => setForm({ ...form, obs: e.target.value })} />
            </Field>
          </div>
          <div className="flex mt">
            <Button variant="verde" onClick={guardar}><Icono nombre="guardar" size={14} /> {editandoId ? "Guardar cambios" : "Guardar"}</Button>
            <Button variant="ghost" sm onClick={cancelar}>Cancelar</Button>
          </div>
        </Modal>
      )}

      {showFechas && (
        <Modal onClose={() => setShowFechas(false)} title={<><Icono nombre="fecha" size={14} /> Fechas de ronda — {campaniaDiag}</>}>
          <Field label="Ronda">
            <Select value={fRonda} onChange={(e) => elegirRondaFechas(e.target.value)} options={rondasCamp} />
          </Field>
          <div className="form-row mt">
            <Field label={<><Icono nombre="fecha" size={14} /> {tipoRonda === "TE" ? "Día 0 (receptoras)" : "Día 0"}</>}>
              <Input type="date" value={fDia0} onChange={(e) => setFDia0(e.target.value)} disabled={!pendRonda.length || tipoRonda === "Repaso Toro"} />
            </Field>
            <Field label={<><Icono nombre="fecha" size={14} /> Ecografía prevista</>}>
              <Input type="date" value={fEco} onChange={(e) => setFEco(e.target.value)} />
            </Field>
          </div>
          {fDia0 && pendRonda.length > 0 && tipoRonda !== "Repaso Toro" && (() => {
            const p = autocompletarProtocolo(fDia0, tipoRonda);
            return (
              <div className="txt-muted" style={{ fontSize: 12.5 }}>
                Retiro + eCG: <strong>{formatDisplay(p.dia8)}</strong> · {tipoRonda === "TE" ? "Transferencia" : "IATF"}: <strong>{formatDisplay(tipoRonda === "TE" ? p.fechaTransferencia : p.dia10)}</strong>
              </div>
            );
          })()}
          <div className="txt-muted mt" style={{ fontSize: 12 }}>
            {pendRonda.length} vacas todavía no servidas toman las fechas nuevas.
            {regsRonda.length - pendRonda.length > 0 && ` ${regsRonda.length - pendRonda.length} ya servidas o fuera del protocolo conservan sus fechas reales (solo cambia la ecografía).`}
          </div>
          <div className="flex mt">
            <Button variant="verde" onClick={guardarFechas} disabled={fGuardando || !fRonda}>
              <Icono nombre="guardar" size={14} /> {fGuardando ? "Guardando…" : "Guardar fechas"}
            </Button>
            <Button variant="ghost" sm onClick={() => setShowFechas(false)}>Cancelar</Button>
          </div>
        </Modal>
      )}

      {showToro && (
        <Modal onClose={() => setShowToro(false)} title={<><Icono nombre="toro" size={14} /> Entrada al toro — {campaniaDiag}</>} wide>
          <div className="txt-muted mb" style={{ fontSize: 12 }}>
            Tildá las vacas que entraron con el toro. Las preñadas no aparecen: pueden ir con el toro igual, pero no se registran como servicio.
          </div>
          <div className="form-row">
            <Field label={<><Icono nombre="fecha" size={14} /> Fecha de entrada</>}>
              <Input type="date" value={toroFecha} onChange={(e) => setToroFecha(e.target.value)} />
            </Field>
            <Field label={<><Icono nombre="toro" size={14} /> Toro</>}>
              <Select value={toroNombre} onChange={(e) => setToroNombre(e.target.value)} options={[...new Set([...torosRodeo, ...toros])]} placeholder="Elegí el toro" />
            </Field>
          </div>
          {candidatasToro.length === 0 ? <div className="txt-muted">No quedan vacas sin preñar y sin repaso en esta campaña.</div> : (
            <div style={{ maxHeight: 400, overflowY: "auto" }}>
              {[
                { key: "libres", titulo: "Sin preñar y sin protocolo en curso", ayuda: "Vacías en la eco, reabsorciones, no aptas.", filas: toroGrupos.libres },
                { key: "sinServicio", titulo: "No entraron a ningún protocolo esta campaña", ayuda: "Por ejemplo no aptas por estado corporal. Tildá solo las que entraron con el toro.", filas: toroGrupos.sinServicio },
                { key: "enProtocolo", titulo: "Todavía en protocolo", ayuda: "Si tildás una, se cancela su ronda pendiente y queda en su historial que pasó directo al toro.", filas: toroGrupos.enProtocolo },
              ].filter((g) => g.filas.length).map((g) => {
                const todas = g.filas.every((v) => toroMarcadas.has(v.caravana));
                return (
                  <div key={g.key} className="mb">
                    <div className="flex" style={{ justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
                      <strong style={{ fontSize: 13 }}>{g.titulo} ({g.filas.filter((v) => toroMarcadas.has(v.caravana)).length}/{g.filas.length})</strong>
                      <Button variant="ghost" sm onClick={() => setToroMarcadas((prev) => { const n = new Set(prev); g.filas.forEach((v) => (todas ? n.delete(v.caravana) : n.add(v.caravana))); return n; })}>{todas ? "Desmarcar todas" : "Marcar todas"}</Button>
                    </div>
                    <div className="txt-muted" style={{ fontSize: 12, marginBottom: 4 }}>{g.ayuda}</div>
                    <div className="tbl-wrap">
                      <table>
                        <thead><tr><th></th><th>Caravana</th><th>Lote</th><th>{g.key === "enProtocolo" ? "Ronda pendiente" : "Situación"}</th></tr></thead>
                        <tbody>
                          {g.filas.map((v) => (
                            <tr key={v.caravana} style={{ cursor: "pointer" }} onClick={() => toggleToro(v.caravana)}>
                              <td><input type="checkbox" readOnly checked={toroMarcadas.has(v.caravana)} /></td>
                              <td><strong>{v.caravana}</strong></td>
                              <td>{v.lote}</td>
                              <td>{v.detalle}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <div className="flex mt">
            <Button variant="verde" onClick={guardarToro} disabled={toroGuardando || !toroNombre || toroMarcadas.size === 0}>
              <Icono nombre="guardar" size={14} /> {toroGuardando ? "Guardando…" : `Registrar ${toroMarcadas.size} entradas al toro`}
            </Button>
            <Button variant="ghost" sm onClick={() => setShowToro(false)}>Cancelar</Button>
          </div>
        </Modal>
      )}

      {showReal && (
        <Modal onClose={() => setShowReal(false)} title={<><Icono nombre="servicios" size={14} /> Servicio realizado — {campaniaDiag}</>} wide>
          {rondasReal.length === 0 ? (
            <div className="txt-muted">No hay servicios pendientes de vacas aptas en la campaña {campaniaDiag}.</div>
          ) : (
            <>
              <Field label="Ronda">
                <Select value={realRonda} onChange={(e) => { setRealRonda(e.target.value); setRealExcluidas(new Set()); }} options={rondasReal} />
              </Field>
              <div className="txt-muted mb" style={{ fontSize: 12 }}>
                Destildá las que no se inseminaron / no recibieron el embrión — quedan pendientes y después podés marcarlas como "no realizado" con su motivo.
              </div>
              <div className="tbl-wrap" style={{ maxHeight: 380, overflowY: "auto" }}>
                <table>
                  <thead><tr><th></th><th>Caravana</th><th>Lote</th><th>Tipo</th><th>Fecha</th></tr></thead>
                  <tbody>
                    {filasReal.map((r) => (
                      <tr key={r.id} onClick={() => setRealExcluidas((prev) => { const n = new Set(prev); if (n.has(r.id)) n.delete(r.id); else n.add(r.id); return n; })} style={{ cursor: "pointer" }}>
                        <td><input type="checkbox" readOnly checked={!realExcluidas.has(r.id)} /></td>
                        <td><strong>{r.caravana}</strong></td>
                        <td>{r.lote}</td>
                        <td>{tipoDe(r)}</td>
                        <td>{formatDisplay(tipoDe(r) === "TE" ? r.fechaTransferencia : r.dia10) || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex mt">
                <Button variant="verde" onClick={guardarRealizado} disabled={realGuardando || filasReal.length === realExcluidas.size}>
                  <Icono nombre="guardar" size={14} /> {realGuardando ? "Guardando…" : `Marcar ${filasReal.length - realExcluidas.size} como realizado`}
                </Button>
                <Button variant="ghost" sm onClick={() => setShowReal(false)}>Cancelar</Button>
              </div>
            </>
          )}
        </Modal>
      )}

      {showDiag && (
        <Modal onClose={() => setShowDiag(false)} title={<><Icono nombre="positivo" size={14} /> Diagnóstico de preñez — {campaniaDiag}</>} wide>
          {rondasDiag.length === 0 ? (
            <div className="txt-muted">No hay vacas servidas sin diagnóstico en la campaña {campaniaDiag}. Una vaca aparece acá cuando su servicio figura como realizado ("¿Se realizó?" = Sí) y todavía no tiene resultado.</div>
          ) : (
            <>
              <div className="form-row">
                <Field label="Ronda">
                  <Select value={diagRonda} onChange={(e) => { setDiagRonda(e.target.value); setDiagMarcas({}); }} options={rondasDiag} />
                </Field>
                <Field label={<><Icono nombre="fecha" size={14} /> Fecha de la ecografía</>}>
                  <Input type="date" value={diagFecha} onChange={(e) => setDiagFecha(e.target.value)} />
                </Field>
              </div>
              <div className="txt-muted mb" style={{ fontSize: 12 }}>
                Las que marques preñadas salen solas de las rondas siguientes que tengan pendientes (quedan registradas como "no realizado — preñada en {diagRonda}"). Las que dejes sin marcar siguen sin diagnóstico.
              </div>
              <div className="tbl-wrap" style={{ maxHeight: 380, overflowY: "auto" }}>
                <table>
                  <thead><tr><th>Caravana</th><th>Lote</th><th>Tipo</th><th>Resultado</th><th>Motivo (vacía)</th></tr></thead>
                  <tbody>
                    {filasDiag.map((r) => {
                      const m = diagMarcas[r.id] || {};
                      return (
                        <tr key={r.id}>
                          <td><strong>{r.caravana}</strong></td>
                          <td>{r.lote}</td>
                          <td>{tipoDe(r)}</td>
                          <td>
                            <div className="flex" style={{ gap: 6 }}>
                              <Button sm variant={m.resultado === "✅" ? "verde" : "ghost"} onClick={() => marcar(r.id, { resultado: m.resultado === "✅" ? "" : "✅" })}>Preñada</Button>
                              <Button sm variant={m.resultado === "❌" ? "rojo" : "ghost"} onClick={() => marcar(r.id, { resultado: m.resultado === "❌" ? "" : "❌" })}>Vacía</Button>
                            </div>
                          </td>
                          <td>
                            {m.resultado === "❌" && (
                              <Select value={m.motivoVacia || ""} onChange={(e) => marcar(r.id, { motivoVacia: e.target.value })} placeholder="Sin especificar" options={MOTIVOS_VACIA} />
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="flex mt">
                <Button variant="verde" onClick={guardarDiagnostico} disabled={!marcadas.length || diagGuardando}>
                  <Icono nombre="guardar" size={14} /> {diagGuardando ? "Guardando…" : `Guardar ${marcadas.length} diagnóstico${marcadas.length === 1 ? "" : "s"}`}
                  {marcadas.length > 0 && ` (${marcadas.filter((r) => diagMarcas[r.id].resultado === "✅").length} preñadas)`}
                </Button>
                <Button variant="ghost" sm onClick={() => setShowDiag(false)}>Cancelar</Button>
              </div>
            </>
          )}
        </Modal>
      )}

      {showCandidatas && (
        <Modal onClose={() => setShowCandidatas(false)} title={<><Icono nombre="repasoResincro" size={14} /> Candidatas a repaso / resincronización</>} wide>
          <div className="txt-muted mb">
            Animales de la campaña elegida que quedaron <Icono nombre="negativo" size={12} /> o <Icono nombre="pendiente" size={12} /> en una ronda anterior — se generará un
            registro nuevo por cada una seleccionada, en la ronda indicada abajo.
          </div>
          <div className="form-row">
            <Field label="Campaña">
              <Select options={campanias} value={candCampania} onChange={(e) => setCandCampania(e.target.value)} />
            </Field>
            <Field label="Ronda nueva a crear">
              {candRonda === NUEVA_RONDA ? (
                <Input autoFocus value={candRondaNuevaTxt} onChange={(e) => setCandRondaNuevaTxt(e.target.value)} placeholder="ej: Resincro-TE" />
              ) : (
                <Select
                  value={candRonda}
                  onChange={(e) => setCandRonda(e.target.value)}
                  options={[...candRondaOptions.map((r) => ({ value: r, label: r })), { value: NUEVA_RONDA, label: "+ Nueva ronda…" }]}
                />
              )}
            </Field>
          </div>
          <CamposServicio shared={candShared} setShared={setCandShared} toros={toros} />

          <div className="section-hdr" style={{ marginTop: 12, marginBottom: 6 }}>
            <h2 style={{ fontSize: 15 }}>Candidatas ({candSeleccionados.length} / {candidatos.length} seleccionadas)</h2>
          </div>
          {candidatos.length === 0 ? (
            <div className="txt-muted">No hay candidatas con esos filtros — no quedan animales <Icono nombre="negativo" size={12} />/<Icono nombre="pendiente" size={12} /> en otra ronda de esta campaña.</div>
          ) : (
            <div className="tbl-wrap" style={{ maxHeight: 260, overflowY: "auto" }}>
              <table>
                <thead><tr>
                  <th></th><th>Caravana</th><th>Lote</th><th>Ronda anterior</th><th>Resultado anterior</th>
                </tr></thead>
                <tbody>
                  {candidatos.map((c) => (
                    <tr key={c.id}>
                      <td><input type="checkbox" checked={!candExcluidos.has(c.id)} onChange={() => toggleCand(c.id)} /></td>
                      <td><strong>{c.caravana}</strong></td>
                      <td>{c.lote}</td>
                      <td>{rondaDe(c)}</td>
                      <td>{c.resultado === "✅" ? <Icono nombre="positivo" size={14} /> : c.resultado === "❌" ? <Icono nombre="negativo" size={14} /> : <Icono nombre="pendiente" size={14} />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex mt">
            <Button variant="verde" onClick={crearRondaSiguiente} disabled={!rondaFinalCandidatas || candSeleccionados.length === 0}>
              <Icono nombre="guardar" size={14} /> Crear {candSeleccionados.length} registro{candSeleccionados.length === 1 ? "" : "s"}
            </Button>
            <Button variant="ghost" sm onClick={() => setShowCandidatas(false)}>Cancelar</Button>
          </div>
        </Modal>
      )}

      {showPorLote && (
        <Modal onClose={() => setShowPorLote(false)} title={<><Icono nombre="hacienda" size={14} /> Cargar servicio por lote</>} wide>
          <div className="txt-muted mb">
            Elegí uno o más lotes — se listan las vacas/vaquillas de esos lotes para que destildes las que no correspondan. Se crea un registro pendiente por cada una seleccionada.
          </div>
          <Field label="Lotes">
            <div className="flex" style={{ flexWrap: "wrap", gap: 6 }}>
              {LOTES.map((l) => (
                <label key={l} className="pill" style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                  <input type="checkbox" checked={porLoteLotes.has(l)} onChange={() => toggleLotePorLote(l)} />
                  {l}
                </label>
              ))}
            </div>
          </Field>
          <div className="form-row">
            <Field label={<><Icono nombre="fecha" size={14} /> Campaña</>}>
              <Input value={porLoteShared.campania} onChange={(e) => setPorLoteShared({ ...porLoteShared, campania: e.target.value })} placeholder={CAMPANIA_DEFAULT} />
            </Field>
            <Field label="Ronda">
              <Input value={porLoteRondaTxt} onChange={(e) => setPorLoteRondaTxt(e.target.value)} placeholder="ej: IATF-1" />
            </Field>
          </div>
          <CamposServicio shared={porLoteShared} setShared={setPorLoteShared} toros={toros} />

          <div className="section-hdr" style={{ marginTop: 12, marginBottom: 6 }}>
            <h2 style={{ fontSize: 15 }}>Animales ({seleccionadosPorLote.length} / {animalesPorLote.length} seleccionados)</h2>
          </div>
          {porLoteLotes.size === 0 ? (
            <div className="txt-muted">Elegí al menos un lote arriba.</div>
          ) : animalesPorLote.length === 0 ? (
            <div className="txt-muted">No hay vacas/vaquillas en los lotes elegidos.</div>
          ) : (
            <div className="tbl-wrap" style={{ maxHeight: 260, overflowY: "auto" }}>
              <table>
                <thead><tr><th></th><th>Caravana</th><th>Lote</th><th>Estado</th></tr></thead>
                <tbody>
                  {animalesPorLote.map((a) => (
                    <tr key={a.id}>
                      <td><input type="checkbox" checked={!porLoteExcluidos.has(a.caravana)} onChange={() => toggleExcluidoPorLote(a.caravana)} /></td>
                      <td><strong>{a.caravana}</strong></td>
                      <td>{a.lote}</td>
                      <td>{a.estado}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex mt">
            <Button variant="verde" onClick={crearServicioPorLote} disabled={!porLoteRondaTxt.trim() || seleccionadosPorLote.length === 0}>
              <Icono nombre="guardar" size={14} /> Crear {seleccionadosPorLote.length} registro{seleccionadosPorLote.length === 1 ? "" : "s"}
            </Button>
            <Button variant="ghost" sm onClick={() => setShowPorLote(false)}>Cancelar</Button>
          </div>
        </Modal>
      )}

      <div className="section-hdr">
        <h2><Icono nombre="servicios" size={16} /> Servicios</h2>
        <div className="flex" style={{ gap: 6, flexWrap: "wrap" }}>
          {puedeEditar && <Button variant="ghost" sm onClick={() => setShowToros(true)}><Icono nombre="toro" size={14} /> Toros</Button>}
          {puedeEditar && <Button variant="ghost" sm onClick={abrirPorLote}><Icono nombre="hacienda" size={14} /> Cargar por lote</Button>}
          {puedeEditar && <Button variant="ghost" sm onClick={abrirFechas}><Icono nombre="fecha" size={14} /> Fechas de ronda</Button>}
          {puedeEditar && <Button variant="ghost" sm onClick={abrirToro}><Icono nombre="toro" size={14} /> Entrada al toro</Button>}
          {puedeEditar && <Button variant="ghost" sm onClick={abrirRealizado}><Icono nombre="servicios" size={14} /> Servicio realizado</Button>}
          {puedeEditar && <Button variant="verde" sm onClick={abrirDiagnostico}><Icono nombre="positivo" size={14} /> Diagnóstico</Button>}
          {puedeEditar && <Button variant="ghost" sm onClick={abrirCandidatas}><Icono nombre="repasoResincro" size={14} /> Candidatas a repaso</Button>}
          {puedeEditar && <Button variant="prim" sm onClick={() => setShowForm(!showForm)}>{showForm ? <Icono nombre="cerrar" size={14} /> : <Icono nombre="agregar" size={14} />}</Button>}
        </div>
      </div>

      {showToros && (
        <Modal onClose={() => setShowToros(false)} title={<><Icono nombre="toro" size={16} /> Toros</>}>
          <p className="txt-muted mb" style={{ fontSize: 12 }}>
            Nombres de toro/pajuela disponibles al cargar un servicio — pueden ser toros propios o semen de inseminación, no hace falta que estén dados de alta como animal en Rodeo.
          </p>
          <div className="flex mb">
            <Input
              placeholder="Nombre del toro o pajuela"
              value={nuevoToroModal}
              onChange={(e) => setNuevoToroModal(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && agregarToroModal()}
            />
            <Button variant="verde" sm onClick={agregarToroModal}><Icono nombre="agregar" size={14} /> Agregar</Button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {toros.map((t) => (
              <div key={t} className="flex" style={{ justifyContent: "space-between", padding: "8px 10px", border: "1px solid rgba(21,21,15,.12)", borderRadius: "var(--radius)" }}>
                <span>{t}</span>
                {TOROS_DEFAULT.includes(t) ? (
                  <span className="txt-muted" style={{ fontSize: 11 }}>base</span>
                ) : (
                  <button className="btn btn-ghost btn-sm" onClick={() => eliminarToro(t)}><Icono nombre="eliminar" size={13} /></button>
                )}
              </div>
            ))}
          </div>
        </Modal>
      )}

      <div className="tab-pills" style={{ marginBottom: 4 }}>
        <span style={{ fontSize: 10, color: C.cuero, padding: "5px 4px", whiteSpace: "nowrap" }}>Lote:</span>
        {["Todos", ...LOTES].map((l) => (
          <button key={l} className={`pill${loteF === l ? " active" : ""}`} onClick={() => setLoteF(l)}>{l}</button>
        ))}
      </div>
      <div className="tab-pills">
        <span style={{ fontSize: 10, color: C.cuero, padding: "5px 4px", whiteSpace: "nowrap" }}>Campaña:</span>
        {["Todas", ...campanias].map((c) => (
          <button key={c} className={`pill${campaniaF === c ? " active" : ""}`} onClick={() => setCampaniaF(c)}>{c}</button>
        ))}
      </div>

      <div className="grid4 mb">
        <div className="statbox"><div className="statbox-num">{resumenVacas.total}</div><div className="statbox-lbl">Vacas en el programa</div></div>
        <div className="statbox"><div className="statbox-num">{resumenVacas.entoradas}</div><div className="statbox-lbl">Entoradas</div><div className="statbox-sub">{resumenVacas.fuera ? `${resumenVacas.fuera} fuera del servicio` : "todas en servicio"}</div></div>
        <div className="statbox verde"><div className="statbox-num">{resumenVacas.prenadas}</div><div className="statbox-lbl">Preñadas</div>{resumenVacas.prenadas > 0 && <div className="statbox-sub">{resumenVacas.porcentaje}% de las entoradas</div>}</div>
        <div className="statbox paja"><div className="statbox-num">{resumenVacas.sinResultado}</div><div className="statbox-lbl">Sin resultado todavía</div></div>
      </div>

      <div className="card mb" style={{ padding: 12 }}>
        <div className="tbl-wrap">
          <table>
            <thead><tr><th>Ronda</th><th>Vacas</th><th>No aptas / salieron</th><th>Inseminadas / transferidas</th><th>Falta inseminar / transferir</th><th>Diagnosticadas</th><th>Preñadas</th>{CATEGORIAS_REPRO.map((c) => <th key={c}>{c}</th>)}</tr></thead>
            <tbody>
              {resumenRondas.map((r) => (
                <tr key={r.ronda}>
                  <td><Badge tone="morado">{r.ronda}</Badge> <span className="txt-muted" style={{ fontSize: 11 }}>{r.tipo}</span></td>
                  <td><strong>{r.vacas}</strong></td>
                  <td>{r.salieron || "—"}</td>
                  <td>{r.servidas || "—"}</td>
                  <td>{r.porServir || "—"}</td>
                  <td>{r.diagnosticadas || "—"}</td>
                  <td>{r.diagnosticadas ? <strong>{r.prenadas} ({Math.round((r.prenadas / r.diagnosticadas) * 100)}%)</strong> : "—"}{r.perdidas > 0 && <div className="txt-muted" style={{ fontSize: 11 }}>{r.perdidas} reabsorción/aborto</div>}</td>
                  {CATEGORIAS_REPRO.map((cat) => {
                    const k = r.porCat[cat];
                    return <td key={cat}>{k.diag ? `${k.pren} de ${k.diag} (${Math.round((k.pren / k.diag) * 100)}%)` : "—"}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="txt-muted" style={{ fontSize: 11.5, marginTop: 8 }}>
          Arriba se cuentan vacas: una vaca que pasa de una ronda a otra cuenta una sola vez. En la tabla, cada ronda cuenta sus propias vacas.
        </div>
      </div>

      <div className="card">
        <div className="tbl-wrap">
          <table>
            <thead><tr>
              <th style={thStyle("campania")} onClick={() => toggleSort("campania")}>Campaña{icon("campania")}</th>
              <th style={thStyle("ronda")} onClick={() => toggleSort("ronda")}>Ronda{icon("ronda")}</th>
              <th style={thStyle("caravana")} onClick={() => toggleSort("caravana")}>Car.{icon("caravana")}</th>
              <th style={thStyle("lote")} onClick={() => toggleSort("lote")}>Lote{icon("lote")}</th>
              <th style={thStyle("apta")} onClick={() => toggleSort("apta")}>GDR{icon("apta")}</th>
              <th style={thStyle("protocolo")} onClick={() => toggleSort("protocolo")}>Protoc.{icon("protocolo")}</th>
              <th>Tipo</th>
              <th>Día 0</th>
              <th>Día 10 / Transf.</th>
              <th style={thStyle("toro")} onClick={() => toggleSort("toro")}>Toro{icon("toro")}</th>
              <th style={thStyle("resultado")} onClick={() => toggleSort("resultado")}>Resultado{icon("resultado")}</th>
              <th style={thStyle("origenPreniez")} onClick={() => toggleSort("origenPreniez")}>Origen{icon("origenPreniez")}</th>
              <th>Obs.</th>
              {puedeEditar && <th></th>}
            </tr></thead>
            <tbody>
              {rows.map((i) => {
                const anim = animales.find((a) => a.caravana === i.caravana);
                const tipo = tipoDe(i);
                const fechaRef = tipo === "TE" ? i.fechaTransferencia : i.dia10;
                return (
                  <tr
                    key={i.id}
                    onClick={() => puedeEditar && abrirEditar(i)}
                    style={puedeEditar ? { cursor: "pointer" } : undefined}
                    title={puedeEditar ? "Click para editar este registro" : undefined}
                  >
                    <td><Badge tone="cielo">{i.campania || "2025"}</Badge></td>
                    <td><Badge tone="morado">{rondaDe(i)}</Badge></td>
                    <td>{anim ? <button className="btn btn-ghost btn-sm" style={{ padding: "2px 8px", fontWeight: 700, fontSize: 12 }} onClick={(e) => { e.stopPropagation(); abrirFicha(i.caravana); }}>{i.caravana}</button> : <strong>{i.caravana}</strong>}</td>
                    <td><Badge tone="cielo">{i.lote}</Badge></td>
                    <td><Badge tone={i.apta === "Apta" ? "verde" : "rojo"}>{i.apta === "Apta" ? "✓ Apta" : "✗ No"}</Badge></td>
                    <td style={{ textAlign: "center" }}>
                      {i.protocolo === "Si"
                        ? <Badge tone="verde">✔ Sí</Badge>
                        : i.protocolo === "No"
                          ? <span title={i.motivoNoIatf || ""}><Badge tone="rojo">✗ No</Badge></span>
                          : <Badge tone="paja">Pend.</Badge>}
                    </td>
                    <td><span className={`badge ${tipoTone(tipo)}`} style={{ fontSize: 9 }}>{tipo}</span></td>
                    <td style={{ fontSize: 10, color: "rgba(21,21,15,.6)" }}>{formatDisplay(i.dia0) || "—"}</td>
                    <td style={{ fontSize: 10, color: "rgba(21,21,15,.6)" }}>{formatDisplay(fechaRef) || "—"}{tipo === "TE" && fechaRef ? " (TE)" : ""}</td>
                    <td style={{ fontSize: 11 }}>{i.toro}</td>
                    <td style={{ fontSize: 13, textAlign: "center" }}>{i.resultado === "⏳" ? <><Icono nombre="pendiente" size={12} /> Pend.</> : i.resultado === "✅" ? <><Icono nombre="positivo" size={12} /> Preñada</> : <><Icono nombre="negativo" size={12} /> Vacía</>}</td>
                    <td style={{ fontSize: 11, textAlign: "center" }}>
                      {i.resultado === "✅"
                        ? <Badge tone={i.origenPreniez === "Repaso" ? "paja" : i.origenPreniez === "TE" ? "rojo" : "verde"}>{i.origenPreniez || "—"}</Badge>
                        : <span className="txt-muted">—</span>}
                    </td>
                    <td className="txt-muted" style={{ fontSize: 10, maxWidth: 80, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{i.obs || "—"}</td>
                    {puedeEditar && (
                      <td style={{ display: "flex", gap: 4 }}>
                        <button className="btn btn-ghost btn-sm" style={{ fontSize: 12, padding: "3px 8px" }} onClick={(e) => { e.stopPropagation(); abrirEditar(i); }}><Icono nombre="editar" size={14} /></button>
                        <button className="btn btn-rojo btn-sm" onClick={(e) => { e.stopPropagation(); eliminar(i.id); }}><Icono nombre="eliminar" size={14} /></button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
