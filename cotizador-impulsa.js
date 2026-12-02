// ─── COTIZADOR IMPULSA (Plan A: cotización de un clic desde el dashboard) ────
// Reconstruye el flujo real de "Cotización Ágil" de Impulsa (host servicios-impulsa,
// autenticado con JWT de sesión). Una cotización = una "Venta/Preventa".
//
// Flujo:
//   1) getJwt()            → login server-side con IMPULSA_USER/IMPULSA_PASS (cacheado)
//   2) resolverCliente()   → GET /TercerosContactos/BuscarPorCRM; si no existe, crea
//   3) resolverVehiculo()  → GET /CotizadorAgil/Vehiculos (catálogo) + categoría/impuestos
//   4) crearCotizacion()   → POST /Ventas/Actualizar (ID:0) a nombre de Yeimy (IDResponsable 52)
//
// REQUISITOS en el .env del dashboard (Render):  IMPULSA_USER, IMPULSA_PASS
// NOTA: la ESCRITURA (crear) solo se prueba en el server desplegado; el entorno de
// desarrollo bloquea crear registros en Impulsa. Todo se loguea para depurar en vivo.
//
// Estado: v1 — núcleo listo; la resolución de categoría/impuestos por moto puede
// requerir ajuste tras la 1a prueba en vivo (ver resolverVehiculo()).

const SVC = process.env.IMPULSA_SVC_URL || 'https://servicios-impulsa-2ceeji4fra-uc.a.run.app/api';
const PORTAL = process.env.IMPULSA_PORTAL || 'https://socios.impulsacrm.com';

// IDs fijos de Serviautec (leídos de Impulsa 1-dic-2026)
const CONST = {
  IDEstablecimiento: 1,
  CodEstablecimiento: '550026948',
  IDResponsable: 52,              // YEIMI LAVERDE (clave: nace a su nombre)
  UsuarioCreacion: '1037603224',
  IDCanal: 5242,                  // "DIGITAL YEIMY"
  IDFormaPago: 881,               // "CAT" crédito a tu medida
  IDNivelInteres: 835,            // "AA" caliente
  TipoDestinatario: 'NAT',
  IDEstadoProceso: 826,          // "EP" En Proceso (nace Abierta=825; la movemos aquí)
  NitCompania: '901583211',
  TipoListaPrecios: 'MIX',
  CodigoSincroniza: 'NO',
  CodListaPrecios: '',
};

const pad = n => String(n).padStart(2, '0');
const fmt = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const ahora = () => fmt(new Date());
const masDias = n => fmt(new Date(Date.now() + n * 864e5));

// ── 1) JWT (login server-side, cacheado ~20 min) ────────────────────────────
let _jwt = null, _jwtExp = 0;
async function getJwt() {
  if (_jwt && Date.now() < _jwtExp) return _jwt;
  const user = process.env.IMPULSA_USER, pass = process.env.IMPULSA_PASS;
  if (!user || !pass) throw new Error('Falta IMPULSA_USER / IMPULSA_PASS en el .env del dashboard');
  // Login real de Impulsa (validado 1-dic-2026): POST /usuarios/ValidarCompletoAuditoria
  // body {Login,Password} → Datos.Jwt = token de sesión.
  const r = await fetch(`${SVC}/usuarios/ValidarCompletoAuditoria`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ Login: user, Password: pass }),
  });
  const d = await r.json().catch(() => ({}));
  const dat = d && d.Datos ? (Array.isArray(d.Datos) ? d.Datos[0] : d.Datos) : d;
  const tok = dat && dat.Jwt;
  if (!tok) throw new Error('Login Impulsa falló (revisar credenciales IMPULSA_USER/PASS): ' + JSON.stringify(d.Error || d).slice(0, 200));
  _jwt = /^Bearer /.test(tok) ? tok : 'Bearer ' + tok;
  _jwtExp = Date.now() + 20 * 60e3;
  return _jwt;
}

function H(jwt) { return { authorization: jwt, 'content-type': 'application/json', accept: 'application/json' }; }

// ── 2) Cliente (Tercero) ────────────────────────────────────────────────────
async function resolverCliente(jwt, { cedula, nombre, apellido, email, telefono, idDepartamento = 1, idCiudad = -1, genero = 'M', tipoDocumento = 127 }) {
  // Buscar por cédula
  const bu = await fetch(`${SVC}/TercerosContactos/BuscarPorCRM?TipoBusqueda=NIT&ValorBuscado=${encodeURIComponent(cedula)}&IDEstablecimiento=${CONST.IDEstablecimiento}`, { headers: H(jwt) });
  const bd = await bu.json().catch(() => ({}));
  const hit = (bd.Datos || [])[0];
  if (hit && (hit.ID || hit.IDTercero)) return { idTercero: hit.ID || hit.IDTercero, creado: false, raw: hit };

  // Crear contacto — forma EXACTA de Impulsa (Contactos/Actualizar).
  // Clave: la cédula va en "Nit"; nombres en Nombre1/Apellido1; IDs numéricos.
  const partes = String(nombre || '').trim().split(/\s+/).filter(Boolean);
  const body = {
    ID: null, IDTipoContacto: -1,
    IDGenero: -1,                          // -1 = no especificado (no bloquea la creación)
    IDTipoDocumento: Number(tipoDocumento) || 127,   // 127 = Cédula de ciudadanía
    Nit: cedula,
    Nombre1: partes[0] || nombre || '.', Nombre2: null,
    Apellido1: apellido || (partes.slice(1).join(' ') || '.'), Apellido2: null,
    Telefono1: '', Telefono2: telefono || '', Telefono3: '', Email: email || '',
    CantidadMotos: -1, Nacimiento: null, Activo: true, AutorizaHabeasData: true, Sistema: null,
    IDSegmentoComercial: -1, IDSegmentoPosventa: -1, IDSegmentoAuteco: -1, IDUso: -1,
    IDActividadEconomica: -1, IDEstadoCivil: -1, IDNivelEstudio: -1, IDEstrato: -1,
    IDNivelIngresos: -1, PersonasACargo: 0, ClubPulsar: false, CilindrajeAspiracional: 0,
    ListaDirecciones: [{ ID: 0, IDTipoDireccion: 0, IDDepartamento: idDepartamento > 0 ? idDepartamento : -1, IDCiudad: idCiudad > 0 ? idCiudad : -1, Direccion: '', Preferida: true }],
  };
  const cr = await fetch(`${SVC}/Contactos/Actualizar`, { method: 'POST', headers: H(jwt), body: JSON.stringify(body) });
  const cd = await cr.json().catch(() => ({}));
  const nuevo = cd.Datos && (Array.isArray(cd.Datos) ? cd.Datos[0] : cd.Datos);
  const id = nuevo && (nuevo.ID || nuevo.IDTercero);
  if (!id) throw new Error('No se pudo crear el cliente en Impulsa: ' + JSON.stringify(cd.Error || cd).slice(0, 200));
  return { idTercero: id, creado: true, raw: nuevo };
}

// ── 3) Vehículo (catálogo + categoría/impuestos para el Detalle) ─────────────
// Devuelve los campos del Detalle. OJO: Impulsa tiene 2 catálogos (VTEX visual y
// SAP de precios). El Detalle usa la Categoría SAP. Primera versión: toma precio y
// descripción del catálogo VTEX; categoría/SOAT/tránsito se intentan vía Productos
// y si no, se dejan en valores neutros (a AFINAR tras la 1a prueba en vivo).
async function resolverVehiculo(jwt, { marca, modelo, anio = '2027', precio }) {
  const out = { Modelo: String(anio), Marca: String(marca || '').toUpperCase(), Descripcion: modelo || '', Precio: Number(precio) || 0, Categoria: '', CodigoSOAT: '12', CodigoImpuesto: 'IVA', CodigoIVA: 'IVA', IDEntidadTransito: 1, ValorMatricula: 0, VueltasTransito: 0 };
  try {
    const r = await fetch(`${SVC}/CotizadorAgil/Vehiculos?brands=${encodeURIComponent(String(marca || '').toLowerCase())}&page=1&size=50&orderby=scoreDESC`, { headers: H(jwt) });
    const d = await r.json().catch(() => ({}));
    const data = (d.Datos && d.Datos.data) || [];
    const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const q = norm(modelo);
    const prod = data.find(x => norm(x.productName).includes(q) || q.includes(norm(x.productName))) || null;
    if (prod && prod.items && prod.items[0]) {
      out.Descripcion = prod.productName || out.Descripcion;
      if (!out.Precio) out.Precio = prod.items[0].price || 0;
      out.Categoria = prod.items[0].material || '';   // provisional: material VTEX
    }
  } catch (e) { /* log afuera */ }
  // Intento de categoría/impuestos SAP (puede volver vacío → se ajusta en vivo)
  try {
    const r2 = await fetch(`${SVC}/Productos/ObtenerParaCotizacion`, { method: 'POST', headers: H(jwt), body: JSON.stringify({ NitCompania: CONST.NitCompania, TipoListaPrecios: CONST.TipoListaPrecios, CodEstablecimiento: CONST.CodEstablecimiento, CodListaPrecios: CONST.CodListaPrecios, CodigoSincroniza: CONST.CodigoSincroniza, Marca: out.Marca, AnoModelo: String(anio), Nombre: null }) });
    const d2 = await r2.json().catch(() => ({}));
    const arr = d2.Datos || [];
    const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const q = norm(modelo);
    const sap = arr.find(x => norm(x.Descripcion || x.Nombre).includes(q)) || arr[0];
    if (sap) {
      out.Categoria = sap.Categoria || sap.CodigoCategoria || out.Categoria;
      if (sap.CodigoSOAT) out.CodigoSOAT = sap.CodigoSOAT;
      if (sap.ValorMatricula) { out.ValorMatricula = sap.ValorMatricula; out.VueltasTransito = sap.ValorMatricula; }
      if (sap.Precio && !precio) out.Precio = sap.Precio;
    }
  } catch (e) { /* log afuera */ }
  return out;
}

// ── 4) Crear cotización (POST /Ventas/Actualizar, ID:0) ─────────────────────
async function crearCotizacion(jwt, { idTercero, veh, observaciones }) {
  const total = (veh.Precio || 0) + (veh.ValorMatricula || 0);
  const payload = {
    ID: 0, Fecha: ahora(), FechaVencimiento: masDias(5),
    IDEstablecimiento: CONST.IDEstablecimiento, IDResponsable: CONST.IDResponsable,
    IDEstado: Number(process.env.IMPULSA_COT_IDESTADO) || 1303,
    IDNivelInteres: CONST.IDNivelInteres, IDFormaPago: CONST.IDFormaPago, IDCanal: CONST.IDCanal,
    IDTercero: idTercero, IDProspecto: null, IDOportunidad: null,
    TipoDestinatario: CONST.TipoDestinatario,
    Observaciones: (observaciones || 'Cotización desde el programa').slice(0, 500),
    UsuarioCreacion: CONST.UsuarioCreacion, FechaProximoContacto: ahora(), RealizoTestDrive: false,
    Detalles: [{
      IDCotizacion: 0, IDItem: 1, Modelo: veh.Modelo, Categoria: veh.Categoria,
      Descripcion: veh.Descripcion, Cantidad: 1, Precio: veh.Precio,
      DescuentoEnPorcentaje: false, Descuento: 0, ValorPrenda: 0,
      VueltasTransito: veh.VueltasTransito, EnviarCredito: false, IncluyePrenda: false,
      IDEntidadTransito: veh.IDEntidadTransito, ValorMatricula: veh.ValorMatricula, ValorGestor: 0,
      CodigoImpuesto: veh.CodigoImpuesto, ValorImpuesto: 0, CodigoIVA: veh.CodigoIVA, ValorIVA: 0,
      CodigoSOAT: veh.CodigoSOAT, ValorSOAT: 0, Total: total, Marca: veh.Marca,
    }],
    Adicionales: [], Creditos: [], TestDrives: [],
  };
  const r = await fetch(`${SVC}/Ventas/Actualizar`, { method: 'POST', headers: H(jwt), body: JSON.stringify(payload) });
  const d = await r.json().catch(() => ({}));
  const id = d.Datos && (Array.isArray(d.Datos) ? (d.Datos[0] && d.Datos[0].ID) : d.Datos.ID);
  const ok = !!(d.Exitoso && id);
  return { ok, idCotizacion: id || null, error: ok ? null : (d.Error?.MensajeUsuario || d.Error?.Mensaje || 'No se creó la cotización'), raw: d, payloadEnviado: payload };
}

// ── 5) Pasar a "En Proceso" (para que NO quede Abierta ni se reasigne) ──────
// POST /Cotizaciones/ActualizarEstado con params en la URL (IDCotizacion, IDEstado, Usuario).
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function pasarAProceso(jwt, idCotizacion) {
  // Formato que llegó al lookup (query en la URL). La recién creada a veces aún
  // no está visible ("no existe para la empresa 942") → esperar y reintentar.
  const qs = new URLSearchParams({ IDCotizacion: String(idCotizacion), IDEstado: String(CONST.IDEstadoProceso), Motivo: 'En seguimiento comercial', Usuario: CONST.UsuarioCreacion }).toString();
  const log = [];
  const esperas = [1500, 2500, 3500, 5000];   // hasta ~12.5s de margen
  for (let i = 0; i < esperas.length; i++) {
    await sleep(esperas[i]);
    try {
      const r = await fetch(`${SVC}/Cotizaciones/ActualizarEstado?${qs}`, { method: 'POST', headers: H(jwt), body: JSON.stringify({}) });
      const d = await r.json().catch(() => ({}));
      const err = d && d.Error && (d.Error.MensajeUsuario || d.Error.Mensaje);
      log.push({ intento: i + 1, Exitoso: d && d.Exitoso, error: err });
      if (d && d.Exitoso === true) return { ok: true, intentos: i + 1, log };
      if (err && !/no existe/i.test(err)) break;   // error distinto a "aún no existe" → no insistir
    } catch (e) { log.push({ intento: i + 1, error: e.message }); }
  }
  return { ok: false, log };
}

// ── Orquestador: de los datos del form → cotización creada y EN PROCESO ──────
async function cotizar({ cedula, nombre, apellido, email, telefono, genero, marca, modelo, anio, precio, observaciones }) {
  const jwt = await getJwt();
  const cli = await resolverCliente(jwt, { cedula, nombre, apellido, email, telefono, genero });
  const veh = await resolverVehiculo(jwt, { marca, modelo, anio, precio });
  const res = await crearCotizacion(jwt, { idTercero: cli.idTercero, veh, observaciones });
  let proceso = null;
  if (res.ok && res.idCotizacion) {
    try { proceso = await pasarAProceso(jwt, res.idCotizacion); } catch (e) { proceso = { ok: false, error: e.message }; }
  }
  return { ...res, enProceso: !!(proceso && proceso.ok), proceso, cliente: cli, vehiculo: veh };
}

module.exports = { cotizar, getJwt, resolverCliente, resolverVehiculo, crearCotizacion, pasarAProceso, CONST };
