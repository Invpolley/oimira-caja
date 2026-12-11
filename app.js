// OiMira Caja — Logic
// Maneja: UI dinámica, cálculos, guardado local (IndexedDB), sync Supabase.

import { SUPABASE_URL, SUPABASE_ANON_KEY, CAJERA_DEFAULT, DEVICE_NAME } from './config.js';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { cargarTasaVigente, rsPorBs, rsPorUsd, montarCambioTasa } from './tasa-central.js';

// ============================================================================
// SESIÓN CON PIN PERSONAL (2026-09-29, seguridad): los cierres ya no se leen/escriben sin sesión.
// La cajera entra una vez con su PIN (el de Compras) y el equipo queda con la sesión 30 días.
// El token viaja en el header x-caja-token; la base de datos lo exige en cada cierre.
// Sin señal se sigue trabajando igual: el cierre queda en cola y se envía al volver (si hace falta, pide el PIN).
// ============================================================================
const CAJA_SES_KEY = "caja_sesion_v1";
function cajaSes() {
  try { const s = JSON.parse(localStorage.getItem(CAJA_SES_KEY) || "null"); return s && s.hasta > Date.now() ? s : null; } catch { return null; }
}
function cajaToken() { const s = cajaSes(); return s ? s.token : ""; }
const fetchConSesion = (input, init = {}) => {
  const h = new Headers(init.headers || (input && input.headers) || {});
  const t = cajaToken(); if (t) h.set("x-caja-token", t);
  return fetch(input, { ...init, headers: h });
};
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { db: { schema: "oimira_caja" }, global: { fetch: fetchConSesion } });
const SIN_SESION = "SIN_SESION";
function esSinSesion(e) { const m = String((e && (e.message || e.code || e)) || ""); return m === SIN_SESION || /row-level security|42501|permission denied/i.test(m) || (e && e.code === "42501"); }
let GATE_ABIERTO = false;
function mostrarGateCaja(motivo) {
  if (GATE_ABIERTO) return; GATE_ABIERTO = true;
  const ov = document.createElement("div"); ov.id = "cajaGate";
  ov.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,.72);display:grid;place-items:center;z-index:10000;padding:18px";
  ov.innerHTML = `<div style="background:#fff;border-radius:18px;padding:22px 18px;max-width:360px;width:100%;text-align:center;font-family:system-ui,sans-serif">
    <div style="font-size:40px">🔐</div>
    <h3 style="margin:6px 0;font-size:18px;color:#0f172a">Entra con tu PIN</h3>
    <p style="margin:0 0 12px;font-size:13.5px;color:#475569">${motivo || "Es el mismo PIN de Compras. Solo se pide una vez al mes en este equipo."}</p>
    <input id="cgPin" type="password" inputmode="numeric" autocomplete="off" placeholder="PIN" style="width:100%;box-sizing:border-box;text-align:center;font-size:22px;letter-spacing:5px;padding:10px;border:1px solid #cbd5e1;border-radius:12px">
    <button id="cgEntrar" style="margin-top:10px;background:#0f766e;color:#fff;border:0;border-radius:12px;padding:12px;font-size:15.5px;font-weight:700;width:100%">Entrar</button>
    <button id="cgLuego" style="margin-top:8px;background:#fff;color:#475569;border:1px solid #cbd5e1;border-radius:12px;padding:10px;font-size:13.5px;width:100%">Seguir sin señal (entro después)</button>
    <div id="cgMsg" style="margin-top:8px;font-size:13px;color:#b91c1c;min-height:18px"></div></div>`;
  document.body.appendChild(ov);
  const pin = ov.querySelector("#cgPin"), btn = ov.querySelector("#cgEntrar"), msgEl = ov.querySelector("#cgMsg");
  const luego = ov.querySelector("#cgLuego"); luego.style.display = navigator.onLine ? "none" : "block";
  const cerrar = () => { ov.remove(); GATE_ABIERTO = false; };
  luego.onclick = cerrar;
  setTimeout(() => pin.focus(), 50);
  const entrar = async () => {
    const p = pin.value.trim();
    if (!/^[0-9]{4,10}$/.test(p)) { msgEl.textContent = "PIN incorrecto"; return; }
    if (!navigator.onLine) { msgEl.textContent = "Sin señal: para entrar hace falta internet."; luego.style.display = "block"; return; }
    btn.disabled = true; btn.textContent = "Verificando…";
    try {
      const { data, error } = await supabase.schema("public").rpc("caja_login", { p_pin: p });
      if (error) throw error;
      if (!data || !data.ok) { msgEl.textContent = "PIN incorrecto o sin permiso para la caja"; pin.value = ""; pin.focus(); return; }
      localStorage.setItem(CAJA_SES_KEY, JSON.stringify({ token: data.token, nombre: data.nombre, hasta: Date.now() + 29 * 86400000 }));
      cerrar();
      toast("👋 Hola " + String(data.nombre || "").split(" ")[0] + ". Sesión abierta en este equipo.");
      try { await loadExistingCierre(); } catch (e) { /* */ }
      ensureIngresosPresets(); renderAll(); applyLockState();
      setTimeout(colaCierreEnviar, 500);
    } catch (e) { msgEl.textContent = esErrorDeRed(e) ? "Sin señal: inténtalo cuando vuelva el internet." : ("No se pudo verificar: " + (e.message || e)); }
    finally { btn.disabled = false; btn.textContent = "Entrar"; }
  };
  btn.onclick = entrar;
  pin.addEventListener("keydown", (e) => { if (e.key === "Enter") entrar(); });
}
async function verificarSesionCaja() {
  const s = cajaSes();
  if (!s) { mostrarGateCaja(); return false; }
  if (!navigator.onLine) return true;
  try {
    const { data, error } = await supabase.schema("public").rpc("caja_sesion_ok", { p_token: s.token });
    if (!error && data === false) { localStorage.removeItem(CAJA_SES_KEY); mostrarGateCaja("Tu sesión venció o cambió tu permiso. Entra de nuevo con tu PIN."); return false; }
  } catch (e) { /* sin señal: seguir */ }
  return true;
}

// ============================================================================
// Helpers de fecha en zona Caracas/La Paz (UTC-4) — FORZADA, no depende del device
// La cajera puede tener el celu en cualquier zona horaria y el cierre siempre
// se guarda con la fecha real de la panadería (UTC-4).
// ============================================================================
// Huso horario de NEGOCIO fijo (Venezuela, UTC-4). NO depender del device:
// si el celular está en otro huso (UTC, Brasil, automático), después de las
// 20:00 el getDate() saltaba al día siguiente → la caja no cuadraba.
// Anclando a America/Caracas la fecha es siempre la del negocio.
const APP_TZ = "America/Caracas";
function todayLocalISO() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: APP_TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date()); // => "YYYY-MM-DD"
}

// ============================================================================
// Persistencia simple de la cajera en localStorage
// ============================================================================
const CAJERA_LS_KEY = "oimira_cajera";
const CAJERAS_CACHE_LS_KEY = "oimira_cajeras_cache";

function loadCajera() {
  try { return localStorage.getItem(CAJERA_LS_KEY) || CAJERA_DEFAULT; }
  catch { return CAJERA_DEFAULT; }
}
function saveCajera(nombre) {
  try { localStorage.setItem(CAJERA_LS_KEY, nombre); } catch {}
}

// Cache offline de la lista de cajeras (para no quedarse vacía si Supabase falla)
function loadCajerasCache() {
  try {
    const raw = localStorage.getItem(CAJERAS_CACHE_LS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}
function saveCajerasCache(lista) {
  try { localStorage.setItem(CAJERAS_CACHE_LS_KEY, JSON.stringify(lista)); } catch {}
}

// Estado de las cajeras (se llena en loadCatalog desde la tabla "cajera")
let cajerasCatalog = loadCajerasCache(); // arranca con cache offline

// Reconstruye el <select id="cajera"> con la lista actual + "Otra"
function populateCajeraSelect() {
  const sel = document.getElementById("cajera");
  if (!sel) return;
  // Si todavía no se cargó el catálogo (primera carga sin cache local), NO tocar
  // el select — dejá las opciones que estén en el HTML para que no quede pelado.
  if (!cajerasCatalog || cajerasCatalog.length === 0) return;

  const valActual = state.cajera || sel.value;
  const nombres = cajerasCatalog
    .filter(c => c.activo !== false)
    .sort((a, b) => (a.orden || 0) - (b.orden || 0))
    .map(c => c.nombre);

  // Si el valor actual no está en la lista activa, igual lo agregamos para no
  // perder selección (ej. cajera renombrada o "Otra..." escrita manualmente).
  if (valActual && !nombres.includes(valActual)) nombres.push(valActual);

  // Estilos inline en cada <option> — sin esto, Chrome Windows hereda
  // el "text-white" del padre y deja los items invisibles.
  const opt = (n, label) =>
    `<option value="${n}" style="color:#111;background:#fff;">${label || n}</option>`;

  sel.innerHTML = nombres.map(n => opt(n)).join("") + opt("Otra", "Otra…");
  sel.value = valActual;
}

// ============================================================================
// Estado del formulario
// ============================================================================
// Tasas default (solo se usan si no hay tasa guardada del día; las del día son editables)
const TASA_BS_DEFAULT  = 0.0170;
const TASA_USD_DEFAULT = 5.10;
// 27/09/2026: la tasa por defecto de un cierre nuevo es la PARALELA VIGENTE central (config.fitmassa.com → Parámetros).
// Las constantes de arriba solo se usan si todavía no hay ninguna tasa central guardada.
function tasaDefBs()  { return rsPorBs()  || TASA_BS_DEFAULT; }
function tasaDefUsd() { return rsPorUsd() || TASA_USD_DEFAULT; }
/** Cierre no enviado y sin tasa puesta a mano con PIN → toma la vigente. Los enviados conservan la suya. */
function aplicarTasaVigente() {
  if (state.transmittedAt || state.tasaEditadaPor) return;
  state.tasaBsRs = tasaDefBs();
  state.tasaUsdRs = tasaDefUsd();
}

// Label visual vs nombre interno del catálogo
// "Dinheiro" es la key en la BD (dinheiro_rs) pero visualmente mostramos
// "Total venta efectivo" para que quede claro que es el BRUTO antes de gastos.
function displayIngresoName(nombre) {
  if (nombre === "Dinheiro") return "💵 Total venta efectivo";
  return nombre;
}

const state = {
  fecha: todayLocalISO(),
  cajera: loadCajera(),
  deteriorado: 0, // billetes en mal estado apartados para el banco (R$)
  ingresos: [],   // [{nombre, moeda, monto, preset, id?}]
  gastos: [],     // [{descripcion, monto, moeda, categoria, id?}]
  sacos: [],      // [{tipo, kg, cantidad, id?}] — detalle de sacos del día
  sacosTrigo: 0,  // total derivado (suma de cantidades) — legacy/compat
  tickets: 0,
  observacoes: "",
  cierreId: null, // UUID del cierre actual (si ya existe en DB)
  serverUpdatedAt: null, // updated_at del cierre que este equipo vio en el servidor (para detectar cambios hechos desde otro equipo)
  transmittedAt: null,  // si está seteado = cierre oficialmente cerrado
  unlockUntil: 0,       // ms timestamp hasta cuando el modo edición sigue activo
  tasaBsRs:  TASA_BS_DEFAULT,   // 1 Bs = X R$ para este cierre (se reemplaza por la vigente al cargar)
  tasaUsdRs: TASA_USD_DEFAULT,  // 1 USD = X R$ para este cierre
  tasaEditadaPor: null,         // quién cambió la tasa con PIN en este cierre (queda en tasa_editada_por)
  tasaEditadaAt: null,
};

let categorias = [];   // catálogo de categorías de gastos
let ingresosCatalog = []; // catálogo de formas de pago
let sacoProductos = [];   // catálogo de sacos (tipo + peso = un solo producto)

// Fallback por si Supabase no responde (la UI nunca queda sin opciones)
const SACO_PRODUCTOS_FALLBACK = [
  { nombre: "Azul", kg: 50, label: "Azul 50kg", color: "#2563eb", orden: 1 },
  { nombre: "Azul", kg: 45, label: "Azul 45kg", color: "#2563eb", orden: 2 },
  { nombre: "Rojo", kg: 50, label: "Rojo 50kg", color: "#dc2626", orden: 3 },
  { nombre: "Rojo", kg: 45, label: "Rojo 45kg", color: "#dc2626", orden: 4 },
  { nombre: "Trigo especial", kg: 50, label: "Trigo especial 50kg", color: "#f59e0b", orden: 5 },
  { nombre: "Trigo especial", kg: 45, label: "Trigo especial 45kg", color: "#f59e0b", orden: 6 },
];

// ⚠ Fallback hardcoded: si Supabase no responde o el catálogo está vacío,
// usar estos 6 presets para que la UI nunca se quede sin inputs.
// Sincronizado con forma_pago_catalogo en BD (ver references/schema.md).
const INGRESOS_CATALOG_FALLBACK = [
  { nombre: "PIX",          moeda: "R$",  preset: true, orden: 1, label: "PIX" },
  { nombre: "Dinheiro",     moeda: "R$",  preset: true, orden: 2, label: "Total venta efectivo" },
  { nombre: "Débito POS",   moeda: "R$",  preset: true, orden: 3, label: "Débito POS" },
  { nombre: "Pago Móvil",   moeda: "Bs",  preset: true, orden: 4, label: "Pago Móvil" },
  { nombre: "Bs efectivo",  moeda: "Bs",  preset: true, orden: 5, label: "Bs efectivo" },
  { nombre: "USD",          moeda: "USD", preset: true, orden: 6, label: "USD" },
];

// ============================================================================
// IndexedDB para persistencia offline
// ============================================================================
const DB_NAME = "oimira_caja";
const DB_VERSION = 1;
let db;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains("drafts")) {
        d.createObjectStore("drafts", { keyPath: "fecha" });
      }
      if (!d.objectStoreNames.contains("queue")) {
        d.createObjectStore("queue", { keyPath: "id", autoIncrement: true });
      }
    };
    req.onsuccess = (e) => { db = e.target.result; resolve(db); };
    req.onerror = (e) => reject(e);
  });
}

async function saveDraft() {
  if (!db) return;
  const tx = db.transaction("drafts", "readwrite");
  tx.objectStore("drafts").put({ ...state, savedAt: Date.now() });
  updateLastSaved("Borrador guardado " + new Date().toLocaleTimeString());
}

async function loadDraft(fecha) {
  if (!db) return null;
  return new Promise((resolve) => {
    const tx = db.transaction("drafts", "readonly");
    const req = tx.objectStore("drafts").get(fecha);
    req.onsuccess = () => {
      const d = req.result;
      if (!d) return resolve(null);
      // ⚠ Validación de coherencia: si la fecha DENTRO del draft no coincide con la
      //   clave con la que se consultó, es un draft corrupto (legado del bug timezone UTC).
      //   Lo descartamos y borramos para evitar confusión.
      if (d.fecha && d.fecha !== fecha) {
        console.warn(`[loadDraft] Descartando draft corrupto: key=${fecha} pero contenido.fecha=${d.fecha}`);
        // Borrar en background, no esperar
        try {
          const tx2 = db.transaction("drafts", "readwrite");
          tx2.objectStore("drafts").delete(fecha);
        } catch {}
        return resolve(null);
      }
      resolve(d);
    };
    req.onerror = () => resolve(null);
  });
}

async function deleteDraft(fecha) {
  if (!db) return;
  return new Promise((resolve) => {
    const tx = db.transaction("drafts", "readwrite");
    const req = tx.objectStore("drafts").delete(fecha);
    req.onsuccess = () => resolve(true);
    req.onerror = () => resolve(false);
  });
}

// ============================================================================
// Online / offline status
// ============================================================================
function updateStatus() {
  const dot = document.getElementById("statusDot");
  const txt = document.getElementById("statusText");
  if (navigator.onLine) {
    dot.className = "inline-block w-2 h-2 rounded-full online-dot";
    txt.textContent = "Conectado";
  } else {
    dot.className = "inline-block w-2 h-2 rounded-full offline-dot";
    txt.textContent = "Offline";
  }
}
window.addEventListener("online", updateStatus);
window.addEventListener("offline", updateStatus);

// ============================================================================
// Render UI
// ============================================================================
function renderIngresos() {
  const list = document.getElementById("ingresosList");
  list.innerHTML = "";
  state.ingresos.forEach((ing, idx) => {
    const row = document.createElement("div");
    row.className = "ingreso-row";
    row.innerHTML = `
      <span class="label">${escapeHtml(ing.label || displayIngresoName(ing.nombre))}</span>
      <span class="moeda">${ing.moeda}</span>
      <input type="number" inputmode="decimal" step="0.01" min="0"
             value="${ing.monto}" data-idx="${idx}" data-field="monto" />
      ${ing.preset ? '' : '<span class="delete-btn" data-idx="' + idx + '" data-action="del-ingreso">🗑</span>'}
    `;
    list.appendChild(row);
  });

  // Listeners
  list.querySelectorAll('input[data-field="monto"]').forEach(inp => {
    // Autoseleccionar contenido al enfocar (fix del "0" que no se reemplaza)
    inp.addEventListener("focus", (e) => e.target.select());
    inp.addEventListener("input", (e) => {
      const i = parseInt(e.target.dataset.idx);
      state.ingresos[i].monto = parseFloat(e.target.value) || 0;
      updateTotals();
      saveDraft();
    });
  });
  list.querySelectorAll('[data-action="del-ingreso"]').forEach(btn => {
    btn.addEventListener("click", (e) => {
      const i = parseInt(e.target.dataset.idx);
      state.ingresos.splice(i, 1);
      renderIngresos();
      updateTotals();
      saveDraft();
    });
  });
}

function renderGastos() {
  const list = document.getElementById("gastosList");
  list.innerHTML = "";
  state.gastos.forEach((g, idx) => {
    const card = document.createElement("div");
    card.className = "gasto-card";
    const catOptions = categorias.map(c =>
      `<option value="${escapeHtml(c.nombre)}" ${g.categoria === c.nombre ? 'selected' : ''}>${escapeHtml(c.nombre)}</option>`
    ).join('');

    card.innerHTML = `
      <span class="delete-btn" data-idx="${idx}">🗑</span>
      <input type="text" class="descripcion" placeholder="Descripción (ej. Entrega Pedro, Taxi, Agua)"
             value="${escapeHtml(g.descripcion)}" data-idx="${idx}" data-field="descripcion" />
      <div class="row">
        <input type="number" inputmode="decimal" step="0.01" min="0" class="monto"
               value="${g.monto}" data-idx="${idx}" data-field="monto" placeholder="0,00" />
        <select data-idx="${idx}" data-field="moeda">
          <option value="R$" ${g.moeda === 'R$' ? 'selected' : ''}>R$</option>
          <option value="Bs" ${g.moeda === 'Bs' ? 'selected' : ''}>Bs</option>
          <option value="USD" ${g.moeda === 'USD' ? 'selected' : ''}>US$</option>
        </select>
        <select data-idx="${idx}" data-field="categoria">
          ${catOptions}
        </select>
      </div>
    `;
    list.appendChild(card);
  });

  list.querySelectorAll('[data-field]').forEach(el => {
    if (el.tagName === "INPUT" && el.type === "number") {
      el.addEventListener("focus", (e) => e.target.select());
    }
    el.addEventListener("input", (e) => updateGastoField(e));
    el.addEventListener("change", (e) => updateGastoField(e));
  });
  list.querySelectorAll('.delete-btn').forEach(btn => {
    btn.addEventListener("click", (e) => {
      const i = parseInt(e.target.dataset.idx);
      state.gastos.splice(i, 1);
      renderGastos();
      updateTotals();
      saveDraft();
    });
  });
}

function updateGastoField(e) {
  const i = parseInt(e.target.dataset.idx);
  const field = e.target.dataset.field;
  const val = field === "monto" ? parseFloat(e.target.value) || 0 : e.target.value;
  state.gastos[i][field] = val;
  updateTotals();
  saveDraft();
}

// ============================================================================
// Sacos de trigo (tipo × peso × cantidad)
// ============================================================================
function sacoProductosSource() {
  return (sacoProductos && sacoProductos.length > 0) ? sacoProductos : SACO_PRODUCTOS_FALLBACK;
}
// Clave única de un producto = "nombre|kg" (para el value del select)
function sacoKey(nombre, kg) { return `${nombre}|${kg}`; }
function sacoLabel(p) { return p.label || `${p.nombre} ${p.kg}kg`; }

// Cálculo puro y testeado (ver outputs/sim/saco_sim.mjs)
function calcSacos(sacos) {
  let totalSacos = 0, totalKg = 0;
  const porTipo = {};
  (sacos || []).forEach(s => {
    const cant = parseInt(s.cantidad) || 0;
    const kg = parseFloat(s.kg) || 0;
    if (cant <= 0) return;
    totalSacos += cant;
    totalKg += cant * kg;
    porTipo[s.tipo] = porTipo[s.tipo] || { sacos: 0, kg: 0 };
    porTipo[s.tipo].sacos += cant;
    porTipo[s.tipo].kg += cant * kg;
  });
  return { totalSacos, totalKg, porTipo };
}

function updateSacosResumen() {
  const { totalSacos, totalKg } = calcSacos(state.sacos);
  state.sacosTrigo = totalSacos; // mantener total derivado para compat
  const avS = document.getElementById("sacosAviso");
  if (avS && totalSacos > 0) avS.classList.add("hidden");
  const hidden = document.getElementById("sacosTrigo");
  if (hidden) hidden.value = totalSacos;
  const res = document.getElementById("sacosResumen");
  if (res) {
    const kgFmt = totalKg.toLocaleString("pt-BR", { maximumFractionDigits: 0 });
    res.textContent = `${totalSacos} saco${totalSacos === 1 ? "" : "s"} · ${kgFmt} kg`;
  }
}

function renderSacos() {
  if (!Array.isArray(state.sacos)) state.sacos = [];
  const list = document.getElementById("sacosList");
  if (!list) return;
  list.innerHTML = "";

  const productos = sacoProductosSource();

  state.sacos.forEach((s, idx) => {
    const card = document.createElement("div");
    card.className = "flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-lg p-2";
    const selKey = sacoKey(s.tipo, s.kg);
    const opts = productos.map(p => {
      const k = sacoKey(p.nombre, p.kg);
      return `<option value="${escapeHtml(k)}" ${selKey === k ? "selected" : ""}>${escapeHtml(sacoLabel(p))}</option>`;
    }).join("");
    card.innerHTML = `
      <select data-idx="${idx}" data-field="producto" class="flex-1 p-2 border-2 border-gray-300 rounded-lg text-sm">${opts}</select>
      <input type="number" inputmode="numeric" min="0" step="1" value="${parseInt(s.cantidad) || 0}"
             data-idx="${idx}" data-field="cantidad"
             class="w-16 p-2 border-2 border-gray-300 rounded-lg text-center text-sm font-semibold" />
      <span class="delete-btn text-rose-600 cursor-pointer px-1" data-idx="${idx}" data-action="del-saco">🗑</span>
    `;
    list.appendChild(card);
  });

  list.querySelectorAll('[data-field="producto"]').forEach(sel => {
    sel.addEventListener("change", (e) => {
      const i = parseInt(e.target.dataset.idx);
      const [nombre, kg] = e.target.value.split("|");
      state.sacos[i].tipo = nombre;
      state.sacos[i].kg = parseFloat(kg) || 0;
      updateSacosResumen();
      saveDraft();
    });
  });
  list.querySelectorAll('[data-field="cantidad"]').forEach(inp => {
    inp.addEventListener("focus", e => e.target.select());
    const handler = (e) => {
      const i = parseInt(e.target.dataset.idx);
      state.sacos[i].cantidad = parseInt(e.target.value) || 0;
      updateSacosResumen();
      saveDraft();
    };
    inp.addEventListener("input", handler);
    inp.addEventListener("change", handler);
  });
  list.querySelectorAll('[data-action="del-saco"]').forEach(btn => {
    btn.addEventListener("click", (e) => {
      const i = parseInt(e.target.dataset.idx);
      state.sacos.splice(i, 1);
      renderSacos();
      updateSacosResumen();
      saveDraft();
    });
  });

  updateSacosResumen();
}

function updateTotals() {
  const sumRsIng = state.ingresos.filter(i => i.moeda === "R$").reduce((s, i) => s + (i.monto || 0), 0);
  const sumBsIng = state.ingresos.filter(i => i.moeda === "Bs").reduce((s, i) => s + (i.monto || 0), 0);
  const sumUsdIng = state.ingresos.filter(i => i.moeda === "USD").reduce((s, i) => s + (i.monto || 0), 0);
  const sumRsGas = state.gastos.filter(g => g.moeda === "R$").reduce((s, g) => s + (g.monto || 0), 0);
  const sumBsGas = state.gastos.filter(g => g.moeda === "Bs").reduce((s, g) => s + (g.monto || 0), 0);
  const sumUsdGas = state.gastos.filter(g => g.moeda === "USD").reduce((s, g) => s + (g.monto || 0), 0);

  const netoRs = sumRsIng - sumRsGas;
  const netoBs = sumBsIng - sumBsGas;
  const netoUsd = sumUsdIng - sumUsdGas;

  // Card principal destacada (resumen en vivo)
  setTxt("resVentaRs", fmt("R$", sumRsIng));
  setTxt("resVentaBs", fmt("Bs", sumBsIng));
  setTxt("resVentaUsd", fmt("US$", sumUsdIng));
  setTxt("resGastoRs", fmt("R$", sumRsGas));
  setTxt("resGastoBs", fmt("Bs", sumBsGas));
  setTxt("resGastoUsd", fmt("US$", sumUsdGas));
  setTxt("resNetoRs", fmt("R$", netoRs));
  setTxt("resNetoBs", fmt("Bs", netoBs));
  setTxt("resNetoUsd", fmt("US$", netoUsd));
  colorNeto("resNetoRs", netoRs);
  colorNeto("resNetoBs", netoBs);
  colorNeto("resNetoUsd", netoUsd);
  // Banner rojo si algún neto es negativo
  const banner = document.getElementById("negativoBanner");
  if (banner) {
    banner.classList.toggle("hidden", !(netoRs < 0 || netoBs < 0 || netoUsd < 0));
  }

  // === Gran Total Venta consolidado en R$ + Efectivo que queda ===
  const tbs = Number(state.tasaBsRs)  || tasaDefBs();
  const tusd = Number(state.tasaUsdRs) || tasaDefUsd();

  // Venta bruta efectivo = el monto que la cajera puso en "Dinheiro" (ahora "Total venta efectivo")
  const ventaEfectivoBruta = state.ingresos
    .filter(i => i.nombre === "Dinheiro" && i.preset)
    .reduce((s, i) => s + (Number(i.monto) || 0), 0);

  // Efectivo que queda físico = venta efectivo bruta - gastos R$
  const efectivoQueda = ventaEfectivoBruta - sumRsGas;

  // Gran total venta = todas las ventas convertidas a R$
  const granTotalVenta = sumRsIng + (sumBsIng * tbs) + (sumUsdIng * tusd);

  setTxt("granTotalVenta", fmt("R$", granTotalVenta));
  const efqEl = document.getElementById("efectivoQueda");
  if (efqEl) {
    efqEl.textContent = fmt("R$", efectivoQueda);
    efqEl.className = "text-xl mono font-black " + (efectivoQueda < 0 ? "text-red-700" : "text-amber-900");
  }

  // Preview de tasas (10/10/2026, pedido de Polley): se muestra "1 R$ = X Bs" y "1 USD = X Bs".
  // Internamente el cierre sigue guardando 1 Bs = X R$ (tasa_bs_rs) para no tocar cierres viejos.
  const fBs = (n) => (n > 0 && isFinite(n)) ? n.toLocaleString("es-VE", {minimumFractionDigits: 2, maximumFractionDigits: 2}) : "—";
  setTxt("tasaBsPreview", fBs(tbs > 0 ? 1 / tbs : 0));
  setTxt("tasaUsdBsPreview", fBs(tbs > 0 ? tusd / tbs : 0));
  setTxt("tasaUsdPreview", tusd.toLocaleString("es-VE", {minimumFractionDigits: 2, maximumFractionDigits: 4}));

  // Warning si faltan tasas con montos
  const hayBsSinTasa  = (sumBsIng > 0 || sumBsGas > 0) && tbs  === 0;
  const hayUsdSinTasa = (sumUsdIng > 0 || sumUsdGas > 0) && tusd === 0;
  const tw = document.getElementById("tasaWarning");
  if (tw) tw.classList.toggle("hidden", !(hayBsSinTasa || hayUsdSinTasa));

  // Card de totales detallada (la que ya existía)
  document.getElementById("totRsIng").textContent = fmt("R$", sumRsIng);
  document.getElementById("totBsIng").textContent = fmt("Bs", sumBsIng);
  document.getElementById("totRsGas").textContent = "-" + fmt("R$", sumRsGas);
  document.getElementById("totBsGas").textContent = "-" + fmt("Bs", sumBsGas);
  document.getElementById("netoRs").textContent = fmt("R$", netoRs);
  document.getElementById("netoBs").textContent = fmt("Bs", netoBs);
}

function setTxt(id, val) { const el = document.getElementById(id); if (el) el.textContent = val; }
function colorNeto(id, val) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove("text-green-700","text-red-700","text-gray-700");
  el.classList.add(val > 0 ? "text-green-700" : val < 0 ? "text-red-700" : "text-gray-700");
}

function fmt(moeda, n) {
  return `${moeda} ${n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
}

// ============================================================================
// Carga inicial
// ============================================================================
// 2026-09-24: copia local de los catálogos (categorías de gasto, formas de pago, sacos). Sin señal, la
// cajera ve la última lista buena en vez de un desplegable vacío o la lista fija vieja del código.
const CATALOGO_COPIA_KEY = "caja_catalogo_copia_v1";
function catalogoCopiaLeer() { try { return JSON.parse(localStorage.getItem(CATALOGO_COPIA_KEY) || "{}"); } catch { return {}; } }
function catalogoCopiaGuardar(clave, lista) {
  if (!Array.isArray(lista) || !lista.length) return;
  try { const c = catalogoCopiaLeer(); c[clave] = { t: Date.now(), d: lista }; localStorage.setItem(CATALOGO_COPIA_KEY, JSON.stringify(c)); } catch {}
}
function catalogoCopia(clave) { const c = catalogoCopiaLeer()[clave]; return (c && Array.isArray(c.d) && c.d.length) ? c.d : null; }
// Se aplica ANTES de pedir al servidor: sin señal, supabase-js reintenta varios segundos y la pantalla quedaba
// con el desplegable de categorías vacío mientras tanto.
function aplicarCatalogoCopia() {
  const cats = catalogoCopia("categorias"), fps = catalogoCopia("formas_pago"), sacos = catalogoCopia("sacos");
  if (cats && !categorias.length) categorias = cats;
  if (fps && !ingresosCatalog.length) ingresosCatalog = fps;
  if (sacos && !sacoProductos.length) sacoProductos = sacos;
}

async function loadCatalog() {
  // Categorías
  try {
    const { data: cats, error: e1 } = await supabase
      .from('categoria_gasto')
      .select('*')
      .eq('activo', true)
      .order('orden');
    if (!e1 && cats && cats.length > 0) { categorias = cats; catalogoCopiaGuardar("categorias", cats); }
  } catch (e) { console.warn("loadCatalog categorias error:", e); }
  if (!categorias || categorias.length === 0) categorias = catalogoCopia("categorias") || [{ nombre: "Otro" }];

  // Formas de pago
  try {
    const { data: fps, error: e2 } = await supabase
      .from('forma_pago_catalogo')
      .select('*')
      .eq('activo', true)
      .order('orden');
    if (!e2 && fps && fps.length > 0) { ingresosCatalog = fps; catalogoCopiaGuardar("formas_pago", fps); }
  } catch (e) { console.warn("loadCatalog formas_pago error:", e); }
  if (!ingresosCatalog || ingresosCatalog.length === 0) ingresosCatalog = catalogoCopia("formas_pago") || [];

  // ⚠ Si después del fetch ingresosCatalog sigue vacío, usar fallback hardcoded
  if (!ingresosCatalog || ingresosCatalog.length === 0) {
    console.warn("⚠ Supabase no devolvió formas de pago — usando fallback hardcoded");
    ingresosCatalog = INGRESOS_CATALOG_FALLBACK.slice();
  }

  // Cajeras (admin-manejable)
  try {
    const { data: cjs, error: ec } = await supabase
      .from('cajera').select('*').order('orden');
    if (!ec && cjs && cjs.length > 0) {
      cajerasCatalog = cjs;
      saveCajerasCache(cjs);
    }
  } catch (e) { console.warn("loadCatalog cajeras error:", e); }
  populateCajeraSelect();

  // Catálogo de sacos (tipo + peso = un solo producto)
  try {
    const { data, error } = await supabase
      .from('saco_producto').select('*').eq('activo', true).order('orden');
    if (!error && data && data.length > 0) { sacoProductos = data; catalogoCopiaGuardar("sacos", data); }
  } catch (e) { console.warn("loadCatalog saco_producto error:", e); }
  if (!sacoProductos || sacoProductos.length === 0) sacoProductos = catalogoCopia("sacos") || [];
  if (!sacoProductos || sacoProductos.length === 0) sacoProductos = SACO_PRODUCTOS_FALLBACK.slice();

  // Poblar ingresos preset si no hay nada cargado
  ensureIngresosPresets();
}

/**
 * Garantiza que los ingresos preset (PIX, Dinheiro, Débito, Pago Móvil, Bs, USD)
 * estén siempre visibles en la UI.
 * - Si state.ingresos está vacío → pobla todos los presets con monto 0
 * - Si ya tiene algunos → añade los presets que falten (mantiene los extras custom)
 */
function ensureIngresosPresets() {
  // Si el catálogo viene vacío (fetch aún no terminó o falló), usar fallback
  const source = (ingresosCatalog && ingresosCatalog.length > 0)
    ? ingresosCatalog
    : INGRESOS_CATALOG_FALLBACK;

  const existing = new Set(state.ingresos.map(i => i.nombre));
  const missing = source
    .filter(fp => !existing.has(fp.nombre))
    .map(fp => ({
      nombre: fp.nombre, moeda: fp.moeda, label: fp.label, monto: 0, preset: fp.preset,
    }));
  if (missing.length > 0) {
    // Agregar los faltantes al principio para que aparezcan en orden
    state.ingresos = [...missing, ...state.ingresos];
  }
}

async function loadExistingCierre() {
  // 11/11/2026 (auditoría sin internet): si este equipo tiene un envío pendiente de este día, lo que vale es lo que
  // está en este equipo; no se pisa la pantalla con la versión (más vieja) del servidor. Los que quedaron en conflicto
  // sí dejan ver la versión del servidor, para poder comparar y decidir.
  if (colaCierreLeer().some(x => x.fecha === state.fecha && !x.conflicto)) return;
  // Intentar traer el cierre del día si ya existe
  const { data, error } = await supabase
    .from('dia_cierre')
    .select('*, forma_pago_extra(*), dia_gasto(*), dia_saco(*)')
    .eq('fecha', state.fecha)
    .maybeSingle();

  if (error || !data) return;

  state.cierreId = data.id;
  state.serverUpdatedAt = data.updated_at || null;
  state.cajera = data.cajera || CAJERA_DEFAULT;
  state.sacosTrigo = data.sacos_trigo || 0;
  state.tickets = data.tickets || 0;
  state.observacoes = data.observacoes || "";
  state.transmittedAt = data.transmitted_at || null;  // null = borrador, timestamp = cerrado
  // Tasas históricas del cierre (inmutables): si no hay, usar defaults
  state.tasaBsRs  = data.tasa_bs_rs  != null ? Number(data.tasa_bs_rs)  : tasaDefBs();
  state.tasaUsdRs = data.tasa_usd_rs != null ? Number(data.tasa_usd_rs) : tasaDefUsd();
  state.tasaEditadaPor = data.tasa_editada_por || null;
  state.tasaEditadaAt  = data.tasa_editada_at  || null;

  // Rellenar ingresos: presets -> columnas fijas; no-preset (agregadas en admin) -> forma_pago_extra
  const fieldMap = {
    'PIX': 'pix_rs', 'Débito POS': 'debito_rs',
    'Pago Móvil': 'pago_movil_bs', 'Bs efectivo': 'bs_efectivo_bs',
    'USD': 'usd_usd'
  };
  const extras = data.forma_pago_extra || [];
  state.deteriorado = Number(data.efectivo_deteriorado_rs || 0);
  state.ingresos = ingresosCatalog.map(fp => {
    let monto = 0, id;
    if (fp.preset && fp.nombre === "Dinheiro") {
      const ve = Number(data.ventas_efectivo_rs || 0);
      monto = ve > 0 ? ve : Number(data.dinheiro_rs || 0);
    } else if (fp.preset && fieldMap[fp.nombre]) {
      monto = data[fieldMap[fp.nombre]] || 0;
    } else {
      const ext = extras.find(e => e.nombre === fp.nombre); // forma agregada en admin
      if (ext) { monto = ext.monto || 0; id = ext.id; }
    }
    return { nombre: fp.nombre, moeda: fp.moeda, label: fp.label, monto, preset: fp.preset, id };
  });

  // Formas de pago extra que NO están en el catálogo (ad-hoc/legacy)
  const catNames = new Set(ingresosCatalog.map(c => c.nombre));
  extras.filter(e => !catNames.has(e.nombre)).forEach(fpe => {
    state.ingresos.push({
      nombre: fpe.nombre, moeda: fpe.moeda, monto: fpe.monto || 0,
      preset: false, id: fpe.id
    });
  });

  // Gastos
  state.gastos = (data.dia_gasto || []).map(g => ({
    id: g.id,
    descripcion: g.descripcion,
    monto: g.monto || 0,
    moeda: g.moeda,
    categoria: g.categoria,
  }));

  // Sacos detallados
  state.sacos = (data.dia_saco || []).map(s => ({
    id: s.id,
    tipo: s.tipo,
    kg: Number(s.kg) || 0,
    cantidad: parseInt(s.cantidad) || 0,
  }));
}

function bindStatic() {
  // Fecha
  const fechaInput = document.getElementById("fecha");
  fechaInput.value = state.fecha;
  let _fechaReqId = 0;
  fechaInput.addEventListener("change", async (e) => {
    const reqId = ++_fechaReqId;
    const nuevaFecha = e.target.value;
    state.fecha = nuevaFecha;
    state.cierreId = null;
    state.serverUpdatedAt = null;
    state.ingresos = [];
    state.gastos = [];
    state.sacos = [];
    state.sacosTrigo = 0;
    state.deteriorado = 0;
    state.tickets = 0;
    state.observacoes = "";
    state.transmittedAt = null;
    state.unlockUntil = 0;
    // Reset de tasas al default — si no, quedan pegadas las del día anterior
    // y se guardan en tasa_bs_rs/tasa_usd_rs aunque el cierre nuevo no las haya editado.
    state.tasaBsRs  = tasaDefBs();
    state.tasaUsdRs = tasaDefUsd();
    state.tasaEditadaPor = null;
    state.tasaEditadaAt = null;
    if (_unlockTimer) { clearInterval(_unlockTimer); _unlockTimer = null; }

    // 1. Intentar cargar draft local (puede ser un día que la cajera dejó a medias)
    //    No dejamos que el draft pise state.cajera (viene de localStorage y es
    //    la cajera del turno actual, no la que estaba activa en el draft viejo).
    const draft = await loadDraft(nuevaFecha);
    if (reqId !== _fechaReqId) return;
    if (draft) {
      const cajeraActual = state.cajera;
      Object.assign(state, draft);
      state.cajera = cajeraActual;
    }

    // 2. Si estamos online, chequear si ya hay cierre transmitido en la DB
    if (navigator.onLine) {
      await loadExistingCierre();
      if (reqId !== _fechaReqId) return;
    }

    // 3. Garantizar que los presets (PIX, Dinheiro, Débito, Pago Móvil, Bs, USD)
    //    siempre estén visibles aunque no haya ni draft ni cierre en DB
    ensureIngresosPresets();
    aplicarTasaVigente();

    // NOTA: ya NO bloqueamos "días anteriores sin transmisión" — esos quedan
    // editables como borradores legítimos (caso cajera cargando de mañana
    // los datos de la noche anterior). Solo bloquea transmitted_at real.
    renderAll();
    applyLockState();
  });

  // Cajera — con persistencia entre sesiones (localStorage)
  // La lista de opciones se reconstruye desde la tabla "cajera" (cargada en loadCatalog).
  // populateCajeraSelect ya garantiza que el state.cajera esté presente y seleccionado.
  populateCajeraSelect();
  const cajeraSel = document.getElementById("cajera");
  cajeraSel.value = state.cajera;
  cajeraSel.addEventListener("change", (e) => {
    if (e.target.value === "Otra") {
      const nombre = prompt("Nombre de la cajera:");
      if (nombre) {
        state.cajera = nombre;
        const opt = document.createElement("option");
        opt.value = nombre; opt.textContent = nombre; opt.selected = true;
        cajeraSel.insertBefore(opt, cajeraSel.querySelector('option[value="Otra"]'));
      } else {
        // Si cancela el prompt, volver al valor anterior
        cajeraSel.value = state.cajera;
        return;
      }
    } else {
      state.cajera = e.target.value;
    }
    saveCajera(state.cajera);    // ← persistir entre sesiones
    saveDraft();
  });

  // Sacos de trigo: botón para agregar una fila (tipo × peso × cantidad)
  const addSacoBtn = document.getElementById("addSacoBtn");
  if (addSacoBtn) {
    addSacoBtn.addEventListener("click", () => {
      if (!Array.isArray(state.sacos)) state.sacos = [];
      const productos = sacoProductosSource();
      const p = productos[0] || { nombre: "Azul", kg: 50 };
      state.sacos.push({ tipo: p.nombre, kg: Number(p.kg) || 50, cantidad: 1 });
      renderSacos();
      saveDraft();
    });
  }

  // Tickets (con autoselect al tocar)
  const tickets = document.getElementById("tickets");
  tickets.addEventListener("focus", e => e.target.select());
  tickets.addEventListener("input", e => {
    state.tickets = parseInt(e.target.value) || 0; saveDraft();
  });

  // Observações
  document.getElementById("observacoes").addEventListener("input", e => {
    state.observacoes = e.target.value; saveDraft();
  });

  // Billetes deteriorados.
  // Antes este input no tenía listener: el valor no entraba al estado, no se
  // guardaba en el borrador y cualquier recarga lo borraba. La cajera lo veía
  // en pantalla pero al enviar el cierre se grababa 0. Por eso el panel del
  // dueño nunca mostraba nada.
  const detInput = document.getElementById("efectivoDeteriorado");
  if (detInput) {
    detInput.addEventListener("focus", e => e.target.select());
    detInput.addEventListener("input", e => {
      state.deteriorado = Number(e.target.value) || 0;
      saveDraft();
    });
  }

  // Tasas de cambio del día
  const tasaBs = document.getElementById("tasaBsRs");
  if (tasaBs) {
    tasaBs.value = state.tasaBsRs;
    tasaBs.addEventListener("focus", e => e.target.select());
    tasaBs.addEventListener("input", e => {
      state.tasaBsRs = parseFloat(e.target.value) || 0;
      updateTotals();
      saveDraft();
    });
  }
  const tasaUsd = document.getElementById("tasaUsdRs");
  if (tasaUsd) {
    tasaUsd.value = state.tasaUsdRs;
    tasaUsd.addEventListener("focus", e => e.target.select());
    tasaUsd.addEventListener("input", e => {
      state.tasaUsdRs = parseFloat(e.target.value) || 0;
      updateTotals();
      saveDraft();
    });
  }

  // 27/09/2026: las tasas ya no se escriben a mano en el cierre; se cambian con PIN (quedan registradas) y valen para todas las apps.
  montarCambioTasa(document.getElementById("tasaCentral"), {
    url: SUPABASE_URL, key: SUPABASE_ANON_KEY, app: "caja",
    onCambio: (v) => {
      if (state.transmittedAt) { toast("💱 Tasa nueva guardada. Este cierre ya fue enviado y conserva su tasa."); return; }
      state.tasaBsRs = Number(v.rs_por_bs); state.tasaUsdRs = Number(v.rs_por_usd);
      state.tasaEditadaPor = v.usuario; state.tasaEditadaAt = v.creado;
      renderAll(); updateTotals(); saveDraft();
      toast("💱 Tasa nueva guardada y aplicada a este cierre");
    },
  });
  window.addEventListener("online", () => cargarTasaVigente(SUPABASE_URL, SUPABASE_ANON_KEY).then(() => { const c = document.getElementById("tasaCentral"); if (c && c.querySelector('[data-t="info"]')) { aplicarTasaVigente(); renderAll(); updateTotals(); } }));

  // Agregar ingreso nuevo
  document.getElementById("addIngresoBtn").addEventListener("click", () => {
    const nombre = prompt("Nombre de la forma de pago (ej. iFood, Zelle):");
    if (!nombre) return;
    const moeda = prompt("Moeda (R$ o Bs):", "R$");
    if (!moeda || (moeda !== "R$" && moeda !== "Bs")) return;
    state.ingresos.push({ nombre, moeda, monto: 0, preset: false });
    renderIngresos();
    saveDraft();
  });

  // Agregar gasto
  document.getElementById("addGastoBtn").addEventListener("click", () => {
    state.gastos.push({
      descripcion: "",
      monto: 0,
      moeda: "R$",
      categoria: categorias[0]?.nombre || "Otro",
    });
    renderGastos();
    saveDraft();
  });

  // Guardar borrador manual
  document.getElementById("guardarBtn").addEventListener("click", () => {
    saveDraft();
    toast("✅ Borrador guardado localmente");
  });

  // Descartar borrador (borra de IndexedDB el draft de la fecha actual y resetea la UI)
  const descartarBtn = document.getElementById("descartarBtn");
  if (descartarBtn) {
    descartarBtn.addEventListener("click", async () => {
      if (isLocked()) {
        toast("🔒 Este cierre ya está bloqueado");
        return;
      }
      if (!confirm("¿Descartar el borrador de " + state.fecha + "?\n\nSe borran solo los datos LOCALES no transmitidos. Los cierres ya cerrados en servidor no se tocan.")) return;
      await deleteDraft(state.fecha);
      // Resetear state de ingresos/gastos/tasas/campos
      state.ingresos = [];
      state.gastos = [];
      state.sacos = [];
      state.sacosTrigo = 0;
      state.deteriorado = 0;
      state.tickets = 0;
      state.observacoes = "";
      state.tasaBsRs  = tasaDefBs();
      state.tasaUsdRs = tasaDefUsd();
      state.tasaEditadaPor = null;
      state.tasaEditadaAt = null;
      state.cierreId = null;
      state.serverUpdatedAt = null;
      state.transmittedAt = null;
      state.unlockUntil = 0;
      // Re-cargar desde DB (por si hay cierre oficial que debe verse)
      if (navigator.onLine) await loadExistingCierre();
      // Asegurar presets visibles con monto 0
      ensureIngresosPresets();
      aplicarTasaVigente();
      renderAll();
      applyLockState();
      toast("🗑 Borrador descartado — cargado de cero");
    });
  }

  // Enviar → primero confirmar
  document.getElementById("enviarBtn").addEventListener("click", openConfirmModal);

  // Desbloqueo
  document.getElementById("unlockBtn").addEventListener("click", openUnlockModal);
  document.getElementById("unlock_cancel").addEventListener("click", () => toggleModal("modalUnlock", false));
  document.getElementById("unlock_submit").addEventListener("click", submitUnlockCode);
  document.getElementById("unlock_code").addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitUnlockCode();
  });

  // Confirm modal
  document.getElementById("conf_cancelar").addEventListener("click", () => toggleModal("modalConfirmar", false));
  document.getElementById("conf_enviar").addEventListener("click", (e) => {
    // Guard contra doble-click en el botón Confirmar: si ya fue activado, ignorar.
    const cBtn = e.currentTarget;
    if (cBtn.disabled) return;
    cBtn.disabled = true; // se rehabilita al reabrir el modal
    toggleModal("modalConfirmar", false);
    enviarCierre(/*transmitir*/ true);
  });
  document.getElementById("conf_check").addEventListener("change", (e) => {
    document.getElementById("conf_enviar").disabled = !e.target.checked;
  });
}

// ============================================================
// Helpers de modal/lock/unlock
// ============================================================
function toggleModal(id, show) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.toggle("hidden", !show);
}

// Marcador de "día anterior sin cierre real"
const LOCK_MARKER_DIA_ANTERIOR = "1970-01-01T00:00:00Z";

function isLocked() {
  // Está bloqueado si el cierre ya fue transmitido Y el unlock no está vigente
  if (!state.transmittedAt) return false;
  return Date.now() > (state.unlockUntil || 0);
}

function applyLockState() {
  const locked = isLocked();
  const inUnlock = state.transmittedAt && Date.now() < (state.unlockUntil || 0);

  // Banner locked
  const lockedBanner = document.getElementById("lockedBanner");
  lockedBanner.classList.toggle("hidden", !locked);
  if (locked) {
    const esHoy = state.fecha === todayLocalISO();
    const esMarkerDiaAnterior = state.transmittedAt === LOCK_MARKER_DIA_ANTERIOR;

    if (esMarkerDiaAnterior) {
      // Día anterior, sin transmisión previa real
      document.getElementById("lockedBannerTitle").textContent = "📅 Día anterior";
      document.getElementById("lockedBannerSubtitle").textContent =
        "Estás viendo un día pasado. Para cargar o modificar datos, pedí un código al administrador.";
    } else {
      // Transmisión real
      const d = new Date(state.transmittedAt);
      const cuando = d.toLocaleString("es-AR");
      document.getElementById("lockedBannerTitle").textContent = esHoy
        ? "🔒 Cierre del día ya transmitido"
        : "🔒 Cierre de día anterior transmitido";
      document.getElementById("lockedBannerSubtitle").textContent =
        `Transmitido ${cuando}. Pedí un código al administrador para editar.`;
    }
  }

  // Banner unlocked con timer
  const unlockedBanner = document.getElementById("unlockedBanner");
  unlockedBanner.classList.toggle("hidden", !inUnlock);

  // Deshabilitar inputs
  const editables = document.querySelectorAll("#fecha, #sacosTrigo, #tickets, #observacoes, #efectivoDeteriorado, #addIngresoBtn, #addGastoBtn, #addSacoBtn, #ingresosList input, #gastosList input, #gastosList select, #sacosList input, #sacosList select, #ingresosList button, #gastosList button, #enviarBtn, #guardarBtn");
  editables.forEach(el => {
    // fecha siempre se puede cambiar (para ver otros días)
    if (el.id === "fecha") return;
    if (locked) el.setAttribute("disabled", "true");
    else el.removeAttribute("disabled");
  });

  // Botón Enviar: cambia texto + color según el estado de bloqueo.
  // Al cambiar de día, state.transmittedAt = null → no locked → se restaura al original.
  const enviarBtn = document.getElementById("enviarBtn");
  if (enviarBtn) {
    if (locked) {
      enviarBtn.textContent = "🔒 Bloqueado — pedir código al admin";
      enviarBtn.classList.remove("bg-gradient-to-r", "from-green-600", "to-emerald-600");
      enviarBtn.classList.add("bg-gray-400", "cursor-not-allowed");
    } else {
      enviarBtn.textContent = "📤 Enviar cierre del día";
      enviarBtn.classList.remove("bg-gray-400", "cursor-not-allowed");
      enviarBtn.classList.add("bg-gradient-to-r", "from-green-600", "to-emerald-600");
    }
  }
}

// Timer del unlock
let _unlockTimer = null;
function startUnlockTimer() {
  if (_unlockTimer) clearInterval(_unlockTimer);
  _unlockTimer = setInterval(() => {
    const restante = state.unlockUntil - Date.now();
    if (restante <= 0) {
      clearInterval(_unlockTimer); _unlockTimer = null;
      state.unlockUntil = 0;
      applyLockState();
      toast("⏱ Modo edición expirado. Enviá si querés guardar cambios.");
      return;
    }
    const mm = Math.floor(restante / 60000);
    const ss = Math.floor((restante % 60000) / 1000);
    const el = document.getElementById("unlockedTimer");
    if (el) el.textContent = mm + ":" + String(ss).padStart(2, "0");
  }, 1000);
}

function openUnlockModal() {
  document.getElementById("unlock_code").value = "";
  document.getElementById("unlock_error").classList.add("hidden");
  toggleModal("modalUnlock", true);
  setTimeout(() => document.getElementById("unlock_code").focus(), 100);
}

async function submitUnlockCode() {
  const code = document.getElementById("unlock_code").value.trim();
  const errEl = document.getElementById("unlock_error");
  errEl.classList.add("hidden");
  if (!/^\d{6}$/.test(code)) {
    errEl.textContent = "El código debe tener 6 dígitos";
    errEl.classList.remove("hidden");
    return;
  }
  try {
    const { data, error } = await supabase.rpc("consume_unlock_code", {
      p_code: code,
      p_fecha: state.fecha,
      p_cajera: state.cajera,
    });
    if (error) throw error;
    if (!data?.ok) {
      errEl.textContent = data?.error || "Código inválido";
      errEl.classList.remove("hidden");
      return;
    }
    // Unlock por 30 minutos
    state.unlockUntil = Date.now() + 30 * 60 * 1000;
    toggleModal("modalUnlock", false);
    applyLockState();
    startUnlockTimer();
    toast("✅ Desbloqueado por 30 minutos" + (data.descripcion ? " — " + data.descripcion : ""));
  } catch (e) {
    errEl.textContent = "Error de conexión: " + (e.message || e);
    errEl.classList.remove("hidden");
  }
}

// ============================================================
// Modal de confirmación de envío
// ============================================================
// Protección al volver: en la app de caja la pantalla ES el cierre, así que el
// gesto de "volver" del celular sacaba a la cajera directo al hub, a veces con
// el cierre a medio cargar. Ahora pregunta antes de salir.
(function protegerSalida(){
  let saliendo = false;
  try { history.pushState({ cajaOiMira: 1 }, ""); } catch { return; }
  window.addEventListener("popstate", () => {
    if (saliendo) return;
    // Si hay algo cargado sin transmitir, avisar. Si está vacío, dejar salir.
    const hayDatos = (state.ingresos || []).some(i => Number(i.monto) > 0)
      || (state.gastos || []).length > 0
      || (state.sacos || []).length > 0
      || Number(state.deteriorado) > 0
      || Number(state.tickets) > 0;
    const cerrado = !!state.transmittedAt;
    if (!hayDatos || cerrado) { saliendo = true; history.back(); return; }
    if (confirm("¿Salir del cierre?\n\nLo cargado queda guardado como borrador en este teléfono, pero no se envía.")) {
      saliendo = true;
      history.back();
    } else {
      try { history.pushState({ cajaOiMira: 1 }, ""); } catch {}
    }
  });
})();

function openConfirmModal() {
  // Reset del guard de doble-click cada vez que se abre el modal
  const _confBtn = document.getElementById("conf_enviar");
  if (_confBtn) {
    _confBtn.disabled = !document.getElementById("conf_check")?.checked;
  }
  // Validar que haya algo que enviar
  const tieneIngresos = state.ingresos.some(i => Number(i.monto) > 0);
  const tieneGastos = state.gastos.some(g => Number(g.monto) > 0);
  if (!tieneIngresos && !tieneGastos && !state.sacosTrigo && !state.tickets) {
    toast("⚠️ No hay datos para cerrar");
    return;
  }
  // Validar que no haya gastos con monto > 0 sin descripción (evita descuadre entre dinheiro_rs y dia_gasto)
  const gastoSinDesc = state.gastos.find(g => Number(g.monto) > 0 && !(g.descripcion || "").trim());
  if (gastoSinDesc) {
    document.getElementById("gastosList")?.scrollIntoView({ behavior: "smooth", block: "center" });
    alert("💸 FALTA DESCRIPCIÓN EN UN GASTO\n\nCargaste un gasto con monto pero sin descripción.\n\nEscribí qué se pagó (o borrá esa fila) y volvé a enviar.");
    return;
  }
  // 🌾 TRIGO OBLIGATORIO: sin sacos del día no se puede cerrar
  const { totalSacos } = calcSacos(state.sacos);
  if (!(totalSacos > 0)) {
    const av = document.getElementById("sacosAviso");
    if (av) av.classList.remove("hidden");
    document.getElementById("sacosList")?.scrollIntoView({ behavior: "smooth", block: "center" });
    alert("🌾 FALTA EL TRIGO\n\nNo se puede cerrar el día sin registrar los sacos de trigo que se hicieron hoy.\n\nAgregá el tipo de saco y la cantidad en la sección 🌾 Sacos de trigo y volvé a enviar.");
    return;
  }
  // 🏧 Puntos de venta en 0: solo recordatorio (no bloquea)
  const pdvCero = state.ingresos
    .filter(i => i.preset && ["PIX", "Débito POS", "Pago Móvil"].includes(i.nombre) && !(Number(i.monto) > 0))
    .map(i => i.label || i.nombre);
  const pdvEl = document.getElementById("conf_pdv");
  if (pdvEl) {
    if (pdvCero.length) {
      pdvEl.textContent = "⚠️ Puntos de venta en 0: " + pdvCero.join(", ") + ". Si hubo ventas por ahí, cancelá y cargalas.";
      pdvEl.classList.remove("hidden");
    } else pdvEl.classList.add("hidden");
  }

  const sumR = state.ingresos.filter(i => i.moeda === "R$").reduce((s, i) => s + (Number(i.monto) || 0), 0);
  const sumB = state.ingresos.filter(i => i.moeda === "Bs").reduce((s, i) => s + (Number(i.monto) || 0), 0);
  const sumU = state.ingresos.filter(i => i.moeda === "USD").reduce((s, i) => s + (Number(i.monto) || 0), 0);
  const gasR = state.gastos.filter(g => g.moeda === "R$").reduce((s, g) => s + (Number(g.monto) || 0), 0);
  const gasB = state.gastos.filter(g => g.moeda === "Bs").reduce((s, g) => s + (Number(g.monto) || 0), 0);
  const gasU = state.gastos.filter(g => g.moeda === "USD").reduce((s, g) => s + (Number(g.monto) || 0), 0);
  // Gran total venta consolidado en R$ usando las tasas del día
  const tbs  = Number(state.tasaBsRs)  || tasaDefBs();
  const tusd = Number(state.tasaUsdRs) || tasaDefUsd();
  const granTotal = sumR + (sumB * tbs) + (sumU * tusd);
  const gastosTotalRs = gasR + (gasB * tbs) + (gasU * tusd);

  const fmt = (v, m) => m + " " + (Number(v) || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  document.getElementById("conf_fecha").textContent = state.fecha;
  document.getElementById("conf_cajera").textContent = state.cajera;
  document.getElementById("conf_ingR").textContent = fmt(sumR, "R$");
  document.getElementById("conf_ingB").textContent = fmt(sumB, "Bs");
  document.getElementById("conf_gasR").textContent = "− " + fmt(gasR, "R$");
  document.getElementById("conf_gasB").textContent = "− " + fmt(gasB, "Bs");
  document.getElementById("conf_tickets").textContent = state.tickets;
  document.getElementById("conf_sacos").textContent = state.sacosTrigo;
  document.getElementById("conf_check").checked = false;
  document.getElementById("conf_enviar").disabled = true;

  toggleModal("modalConfirmar", true);
}

function renderAll() {
  document.getElementById("fecha").value = state.fecha;
  document.getElementById("cajera").value = state.cajera;
  document.getElementById("sacosTrigo").value = state.sacosTrigo;
  document.getElementById("tickets").value = state.tickets;
  document.getElementById("observacoes").value = state.observacoes;
  { const det = document.getElementById("efectivoDeteriorado");
    if (det) det.value = Number(state.deteriorado) ? state.deteriorado : ""; }
  const tb = document.getElementById("tasaBsRs");
  const tu = document.getElementById("tasaUsdRs");
  if (tb) tb.value = state.tasaBsRs;
  if (tu) tu.value = state.tasaUsdRs;
  renderIngresos();
  renderGastos();
  renderSacos();
  updateTotals();
}

// ============================================================================
// Enviar al Supabase
// ============================================================================
async function enviarCierre(transmitir = true) {
  const btn = document.getElementById("enviarBtn");
  btn.disabled = true;
  btn.textContent = "⏳ Enviando...";
  const dot = document.getElementById("statusDot");
  dot.className = "inline-block w-2 h-2 rounded-full syncing-dot";

  try {
    // Map preset ingresos a columnas de dia_cierre
    const getPreset = (nombre) => state.ingresos.find(i => i.nombre === nombre && i.preset)?.monto || 0;

    // Venta efectivo bruta (lo que la cajera cargó en "Total venta efectivo"/Dinheiro)
    const ventasEfectivoRs = getPreset('Dinheiro');
    // Mismo filtro para gastosRs y paquete.gastos: evita descuadre entre dinheiro_rs y dia_gasto
    const gastosValidos = state.gastos
      .filter(g => (g.descripcion || "").trim() && Number(g.monto) > 0)
      .map(g => ({ descripcion: g.descripcion.trim(), categoria: g.categoria, monto: Number(g.monto), moeda: g.moeda }));
    // Gastos en R$ del día (para derivar el "dinheiro_rs" legacy = efectivo que queda)
    const gastosRs = gastosValidos
      .filter(g => g.moeda === "R$")
      .reduce((s, g) => s + g.monto, 0);
    const dinheiroRsNeto = Math.round((ventasEfectivoRs - gastosRs) * 100) / 100;

    const cierrePayload = {
      fecha: state.fecha,
      cajera: state.cajera,
      pix_rs: getPreset('PIX'),
      dinheiro_rs: dinheiroRsNeto,              // ⚠ legacy: efectivo neto que queda
      ventas_efectivo_rs: ventasEfectivoRs,      // nuevo: venta efectivo bruta
      efectivo_deteriorado_rs: Number(state.deteriorado) || 0, // billetes en mal estado (para banco)
      debito_rs: getPreset('Débito POS'),
      pago_movil_bs: getPreset('Pago Móvil'),
      bs_efectivo_bs: getPreset('Bs efectivo'),
      usd_usd: getPreset('USD'),
      tasa_bs_rs:  Number(state.tasaBsRs)  || tasaDefBs(),
      tasa_usd_rs: Number(state.tasaUsdRs) || tasaDefUsd(),
      tasa_editada_por: state.tasaEditadaPor || null,
      tasa_editada_at:  state.tasaEditadaAt  || null,
      sacos_trigo: calcSacos(state.sacos).totalSacos, // total derivado (compat)
      tickets: state.tickets,
      observacoes: state.observacoes,
      device: DEVICE_NAME,
    };
    // Solo marcar transmitted_at cuando es confirmación oficial del cierre
    if (transmitir) {
      cierrePayload.transmitted_at = new Date().toISOString();
    }

    // Paquete completo del cierre (independiente de `state`, para poder reenviarlo solo más tarde)
    const paquete = {
      fecha: state.fecha,
      cierreId: state.cierreId || null,
      equipo: cajaEquipoId(),                    // qué equipo lo envía
      base: state.serverUpdatedAt || null,       // qué versión del servidor vio este equipo (null = ninguna)
      transmitir,
      cierrePayload,
      extras: state.ingresos.filter(i => !i.preset && i.monto > 0)
        .map(i => ({ nombre: i.nombre, moeda: i.moeda, monto: i.monto })),
      gastos: gastosValidos,
      sacos: (state.sacos || []).filter(s => (parseInt(s.cantidad) || 0) > 0)
        .map(s => ({ tipo: s.tipo, kg: Number(s.kg) || 0, cantidad: parseInt(s.cantidad) || 0 })),
      creado: new Date().toISOString(),
    };
    ULTIMO_PAQUETE = paquete;

    // Sin señal: no intentar, guardar en cola y avisar con calma
    if (!navigator.onLine) { encolarCierre(paquete); return; }

    const res = await enTurno(() => enviarConTope(paquete, 12000));
    state.cierreId = res.id;
    state.serverUpdatedAt = res.updated_at || state.serverUpdatedAt;
    colaCierreQuitar(paquete.fecha, paquete.creado);

    if (res.aplicado === false) {
      // el servidor ya tenía una versión más nueva de este mismo equipo: se muestra esa
      await loadExistingCierre(); ensureIngresosPresets(); renderAll();
      toast("ℹ️ En el servidor ya había una versión más nueva de este cierre. Se muestra esa.", 7000);
    } else if (transmitir) {
      state.transmittedAt = cierrePayload.transmitted_at;
      state.unlockUntil = 0; // consume el unlock si estaba activo
      applyLockState();
      toast("🔒 Día cerrado oficialmente. Solo editable con código de admin.");
    } else {
      toast("✅ Cierre enviado correctamente");
    }
    saveDraft();   // el borrador recuerda que ya se envió (y qué versión del servidor vio este equipo)
    updateStatus();

  } catch (err) {
    console.error(err);
    const mio = ULTIMO_PAQUETE && ULTIMO_PAQUETE.fecha === state.fecha ? ULTIMO_PAQUETE : null;
    if (mio && esChoque(err)) {
      // Otro equipo (o el Admin) cambió este día, o el día ya está cerrado: no se reemplaza a ciegas
      cierreEnConflicto(mio, err.cierre, err.message === "BLOQUEADO");
    } else if (esSinSesion(err) && mio) {
      // Sin sesión válida: el cierre NO se pierde; queda en cola y se envía apenas entre con su PIN
      const guardado = colaCierreGuardar(mio); localStorage.removeItem(CAJA_SES_KEY);
      mostrarGateCaja(guardado ? "Para enviar el cierre, entra con tu PIN. Tu cierre quedó guardado en este equipo."
        : "Para enviar el cierre, entra con tu PIN. Después toca otra vez «Enviar cierre del día».");
    } else if (esErrorDeRed(err) && mio) {
      // Señal caída o servidor sin responder: queda en cola y se reenvía solo
      encolarCierre(mio);
    } else {
      // El servidor lo rechazó (el guardado es todo o nada: en el servidor no cambió nada)
      toast("❌ El servidor no aceptó el cierre: " + (err.message || err) + " — No se envió. Tus datos siguen en pantalla: corrígelo y vuelve a enviar.", 9000);
    }
    updateStatus();
  } finally {
    // No tocar el botón directamente: applyLockState decide el texto/disable
    // según state.transmittedAt. Si la transmisión fue exitosa el botón queda
    // "🔒 Bloqueado"; si hubo error vuelve a "📤 Enviar cierre del día".
    applyLockState();
  }
}

// ============================================================================
// Cola de cierres pendientes (sin señal / servidor caído) — se reenvían solos
// ============================================================================
let ULTIMO_PAQUETE = null;
const COLA_CIERRE_KEY = "caja_cola_cierres_v1";

// 11/11/2026 (auditoría sin internet): el cierre se guarda COMPLETO en el servidor con UNA sola llamada
// (oimira_caja.cierre_guardar): o se guarda todo o no cambia nada. El servidor además no deja que una versión
// vieja pise a una nueva, avisa si otro equipo cambió ese día y respeta el día cerrado.
const CAJA_EQUIPO_KEY = "caja_equipo_id";
let CAJA_EQUIPO_MEM = null;
function cajaEquipoId() {
  try {
    let e = localStorage.getItem(CAJA_EQUIPO_KEY);
    if (!e) { e = (crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(36).slice(2)); localStorage.setItem(CAJA_EQUIPO_KEY, e); }
    return e;
  } catch { return CAJA_EQUIPO_MEM || (CAJA_EQUIPO_MEM = "mem-" + Date.now() + "-" + Math.random().toString(36).slice(2)); }
}
async function persistirCierre(p, opciones = {}) {
  if (!cajaToken()) throw new Error(SIN_SESION); // sin sesión no se toca el servidor: el paquete queda en cola
  const cuerpo = {
    equipo: p.equipo || cajaEquipoId(), creado: p.creado || new Date().toISOString(), base: p.base || null,
    forzar: !!p.forzar || !p.equipo,   // paquetes guardados por una versión anterior de la app: como antes (gana el último)
    cierre: p.cierrePayload, extras: p.extras || [], gastos: p.gastos || [], sacos: p.sacos || [],
  };
  let q = supabase.rpc("cierre_guardar", { p: cuerpo });
  if (opciones.signal && q.abortSignal) q = q.abortSignal(opciones.signal);
  const { data, error } = await q;
  if (error) throw error;
  if (!data || data.ok !== true) {
    const e = new Error(data && data.conflicto ? "CONFLICTO" : data && data.bloqueado ? "BLOQUEADO" : "respuesta inesperada del servidor");
    e.cierre = data || null; throw e;
  }
  return data;   // { ok, aplicado, id, updated_at, transmitted_at }
}
function esChoque(e) { return !!e && (e.message === "CONFLICTO" || e.message === "BLOQUEADO"); }
// Envío con tiempo límite que CANCELA de verdad el pedido vencido (antes seguía vivo y podía cruzarse con el reintento).
async function enviarConTope(p, ms) {
  const ctl = new AbortController();
  const vencio = new Promise((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("timeout: el servidor no respondió"))));
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await Promise.race([persistirCierre(p, { signal: ctl.signal }), vencio]); }
  finally { clearTimeout(t); }
}
// Un solo envío a la vez: el botón "Enviar" y la cola esperan su turno, nunca se enciman.
let CIERRE_TURNO = Promise.resolve();
function enTurno(fn) { const r = CIERRE_TURNO.then(fn, fn); CIERRE_TURNO = r.catch(() => {}); return r; }
function conTope(promesa, ms) {
  return Promise.race([promesa, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout: el servidor no respondió")), ms))]);
}
function esErrorDeRed(e) {
  if (!navigator.onLine) return true;
  const m = String((e && (e.message || e.details || e)) || "").toLowerCase();
  return m.includes("fetch") || m.includes("network") || m.includes("load failed") || m.includes("timeout") || (e && e.status >= 500);
}
function colaCierreLeer() { try { return JSON.parse(localStorage.getItem(COLA_CIERRE_KEY) || "[]"); } catch { return []; } }
function colaCierreEscribir(c) { let ok = true; try { localStorage.setItem(COLA_CIERRE_KEY, JSON.stringify(c)); } catch { ok = false; } pintarColaCierre(); return ok; } // false = el equipo no pudo guardarlo
function colaCierreGuardar(p) { return colaCierreEscribir([...colaCierreLeer().filter(x => x.fecha !== p.fecha), p]); } // el último paquete del día manda
// Quita de la cola SOLO la versión confirmada (y las anteriores a ella); una más nueva guardada mientras tanto se queda.
function colaCierreQuitar(fecha, hasta) { return colaCierreEscribir(colaCierreLeer().filter(x => !(x.fecha === fecha && (!hasta || !x.creado || x.creado <= hasta)))); }
const fechaDMA = (f) => String(f || "").split("-").reverse().join("/");
function cajaErroresGuardar(p, motivo) {
  try { localStorage.setItem("caja_cola_errores", JSON.stringify([...JSON.parse(localStorage.getItem("caja_cola_errores") || "[]"), { ...p, error: motivo, cuando: new Date().toISOString() }].slice(-10))); } catch {}
}
// Guarda el cierre en la cola y lo dice; si el equipo no pudo guardarlo, lo dice también (nunca "quedó guardado" sin serlo).
function encolarCierre(p) {
  if (colaCierreGuardar(p)) { avisoCierrePendiente(p); return true; }
  avisoCartel("⚠️", "No se pudo guardar el envío", `Este equipo no tiene espacio para guardar el envío del cierre del <b>${fechaDMA(p.fecha)}</b>.`,
    "Tus datos siguen en pantalla. No cierres la app: cuando vuelva la señal toca otra vez «Enviar cierre del día».", "#b91c1c");
  updateLastSaved("⚠️ Cierre SIN enviar y sin guardar en cola (" + new Date().toLocaleTimeString() + ")");
  return false;
}
function avisoCartel(icono, titulo, texto, destacado, color) {
  const ov = document.createElement("div");
  ov.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,.55);display:grid;place-items:center;z-index:9999;padding:18px";
  ov.innerHTML = `<div style="background:#fff;border-radius:18px;padding:22px 18px;max-width:380px;width:100%;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.25);font-family:system-ui,sans-serif">
    <div style="font-size:44px">${icono}</div>
    <h3 style="margin:8px 0 6px;font-size:18px;color:#0f172a">${titulo}</h3>
    <p style="margin:0 0 14px;font-size:14.5px;line-height:1.5;color:#334155">${texto}</p>
    <p style="margin:0 0 14px;font-weight:700;color:${color || "#0f766e"}">${destacado}</p>
    <button style="background:#0f766e;color:#fff;border:0;border-radius:12px;padding:13px 18px;font-size:15.5px;font-weight:700;cursor:pointer;width:100%">Entendido</button></div>`;
  ov.querySelector("button").onclick = () => ov.remove();
  document.body.appendChild(ov);
}
function pintarColaCierre() {
  const c = colaCierreLeer();
  let el = document.getElementById("colaCierreAviso");
  if (!c.length) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement("div"); el.id = "colaCierreAviso";
    el.style.cssText = "position:sticky;top:0;z-index:18;background:#fffbeb;border-bottom:2px solid #f59e0b;color:#92400e;padding:8px 14px;font-size:13px;line-height:1.4;text-align:center";
    const anchor = document.getElementById("srvBanner"); (anchor ? anchor : document.body.firstChild).insertAdjacentElement(anchor ? "afterend" : "beforebegin", el);
  }
  const pend = c.filter(x => !x.conflicto && !x.rechazado), choque = c.filter(x => x.conflicto), rech = c.filter(x => x.rechazado && !x.conflicto);
  const lista = (a) => a.map(x => fechaDMA(x.fecha)).join(", ");
  let h = "";
  if (pend.length) h += `⏳ Cierre del <b>${lista(pend)}</b> guardado en este equipo, pendiente de enviar. Se envía solo apenas vuelva la señal; no tienes que hacer nada.`;
  if (choque.length) h += `${h ? "<br>" : ""}⚠️ El cierre del <b>${lista(choque)}</b> guardado en este equipo <b>no se envió</b>: ese día ya tiene otro cierre en el servidor. <u>Toca aquí para decidir.</u>`;
  if (rech.length) h += `${h ? "<br>" : ""}⛔ El servidor no aceptó el cierre del <b>${lista(rech)}</b>: ${String(rech[0].error || "").replace(/[<>&]/g, "")} Corrígelo en ese día y vuelve a enviar.`;
  el.innerHTML = h;
  el.style.cursor = choque.length ? "pointer" : "default";
  el.onclick = choque.length ? () => dialogoConflicto(choque[0]) : null;
}
// ---- Conflicto: el servidor ya tiene otro cierre de ese día que este equipo no había visto (o el día ya está cerrado) ----
function cierreEnConflicto(p, info, bloqueado) {
  const marcado = { ...p, conflicto: true, bloqueado: !!bloqueado, actual: (info && info.actual) || null };
  delete marcado.rechazado;
  const guardado = colaCierreGuardar(marcado);   // queda guardado en el equipo, sin reintentos automáticos
  dialogoConflicto(marcado, guardado);
}
let CONFLICTO_ABIERTO = false;
function dialogoConflicto(p, guardado = true) {
  if (CONFLICTO_ABIERTO) return; CONFLICTO_ABIERTO = true;
  const a = p.actual || {};
  const cuando = a.updated_at ? new Date(a.updated_at).toLocaleString("es-VE", { timeZone: APP_TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
  const esc = (t) => String(t == null ? "" : t).replace(/[<>&]/g, "");
  const ov = document.createElement("div"); ov.id = "cajaConflicto";
  ov.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,.6);display:grid;place-items:center;z-index:9999;padding:18px";
  ov.innerHTML = `<div style="background:#fff;border-radius:18px;padding:20px 16px;max-width:400px;width:100%;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.25);font-family:system-ui,sans-serif">
    <div style="font-size:40px">${p.bloqueado ? "🔒" : "⚠️"}</div>
    <h3 style="margin:6px 0;font-size:17.5px;color:#0f172a">${p.bloqueado ? "Ese día ya está cerrado" : "Ese día ya tiene otro cierre"}</h3>
    <p style="margin:0 0 10px;font-size:14px;line-height:1.5;color:#334155">El <b>${fechaDMA(p.fecha)}</b> ya tiene en el servidor un cierre${a.cajera ? " de <b>" + esc(a.cajera) + "</b>" : ""}${cuando ? ", guardado el " + cuando : ""}${a.cerrado ? " (cerrado oficialmente)" : ""}${p.bloqueado ? "." : " que este equipo no había visto."}</p>
    <p style="margin:0 0 12px;font-size:13.5px;font-weight:700;color:${guardado ? "#0f766e" : "#b91c1c"}">${guardado ? "Tu versión NO se perdió: quedó guardada en este equipo y no se envía hasta que decidas." : "Este equipo no pudo guardar tu versión: no cierres la app hasta decidir."}</p>
    <button id="cfVer" style="background:#0f766e;color:#fff;border:0;border-radius:12px;padding:12px;font-size:15px;font-weight:700;width:100%">Dejar el que está en el servidor</button>
    <button id="cfMio" style="margin-top:8px;background:#fff;color:#b45309;border:2px solid #f59e0b;border-radius:12px;padding:11px;font-size:14.5px;font-weight:700;width:100%">Reemplazarlo con el mío</button>
    <button id="cfLuego" style="margin-top:8px;background:#fff;color:#475569;border:1px solid #cbd5e1;border-radius:12px;padding:10px;font-size:13.5px;width:100%">Decidir después</button>
    <div id="cfMsg" style="margin-top:8px;font-size:13px;color:#b91c1c;min-height:18px"></div></div>`;
  document.body.appendChild(ov);
  const cerrar = () => { ov.remove(); CONFLICTO_ABIERTO = false; };
  const msgEl = ov.querySelector("#cfMsg"), bVer = ov.querySelector("#cfVer"), bMio = ov.querySelector("#cfMio");
  const refrescarPantalla = async () => {
    if (p.fecha !== state.fecha) return;
    try { await deleteDraft(p.fecha); } catch {}
    try { await loadExistingCierre(); } catch {}
    ensureIngresosPresets(); renderAll(); applyLockState();
  };
  ov.querySelector("#cfLuego").onclick = cerrar;
  bVer.onclick = async () => {
    cajaErroresGuardar(p, "descartado por la cajera: se dejó el cierre que ya estaba en el servidor");   // queda una copia por si acaso
    colaCierreQuitar(p.fecha, p.creado);
    cerrar(); await refrescarPantalla();
    toast("Se dejó el cierre que ya estaba en el servidor.", 6000);
  };
  bMio.onclick = async () => {
    if (!navigator.onLine) { msgEl.textContent = "Sin señal: inténtalo cuando vuelva el internet. Tu versión sigue guardada."; return; }
    bMio.disabled = bVer.disabled = true; bMio.textContent = "Enviando…";
    try {
      const res = await enTurno(() => enviarConTope({ ...p, forzar: true }, 15000));
      colaCierreQuitar(p.fecha, p.creado);
      if (p.fecha === state.fecha) { state.cierreId = res.id; state.serverUpdatedAt = res.updated_at || null; }
      cerrar(); await refrescarPantalla();
      toast(`✅ El cierre del ${fechaDMA(p.fecha)} se reemplazó con el de este equipo.`, 6000);
    } catch (e) {
      if (e && e.message === "BLOQUEADO") msgEl.textContent = "🔒 Ese día está cerrado oficialmente. Pide el código de desbloqueo al administrador, abre ese día, desbloquéalo y vuelve a tocar aquí. Tu versión sigue guardada.";
      else if (esSinSesion(e)) { cerrar(); if (cajaToken()) localStorage.removeItem(CAJA_SES_KEY); mostrarGateCaja("Entra con tu PIN y vuelve a decidir. Tu versión sigue guardada en este equipo."); return; }
      else if (esErrorDeRed(e)) msgEl.textContent = "Sin conexión con el servidor: inténtalo de nuevo en un momento. Tu versión sigue guardada.";
      else msgEl.textContent = "El servidor no lo aceptó: " + (e.message || e);
      bMio.disabled = bVer.disabled = false; bMio.textContent = "Reemplazarlo con el mío";
    }
  };
}
function avisoCierrePendiente(p) {
  updateLastSaved("⏳ Cierre pendiente de enviar (" + new Date().toLocaleTimeString() + ")");
  const ov = document.createElement("div");
  ov.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,.55);display:grid;place-items:center;z-index:9999;padding:18px";
  ov.innerHTML = `<div style="background:#fff;border-radius:18px;padding:22px 18px;max-width:380px;width:100%;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.25);font-family:system-ui,sans-serif">
    <div style="font-size:44px">📵</div>
    <h3 style="margin:8px 0 6px;font-size:18px;color:#0f172a">Sin conexión con el servidor</h3>
    <p style="margin:0 0 14px;font-size:14.5px;line-height:1.5;color:#334155">Tu cierre del <b>${p.fecha.split("-").reverse().join("/")}</b>${p.transmitir ? " (cierre oficial)" : ""} quedó guardado en este equipo, completo y con todos sus datos.</p>
    <p style="margin:0 0 14px;font-weight:700;color:#0f766e">No te preocupes: apenas regrese el internet se actualiza y todo estará bien. 👍</p>
    <button style="background:#0f766e;color:#fff;border:0;border-radius:12px;padding:13px 18px;font-size:15.5px;font-weight:700;cursor:pointer;width:100%">Entendido</button></div>`;
  ov.querySelector("button").onclick = () => ov.remove();
  document.body.appendChild(ov);
}
let COLA_CIERRE_ENVIANDO = false;
async function colaCierreEnviar() {
  if (COLA_CIERRE_ENVIANDO || !navigator.onLine) return;
  // los que quedaron en conflicto o rechazados esperan una decisión de la cajera: no se reintentan solos
  const pendientes = () => colaCierreLeer().filter(x => !x.conflicto && !x.rechazado).sort((a, b) => a.fecha.localeCompare(b.fecha));
  if (!pendientes().length) return;
  COLA_CIERRE_ENVIANDO = true;
  const vistos = new Set();   // cada versión se intenta una vez por vuelta; siempre se lee la cola ACTUAL
  try {
    while (true) {
      const p = pendientes().find(x => !vistos.has(x.fecha + "|" + x.creado)); if (!p) break;
      vistos.add(p.fecha + "|" + p.creado);
      try {
        const res = await enTurno(() => enviarConTope(p, 15000));
        colaCierreQuitar(p.fecha, p.creado);   // solo esta versión: una corrección guardada mientras tanto sigue en cola
        const quedaOtra = colaCierreLeer().some(x => x.fecha === p.fecha);
        if (p.fecha === state.fecha && !quedaOtra) {
          state.cierreId = res.id; state.serverUpdatedAt = res.updated_at || state.serverUpdatedAt;
          if (p.transmitir) { state.transmittedAt = res.transmitted_at || p.cierrePayload.transmitted_at; state.unlockUntil = 0; }
          applyLockState(); saveDraft();
        }
        if (!quedaOtra) toast(`✅ Cierre del ${fechaDMA(p.fecha)} enviado. ¡Todo en orden!`, 6000);
        updateLastSaved("Enviado " + new Date().toLocaleTimeString());
      } catch (e) {
        if (esChoque(e)) { cierreEnConflicto(p, e.cierre, e.message === "BLOQUEADO"); continue; }   // se conserva y se pregunta
        if (esSinSesion(e)) {                    // falta el PIN: conservar y pedirlo (nunca descartar el cierre)
          if (cajaToken()) localStorage.removeItem(CAJA_SES_KEY);
          mostrarGateCaja("Hay un cierre guardado en este equipo esperando para enviarse. Entra con tu PIN.");
          break;
        }
        if (esErrorDeRed(e)) break;              // sigue sin señal: conservar y reintentar luego
        // El servidor lo rechazó (todo o nada: allá no cambió nada). Se conserva marcado para corregirlo, sin reintentos.
        console.warn("cierre rechazado por el servidor", p.fecha, e);
        const motivo = String(e.message || e);
        cajaErroresGuardar(p, motivo);
        colaCierreEscribir(colaCierreLeer().map(x => (x.fecha === p.fecha && x.creado === p.creado) ? { ...x, rechazado: true, error: motivo } : x));
        toast(`⚠️ El servidor no aceptó el cierre del ${fechaDMA(p.fecha)}: ${motivo}`, 9000);
      }
    }
  } finally { COLA_CIERRE_ENVIANDO = false; }
}
window.addEventListener("online", () => setTimeout(colaCierreEnviar, 1500));
document.addEventListener("visibilitychange", () => { if (!document.hidden) colaCierreEnviar(); });
setInterval(colaCierreEnviar, 60000);
window.addEventListener("load", () => { pintarColaCierre(); setTimeout(colaCierreEnviar, 4000); });
try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch {}   // que el navegador no borre la cola ni los borradores

// ============================================================================
// Helpers UI
// ============================================================================
function toast(msg, ms = 4000) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  setTimeout(() => t.classList.add("hidden"), ms);
}

function updateLastSaved(text) {
  document.getElementById("lastSaved").textContent = text;
}

// ============================================================================
// Boot
// ============================================================================
(async () => {
  await openDB();
  updateStatus();

  // Pre-poblar presets con el fallback hardcoded ANTES de todo, para que
  // la UI muestre los 6 inputs aunque falle cualquier fetch posterior.
  aplicarCatalogoCopia();   // 2026-09-24: la última lista buena guardada en el equipo, antes que la fija del código
  ensureIngresosPresets();

  bindStatic();

  // Intentar cargar borrador local primero — pero proteger state.cajera
  // (viene de localStorage y refleja la cajera del turno actual; el draft puede
  // tener un nombre viejo de cuando se guardó).
  const draft = await loadDraft(state.fecha);
  if (draft) {
    const cajeraActual = state.cajera;
    Object.assign(state, draft);
    state.cajera = cajeraActual;
  }

  try { renderAll(); } catch (e) { console.warn("render previo con copia:", e); }

  await verificarSesionCaja(); // 2026-09-29: sin sesión muestra el PIN (sin señal deja seguir trabajando)

  try {
    await loadCatalog();
    if (navigator.onLine) {
      await loadExistingCierre();
    }
  } catch (e) {
    console.warn("Error cargando catálogo:", e);
    toast("⚠️ Sin conexión — usando datos locales");
  }

  // Garantizar que los presets siempre estén visibles (PIX, Dinheiro, Débito, Pago Móvil, Bs, USD).
  // Esto protege contra: draft incompleto, fallo de fetch del catálogo, carga de cierre legacy sin todos los campos.
  ensureIngresosPresets();
  try { await cargarTasaVigente(SUPABASE_URL, SUPABASE_ANON_KEY); } catch (e) { /* copia local */ }
  aplicarTasaVigente();

  // NOTA: ya no bloqueamos "días pasados sin transmitir" automáticamente.
  // Solo bloquea lo que realmente tiene transmitted_at != null (cierre oficial).
  // Así la cajera puede continuar borradores del día anterior sin pedir código.

  renderAll();
  applyLockState();
})();

// ============================================================================
// Instalación PWA — el botón aparece SOLO si la app NO está instalada
// ============================================================================
let deferredInstallPrompt = null;
function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches
      || window.navigator.standalone === true; // iOS Safari
}
function detectPlatformInstall() {
  const ua = navigator.userAgent;
  if (/iPad|iPhone|iPod/.test(ua)) return "ios";
  if (/Android/.test(ua)) return "android";
  return "desktop";
}
function refreshInstallBanner() {
  const banner = document.getElementById("installBanner");
  if (!banner) return;
  const plat = detectPlatformInstall();
  const puedeInstalar = !isStandalone() && (!!deferredInstallPrompt || plat === "ios");
  banner.classList.toggle("hidden", !puedeInstalar);
}
function openInstallModal() {
  const plat = detectPlatformInstall();
  ["installIos", "installAndroid", "installDesktop"].forEach(id => {
    document.getElementById(id)?.classList.add("hidden");
  });
  const showId = plat === "ios" ? "installIos" : plat === "android" ? "installAndroid" : "installDesktop";
  document.getElementById(showId)?.classList.remove("hidden");
  const nowBtn = document.getElementById("installNowBtn");
  if (nowBtn) nowBtn.classList.toggle("hidden", !(deferredInstallPrompt && plat !== "ios"));
  toggleModal("modalInstall", true);
}
async function triggerNativeInstall() {
  if (!deferredInstallPrompt) { toast("El navegador no ofreció instalación todavía"); return; }
  deferredInstallPrompt.prompt();
  const { outcome } = await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  toggleModal("modalInstall", false);
  if (outcome === "accepted") toast("✅ App instalada");
  refreshInstallBanner();
}
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  refreshInstallBanner();
});
window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  refreshInstallBanner();
  toast("🎉 App instalada en tu celular");
});
(function wireInstall() {
  document.getElementById("installBanner")?.addEventListener("click", openInstallModal);
  document.getElementById("installNowBtn")?.addEventListener("click", triggerNativeInstall);
  document.getElementById("installCloseBtn")?.addEventListener("click", () => toggleModal("modalInstall", false));
  refreshInstallBanner();
})();

// Sello de versión (para confirmar qué build está cargado en el dispositivo)
const APP_BUILD = "2026-12-11.1";
(function(){ const e = document.getElementById("appVersion"); if (e) e.textContent = "🥖 Caja · v" + APP_BUILD; })();

// ============================================================================
// Actualizaciones
// Problema que esto resuelve: antes el service worker solo se renovaba si el
// archivo sw.js cambiaba, y el sello de versión vivía en dos lugares distintos
// que se contradecían. Resultado: celulares con código viejo mostrando una
// versión y otra corriendo.
//   - se pide sw.js sin pasar por la caché del navegador (updateViaCache none)
//   - se revisa si hay versión nueva al abrir, al volver a la app y cada 5 min
//   - si la app estaba en segundo plano, se actualiza sola
//   - si la cajera está trabajando, aparece un aviso para tocar (no la interrumpe)
//   - se compara la versión del código con la del service worker y se avisa si no coinciden
// ============================================================================
if ("serviceWorker" in navigator) {
  let recargando = false;
  const recargar = () => { if (!recargando) { recargando = true; window.location.reload(); } };

  function avisarNuevaVersion(reg) {
    // Si la app no está a la vista, actualizar sin molestar.
    if (document.visibilityState !== "visible") return recargar();
    if (document.getElementById("swUpdateBar")) return;
    const bar = document.createElement("button");
    bar.id = "swUpdateBar";
    bar.textContent = "🔄 Nueva versión lista — tocá para actualizar";
    bar.setAttribute("style",
      "position:fixed;left:0;right:0;bottom:0;z-index:99998;border:0;padding:14px;" +
      "background:#16a34a;color:#fff;font-weight:700;font-size:14px;box-shadow:0 -2px 12px rgba(0,0,0,.25)");
    bar.onclick = () => { if (reg && reg.waiting) reg.waiting.postMessage("SKIP_WAITING"); recargar(); };
    document.body.appendChild(bar);
  }

  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(reg => {
    const buscar = () => { try { reg.update(); } catch {} };
    buscar();
    setInterval(buscar, 5 * 60 * 1000);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") buscar(); });

    reg.addEventListener("updatefound", () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener("statechange", () => {
        if ((nw.state === "installed" || nw.state === "activated") && navigator.serviceWorker.controller) {
          avisarNuevaVersion(reg);
        }
      });
    });

    // Chequeo de coherencia: el código y el service worker deben ser la misma versión.
    navigator.serviceWorker.addEventListener("message", (ev) => {
      const v = ev.data && ev.data.swVersion;
      if (v && v !== APP_BUILD) {
        console.warn(`[SW] Descalce de versiones — código ${APP_BUILD} / service worker ${v}`);
        const e = document.getElementById("appVersion");
        if (e) e.textContent = `🥖 Caja · v${APP_BUILD} ⚠ sw ${v}`;
        buscar();
      }
    });
    if (navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage("VERSION");
  }).catch(err => console.warn("SW fail:", err));

  navigator.serviceWorker.addEventListener("controllerchange", recargar);
}
