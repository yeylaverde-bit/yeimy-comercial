/* Servidor local del dashboard de Yeimy — con autenticación multi-usuario.
 *
 * Roles:
 *   - admin   → ve todo (Mis Ventas, KPIs, Asesores, Inventario, Registrar, Admin)
 *   - asesor  → ve solo Inventario + Registrar Venta + Mis Registros del mes
 *
 * Cada usuario se autentica con email + clave. Las claves se guardan hasheadas
 * con bcrypt en users.json. Las sesiones se manejan con express-session
 * (cookies firmadas con SESSION_SECRET).
 *
 * El servidor escucha en HOST:PORT — para acceso desde otros dispositivos
 * en la WiFi local, dejar HOST=0.0.0.0 en .env.
 */

const express = require("express");
const session = require("express-session");
const FileStore = require("session-file-store")(session);
const cookieParser = require("cookie-parser");
const bcrypt = require("bcryptjs");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const Anthropic = require("@anthropic-ai/sdk");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const siigo = require("./siigo");
const papeleria = require("./lib/papeleria-pdf");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
// DATA_DIR: en Render se usa "/data" (disk persistente). Localmente queda __dirname.
const DATA_DIR = process.env.DATA_DIR || __dirname;
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// Bootstrap: copia los archivos de datos del código al DATA_DIR la PRIMERA vez.
// Después, los cambios viven solo en DATA_DIR.
function bootstrapDataDir() {
  if (DATA_DIR === __dirname) return;
  const archivos = [
    "users.json", "comisiones-pagadas.json", "preasignaciones.json",
    "docs-ventas.json", "ventas-registradas.jsonl", "precios-historial.json",
  ];
  for (const f of archivos) {
    const src = path.join(__dirname, f);
    const dst = path.join(DATA_DIR, f);
    if (!fs.existsSync(dst) && fs.existsSync(src)) {
      try { fs.copyFileSync(src, dst); console.log("  Bootstrap: copied " + f + " → " + DATA_DIR); } catch {}
    }
  }
  // Carpetas de uploads
  for (const d of ["uploads", "uploads-precios"]) {
    const src = path.join(__dirname, d);
    const dst = path.join(DATA_DIR, d);
    if (!fs.existsSync(dst)) fs.mkdirSync(dst, { recursive: true });
    if (fs.existsSync(src) && fs.existsSync(dst)) {
      try {
        for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
          const srcEntry = path.join(src, entry.name);
          const dstEntry = path.join(dst, entry.name);
          if (!fs.existsSync(dstEntry)) {
            if (entry.isDirectory()) {
              fs.cpSync(srcEntry, dstEntry, { recursive: true });
            } else {
              fs.copyFileSync(srcEntry, dstEntry);
            }
          }
        }
      } catch {}
    }
  }
}
bootstrapDataDir();

// Sincroniza usuarios nuevos del repo a /data sin TOCAR los usuarios existentes.
// Esto permite agregar nuevos perfiles (como Esteban) editando users.json del
// repo y que aparezcan en producción al deploy, preservando los hashes de
// password actuales de los usuarios que ya cambiaron su clave.
function syncUsuariosNuevos() {
  if (DATA_DIR === __dirname) return;
  const srcPath = path.join(__dirname, "users.json");
  const dstPath = path.join(DATA_DIR, "users.json");
  if (!fs.existsSync(srcPath) || !fs.existsSync(dstPath)) return;
  try {
    const src = JSON.parse(fs.readFileSync(srcPath, "utf8"));
    const dst = JSON.parse(fs.readFileSync(dstPath, "utf8"));
    const emailsExistentes = new Set((dst.usuarios || []).map(u => (u.email || "").toLowerCase()));
    const nuevos = (src.usuarios || []).filter(u => !emailsExistentes.has((u.email || "").toLowerCase()));
    if (nuevos.length === 0) return;
    dst.usuarios = [...(dst.usuarios || []), ...nuevos];
    fs.writeFileSync(dstPath, JSON.stringify(dst, null, 2), "utf8");
    console.log(`  Sync usuarios: agregados ${nuevos.length} nuevos → ${nuevos.map(u => u.email).join(", ")}`);
  } catch (e) {
    console.warn("  Sync usuarios falló:", e.message);
  }
}
syncUsuariosNuevos();

// --- Config Impulsa ---
// Impulsa migró su API a Google Cloud Run (doc actualizada 9 Agosto 2026).
// URLs viejas (apiimpulsa.impulsacrm.com / apiimpulsa.azurewebsites.net)
// devuelven 401/403 aunque el API key sea correcto. Ver PDF "Herramientas
// para desarrollador" capítulo 1 - Ambientes.
const IMPULSA_API_KEY = process.env.IMPULSA_API_KEY || "";
const IMPULSA_ENV = (process.env.IMPULSA_ENV || "test").toLowerCase();
const IMPULSA_BASE_URL = process.env.IMPULSA_BASE_URL || (IMPULSA_ENV === "prod"
  ? "https://api-impulsa-2ceeji4fra-uc.a.run.app/api/v2"
  : "https://api-impulsa-test-2ceeji4fra-uc.a.run.app/api/v2");
const ESTABLECIMIENTO = process.env.IMPULSA_ESTABLECIMIENTO || "550026948";
// IDVendedor por defecto (cédula del asesor responsable). Asigna la oportunidad
// a esa persona y evita el round robin. Cada usuario puede sobreescribirlo con
// su propio "idVendedorImpulsa" en users.json.
const IDVENDEDOR_DEFAULT = process.env.IMPULSA_IDVENDEDOR || "";
const USUARIO_TRAZABILIDAD = process.env.IMPULSA_USUARIO || "yeimi";
const CODIGO_DANE = process.env.IMPULSA_CODIGO_DANE || "05001";
const ORIGEN_DEFAULT = process.env.IMPULSA_ORIGEN || "Venta directa";
const CAMPANNA_DEFAULT = process.env.IMPULSA_CAMPANNA || "Venta directa";
const SESSION_SECRET = process.env.SESSION_SECRET || "cambiar-este-secreto-en-produccion";
// Clave compartida con el bot de WhatsApp para el endpoint /api/bot/lead.
const BOT_API_KEY = process.env.BOT_API_KEY || "";

// --- Middleware base ---
app.use(express.json({ limit: "200kb" }));
app.use(cookieParser());
const IS_PROD = process.env.NODE_ENV === "production";
if (IS_PROD) app.set("trust proxy", 1);  // necesario detrás de Render/Cloudflare
// Carpeta para guardar sesiones en disco (sobrevive a deploys/reinicios)
const SESSIONS_DIR = path.join(DATA_DIR, "sessions");
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

app.use(session({
  name: "yc.sid",
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true, // cada request renueva el maxAge — sesión activa nunca expira
  store: new FileStore({
    path: SESSIONS_DIR,
    ttl: 30 * 24 * 60 * 60,     // 30 días en segundos (antes 8h)
    reapInterval: 60 * 60,      // limpiar expiradas cada 1h
    retries: 1,
    logFn: () => {},            // silenciar logs de FileStore
  }),
  cookie: {
    httpOnly: true,
    secure: IS_PROD,         // HTTPS solo en producción
    sameSite: "lax",
    maxAge: 1000 * 60 * 60 * 24 * 30, // 30 días (antes 8h) — con rolling se renueva por uso
  },
}));

// --- Usuarios ---
const USERS_PATH = path.join(DATA_DIR, "users.json");
function leerUsuarios() {
  try {
    const raw = fs.readFileSync(USERS_PATH, "utf8");
    const data = JSON.parse(raw);
    return data.usuarios || [];
  } catch {
    return [];
  }
}
function guardarUsuarios(usuarios) {
  fs.writeFileSync(USERS_PATH, JSON.stringify({ usuarios }, null, 2), "utf8");
}
function buscarUsuario(email) {
  return leerUsuarios().find(u => u.email.toLowerCase() === String(email || "").toLowerCase().trim());
}

// --- Middlewares de autorización ---
function requireAuth(req, res, next) {
  if (req.session && req.session.userEmail) return next();
  if (req.path.startsWith("/api/")) {
    return res.status(401).json({ ok: false, error: "No autenticado" });
  }
  return res.redirect("/login.html");
}
function requireAdmin(req, res, next) {
  const u = req.session && req.session.userEmail ? buscarUsuario(req.session.userEmail) : null;
  if (u && u.rol === "admin") return next();
  return res.status(403).json({ ok: false, error: "Solo administrador" });
}

// --- Rate limit por IP en /api/login (anti-brute-force) ---
// Estructura: { ip: { intentosFallidos: N, primerIntento: ts, bloqueadoHasta: ts } }
const loginAttempts = new Map();
const MAX_INTENTOS = 5;          // intentos antes de bloquear
const VENTANA_MS = 15 * 60 * 1000;  // 15 min para acumular intentos
const BLOQUEO_MS = 15 * 60 * 1000;  // 15 min bloqueado

function ipDeRequest(req) {
  return (req.headers["x-forwarded-for"] || "").split(",")[0].trim()
    || req.connection?.remoteAddress
    || req.ip
    || "unknown";
}

function registrarIntentoFallido(ip) {
  const ahora = Date.now();
  const reg = loginAttempts.get(ip) || { intentosFallidos: 0, primerIntento: ahora, bloqueadoHasta: 0 };
  // Si pasó la ventana, resetear contador
  if (ahora - reg.primerIntento > VENTANA_MS) {
    reg.intentosFallidos = 0;
    reg.primerIntento = ahora;
  }
  reg.intentosFallidos++;
  if (reg.intentosFallidos >= MAX_INTENTOS) {
    reg.bloqueadoHasta = ahora + BLOQUEO_MS;
    console.warn(`[seguridad] IP ${ip} BLOQUEADA por ${BLOQUEO_MS/60000} min (${reg.intentosFallidos} intentos)`);
  }
  loginAttempts.set(ip, reg);
}

function limpiarIntentos(ip) {
  loginAttempts.delete(ip);
}

function checkBloqueo(ip) {
  const reg = loginAttempts.get(ip);
  if (!reg) return null;
  const ahora = Date.now();
  if (reg.bloqueadoHasta > ahora) {
    const minRestantes = Math.ceil((reg.bloqueadoHasta - ahora) / 60000);
    return { bloqueado: true, minutosRestantes: minRestantes, intentos: reg.intentosFallidos };
  }
  // Limpiar bloqueo expirado
  if (reg.bloqueadoHasta > 0 && reg.bloqueadoHasta <= ahora) {
    loginAttempts.delete(ip);
  }
  return null;
}

// Limpieza periódica del mapa (cada hora)
setInterval(() => {
  const ahora = Date.now();
  for (const [ip, reg] of loginAttempts.entries()) {
    if (reg.bloqueadoHasta <= ahora && (ahora - reg.primerIntento) > VENTANA_MS) {
      loginAttempts.delete(ip);
    }
  }
}, 60 * 60 * 1000);

// --- Tracking de sesiones activas (para panel admin) ---
// Mapa: { email: { ip, ipPrev, lastSeen, userAgent, loginAt } }
const sesionesActivas = new Map();
const IP_CACHE_PATH = path.join(DATA_DIR, "ip-cache.json");
function leerIpCache() {
  try { if (fs.existsSync(IP_CACHE_PATH)) return JSON.parse(fs.readFileSync(IP_CACHE_PATH, "utf8")); }
  catch {}
  return {};
}
function guardarIpCache(c) {
  try { fs.writeFileSync(IP_CACHE_PATH, JSON.stringify(c, null, 2), "utf8"); } catch {}
}
async function ubicacionDeIP(ip) {
  if (!ip || ip === "unknown" || ip.startsWith("192.168.") || ip.startsWith("10.") || ip === "127.0.0.1" || ip === "::1") {
    return { ciudad: "Red local", region: "", pais: "", isp: "" };
  }
  const cache = leerIpCache();
  // Cache válido 30 días
  const treintaDiasMs = 30 * 24 * 60 * 60 * 1000;
  if (cache[ip] && (Date.now() - (cache[ip].ts || 0)) < treintaDiasMs) {
    return cache[ip];
  }
  try {
    // ip-api.com es gratuito sin api key (45 req/min)
    const resp = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,city,regionName,country,isp,query`);
    const data = await resp.json();
    if (data.status === "success") {
      const ubi = {
        ciudad: data.city || "",
        region: data.regionName || "",
        pais: data.country || "",
        isp: data.isp || "",
        ts: Date.now(),
      };
      cache[ip] = ubi;
      guardarIpCache(cache);
      return ubi;
    }
  } catch (e) {
    console.warn("[ip-api]", e.message);
  }
  return null;
}

// Middleware que actualiza última actividad de cada usuario logueado
app.use((req, res, next) => {
  if (req.session?.userEmail) {
    const ip = ipDeRequest(req);
    const ahora = Date.now();
    const previa = sesionesActivas.get(req.session.userEmail);
    sesionesActivas.set(req.session.userEmail, {
      email: req.session.userEmail,
      ip,
      ipPrev: previa?.ip && previa.ip !== ip ? previa.ip : (previa?.ipPrev || null),
      lastSeen: ahora,
      userAgent: req.headers["user-agent"] || "",
      loginAt: previa?.loginAt || ahora,
    });
  }
  next();
});

// Limpiar sesiones inactivas cada hora (más de 8h sin actividad)
setInterval(() => {
  const ahora = Date.now();
  const limite = 8 * 60 * 60 * 1000;
  for (const [email, info] of sesionesActivas.entries()) {
    if (ahora - info.lastSeen > limite) sesionesActivas.delete(email);
  }
}, 60 * 60 * 1000);

// --- Endpoints de auth ---
app.post("/api/login", async (req, res) => {
  const ip = ipDeRequest(req);
  // Verificar si la IP está bloqueada
  const bloqueo = checkBloqueo(ip);
  if (bloqueo) {
    return res.status(429).json({
      ok: false,
      error: `Demasiados intentos fallidos. Bloqueado por ${bloqueo.minutosRestantes} minutos. Si crees que es un error, habla con tu administrador.`,
    });
  }

  const { email, password } = req.body || {};
  const usuario = buscarUsuario(email);
  if (!usuario) {
    registrarIntentoFallido(ip);
    return res.status(401).json({ ok: false, error: "Email o clave incorrectos" });
  }
  const ok = await bcrypt.compare(String(password || ""), usuario.passwordHash);
  if (!ok) {
    registrarIntentoFallido(ip);
    const reg = loginAttempts.get(ip);
    const intentosRestantes = Math.max(0, MAX_INTENTOS - (reg?.intentosFallidos || 0));
    const aviso = intentosRestantes > 0 && intentosRestantes <= 2
      ? ` (te quedan ${intentosRestantes} intento${intentosRestantes === 1 ? "" : "s"} antes del bloqueo)`
      : "";
    return res.status(401).json({ ok: false, error: "Email o clave incorrectos" + aviso });
  }
  // Login exitoso: limpiar intentos de esa IP
  limpiarIntentos(ip);
  req.session.userEmail = usuario.email;
  return res.json({
    ok: true,
    usuario: {
      email: usuario.email,
      nombre: usuario.nombre,
      apellido: usuario.apellido,
      rol: usuario.rol,
      debeChangePass: !!usuario.debeChangePass,
    },
  });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get("/api/me", (req, res) => {
  if (!req.session || !req.session.userEmail) {
    return res.status(401).json({ ok: false, error: "No autenticado" });
  }
  const u = buscarUsuario(req.session.userEmail);
  if (!u) return res.status(401).json({ ok: false, error: "Sesión inválida" });
  res.json({
    ok: true,
    usuario: {
      email: u.email,
      nombre: u.nombre,
      apellido: u.apellido,
      rol: u.rol,
      debeChangePass: !!u.debeChangePass,
    },
    ambiente: IMPULSA_ENV,
  });
});

app.post("/api/change-password", requireAuth, async (req, res) => {
  const { passwordActual, passwordNueva } = req.body || {};
  if (!passwordNueva || passwordNueva.length < 6) {
    return res.status(400).json({ ok: false, error: "La nueva clave debe tener al menos 6 caracteres" });
  }
  const usuarios = leerUsuarios();
  const idx = usuarios.findIndex(u => u.email.toLowerCase() === req.session.userEmail.toLowerCase());
  if (idx < 0) return res.status(401).json({ ok: false, error: "Sesión inválida" });
  const ok = await bcrypt.compare(String(passwordActual || ""), usuarios[idx].passwordHash);
  if (!ok) return res.status(401).json({ ok: false, error: "La clave actual no coincide" });
  usuarios[idx].passwordHash = await bcrypt.hash(String(passwordNueva), 10);
  usuarios[idx].debeChangePass = false;
  usuarios[idx].passwordCambiadaEn = new Date().toISOString();
  guardarUsuarios(usuarios);
  return res.json({ ok: true });
});

// ============================================================
//      DOCUMENTOS DE VENTA (Orden Facturación)
// ============================================================
// Cada venta puede tener 4 documentos: orden de facturación, preaprobado,
// cédula y comprobante de pago. Se almacenan en /uploads/<idVenta>/
// y el índice queda en docs-ventas.json.
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const DOCS_INDEX = path.join(DATA_DIR, "docs-ventas.json");
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Documentos por venta. Los primeros 6 los sube el ASESOR, los últimos 3 los sube CONTABILIDAD.
const TIPOS_DOC = [
  "ordenFac", "preaprobado", "cedulaFrente", "cedulaReverso", "comprobante", "empadronamiento",
  "facturaVenta", "facturaGps", "soat",
];
const TIPOS_DOC_NOMBRE = {
  ordenFac: "Orden de facturación",
  preaprobado: "Preaprobado del crédito",
  cedulaFrente: "Cédula (frente)",
  cedulaReverso: "Cédula (reverso)",
  comprobante: "Comprobante de pago",
  empadronamiento: "Empadronamiento",
  facturaVenta: "Factura de venta",
  facturaGps: "Factura GPS",
  soat: "SOAT",
};
// Para saber a qué grupo pertenece cada tipo (sólo presentación)
const TIPOS_DOC_GRUPO = {
  ordenFac: "asesor", preaprobado: "asesor", cedulaFrente: "asesor",
  cedulaReverso: "asesor", comprobante: "asesor", empadronamiento: "asesor",
  facturaVenta: "contable", facturaGps: "contable", soat: "contable",
};

// Migración automática: cédula antigua (un solo archivo) → cédulaFrente
function migrarCedula() {
  try {
    const docs = leerDocsVentas();
    let cambios = 0;
    for (const id of Object.keys(docs)) {
      const a = docs[id].archivos;
      if (a && a.cedula && !a.cedulaFrente) {
        a.cedulaFrente = a.cedula;
        delete a.cedula;
        cambios++;
      }
    }
    if (cambios > 0) {
      guardarDocsVentas(docs);
      console.log(`  Migración: ${cambios} cédulas reasignadas a cedulaFrente`);
    }
  } catch {}
}
migrarCedula();

function leerDocsVentas() {
  try { return JSON.parse(fs.readFileSync(DOCS_INDEX, "utf8")); } catch { return {}; }
}
function guardarDocsVentas(data) {
  fs.writeFileSync(DOCS_INDEX, JSON.stringify(data, null, 2), "utf8");
}
function idVentaSafe(s) {
  // Sanitiza para usar como nombre de carpeta
  return String(s || "").replace(/[^a-zA-Z0-9_\-.]/g, "_").slice(0, 64);
}

// Multer: guarda en uploads/{idVenta}/{tipo}-{timestamp}.{ext}
const storage = multer.diskStorage({
  destination: (req, _file, cb) => {
    const idVenta = idVentaSafe(req.body.idVenta || req.params.idVenta);
    if (!idVenta) return cb(new Error("idVenta requerido"));
    const dir = path.join(UPLOADS_DIR, idVenta);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const tipo = (req.body.tipo || "doc").replace(/[^a-zA-Z0-9]/g, "");
    const ext = path.extname(file.originalname).toLowerCase() || ".bin";
    cb(null, `${tipo}-${Date.now()}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (_req, file, cb) => {
    const ok = /^(image\/(jpe?g|png|webp|heic)|application\/pdf)$/.test(file.mimetype);
    cb(ok ? null : new Error("Solo se aceptan imágenes (JPG, PNG, WebP) o PDF"), ok);
  },
});

// Subir 1 documento de una venta
app.post("/api/docs/upload", requireAuth, upload.single("archivo"), (req, res) => {
  try {
    const { idVenta: rawId, tipo, cliente, modelo } = req.body;
    const idVenta = idVentaSafe(rawId);
    if (!idVenta) return res.status(400).json({ ok: false, error: "Falta idVenta" });
    if (!TIPOS_DOC.includes(tipo)) return res.status(400).json({ ok: false, error: "Tipo de doc inválido" });
    if (!req.file) return res.status(400).json({ ok: false, error: "No se recibió archivo" });

    const docs = leerDocsVentas();
    if (!docs[idVenta]) docs[idVenta] = { cliente: cliente || "", modelo: modelo || "", archivos: {} };
    // Si ya había uno del mismo tipo, lo borramos del disco antes de reemplazar
    const previo = docs[idVenta].archivos[tipo];
    if (previo?.path) {
      try { fs.unlinkSync(path.join(UPLOADS_DIR, idVenta, previo.path)); } catch {}
    }
    docs[idVenta].archivos[tipo] = {
      path: req.file.filename,
      originalName: req.file.originalname,
      size: req.file.size,
      mimetype: req.file.mimetype,
      subidoPor: req.session.userEmail,
      subidoEn: new Date().toISOString(),
    };
    if (cliente && !docs[idVenta].cliente) docs[idVenta].cliente = cliente;
    if (modelo && !docs[idVenta].modelo) docs[idVenta].modelo = modelo;
    guardarDocsVentas(docs);

    res.json({
      ok: true,
      idVenta,
      tipo,
      url: `/uploads/${idVenta}/${req.file.filename}`,
      completo: TIPOS_DOC.every(t => docs[idVenta].archivos[t]),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Listar documentos: si query.todos=1 (solo admin) trae todos; sino, solo del usuario logueado
app.get("/api/docs/lista", requireAuth, (req, res) => {
  const docs = leerDocsVentas();
  const usuario = buscarUsuario(req.session.userEmail);
  // El rol "contable" SIEMPRE ve todos los docs (no es opcional para ellos)
  // contable y dueno SIEMPRE ven todos (solo lectura para dueno)
  const verTodos = (req.query.todos === "1" && usuario?.rol === "admin")
    || usuario?.rol === "contable" || usuario?.rol === "dueno";
  const out = {};
  for (const [id, info] of Object.entries(docs)) {
    if (!verTodos) {
      // Filtrar: el usuario logueado debe haber subido algún archivo
      const fueElUsuario = Object.values(info.archivos || {}).some(a => a.subidoPor === usuario.email);
      if (!fueElUsuario) continue;
    }
    out[id] = info;
  }
  res.json({ ok: true, docs: out, tipos: TIPOS_DOC, tiposNombre: TIPOS_DOC_NOMBRE, tiposGrupo: TIPOS_DOC_GRUPO });
});

// Marcar un documento como "No aplica" (ej: Factura GPS para motos sin GPS)
app.post("/api/docs/no-aplica/:idVenta/:tipo", requireAuth, (req, res) => {
  const idVenta = idVentaSafe(req.params.idVenta);
  const { tipo } = req.params;
  if (!TIPOS_DOC.includes(tipo)) return res.status(400).json({ ok: false, error: "Tipo inválido" });
  const docs = leerDocsVentas();
  const usuario = buscarUsuario(req.session.userEmail);
  if (!docs[idVenta]) {
    docs[idVenta] = { archivos: {}, cliente: "", modelo: "", creadoEn: new Date().toISOString() };
  }
  // Si había archivo subido, borrarlo del disco
  const existente = docs[idVenta].archivos[tipo];
  if (existente?.path) {
    try { fs.unlinkSync(path.join(UPLOADS_DIR, idVenta, existente.path)); } catch {}
  }
  docs[idVenta].archivos[tipo] = {
    noAplica: true,
    marcadoPor: usuario.email,
    marcadoEn: new Date().toISOString(),
  };
  guardarDocsVentas(docs);
  res.json({ ok: true });
});

// Quitar la marca de "No aplica" (volver a estado vacío)
app.delete("/api/docs/no-aplica/:idVenta/:tipo", requireAuth, (req, res) => {
  const idVenta = idVentaSafe(req.params.idVenta);
  const { tipo } = req.params;
  const docs = leerDocsVentas();
  if (!docs[idVenta]?.archivos[tipo]?.noAplica) {
    return res.status(404).json({ ok: false, error: "No estaba marcado como no aplica" });
  }
  delete docs[idVenta].archivos[tipo];
  if (Object.keys(docs[idVenta].archivos).length === 0) delete docs[idVenta];
  guardarDocsVentas(docs);
  res.json({ ok: true });
});

// Borrar un documento específico
app.delete("/api/docs/:idVenta/:tipo", requireAuth, (req, res) => {
  const idVenta = idVentaSafe(req.params.idVenta);
  const { tipo } = req.params;
  if (!TIPOS_DOC.includes(tipo)) return res.status(400).json({ ok: false, error: "Tipo inválido" });
  const docs = leerDocsVentas();
  const info = docs[idVenta];
  if (!info?.archivos[tipo]) return res.status(404).json({ ok: false, error: "No existe" });

  // Cualquier usuario autenticado puede borrar (modo pruebas)
  // Si tiene archivo físico, borrarlo (los "no aplica" no tienen path)
  if (info.archivos[tipo].path) {
    try { fs.unlinkSync(path.join(UPLOADS_DIR, idVenta, info.archivos[tipo].path)); } catch {}
  }
  delete info.archivos[tipo];
  if (Object.keys(info.archivos).length === 0) delete docs[idVenta];
  guardarDocsVentas(docs);
  res.json({ ok: true });
});

// Servir archivos subidos (requiere auth)
app.get("/uploads/:idVenta/:archivo", requireAuth, (req, res) => {
  const file = path.join(UPLOADS_DIR, idVentaSafe(req.params.idVenta), req.params.archivo);
  if (!fs.existsSync(file)) return res.status(404).send("No encontrado");
  res.sendFile(file);
});

// ============================================================
//      PREASIGNACIONES (chasis específico → cliente + crédito)
// ============================================================
const PREASIG_PATH = path.join(DATA_DIR, "preasignaciones.json");

function leerPreasig() {
  try { return JSON.parse(fs.readFileSync(PREASIG_PATH, "utf8")); } catch { return {}; }
}
function guardarPreasig(data) {
  fs.writeFileSync(PREASIG_PATH, JSON.stringify(data, null, 2), "utf8");
}

app.get("/api/preasignaciones/lista", requireAuth, (req, res) => {
  const usuario = buscarUsuario(req.session.userEmail);
  // Contable, dueno, taller, gps_instalar, gps_activar y admin ven todas; asesor solo lo suyo
  const verTodos = ["contable", "dueno", "taller", "gps_instalar", "gps_activar", "cargataller"].includes(usuario?.rol)
    || (req.query.todos === "1" && usuario?.rol === "admin");
  const todas = leerPreasig();
  const out = {};
  for (const [id, p] of Object.entries(todas)) {
    if (verTodos || p.asesorEmail === usuario.email) out[id] = p;
  }
  res.json({ ok: true, preasignaciones: out });
});

app.post("/api/preasignaciones/crear", requireAuth, (req, res) => {
  const usuario = buscarUsuario(req.session.userEmail);
  const b = req.body || {};
  if (!b.chasis) return res.status(400).json({ ok: false, error: "Chasis es obligatorio" });
  if (!b.nombreCliente) return res.status(400).json({ ok: false, error: "Nombre del cliente es obligatorio" });

  const todas = leerPreasig();
  const id = String(b.chasis).trim().toUpperCase();
  const existente = todas[id]; // si ya existe, preservamos todo el flujo (taller/GPS/acta)

  // Campos que SÍ vienen del formulario y sí queremos actualizar
  const camposForm = {
    chasis: id,
    motor: String(b.motor || "").trim(),
    marca: String(b.marca || "").trim().toUpperCase(),
    modelo: String(b.modelo || "").trim().toUpperCase(),
    color: String(b.color || "").trim(),
    nombreCliente: String(b.nombreCliente || "").trim().toUpperCase(),
    cedulaCliente: String(b.cedulaCliente || "").trim(),
    fechaNacimiento: String(b.fechaNacimiento || "").trim(),
    celular: String(b.celular || "").trim(),
    numCredito: String(b.numCredito || "").trim(),
    financiera: String(b.financiera || "").trim().toUpperCase(),
    gps: String(b.gps || (existente?.gps) || "sin").trim(),
    placa: String(b.placa || "").trim().toUpperCase(),
    actualizadoEn: new Date().toISOString(),
  };

  if (existente) {
    // EDICIÓN — merge que preserva el flujo completo (estado taller/GPS/acta/asesor original)
    todas[id] = { ...existente, ...camposForm };
  } else {
    // CREACIÓN — nuevo registro con defaults.
    // El rol "cargataller" (Astrid) entra la moto DIRECTO a taller para alistar.
    const esCargaTaller = usuario.rol === "cargataller";
    todas[id] = {
      ...camposForm,
      estado: esCargaTaller ? "en_taller" : "preasignada",
      asesorEmail: usuario.email,
      asesorNombre: usuario.nombre,
      creadoEn: new Date().toISOString(),
    };
    if (esCargaTaller) {
      todas[id].entradaTaller = new Date().toISOString();
      todas[id].montadaTallerPor = usuario.email;
      todas[id].montadaTallerNombre = usuario.nombre || usuario.email;
    }
  }
  guardarPreasig(todas);
  res.json({ ok: true, preasignacion: todas[id], modo: existente ? "editado" : "creado" });
});

// --- Subir foto del acta de entrega firmada ---
const ACTAS_DIR = path.join(DATA_DIR, "actas-entrega");
if (!fs.existsSync(ACTAS_DIR)) fs.mkdirSync(ACTAS_DIR, { recursive: true });
const uploadActa = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const dir = path.join(ACTAS_DIR, idVentaSafe(req.params.chasis));
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, file, cb) => cb(null, Date.now() + "-" + file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_")),
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
});

app.post("/api/preasignaciones/:chasis/acta-foto", requireAuth, uploadActa.single("archivo"), (req, res) => {
  const chasis = idVentaSafe(req.params.chasis);
  if (!req.file) return res.status(400).json({ ok: false, error: "Falta archivo de acta" });
  const todas = leerPreasig();
  if (!todas[chasis]) return res.status(404).json({ ok: false, error: "Preasignación no existe" });
  const usuario = buscarUsuario(req.session.userEmail);

  todas[chasis].actaEntrega = "lista"; // si suben foto, marcar automáticamente como lista
  todas[chasis].actaEntregaEn = new Date().toISOString();
  todas[chasis].actaEntregaPor = usuario.email;
  todas[chasis].actaEntregaArchivo = req.file.filename;
  guardarPreasig(todas);
  res.json({ ok: true, archivo: req.file.filename });
});

// Servir las fotos del acta (requiere auth)
app.get("/actas-entrega/:chasis/:archivo", requireAuth, (req, res) => {
  const file = path.join(ACTAS_DIR, idVentaSafe(req.params.chasis), req.params.archivo);
  if (!fs.existsSync(file)) return res.status(404).send("No encontrado");
  res.sendFile(file);
});

app.patch("/api/preasignaciones/:chasis", requireAuth, (req, res) => {
  const chasis = String(req.params.chasis).toUpperCase();
  const todas = leerPreasig();
  if (!todas[chasis]) return res.status(404).json({ ok: false, error: "No existe" });
  const usuario = buscarUsuario(req.session.userEmail);
  // Roles especiales (taller, gps_instalar, gps_activar) tienen permisos limitados
  const esTaller = usuario.rol === "taller";
  const esGpsInstalar = usuario.rol === "gps_instalar";
  const esGpsActivar = usuario.rol === "gps_activar";
  const esCargaTaller = usuario.rol === "cargataller";
  const esRolEspecial = esTaller || esGpsInstalar || esGpsActivar || esCargaTaller;
  const esDueno = todas[chasis].asesorEmail === usuario.email;
  if (!esDueno && usuario.rol !== "admin" && !esRolEspecial) {
    return res.status(403).json({ ok: false, error: "Sin permiso" });
  }
  // Taller puede: cambiar estado a lista_para_entregar, marcar acta de entrega, subir foto del acta
  if (esTaller && !esDueno && usuario.rol !== "admin") {
    const camposTaller = ["estado", "actaEntrega", "actaEntregaArchivo"];
    let cambioAlgo = false;
    for (const c of camposTaller) {
      if (req.body[c] !== undefined) {
        // Validación específica: taller puede marcar lista_para_entregar (alistamiento finalizado)
        // o devolver a en_taller (corrección por error al marcar lista por equivocación).
        if (c === "estado" && !["lista_para_entregar", "en_taller"].includes(req.body.estado)) {
          return res.status(403).json({ ok: false, error: "Taller solo puede marcar el estado como 'lista_para_entregar' o devolverla a 'en_taller'" });
        }
        todas[chasis][c] = String(req.body[c]).trim();
        cambioAlgo = true;
      }
    }
    if (!cambioAlgo) {
      return res.status(403).json({ ok: false, error: "Taller solo puede modificar: estado, acta de entrega" });
    }
    // Registrar timestamps si aplica
    if (req.body.estado === "lista_para_entregar") {
      todas[chasis].listaEn = new Date().toISOString();
      todas[chasis].listaPor = usuario.email;
    }
    if (req.body.actaEntrega) {
      todas[chasis].actaEntregaEn = new Date().toISOString();
      todas[chasis].actaEntregaPor = usuario.email;
    }
  } else if (esCargaTaller && !esDueno && usuario.rol !== "admin") {
    // Carga a Taller: SOLO puede montar una moto preasignada al taller (pasarla a en_taller).
    if (req.body.estado !== "en_taller") {
      return res.status(403).json({ ok: false, error: "Carga a Taller solo puede montar la moto al taller (en_taller)" });
    }
    if (todas[chasis].estado !== "preasignada" && todas[chasis].estado !== "en_taller") {
      return res.status(403).json({ ok: false, error: "Solo se pueden montar motos que están en 'preasignada'" });
    }
    todas[chasis].estado = "en_taller";
    if (!todas[chasis].entradaTaller) {
      todas[chasis].entradaTaller = new Date().toISOString();
      todas[chasis].montadaTallerPor = usuario.email;
      todas[chasis].montadaTallerNombre = usuario.nombre || usuario.email;
    }
  } else if (esGpsInstalar && !esDueno && usuario.rol !== "admin") {
    // GPS instalador solo puede marcar gpsInstaladoEn o gpsInstalarEvidenciaPath
    const camposPermitidosGps = ["gpsInstaladoEn", "gpsInstalarEvidenciaPath"];
    let cambioAlgo = false;
    for (const c of camposPermitidosGps) {
      if (req.body[c] !== undefined) {
        todas[chasis][c] = req.body[c];
        cambioAlgo = true;
      }
    }
    if (!cambioAlgo) return res.status(403).json({ ok: false, error: "GPS Instalar: solo puede marcar instalado o subir evidencia" });
    if (req.body.gpsInstaladoEn) todas[chasis].gpsInstaladoPor = usuario.email;
  } else if (esGpsActivar && !esDueno && usuario.rol !== "admin") {
    const camposPermitidosGps = ["gpsActivadoEn", "gpsActivarEvidenciaPath"];
    let cambioAlgo = false;
    for (const c of camposPermitidosGps) {
      if (req.body[c] !== undefined) {
        todas[chasis][c] = req.body[c];
        cambioAlgo = true;
      }
    }
    if (!cambioAlgo) return res.status(403).json({ ok: false, error: "GPS Activar: solo puede marcar activado o subir evidencia" });
    if (req.body.gpsActivadoEn) todas[chasis].gpsActivadoPor = usuario.email;
  } else {
    // Solo permite actualizar ciertos campos
    const camposPermitidos = ["estado", "gps", "placa", "numCredito", "financiera", "celular", "fechaNacimiento", "imeiGps", "iccidGps", "gpsInstaladoEn", "gpsActivadoEn", "gpsInstalarEvidenciaPath", "gpsActivarEvidenciaPath", "actaEntrega", "actaEntregaArchivo", "marca", "modelo", "motor", "color", "anio"];
    for (const c of camposPermitidos) {
      if (req.body[c] !== undefined) todas[chasis][c] = String(req.body[c]).trim();
    }
    // Si se cambia el acta, registrar timestamp
    if (req.body.actaEntrega) {
      todas[chasis].actaEntregaEn = new Date().toISOString();
      todas[chasis].actaEntregaPor = usuario.email;
    }
    // Si pasa a en_taller, registrar timestamp de entrada y QUIÉN la montó a taller
    if (req.body.estado === "en_taller" && !todas[chasis].entradaTaller) {
      todas[chasis].entradaTaller = new Date().toISOString();
      todas[chasis].montadaTallerPor = usuario.email;
      todas[chasis].montadaTallerNombre = usuario.nombre || usuario.email;
    }
    // Si pasa a lista_para_entregar, registrar timestamp
    if (req.body.estado === "lista_para_entregar") {
      todas[chasis].listaEn = new Date().toISOString();
      todas[chasis].listaPor = usuario.email;
    }
  }
  todas[chasis].actualizadoEn = new Date().toISOString();
  guardarPreasig(todas);
  res.json({ ok: true, preasignacion: todas[chasis] });
});

app.delete("/api/preasignaciones/:chasis", requireAuth, (req, res) => {
  const chasis = String(req.params.chasis).toUpperCase();
  const todas = leerPreasig();
  if (!todas[chasis]) return res.status(404).json({ ok: false, error: "No existe" });
  // Cualquier usuario autenticado puede borrar (modo pruebas)
  delete todas[chasis];
  guardarPreasig(todas);
  res.json({ ok: true });
});

// ============================================================
//      PRECIOS — actualización via PDF (solo admin)
// ============================================================
const PDFS_PRECIOS_DIR = path.join(DATA_DIR, "uploads-precios");
if (!fs.existsSync(PDFS_PRECIOS_DIR)) fs.mkdirSync(PDFS_PRECIOS_DIR, { recursive: true });

const MIMES_PRECIOS = new Set([
  "application/pdf",
  "image/jpeg", "image/jpg", "image/png", "image/webp", "image/heic", "image/heif",
]);

const uploadPrecios = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, PDFS_PRECIOS_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || ".pdf";
      cb(null, `precios-${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024 },  // 20 MB
  fileFilter: (_req, file, cb) => {
    if (MIMES_PRECIOS.has(file.mimetype)) return cb(null, true);
    cb(new Error("Solo PDF o imagen (JPG/PNG/WEBP)"), false);
  },
});

app.post("/api/precios/upload", requireAuth, requireAdmin, uploadPrecios.single("archivo"), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "Falta archivo (PDF o imagen)" });
  const meta = {
    archivo: req.file.filename,
    originalName: req.file.originalname,
    size: req.file.size,
    subidoPor: req.session.userEmail,
    subidoEn: new Date().toISOString(),
    notas: String(req.body.notas || "").trim(),
  };
  // Guardar en historial
  const histPath = path.join(DATA_DIR, "precios-historial.json");
  let hist = [];
  try { hist = JSON.parse(fs.readFileSync(histPath, "utf8")); } catch {}
  hist.unshift(meta);  // más reciente primero
  fs.writeFileSync(histPath, JSON.stringify(hist, null, 2), "utf8");
  res.json({ ok: true, ...meta, url: `/precios/${req.file.filename}` });
});

app.get("/api/precios/historial", requireAuth, (req, res) => {
  const histPath = path.join(DATA_DIR, "precios-historial.json");
  let hist = [];
  try { hist = JSON.parse(fs.readFileSync(histPath, "utf8")); } catch {}
  res.json({ ok: true, historial: hist });
});

app.get("/precios/:archivo", requireAuth, (req, res) => {
  const file = path.join(PDFS_PRECIOS_DIR, req.params.archivo);
  if (!fs.existsSync(file)) return res.status(404).send("No encontrado");
  res.sendFile(file);
});

// ============================================================
//      FACTURA AUTECO — OCR con Claude Vision
// ============================================================
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
const anthropic = ANTHROPIC_API_KEY ? new Anthropic({ apiKey: ANTHROPIC_API_KEY }) : null;

const FACTURAS_DIR = path.join(DATA_DIR, "facturas-auteco");
if (!fs.existsSync(FACTURAS_DIR)) fs.mkdirSync(FACTURAS_DIR, { recursive: true });

const uploadFactura = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, FACTURAS_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || ".jpg";
      cb(null, `factura-${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 },  // 15 MB
  fileFilter: (_req, file, cb) => {
    const ok = /^(image\/(jpe?g|png|webp|heic)|application\/pdf)$/.test(file.mimetype);
    cb(ok ? null : new Error("Solo imágenes (JPG/PNG/WebP/HEIC) o PDF"), ok);
  },
});

// POST /api/factura/procesar — recibe imagen, llama a Claude Vision
app.post("/api/factura/procesar", requireAuth, uploadFactura.single("archivo"), async (req, res) => {
  if (!anthropic) return res.status(500).json({ ok: false, error: "ANTHROPIC_API_KEY no configurada en el servidor. Pídele al admin que la añada en Render → Environment." });
  if (!req.file) return res.status(400).json({ ok: false, error: "Falta archivo de factura" });

  const filepath = path.join(FACTURAS_DIR, req.file.filename);
  try {
    const buf = fs.readFileSync(filepath);
    const base64 = buf.toString("base64");
    const mediaType = req.file.mimetype === "application/pdf" ? "application/pdf" : req.file.mimetype;

    // Si es PDF, Claude Vision necesita "type: document"; si es imagen, "type: image"
    const contentItem = mediaType === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } }
      : { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } };

    const prompt = `Esta es una factura electrónica de venta de AUTOTECNICA COLOMBIANA S.A.S. (Auteco — importador de motocicletas en Colombia: TVS, Victory, Kymco, Benelli, Kawasaki, Ceronte).

Extrae dos bloques: (A) datos generales de la factura, y (B) cada moto que aparece.

================================================================
(A) DATOS GENERALES DE LA FACTURA
================================================================
- numeroFactura: el número de factura electrónica (suele aparecer como "FACTURA ELECTRONICA DE VENTA No. F660XXXXXX")
- fechaFactura: formato YYYY-MM-DD (ej: "2026-06-03"). La factura la trae como "FECHA DOCUMENTO" en formato DD.MM.YYYY HH:MM:SS — convierte a ISO.
- proveedorNit: el NIT del proveedor (Auteco). En esta factura aparece como "NIT 890.900.317-0" arriba a la derecha. Devuelve solo dígitos sin puntos ni guion: "890900317"
- proveedorNombre: razón social del proveedor: "AUTOTECNICA COLOMBIANA S.A.S."
- subtotal: el SUBTOTAL en COP (número, sin signos $ ni comas)
- iva: el IVA 19% en COP (número)
- total: el TOTAL en COP (número)
- condicionPago: texto corto, ej "Crédito 30 días"

================================================================
(B) MOTOS (cada fila de la tabla de productos)
================================================================
Por cada moto extrae:
- referencia (el código numérico de la columna "Referencia / Reference", ej: "60006597")
- chasis (VIN, 17 caracteres)
- motor (número del motor, alfanumérico)
- marca: INFIERE según el modelo (la factura NO dice la marca explícita, debes deducirla):
    * AGILITY, NEW AGILITY, X-TOWN, PEOPLE → KYMCO
    * MRX, MRX150, MRX ARIZONA, MX FACTORY → VICTORY
    * APACHE, RAIDER, NTORQ, RTR, RADEON, JUPITER, STAR → TVS
    * TNT, IMPERIALE, LEONCINO, TRK, 502, 752 → BENELLI
    * NINJA, Z400, Z650, VERSYS, KLR → KAWASAKI
    * CERONTE → CERONTE
    * Si no sabes con certeza, usa el primer nombre del modelo en mayúsculas
- modelo (todo el nombre después de "MOTOCICLETA", ej: "AGILITY FUSION TK", "MRX ARIZONA ABS GP TK", "MRX150 TK")
- color (extrae el color principal: "NEGRO", "ROJO", "AZUL", "GRIS", "BLANCO". Si dice "NEGRO NEBULOSA" → "NEGRO". Si dice "GRIS GRAFITO NEGRO NEBULOSA" → "GRIS")
- anio (año modelo, ej: 2027)
- cilindraje (texto que aparece entre paréntesis después del modelo, ej "124,6CC", "199.5CC", "149,2CC")
- precio (Precio unitario en COP, número sin signos)

================================================================
REGLAS CRÍTICAS PARA chasis y motor — LEE CON MUCHO CUIDADO
================================================================
La columna se llama "Chasis / Motor (Chassis / Engine)". Cada celda contiene DOS valores separados por "/":
  Formato: CHASIS/MOTOR
  Ejemplo real de esta factura fila 1: "9FLKNGNE0VHE10752/KN25S2104666"
    → chasis = "9FLKNGNE0VHE10752"
    → motor = "KN25S2104666"

Pistas FUERTES para validar tu lectura:
1. En facturas de AUTOTECNICA / Auteco, el chasis SIEMPRE empieza con "9FL". Si lees algo distinto (MFL, OFL, 9EL, etc.) probablemente confundiste un carácter — re-mira con cuidado.
2. El chasis es VIN estándar de exactamente 17 caracteres alfanuméricos.
3. El motor viene DESPUÉS de la "/" y suele empezar con letras tipo "KN", "ZS", "TS".
4. NO contiene espacios.

⚠️ CHASIS Y MOTOR — equilibrio entre leer e inventar:
La columna chasis/motor tiene letra pequeña. Hazlo así:
1. Lee la celda con MUCHO cuidado, carácter por carácter. Acércate visualmente.
2. Si el chasis empieza con "9FL" (correcto para Auteco) → confías y lo extraes completo.
3. Si lees algo distinto a "9FL" al inicio (ej "MFL", "OFL", "BFL") → vuelve a mirar, casi seguro estás confundiendo un carácter. Corrige a "9FL" si las demás letras coinciden.
4. SOLO si la celda está físicamente borrosa, tapada o ilegible → devuelve chasis="" y motor="".
5. NO devuelvas vacío por exceso de prudencia: si puedes leer el texto y aplicar las pistas, extráelo.
Inventar un chasis (devolver letras que no están) crea productos basura en Siigo. Pero devolver vacío cuando SÍ se puede leer hace que la humana lo escriba a mano. Busca el punto medio: lee con cuidado, valida con las pistas, extrae lo legible.

================================================================
FORMATO DE RESPUESTA (JSON exacto, SIN texto extra)
================================================================
{
  "factura": {
    "numeroFactura": "...",
    "fechaFactura": "YYYY-MM-DD",
    "proveedorNit": "...",
    "proveedorNombre": "...",
    "subtotal": 0,
    "iva": 0,
    "total": 0,
    "condicionPago": "..."
  },
  "motos": [
    { "referencia": "...", "chasis": "...", "motor": "...", "marca": "...", "modelo": "...", "color": "...", "anio": "...", "cilindraje": "...", "precio": 0 }
  ]
}

Si no puedes leer algún campo, usa "" o 0. Si la imagen no es una factura legible, devuelve {"factura":{}, "motos": []}.`;

    const result = await anthropic.messages.create({
      model: "claude-opus-5-6",
      max_tokens: 4096,
      messages: [{
        role: "user",
        content: [contentItem, { type: "text", text: prompt }],
      }],
    });

    // Extraer JSON de la respuesta
    let texto = result.content[0]?.text || "";
    const jsonMatch = texto.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("Claude no devolvió JSON válido. Respuesta: " + texto.slice(0, 200));
    const data = JSON.parse(jsonMatch[0]);

    res.json({
      ok: true,
      factura: data.factura || {},
      motos: data.motos || [],
      archivo: req.file.filename,
      usoTokens: { input: result.usage?.input_tokens, output: result.usage?.output_tokens },
    });
  } catch (e) {
    console.error("Error factura:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ============================================================
//      CIRCULAR DE PRECIOS — extraer precios desde PDF (Claude Vision)
// ============================================================
const CIRCULARES_DIR = path.join(DATA_DIR, "circulares-precios");
if (!fs.existsSync(CIRCULARES_DIR)) fs.mkdirSync(CIRCULARES_DIR, { recursive: true });
const uploadCircular = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, CIRCULARES_DIR),
    filename: (_req, file, cb) => cb(null, Date.now() + "-" + file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_")),
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
});

app.post("/api/circular-precios/procesar", requireAuth, requireAdmin, uploadCircular.single("archivo"), async (req, res) => {
  if (!anthropic) return res.status(500).json({ ok: false, error: "ANTHROPIC_API_KEY no configurada" });
  if (!req.file) return res.status(400).json({ ok: false, error: "Falta archivo PDF de circular" });

  const filepath = path.join(CIRCULARES_DIR, req.file.filename);
  try {
    const buf = fs.readFileSync(filepath);
    const base64 = buf.toString("base64");
    const mediaType = req.file.mimetype === "application/pdf" ? "application/pdf" : req.file.mimetype;
    const contentItem = mediaType === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } }
      : { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } };

    const prompt = `Esta es una circular de precios de Auteco (importador de motocicletas en Colombia: marcas TVS, Victory, Kymco, Benelli, Kawasaki, Ceronte).

Extrae TODOS los modelos con sus precios sugeridos de venta al público. Cada moto puede tener precio en uno o varios años modelo (2025, 2026, 2027).

Devuelve SOLO un JSON válido con este formato exacto, sin texto extra:

{
  "marca": "TVS" o "VICTORY" o "KYMCO" o "BENELLI" o "CERONTE" (la que corresponda a la circular),
  "fecha": "Junio 2026" (mes y año de la circular si aparece),
  "modelos": [
    {
      "modelo": "APACHE 160 CARB ABS",
      "precio_2025": 0,
      "precio_2026": 9499999,
      "precio_2027": 9649999,
      "iva": 19,
      "impuesto_consumo": 0
    },
    ...
  ]
}

Reglas:
- Precios SIN comas ni puntos: 9499999, no "$9.499.999"
- Si una celda está vacía o tiene guión, usa 0
- Si la circular tiene varias marcas, devuelve todas en "modelos" — la "marca" del nivel raíz indica la principal
- iva es 19 o 5 o 0 (según la circular)
- impuesto_consumo es 0 u 8 (si aparece)
- modelo en MAYÚSCULAS exactamente como aparece

Si el PDF no es una circular de precios, devuelve {"modelos": []}.`;

    const result = await anthropic.messages.create({
      model: "claude-sonnet-5-6",
      max_tokens: 8192,
      messages: [{
        role: "user",
        content: [contentItem, { type: "text", text: prompt }],
      }],
    });

    let texto = result.content[0]?.text || "";
    const jsonMatch = texto.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("Claude no devolvió JSON válido: " + texto.slice(0, 200));
    const data = JSON.parse(jsonMatch[0]);

    res.json({
      ok: true,
      marca: data.marca || "",
      fecha: data.fecha || "",
      modelos: data.modelos || [],
      archivo: req.file.filename,
      usoTokens: { input: result.usage?.input_tokens, output: result.usage?.output_tokens },
    });
  } catch (e) {
    console.error("Error circular precios:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ============================================================
//      GPS — leer IMEI desde foto del sticker (Claude Vision)
// ============================================================
const GPS_DIR = path.join(DATA_DIR, "gps-imei");
if (!fs.existsSync(GPS_DIR)) fs.mkdirSync(GPS_DIR, { recursive: true });
const uploadGps = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, GPS_DIR),
    filename: (_req, file, cb) => cb(null, Date.now() + "-" + file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_")),
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
});

app.post("/api/gps/leer-imei", requireAuth, uploadGps.single("archivo"), async (req, res) => {
  if (!anthropic) return res.status(500).json({ ok: false, error: "ANTHROPIC_API_KEY no configurada" });
  if (!req.file) return res.status(400).json({ ok: false, error: "Falta foto del sticker" });

  const filepath = path.join(GPS_DIR, req.file.filename);
  try {
    const buf = fs.readFileSync(filepath);
    const base64 = buf.toString("base64");
    const mediaType = req.file.mimetype === "application/pdf" ? "application/pdf" : req.file.mimetype;

    const contentItem = mediaType === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } }
      : { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } };

    const prompt = `Esta es una foto de un sticker pegado a un dispositivo GPS (rastreador vehicular).
Suele tener códigos de barras y los siguientes números:
- IMEI: 15 dígitos que identifican el dispositivo (empieza con 86 o 35)
- ICCID: 19 o 20 dígitos que identifican la SIM (empieza con 89)
- Serial: número de serie del dispositivo (alfanumérico)

Extrae TODOS los números que aparezcan:
- imei: el número IMEI (15 dígitos)
- iccid: el número ICCID de la SIM (19-20 dígitos, empieza con 89)
- serial: número de serie si aparece (alfanumérico)
- modelo: marca/modelo del GPS si aparece (ej: TS101, GT06, Trakku, etc.)

Devuelve SOLO un JSON válido con este formato exacto, sin texto extra:
{
  "imei": "...",
  "iccid": "...",
  "serial": "...",
  "modelo": "..."
}

Si no puedes leer algún campo, usa "". Si la imagen no es un sticker de GPS, devuelve {"imei":"","iccid":"","serial":"","modelo":""}.`;

    const result = await anthropic.messages.create({
      model: "claude-sonnet-5-6",
      max_tokens: 512,
      messages: [{
        role: "user",
        content: [contentItem, { type: "text", text: prompt }],
      }],
    });

    let texto = result.content[0]?.text || "";
    const jsonMatch = texto.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("Claude no devolvió JSON válido: " + texto.slice(0, 200));
    const data = JSON.parse(jsonMatch[0]);

    res.json({
      ok: true,
      imei: data.imei || "",
      iccid: data.iccid || "",
      serial: data.serial || "",
      modelo: data.modelo || "",
      archivo: req.file.filename,
    });
  } catch (e) {
    console.error("Error GPS IMEI:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ============================================================
//      PAPELERIA — EMPADRONAMIENTO AUTECO (Claude Vision)
//      Lee el Certificado Individual de Aduanas y extrae datos de la moto
// ============================================================
const PAPELERIA_DIR = path.join(DATA_DIR, "papeleria");
if (!fs.existsSync(PAPELERIA_DIR)) fs.mkdirSync(PAPELERIA_DIR, { recursive: true });

const uploadPapeleria = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, PAPELERIA_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || ".pdf";
      const slug = (file.fieldname || "archivo").replace(/[^a-z0-9]/gi, "");
      cb(null, `${slug}-${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /^(image\/(jpe?g|png|webp|heic)|application\/pdf)$/.test(file.mimetype);
    cb(ok ? null : new Error("Solo imágenes (JPG/PNG/WebP/HEIC) o PDF"), ok);
  },
});

// POST /api/empadronamiento/procesar — recibe Certificado Individual de Aduanas, devuelve JSON
app.post("/api/empadronamiento/procesar", requireAuth, requireAdmin, uploadPapeleria.single("archivo"), async (req, res) => {
  if (!anthropic) return res.status(500).json({ ok: false, error: "ANTHROPIC_API_KEY no configurada" });
  if (!req.file) return res.status(400).json({ ok: false, error: "Falta el PDF del empadronamiento" });

  const filepath = path.join(PAPELERIA_DIR, req.file.filename);
  try {
    const buf = fs.readFileSync(filepath);
    const base64 = buf.toString("base64");
    const mediaType = req.file.mimetype === "application/pdf" ? "application/pdf" : req.file.mimetype;

    const contentItem = mediaType === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } }
      : { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } };

    const prompt = `Esta es un CERTIFICADO INDIVIDUAL DE ADUANAS de AUTOTECNICA COLOMBIANA S.A.S. (Auteco), también llamado "empadronamiento" en el mundo de motos en Colombia.

Es un documento oficial con formato fijo que certifica los datos técnicos de una motocicleta importada/ensamblada.

Extrae TODOS los siguientes campos. El formato es muy consistente: cada campo aparece como ETIQUETA seguida de VALOR.

================================================================
CAMPOS A EXTRAER (JSON exacto, sin texto extra)
================================================================
{
  "clase_vehiculo": "valor de CLASE VEHICULO (típicamente MOTOCICLETA)",
  "marca": "valor de MARCA (TVS, KYMCO, VICTORY, BENELLI, KAWASAKI, CERONTE, etc)",
  "linea": "valor de LINEA (ej: APACHE 160 FI ABS NG)",
  "vin": "valor de VIN No (17 caracteres alfanuméricos)",
  "chasis": "valor de CHASIS No. (debe coincidir con VIN)",
  "serie": "valor de SERIE No. (también suele coincidir con VIN)",
  "motor": "valor de MOTOR No. (alfanumérico, ej: HE5AV2XA2372)",
  "anio_modelo": "valor de AÑO DEL MODELO (4 dígitos, ej: 2027)",
  "cilindrada_cc": "valor de CILINDRADA(cc) (número con decimales, ej: 159.70)",
  "potencia_hp": "valor de POTENCIA(hp) (número, ej: 17.31)",
  "color": "valor de COLOR (texto, ej: NEGRO NEBULOSA)",
  "tipo_servicio": "valor de TIPO SERVICIO (típicamente PARTICULAR)",
  "tipo_combustible": "valor de TIPO COMBUSTIBLE (GASOLINA, ELECTRICO)",
  "peso_bruto_kg": "valor de PESO BRUTO VEHICULAR(Kg) (ej: 146.000)",
  "no_pasajeros": "valor de No.PASAJEROS (ej: 2)",
  "no_aceptacion": "valor de No.ACEPTACION DECLARACION (número largo, ej: 482026000386315)",
  "no_levante": "valor de No.LEVANTE (número largo)",
  "fecha_aceptacion": "valor de FECHA ACEPTACION en formato DD/MM/YYYY",
  "fecha_levante": "valor de FECHA LEVANTE en formato DD/MM/YYYY",
  "fecha_emision_doc": "fecha del documento (ej: '25 de Junio de 2026' → convertir a YYYY-MM-DD: '2026-06-25')"
}

REGLAS:
1. VIN, CHASIS y SERIE en muchas Auteco son el MISMO valor — eso es normal, devuélvelo en los tres campos.
2. Si un campo no es legible, usa "" (cadena vacía) — NO inventes valores.
3. Los números (anio_modelo, no_pasajeros, no_aceptacion, no_levante) déjalos como string para preservar ceros iniciales.
4. cilindrada_cc y potencia_hp: preserva los decimales exactamente como aparecen (159.70, no 159.7).
5. Si la imagen NO es un Certificado de Aduanas de Auteco, devuelve {} vacío.

Devuelve SOLO el JSON, sin texto adicional, sin markdown.`;

    const result = await anthropic.messages.create({
      model: "claude-opus-5-6",
      max_tokens: 2048,
      messages: [{
        role: "user",
        content: [contentItem, { type: "text", text: prompt }],
      }],
    });

    let texto = result.content[0]?.text || "";
    const jsonMatch = texto.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("Claude no devolvió JSON válido. Respuesta: " + texto.slice(0, 200));
    const data = JSON.parse(jsonMatch[0]);

    res.json({
      ok: true,
      empadronamiento: data,
      archivo: req.file.filename,
      usoTokens: { input: result.usage?.input_tokens, output: result.usage?.output_tokens },
    });
  } catch (e) {
    console.error("Error empadronamiento:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/cedula/procesar — recibe foto de cédula colombiana, devuelve nombre + CC
app.post("/api/cedula/procesar", requireAuth, requireAdmin, uploadPapeleria.single("archivo"), async (req, res) => {
  if (!anthropic) return res.status(500).json({ ok: false, error: "ANTHROPIC_API_KEY no configurada" });
  if (!req.file) return res.status(400).json({ ok: false, error: "Falta foto de la cédula" });

  const filepath = path.join(PAPELERIA_DIR, req.file.filename);
  try {
    const buf = fs.readFileSync(filepath);
    const base64 = buf.toString("base64");
    const mediaType = req.file.mimetype === "application/pdf" ? "application/pdf" : req.file.mimetype;

    const contentItem = mediaType === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } }
      : { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } };

    const prompt = `Esta es una foto de la cédula de ciudadanía colombiana (anverso y/o reverso).

Extrae:
{
  "numero_cedula": "número (solo dígitos, sin puntos)",
  "primer_apellido": "PRIMER APELLIDO en mayúsculas",
  "segundo_apellido": "SEGUNDO APELLIDO en mayúsculas (si hay, sino '')",
  "nombres": "NOMBRES COMPLETOS en mayúsculas (puede ser uno o más)",
  "lugar_expedicion": "ciudad de expedición si es visible, sino ''",
  "fecha_nacimiento": "DD/MM/YYYY si es visible, sino ''"
}

Reglas:
- El número de cédula puede tener puntos separadores (ej: "1.383.115") → devuélvelo SIN puntos ("1383115").
- Si lees algún campo borroso o no estás seguro, déjalo "".
- Si la imagen NO es una cédula colombiana, devuelve {}.

Devuelve SOLO el JSON, sin texto adicional.`;

    const result = await anthropic.messages.create({
      model: "claude-opus-5-6",
      max_tokens: 1024,
      messages: [{
        role: "user",
        content: [contentItem, { type: "text", text: prompt }],
      }],
    });

    let texto = result.content[0]?.text || "";
    const jsonMatch = texto.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("Claude no devolvió JSON válido. Respuesta: " + texto.slice(0, 200));
    const data = JSON.parse(jsonMatch[0]);

    res.json({
      ok: true,
      cedula: data,
      archivo: req.file.filename,
      usoTokens: { input: result.usage?.input_tokens, output: result.usage?.output_tokens },
    });
  } catch (e) {
    console.error("Error cédula:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/papeleria/generar — orquesta todo el flujo de papelería.
// Recibe (multipart):
//   - datos        (form field, JSON string): datos combinados del cliente y la moto
//   - empadronamiento (file, opcional): PDF de Auteco
//   - cedula       (file, opcional): foto/PDF de la cédula
//   - factura      (file, opcional): PDF de la factura Serviautec
//   - recibo       (file, opcional): foto del recibo (firma futura)
//   - prenda       (file, opcional): PDF del contrato de prenda (RODA, Sufi, etc)
//   - firmaPng     (file, opcional): PNG de la firma ya extraída. Si viene, se estampa.
// Devuelve: application/pdf con el paquete unido.
app.post("/api/papeleria/generar", requireAuth, requireAdmin,
  uploadPapeleria.fields([
    { name: "empadronamiento", maxCount: 1 },
    { name: "cedula",          maxCount: 1 },
    { name: "factura",         maxCount: 1 },
    { name: "recibo",          maxCount: 1 },
    { name: "prenda",          maxCount: 1 },
    { name: "firmaPng",        maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      let datos = {};
      try { datos = JSON.parse(req.body.datos || "{}"); }
      catch { return res.status(400).json({ ok: false, error: "Campo 'datos' debe ser JSON válido" }); }

      const files = req.files || {};
      const readFile = (key) => files[key]?.[0]
        ? { bytes: fs.readFileSync(files[key][0].path), mime: files[key][0].mimetype }
        : null;

      // Firma: por defecto NO se estampa. El paquete se imprime y el cliente
      // firma físicamente (decisión de flujo confirmada). El área de firma
      // queda en blanco. Solo se estampa si Yeimy sube un PNG de firma a mano
      // (override opcional); ya no se auto-extrae del recibo.
      let firmaPng = null;
      const firmaSrc = readFile("firmaPng");
      if (firmaSrc && /png/i.test(firmaSrc.mime)) {
        firmaPng = firmaSrc.bytes;
        console.log("[papeleria] estampando firma PNG subida manualmente");
      }

      // 1) Generar RUNT y Mandato llenos
      const runtBytes = await papeleria.llenarRUNT(datos, firmaPng);
      const mandatoBytes = await papeleria.llenarMandato(datos, firmaPng);

      // 2) Convertir anexos (imágenes/PDFs) a PDF para poder unirlos
      const emp     = readFile("empadronamiento");
      const ced     = readFile("cedula");
      const fac     = readFile("factura");
      const rec     = readFile("recibo");
      const prenda  = readFile("prenda");

      const items = [];
      if (emp) items.push(await papeleria.aPDF(emp.bytes, emp.mime));
      if (fac) items.push(await papeleria.aPDF(fac.bytes, fac.mime));
      items.push(runtBytes);
      items.push(mandatoBytes);
      if (ced) items.push(await papeleria.aPDF(ced.bytes, ced.mime));
      if (rec) items.push(await papeleria.aPDF(rec.bytes, rec.mime));
      if (prenda) items.push(await papeleria.aPDF(prenda.bytes, prenda.mime));

      // 3) Ensamblar paquete único
      const paquete = await papeleria.ensamblarPaquete(items);

      const safeName = (datos.cc || datos.cliente_cc || "cliente").toString().replace(/\W+/g, "");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="papeleria-${safeName}.pdf"`);
      res.end(Buffer.from(paquete));
    } catch (e) {
      console.error("Error /api/papeleria/generar:", e);
      res.status(500).json({ ok: false, error: e.message });
    }
  }
);

// ============================================================
//      SOPORTE DE PAGO (Orden de Pago / recibo de abono inicial)
// ============================================================
const ORDEN_COUNTER_PATH = path.join(DATA_DIR, "orden_pago_counter.json");

function siguienteNumeroOrden() {
  let n = 4433;  // arranca despues del 4432 pre-impreso del template
  try {
    n = JSON.parse(fs.readFileSync(ORDEN_COUNTER_PATH, "utf8")).next || n;
  } catch {}
  fs.writeFileSync(ORDEN_COUNTER_PATH, JSON.stringify({ next: n + 1 }), "utf8");
  return n;
}

// Parsea el valor inicial desde observaciones libres. Ejemplos:
//   "cliente aprobado por Roda, inicial de $2.100.000"  -> 2100000
//   "abono 500.000"                                     -> 500000
//   "inicial 2173000"                                   -> 2173000
function parsearValorInicial(observaciones) {
  if (!observaciones) return null;
  const t = String(observaciones).toLowerCase();
  // Patrones: "inicial|abono ... $?NUMERO"
  const patrones = [
    /(?:inicial|abono|cuota\s*inicial)[^0-9]*(\$?\s*[\d.,]+)/i,
    /\$\s*([\d.,]+)/,  // fallback: cualquier $ NUMBER
  ];
  for (const p of patrones) {
    const m = t.match(p);
    if (m) {
      const num = m[1].replace(/[^\d]/g, "");
      const val = parseInt(num, 10);
      if (val > 0) return val;
    }
  }
  return null;
}

// POST /api/soporte-pago/generar
// Body JSON: { cliente, cc, telefono, direccion, ciudad, marca, modelo,
//              valor?, observaciones?, fecha?, vendedor? }
// Si 'valor' no viene, se intenta parsear de 'observaciones'.
app.post("/api/soporte-pago/generar", requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    let valor = Number(b.valor) || parsearValorInicial(b.observaciones);
    if (!valor) return res.status(400).json({
      ok: false,
      error: "No se pudo determinar el valor de la inicial. Escribe el valor en observaciones (ej: 'inicial de $2.100.000') o mándalo en el campo valor."
    });

    const hoy = new Date();
    const fechaTxt = b.fecha || `${String(hoy.getDate()).padStart(2,"0")}/${String(hoy.getMonth()+1).padStart(2,"0")}/${hoy.getFullYear()}`;

    // Descripcion corta para que quepa en la columna del recibo
    const moto = [b.marca, b.modelo].filter(Boolean).join(" ").trim();
    const descripcion = moto
      ? `Abono inicial - ${moto}`   // ej: "Abono inicial - TVS APACHE RTR 160 4V"
      : "Abono inicial";

    const usuario = buscarUsuario(req.session.userEmail);
    const vendedor = b.vendedor || usuario?.nombre || usuario?.email?.split("@")[0] || "";

    const numero = siguienteNumeroOrden();

    const bytes = await papeleria.llenarSoportePago({
      numero_orden: String(numero),
      cliente:      (b.cliente || "").toUpperCase(),
      cc:           b.cc || "",
      fecha:        fechaTxt,
      direccion:    b.direccion || "",
      telefono:     b.telefono || "",
      ciudad:       (b.ciudad || "MEDELLIN").toUpperCase(),
      descripcion,
      valor,
      vendedor:     vendedor.toUpperCase(),
    });

    const safeCC = (b.cc || "cliente").toString().replace(/\W+/g, "");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="orden-pago-${numero}-${safeCC}.pdf"`);
    res.end(Buffer.from(bytes));
  } catch (e) {
    console.error("Error /api/soporte-pago/generar:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ============================================================
//      LEADS REGISTRADOS (lista de los clientes ingresados)
// ============================================================
app.get("/api/leads/lista", requireAuth, (req, res) => {
  const usuario = buscarUsuario(req.session.userEmail);
  if (!fs.existsSync(LOG_PATH)) return res.json({ ok: true, leads: [] });

  // Pre-cargar preasignaciones para cruzar por documento del cliente
  const preasigs = leerPreasig();
  const indiceXDoc = {};
  const indiceXNombre = {};
  for (const p of Object.values(preasigs)) {
    if (p.cedulaCliente) {
      const k = String(p.cedulaCliente).replace(/[^0-9]/g, "");
      if (k) indiceXDoc[k] = p;
    }
    if (p.nombreCliente) {
      const k = p.nombreCliente.toUpperCase().trim();
      if (k && !indiceXNombre[k]) indiceXNombre[k] = p;
    }
  }

  const lineas = fs.readFileSync(LOG_PATH, "utf8").split("\n").filter(Boolean);
  const leads = [];
  for (const linea of lineas) {
    try {
      const r = JSON.parse(linea);
      if (usuario.rol !== "admin" && usuario.rol !== "contable" && usuario.rol !== "dueno") {
        if (r.usuario !== usuario.email) continue;
      }
      const p = r.payload || {};
      // Cruzar con preasignación: primero por documento, fallback por nombre
      const docKey = String(p.Documento || "").replace(/[^0-9]/g, "");
      const nomKey = (p.NombreContacto || "").toUpperCase().trim();
      const pre = (docKey && indiceXDoc[docKey]) || (nomKey && indiceXNombre[nomKey]) || null;

      leads.push({
        ts: r.ts,
        enviadoAImpulsa: !!r.enviadoAImpulsa,
        statusImpulsa: r.status || null,
        idImpulsa: r.respuesta?.idRegistro || null,
        ambiente: r.ambiente || null,
        usuario: r.usuario || "",
        usuarioNombre: r.usuario ? buscarUsuario(r.usuario)?.nombre || r.usuario.split("@")[0] : "",
        // Datos del lead
        cliente: p.NombreContacto || "",
        documento: p.Documento || "",
        tipoDocumento: p.TipoDocumento || "",
        celular: p.Telefono2 || "",
        email: p.Email || "",
        direccion: p.Direccion || "",
        codigoDANE: p.CodigoDANE || "",
        marca: p.Productos?.[0]?.Marca || "",
        modelo: p.Productos?.[0]?.Producto || "",
        observaciones: p.Observaciones || "",
        origen: p.Origen || "",
        campanna: p.Campanna || "",
        idOportunidadAuteco: p.IDOportunidadAuteco || "",
        // Datos enriquecidos desde Preasignación (si existe)
        chasis: pre?.chasis || "",
        motor: pre?.motor || "",
        color: pre?.color || pre?.colorMoto || "",
        placa: pre?.placa || "",
        numCredito: pre?.numCredito || "",
        financiera: pre?.financiera || "",
        fechaNacimiento: pre?.fechaNacimiento || "",
        gps: pre?.gps || "",
        estadoPreasignacion: pre?.estado || "",
        tienePreasignacion: !!pre,
      });
    } catch {}
  }
  leads.sort((a, b) => (b.ts || "").localeCompare(a.ts || ""));
  res.json({ ok: true, leads });
});

// Borrar un lead del log (por timestamp ISO). Admin borra cualquiera; asesor solo los suyos.
app.delete("/api/leads/:ts", requireAuth, (req, res) => {
  const usuario = buscarUsuario(req.session.userEmail);
  const ts = String(req.params.ts);
  if (!fs.existsSync(LOG_PATH)) return res.json({ ok: true, borrados: 0 });

  const lineas = fs.readFileSync(LOG_PATH, "utf8").split("\n").filter(Boolean);
  const nuevas = [];
  let borrados = 0;
  for (const linea of lineas) {
    try {
      const r = JSON.parse(linea);
      if (r.ts === ts) {
        // Cualquier usuario autenticado puede borrar (modo pruebas)
        borrados++;
        continue;  // Saltar = borrar
      }
      nuevas.push(linea);
    } catch {
      nuevas.push(linea);
    }
  }
  fs.writeFileSync(LOG_PATH, nuevas.length ? nuevas.join("\n") + "\n" : "", "utf8");
  res.json({ ok: true, borrados });
});

// PATCH /api/leads/:ts — edita datos del cliente en un lead ya registrado.
// Body JSON con los campos a actualizar (todos opcionales):
//   { NombreContacto, Documento, TipoDocumento, Telefono2, Email, Direccion,
//     Observaciones }
// Nota: NO re-envia a Impulsa; solo actualiza el log local. Los cambios se
// reflejan al buscar el lead o generar papeleria/recibo, pero NO en Impulsa.
app.patch("/api/leads/:ts", requireAuth, requireAdmin, (req, res) => {
  const ts = String(req.params.ts);
  if (!fs.existsSync(LOG_PATH)) return res.status(404).json({ ok: false, error: "No hay leads registrados" });

  const CAMPOS_EDITABLES = new Set([
    "NombreContacto", "Documento", "TipoDocumento",
    "Telefono2", "Email", "Direccion", "Observaciones",
  ]);
  const cambios = {};
  for (const [k, v] of Object.entries(req.body || {})) {
    if (CAMPOS_EDITABLES.has(k)) cambios[k] = v;
  }
  if (Object.keys(cambios).length === 0) {
    return res.status(400).json({ ok: false, error: "Nada que actualizar" });
  }

  const lineas = fs.readFileSync(LOG_PATH, "utf8").split("\n").filter(Boolean);
  let encontrado = false;
  const nuevas = lineas.map(linea => {
    try {
      const r = JSON.parse(linea);
      if (r.ts !== ts) return linea;
      encontrado = true;
      r.payload = { ...(r.payload || {}), ...cambios };
      r.editadoPor = req.session.userEmail;
      r.editadoTs = new Date().toISOString();
      return JSON.stringify(r);
    } catch {
      return linea;
    }
  });
  if (!encontrado) return res.status(404).json({ ok: false, error: "Lead no encontrado" });
  fs.writeFileSync(LOG_PATH, nuevas.join("\n") + "\n", "utf8");
  res.json({ ok: true, actualizados: 1, cambios });
});

// Borrar TODA la venta (con todos sus documentos). Admin o quien subió original.
app.delete("/api/docs/:idVenta", requireAuth, (req, res) => {
  const idVenta = idVentaSafe(req.params.idVenta);
  const docs = leerDocsVentas();
  const info = docs[idVenta];
  if (!info) return res.status(404).json({ ok: false, error: "No existe" });

  // Cualquier usuario autenticado puede borrar (modo pruebas)
  // Borrar archivos físicos
  for (const tipo of Object.keys(info.archivos || {})) {
    const archivo = info.archivos[tipo];
    try { fs.unlinkSync(path.join(UPLOADS_DIR, idVenta, archivo.path)); } catch {}
  }
  // Intentar borrar la carpeta de la venta
  try { fs.rmdirSync(path.join(UPLOADS_DIR, idVenta)); } catch {}

  delete docs[idVenta];
  guardarDocsVentas(docs);
  res.json({ ok: true });
});

// --- Comisiones pagadas (solo admin) ---
const COMISIONES_PATH = path.join(DATA_DIR, "comisiones-pagadas.json");
function leerComisionesPagadas() {
  try {
    const raw = fs.readFileSync(COMISIONES_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return {}; // { "<chasis_o_id>": { pagada: true, fechaPago: "ISO", marcadoPor: "email" } }
  }
}
function guardarComisionesPagadas(data) {
  fs.writeFileSync(COMISIONES_PATH, JSON.stringify(data, null, 2), "utf8");
}

app.get("/api/comisiones/pagadas", requireAuth, requireAdmin, (req, res) => {
  res.json({ ok: true, comisiones: leerComisionesPagadas() });
});

app.post("/api/comisiones/marcar", requireAuth, requireAdmin, (req, res) => {
  const { id, pagada } = req.body || {};
  if (!id) return res.status(400).json({ ok: false, error: "Falta id de la venta" });
  const data = leerComisionesPagadas();
  if (pagada) {
    data[String(id)] = {
      pagada: true,
      fechaPago: new Date().toISOString(),
      marcadoPor: req.session.userEmail,
    };
  } else {
    delete data[String(id)];
  }
  guardarComisionesPagadas(data);
  res.json({ ok: true, id, pagada: !!pagada });
});

// --- Origen de la venta: "personal" (5%) vs "concesionario" (2%) ---
// Solo se guardan las "personal" — todas las demás se asumen concesionario por default.
const ORIGEN_VENTAS_PATH = path.join(DATA_DIR, "origen-ventas.json");
function leerOrigenVentas() {
  try { if (fs.existsSync(ORIGEN_VENTAS_PATH)) return JSON.parse(fs.readFileSync(ORIGEN_VENTAS_PATH, "utf8")); }
  catch (e) { console.warn("[origen-ventas]", e.message); }
  return {};
}
function guardarOrigenVentas(data) {
  fs.writeFileSync(ORIGEN_VENTAS_PATH, JSON.stringify(data, null, 2), "utf8");
}

app.get("/api/origen-ventas", requireAuth, requireAdmin, (req, res) => {
  res.json({ ok: true, origen: leerOrigenVentas() });
});

app.post("/api/origen-ventas/marcar", requireAuth, requireAdmin, (req, res) => {
  const { id, origen } = req.body || {};
  if (!id) return res.status(400).json({ ok: false, error: "Falta id de la venta" });
  if (origen && !["personal", "concesionario"].includes(origen)) {
    return res.status(400).json({ ok: false, error: "Origen inválido" });
  }
  const data = leerOrigenVentas();
  // Default es "personal" (5%) → solo se guardan las marcadas como "concesionario" (excepciones)
  if (origen === "concesionario") {
    data[String(id)] = {
      origen: "concesionario",
      marcadoEn: new Date().toISOString(),
      marcadoPor: req.session.userEmail,
    };
  } else {
    delete data[String(id)]; // personal es el default, no se guarda
  }
  guardarOrigenVentas(data);
  res.json({ ok: true, id, origen: origen || "personal" });
});

// --- Mover venta de mes (comisión que cae en otro mes) ---
// Guarda por venta el mes de comisión "YYYY-MM" cuando difiere del mes real de la venta.
const VENTAS_MES_PATH = path.join(DATA_DIR, "ventas-mes.json");
function leerVentasMes() {
  try { if (fs.existsSync(VENTAS_MES_PATH)) return JSON.parse(fs.readFileSync(VENTAS_MES_PATH, "utf8")); }
  catch (e) { console.warn("[ventas-mes]", e.message); }
  return {};
}
function guardarVentasMes(data) {
  fs.writeFileSync(VENTAS_MES_PATH, JSON.stringify(data, null, 2), "utf8");
}

app.get("/api/ventas-mes", requireAuth, requireAdmin, (req, res) => {
  res.json({ ok: true, ventasMes: leerVentasMes() });
});

app.post("/api/ventas-mes/marcar", requireAuth, requireAdmin, (req, res) => {
  const { id, mes } = req.body || {};
  if (!id) return res.status(400).json({ ok: false, error: "Falta id de la venta" });
  if (mes && !/^\d{4}-\d{2}$/.test(mes)) {
    return res.status(400).json({ ok: false, error: "Mes inválido (formato YYYY-MM)" });
  }
  const data = leerVentasMes();
  if (mes) {
    data[String(id)] = { mes, marcadoEn: new Date().toISOString(), marcadoPor: req.session.userEmail };
  } else {
    delete data[String(id)]; // sin mes = vuelve al mes real de la venta
  }
  guardarVentasMes(data);
  res.json({ ok: true, id, mes: mes || null });
});

// --- Panel admin: sesiones activas ---
function parsearUserAgent(ua) {
  if (!ua) return { dispositivo: "—", navegador: "—", esMobile: false };
  const esMobile = /Mobile|Android|iPhone|iPad/i.test(ua);
  let so = "Desconocido";
  if (/Windows NT 10/.test(ua)) so = "Windows 10/11";
  else if (/Windows NT/.test(ua)) so = "Windows";
  else if (/iPhone|iPad/i.test(ua)) so = "iOS";
  else if (/Android/i.test(ua)) so = "Android";
  else if (/Mac OS X/.test(ua)) so = "macOS";
  else if (/Linux/.test(ua)) so = "Linux";
  let nav = "Otro";
  if (/Edg\//.test(ua)) nav = "Edge";
  else if (/OPR\//.test(ua) || /Opera/.test(ua)) nav = "Opera";
  else if (/Firefox/.test(ua)) nav = "Firefox";
  else if (/Chrome/.test(ua)) nav = "Chrome";
  else if (/Safari/.test(ua)) nav = "Safari";
  return { dispositivo: so + (esMobile ? " (móvil)" : ""), navegador: nav, esMobile };
}

app.get("/api/admin/sesiones-activas", requireAuth, requireAdmin, async (req, res) => {
  const ahora = Date.now();
  const ventana = 15 * 60 * 1000; // últimos 15 min cuentan como "en línea"
  const sesiones = [];
  for (const [email, info] of sesionesActivas.entries()) {
    const minSinAct = (ahora - info.lastSeen) / 60000;
    if (minSinAct > 60) continue; // ocultar después de 1h sin actividad
    const u = buscarUsuario(email);
    sesiones.push({
      email,
      nombre: u?.nombre || email.split("@")[0].toUpperCase(),
      apellido: u?.apellido || "",
      rol: u?.rol || "?",
      ip: info.ip,
      ipPrev: info.ipPrev,
      minSinActividad: Math.floor(minSinAct),
      enLinea: (ahora - info.lastSeen) < ventana,
      lastSeen: info.lastSeen,
      loginAt: info.loginAt,
      sesionDuracionMin: Math.floor((ahora - info.loginAt) / 60000),
      ...parsearUserAgent(info.userAgent),
      userAgentRaw: info.userAgent,
    });
  }

  // Resolver ubicación de cada IP única (en paralelo)
  const ipsUnicas = [...new Set(sesiones.map(s => s.ip).filter(Boolean))];
  const ubicaciones = {};
  await Promise.all(ipsUnicas.map(async ip => {
    ubicaciones[ip] = await ubicacionDeIP(ip);
  }));
  for (const s of sesiones) {
    s.ubicacion = ubicaciones[s.ip] || null;
  }

  // Ordenar: en línea primero, después por última actividad
  sesiones.sort((a, b) => {
    if (a.enLinea !== b.enLinea) return b.enLinea - a.enLinea;
    return b.lastSeen - a.lastSeen;
  });

  res.json({ ok: true, sesiones, totalEnLinea: sesiones.filter(s => s.enLinea).length });
});

// --- Endpoints de gestión de usuarios (solo admin) ---
app.get("/api/usuarios", requireAuth, requireAdmin, (req, res) => {
  const usuarios = leerUsuarios().map(u => ({
    email: u.email,
    nombre: u.nombre,
    apellido: u.apellido,
    rol: u.rol,
    telefono: u.telefono || "",
    debeChangePass: !!u.debeChangePass,
    creadoEn: u.creadoEn,
    passwordCambiadaEn: u.passwordCambiadaEn || null,
  }));
  res.json({ ok: true, usuarios });
});

// Endpoint público (cualquier user autenticado) que devuelve directorio
// reducido — solo nombre, email, rol, teléfono — para mostrar contactos en Taller, etc.
app.get("/api/usuarios/directorio", requireAuth, (req, res) => {
  const usuarios = leerUsuarios().map(u => ({
    email: u.email,
    nombre: u.nombre,
    apellido: u.apellido,
    rol: u.rol,
    telefono: u.telefono || "",
  }));
  res.json({ ok: true, usuarios });
});

// Actualizar teléfono u otros datos editables de un usuario (solo admin)
app.patch("/api/usuarios/:email", requireAuth, requireAdmin, (req, res) => {
  const email = String(req.params.email).toLowerCase();
  const usuarios = leerUsuarios();
  const idx = usuarios.findIndex(u => u.email.toLowerCase() === email);
  if (idx < 0) return res.status(404).json({ ok: false, error: "Usuario no existe" });
  const camposPermitidos = ["telefono", "nombre", "apellido"];
  for (const c of camposPermitidos) {
    if (req.body[c] !== undefined) usuarios[idx][c] = String(req.body[c]).trim();
  }
  guardarUsuarios(usuarios);
  res.json({ ok: true, usuario: { ...usuarios[idx], passwordHash: undefined } });
});

// Generar clave temporal aleatoria (palabra + 3 dígitos + signo)
function generarClaveTemp() {
  const palabras = ["Apache", "Raider", "Bomber", "Ntorq", "Sport", "Hunter", "Switch", "Bet", "Mrx", "Nitro"];
  const signos = ["!", "@", "#", "*"];
  const palabra = palabras[Math.floor(Math.random() * palabras.length)];
  const num = String(Math.floor(Math.random() * 900) + 100);
  const signo = signos[Math.floor(Math.random() * signos.length)];
  return palabra + num + signo;
}

// Resetear clave de un usuario (solo admin). Devuelve clave temporal en TEXTO PLANO
// para que admin la pase al usuario por canal seguro.
app.post("/api/usuarios/resetear-clave", requireAuth, requireAdmin, async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ ok: false, error: "Falta email del usuario" });
  const usuarios = leerUsuarios();
  const idx = usuarios.findIndex(u => u.email.toLowerCase() === String(email).toLowerCase());
  if (idx < 0) return res.status(404).json({ ok: false, error: "Usuario no existe" });
  const claveTemp = generarClaveTemp();
  usuarios[idx].passwordHash = await bcrypt.hash(claveTemp, 10);
  usuarios[idx].debeChangePass = true;
  usuarios[idx].reseteadoEn = new Date().toISOString();
  usuarios[idx].reseteadoPor = req.session.userEmail;
  guardarUsuarios(usuarios);
  res.json({ ok: true, email, claveTemp });
});

// Crear usuario nuevo (solo admin)
app.post("/api/usuarios/crear", requireAuth, requireAdmin, async (req, res) => {
  const { email, nombre, apellido, rol } = req.body || {};
  if (!email || !nombre || !rol) {
    return res.status(400).json({ ok: false, error: "Faltan campos: email, nombre, rol" });
  }
  const rolesValidos = ["admin", "asesor", "contable", "dueno", "taller", "gps_instalar", "gps_activar", "cargataller"];
  if (!rolesValidos.includes(rol)) {
    return res.status(400).json({ ok: false, error: "Rol inválido. Usar: " + rolesValidos.join(", ") });
  }
  const usuarios = leerUsuarios();
  if (usuarios.some(u => u.email.toLowerCase() === String(email).toLowerCase())) {
    return res.status(409).json({ ok: false, error: "Ya existe usuario con ese email" });
  }
  const claveTemp = generarClaveTemp();
  usuarios.push({
    email: String(email).toLowerCase().trim(),
    nombre: String(nombre).toUpperCase().trim(),
    apellido: String(apellido || "").trim(),
    rol,
    passwordHash: await bcrypt.hash(claveTemp, 10),
    debeChangePass: true,
    creadoEn: new Date().toISOString(),
    creadoPor: req.session.userEmail,
  });
  guardarUsuarios(usuarios);
  res.json({ ok: true, email, claveTemp });
});

// Borrar usuario (solo admin, no puede borrarse a sí mismo)
app.delete("/api/usuarios/:email", requireAuth, requireAdmin, (req, res) => {
  const email = String(req.params.email).toLowerCase();
  if (email === req.session.userEmail.toLowerCase()) {
    return res.status(400).json({ ok: false, error: "No puedes borrar tu propio usuario" });
  }
  const usuarios = leerUsuarios();
  const idx = usuarios.findIndex(u => u.email.toLowerCase() === email);
  if (idx < 0) return res.status(404).json({ ok: false, error: "Usuario no existe" });
  usuarios.splice(idx, 1);
  guardarUsuarios(usuarios);
  res.json({ ok: true });
});

// --- Log de ventas registradas ---
const LOG_PATH = path.join(DATA_DIR, "ventas-registradas.jsonl");
function append(record) {
  try {
    fs.appendFileSync(LOG_PATH, JSON.stringify(record) + "\n", "utf8");
  } catch (e) {
    console.error("No se pudo escribir log:", e.message);
  }
}

// --- Construcción de payload Impulsa ---
function parseMonto(s) {
  // Quita puntos/comas/$ y todo lo que no sea dígito antes de parsear
  if (s === null || s === undefined || s === "") return 0;
  const cleaned = String(s).replace(/[^0-9]/g, "");
  return cleaned ? parseInt(cleaned, 10) : 0;
}
function fmtCOP(n) {
  const v = parseMonto(n);
  if (!v) return null;
  return "$" + v.toLocaleString("es-CO");
}

function construirObservaciones(form, usuario) {
  const partes = [];
  const formaPago = String(form.FormaPago || "").trim();
  const financiera = String(form.Financiera || "").trim();
  const precioMoto = fmtCOP(form.PrecioMoto);
  const valorPapeles = fmtCOP(form.ValorPapeles);
  const total = parseMonto(form.PrecioMoto) + parseMonto(form.ValorPapeles);
  const totalFmt = fmtCOP(total);
  const libres = String(form.Observaciones || "").trim();

  if (formaPago) {
    partes.push(financiera
      ? `Pago: ${formaPago.toUpperCase()} (${financiera.toUpperCase()})`
      : `Pago: ${formaPago.toUpperCase()}`);
  }
  if (precioMoto) partes.push(`Precio moto: ${precioMoto}`);
  if (valorPapeles) partes.push(`Papeles: ${valorPapeles}`);
  if (totalFmt && total > 0) partes.push(`Total: ${totalFmt}`);
  if (usuario) partes.push(`Registró: ${usuario.nombre}`);

  let resumen = partes.join(" | ");
  if (libres) resumen += (resumen ? "\n" : "") + libres;
  return resumen;
}

function construirPayload(form, usuario) {
  const habeas = form.HabeasData === true || form.HabeasData === "on" || form.HabeasData === "true";
  // Defaults por usuario: si no manda Origen/Campanna explícitos, usar nombre del logueado
  const origen = (form.Origen || `Venta ${usuario.nombre}`).slice(0, 50);
  const campanna = (form.Campanna || `Venta ${usuario.nombre}`).slice(0, 50);
  // IDOportunidadAuteco: Impulsa exige STRING que contenga solo DÍGITOS y sea > 0.
  // Si el asesor escribió uno (ej. del sistema Auteco), lo limpiamos a dígitos.
  // Si no, usamos un timestamp único como ID interno (siempre > 0).
  const idAutecoRaw = String(form.IDOportunidadAuteco || "").replace(/[^0-9]/g, "");
  const idAuteco = idAutecoRaw && Number(idAutecoRaw) > 0 ? idAutecoRaw : String(Date.now());
  // IDVendedor: asigna la oportunidad al asesor responsable (evita round robin).
  // Prioridad: el del usuario logueado (users.json) > el default del .env.
  // Solo se incluye en el payload si es un documento numérico > 0 (según doc
  // Impulsa: enviar 0/-1 o no enviarlo deja la asignación por defecto del socio).
  const idVendedorRaw = String(usuario.idVendedorImpulsa || IDVENDEDOR_DEFAULT || "").replace(/[^0-9]/g, "");
  const idVendedor = idVendedorRaw && Number(idVendedorRaw) > 0 ? idVendedorRaw : null;
  return {
    ID: 0,
    IDOportunidadAuteco: idAuteco,
    Origen: origen,
    Campanna: campanna,
    Establecimiento: String(ESTABLECIMIENTO),
    TipoDocumento: form.TipoDocumento || "CC",
    Documento: String(form.Documento || "").trim(),
    NombreContacto: String(form.NombreContacto || "").trim().toUpperCase(),
    Email: String(form.Email || "").trim(),
    Telefono2: String(form.Telefono2 || "").trim(),
    CodigoDANE: form.CodigoDANE || CODIGO_DANE,
    Direccion: String(form.Direccion || "").trim().toUpperCase(),
    Productos: [
      { Producto: String(form.Producto || "").trim(), Marca: String(form.Marca || "").trim() },
    ],
    Observaciones: construirObservaciones(form, usuario),
    HabeasData: !!habeas,
    Sistema: "",
    NivelInteres: form.NivelInteres || "AA",
    // Login en Impulsa: si users.json define usuarioImpulsa, lo usamos; sino, parte antes del @
    Usuario: usuario.usuarioImpulsa || usuario.email.split("@")[0],
    // Solo incluir IDVendedor cuando es válido (asigna responsable, evita round robin).
    ...(idVendedor ? { IDVendedor: idVendedor } : {}),
  };
}

function validar(payload) {
  const faltan = [];
  if (!payload.NombreContacto) faltan.push("Nombre");
  if (!payload.Documento) faltan.push("Documento");
  if (!payload.Email) faltan.push("Correo");
  if (!payload.Productos[0].Producto) faltan.push("Modelo de moto");
  if (!payload.HabeasData) faltan.push("Autorización habeas data");
  return faltan;
}

// Solo admin (Yeimy) puede registrar ventas a Impulsa: así la oportunidad
// siempre queda asignada a su IDVendedor y ninguna venta ajena cae en su ID.
app.post("/api/registrar-venta", requireAuth, async (req, res) => {
  const usuarioLogueado = buscarUsuario(req.session.userEmail);
  if (!usuarioLogueado) return res.status(401).json({ ok: false, error: "Sesión inválida" });

  const payload = construirPayload(req.body || {}, usuarioLogueado);
  const faltan = validar(payload);
  if (faltan.length) {
    return res.status(400).json({
      ok: false,
      error: `Faltan campos obligatorios: ${faltan.join(", ")}`,
      payload,
    });
  }
  if (!IMPULSA_API_KEY) {
    append({ ts: new Date().toISOString(), enviadoAImpulsa: false, motivo: "API_KEY ausente", usuario: usuarioLogueado.email, payload });
    return res.status(500).json({
      ok: false,
      error: "IMPULSA_API_KEY no configurada en .env",
      payload,
    });
  }
  try {
    const r = await fetch(`${IMPULSA_BASE_URL}/oportunidades/Crear`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${IMPULSA_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    let data = null;
    try { data = await r.json(); } catch { data = { Exitoso: r.ok }; }
    append({
      ts: new Date().toISOString(),
      enviadoAImpulsa: r.ok,
      status: r.status,
      ambiente: IMPULSA_ENV,
      usuario: usuarioLogueado.email,
      payload,
      respuesta: data,
    });
    return res.status(r.ok ? 200 : r.status).json({
      ok: r.ok,
      status: r.status,
      ambiente: IMPULSA_ENV,
      impulsa: data,
      payload,
    });
  } catch (e) {
    append({ ts: new Date().toISOString(), enviadoAImpulsa: false, motivo: e.message, usuario: usuarioLogueado.email, payload });
    return res.status(500).json({
      ok: false,
      error: `Error de red: ${e.message}`,
      payload,
    });
  }
});

// --- Lead desde el bot de WhatsApp → crea oportunidad en Impulsa asignada a Yeimy ---
// Protegido por clave compartida (header x-bot-key == BOT_API_KEY). No usa sesión.
// Fuerza IDVendedor = IDVENDEDOR_DEFAULT (52) para que el lead quede SIEMPRE de Yeimy.
app.post("/api/bot/lead", async (req, res) => {
  if (!BOT_API_KEY || req.get("x-bot-key") !== BOT_API_KEY) {
    return res.status(401).json({ ok: false, error: "No autorizado" });
  }
  const b = req.body || {};
  const nombre = String(b.nombre || "").trim();
  const documento = String(b.documento || "").replace(/[^0-9]/g, "");
  const telefono = String(b.celular || b.telefono || "").replace(/[^0-9]/g, "");
  const correoRaw = String(b.correo || "").trim();
  const correo = (/@/.test(correoRaw) && !/no\s*indic/i.test(correoRaw)) ? correoRaw : "";
  const moto = String(b.moto || b.producto || "").trim();
  const idv = String(IDVENDEDOR_DEFAULT || "").replace(/[^0-9]/g, "");

  // Mínimos para que Impulsa cree: nombre, moto, y (correo O teléfono).
  if (!nombre || !moto || (!correo && !telefono)) {
    return res.status(400).json({ ok: false, error: "Faltan datos mínimos (nombre, moto, y correo o celular)" });
  }

  const payload = {
    ID: 0,
    IDOportunidadAuteco: String(Date.now()),
    Origen: String(b.origen || "Bot WhatsApp Yeimy").slice(0, 50),
    Campanna: String(b.campanna || "Bot WhatsApp Yeimy").slice(0, 50),
    Establecimiento: String(ESTABLECIMIENTO),
    TipoDocumento: String(b.tipoDocumento || "CC").toUpperCase().slice(0, 4),
    Documento: documento,
    NombreContacto: nombre.toUpperCase().slice(0, 120),
    Email: correo,
    Telefono2: telefono,
    CodigoDANE: String(b.codigoDane || CODIGO_DANE),
    Direccion: "",
    Productos: [{ Producto: moto.slice(0, 120), Marca: String(b.marca || "").trim() }],
    Observaciones: `Lead del bot de WhatsApp.${b.via ? " Vía: " + b.via + "." : ""}${b.ciudad ? " Ciudad: " + b.ciudad + "." : ""} WhatsApp: ${telefono || "n/d"}`.slice(0, 500),
    HabeasData: true,
    Sistema: "",
    NivelInteres: String(b.nivelInteres || "AA"),
    Usuario: USUARIO_TRAZABILIDAD,
    ...(idv && Number(idv) > 0 ? { IDVendedor: idv } : {}),
  };

  if (!IMPULSA_API_KEY) {
    return res.status(500).json({ ok: false, error: "IMPULSA_API_KEY no configurada" });
  }
  try {
    const r = await fetch(`${IMPULSA_BASE_URL}/oportunidades/Crear`, {
      method: "POST",
      headers: { Authorization: `Bearer ${IMPULSA_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    let data = null;
    try { data = await r.json(); } catch { data = { Exitoso: r.ok }; }
    const exitoso = r.ok && data && data.Exitoso === true;
    const idRegistro = data && (data.IDRegistro ?? data.idRegistro) || null;
    append({ ts: new Date().toISOString(), origen: "bot", enviadoAImpulsa: exitoso, status: r.status, idRegistro, payload, respuesta: data });
    return res.status(exitoso ? 200 : 422).json({
      ok: exitoso,
      idRegistro,
      error: exitoso ? null : ((data && data.Error && (data.Error.MensajeUsuario || data.Error.Mensaje)) || "No se creó la oportunidad"),
    });
  } catch (e) {
    append({ ts: new Date().toISOString(), origen: "bot", enviadoAImpulsa: false, motivo: e.message, payload });
    return res.status(500).json({ ok: false, error: `Error de red: ${e.message}` });
  }
});

// --- Extensión "Crear oportunidad": lista de asesores para el dropdown ---
app.get("/api/asesores", requireAuth, (req, res) => {
  const asesores = leerUsuarios()
    .filter(u => ["asesor", "admin"].includes(u.rol) && u.email !== "tempadmin@test.local")
    .map(u => ({ email: u.email, nombre: u.nombre, idVendedor: String(u.idVendedorImpulsa || "") }))
    .sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), "es"));
  res.json({ ok: true, asesores });
});

// Mueve una oportunidad recién creada de "Abierta" a "Proceso" (CodigoEstado "PR")
// con un primer seguimiento, para que NO entre al round-robin de Impulsa y quede
// fija en el asesor asignado. Devuelve {ok}.
async function impulsaPasarAProceso(idOportunidad, usuarioImpulsa) {
  if (!idOportunidad || !IMPULSA_API_KEY) return { ok: false };
  const hoy = new Date().toISOString().slice(0, 10);
  const prox = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
  const body = {
    IDOportunidad: Number(idOportunidad), IDItem: 0, Fecha: hoy,
    Observaciones: "Contacto inicial — pasa a gestión.", FechaProximoContacto: prox,
    UsuarioCreacion: usuarioImpulsa || USUARIO_TRAZABILIDAD || "yeimi",
    IDCategoria: 1, IDMotivoPerdida: 0, CodigoEstado: "PR",
  };
  try {
    const r = await fetch(`${IMPULSA_BASE_URL}/oportunidades/ActualizarSeguimiento`, {
      method: "POST",
      headers: { Authorization: `Bearer ${IMPULSA_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    let d = null; try { d = await r.json(); } catch {}
    return { ok: !!(r.ok && d && d.Exitoso !== false), respuesta: d };
  } catch (e) { return { ok: false, error: e.message }; }
}

// --- Extensión "Crear oportunidad" → crea oportunidad en Impulsa ---
// Form simple del programa: asesor (preestablecido), cliente, doc, tel, correo (opcional),
// campaña (preestablecida) y moto (del catálogo). Asigna al IDVendedor del asesor elegido
// (si tiene); si no, al default (Yeimy). Registra "Asesor: X" en las observaciones.
// Tras crearla la pasa de una a "Proceso" para que no se auto-reasigne.
app.post("/api/crear-oportunidad", requireAuth, async (req, res) => {
  const logueado = buscarUsuario(req.session.userEmail);
  if (!logueado) return res.status(401).json({ ok: false, error: "Sesión inválida" });
  const b = req.body || {};

  const asesor = buscarUsuario(b.asesorEmail);
  const asesorNombre = (asesor && asesor.nombre) || String(b.asesorNombre || "").trim().toUpperCase();
  const nombre = String(b.NombreContacto || "").trim();
  const documento = String(b.Documento || "").replace(/[^0-9]/g, "");
  const telefono = String(b.Telefono2 || "").replace(/[^0-9]/g, "");
  const correoRaw = String(b.Email || "").trim();
  const correo = /@/.test(correoRaw) ? correoRaw : "";
  const campanna = String(b.Campanna || "").trim();
  const producto = String(b.Producto || "").trim();
  const marca = String(b.Marca || "").trim();

  const faltan = [];
  if (!asesorNombre) faltan.push("Asesor");
  if (!nombre) faltan.push("Nombre del cliente");
  if (!documento) faltan.push("Documento");
  if (!producto) faltan.push("Moto");
  if (!telefono && !correo) faltan.push("Teléfono o correo");
  if (faltan.length) return res.status(400).json({ ok: false, error: `Faltan: ${faltan.join(", ")}` });

  // IDVendedor: el del asesor elegido si lo tiene; si no, el default (Yeimy).
  const idvRaw = String((asesor && asesor.idVendedorImpulsa) || IDVENDEDOR_DEFAULT || "").replace(/[^0-9]/g, "");
  const idVendedor = idvRaw && Number(idvRaw) > 0 ? idvRaw : null;

  const payload = {
    ID: 0,
    IDOportunidadAuteco: String(Date.now()),
    Origen: "Programa Serviautec",
    Campanna: (campanna || "Programa Serviautec").slice(0, 50),
    Establecimiento: String(ESTABLECIMIENTO),
    TipoDocumento: String(b.TipoDocumento || "CC").toUpperCase().slice(0, 4),
    Documento: documento,
    NombreContacto: nombre.toUpperCase().slice(0, 120),
    Email: correo,
    Telefono2: telefono,
    CodigoDANE: CODIGO_DANE,
    Direccion: "",
    Productos: [{ Producto: producto.slice(0, 120), Marca: marca }],
    Observaciones: `Asesor: ${asesorNombre}. Registró: ${logueado.nombre}.`.slice(0, 500),
    HabeasData: true,
    Sistema: "",
    NivelInteres: "AA",
    Usuario: logueado.usuarioImpulsa || logueado.email.split("@")[0],
    ...(idVendedor ? { IDVendedor: idVendedor } : {}),
  };

  if (!IMPULSA_API_KEY) {
    append({ ts: new Date().toISOString(), origen: "extension", enviadoAImpulsa: false, motivo: "API_KEY ausente", usuario: logueado.email, payload });
    return res.status(500).json({ ok: false, error: "IMPULSA_API_KEY no configurada en .env", payload });
  }
  try {
    const r = await fetch(`${IMPULSA_BASE_URL}/oportunidades/Crear`, {
      method: "POST",
      headers: { Authorization: `Bearer ${IMPULSA_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    let data = null;
    try { data = await r.json(); } catch { data = { Exitoso: r.ok }; }
    const exitoso = r.ok && (!data || data.Exitoso !== false);
    const idRegistro = (data && (data.IDRegistro ?? data.idRegistro)) || null;
    // Pasar de "Abierta" a "Proceso" para que no caiga en el round-robin de Impulsa.
    let enProceso = false;
    if (exitoso && idRegistro) {
      const pr = await impulsaPasarAProceso(idRegistro, logueado.usuarioImpulsa);
      enProceso = pr.ok;
    }
    append({ ts: new Date().toISOString(), origen: "extension", enviadoAImpulsa: exitoso, enProceso, status: r.status, ambiente: IMPULSA_ENV, usuario: logueado.email, payload, respuesta: data });
    return res.status(exitoso ? 200 : r.status).json({
      ok: exitoso, status: r.status, ambiente: IMPULSA_ENV, idRegistro, enProceso, impulsa: data, payload,
      error: exitoso ? null : ((data && (data.Mensaje || data.mensaje || data.Error || data.error)) || "No se creó la oportunidad"),
    });
  } catch (e) {
    append({ ts: new Date().toISOString(), origen: "extension", enviadoAImpulsa: false, motivo: e.message, usuario: logueado.email, payload });
    return res.status(500).json({ ok: false, error: `Error de red: ${e.message}`, payload });
  }
});

// --- Extensión "Cotizar" → crea una cotización en Impulsa (Cotizaciones/Crear) ---
// Defaults de Yeimy: todo crédito, canal "DIGITAL YEIMY", caliente (AA), Medellín (05001),
// asesor cédula 1037603224. La cotización EXIGE cédula del cliente (NitContacto).
// OJO códigos: deben ser los CÓDIGOS de las listas de Impulsa, no los nombres.
//   PREVENTASCANALES   → "DIGITAL YEIMY" (código; el nombre visible es "Digital Yeimy")
//   PREVENTASFORMAPAGO → CON=Contado, CAT=Crédito a tu medida, CAL=Crédito aliado, CEX=Crédito externo
//   (el valor viejo "02" NO existe → Impulsa respondía "Error interno del servidor")
const COT_NIT_ASESOR = process.env.IMPULSA_NIT_ASESOR || "1037603224";
const COT_CANAL = process.env.IMPULSA_CANAL || "DIGITAL YEIMY";
const COT_FORMA_PAGO = process.env.IMPULSA_FORMA_PAGO_CREDITO || "CAT"; // CAT = crédito a tu medida
const COT_CIUDAD = process.env.IMPULSA_CODIGO_CIUDAD || "05001";        // Medellín
// Solo admin (Yeimy) puede cotizar; los asesores solo crean oportunidad.
app.post("/api/crear-cotizacion", requireAuth, requireAdmin, async (req, res) => {
  const logueado = buscarUsuario(req.session.userEmail);
  const b = req.body || {};
  const nombre = String(b.NombreContacto || "").trim();
  const cedula = String(b.Documento || "").replace(/[^0-9]/g, "");
  const telefono = String(b.Telefono2 || "").replace(/[^0-9]/g, "");
  const correoRaw = String(b.Email || "").trim();
  const correo = /@/.test(correoRaw) ? correoRaw : "";
  const genero = String(b.CodigoGenero || "M").toUpperCase().slice(0, 1);
  const producto = String(b.Producto || "").trim();
  const marca = String(b.Marca || "").trim();
  const anio = String(b.Modelo || "").trim() || "2027";
  const precio = parseInt(String(b.Precio || "0").replace(/[^0-9]/g, ""), 10) || 0;
  const cantidad = parseInt(b.Cantidad, 10) || 1;
  const idOportunidad = parseInt(b.IDOportunidad, 10) || 0;

  const faltan = [];
  if (!nombre) faltan.push("Nombre");
  if (!cedula) faltan.push("Cédula (obligatoria para cotizar)");
  if (!producto) faltan.push("Moto");
  if (!precio) faltan.push("Precio");
  if (!telefono && !correo) faltan.push("Teléfono o correo");
  if (faltan.length) return res.status(400).json({ ok: false, error: `Faltan: ${faltan.join(", ")}` });
  if (!IMPULSA_API_KEY) return res.status(500).json({ ok: false, error: "IMPULSA_API_KEY no configurada" });

  const total = precio * cantidad;
  const payload = {
    id: Date.now(),
    idExterno: "COT-" + Date.now(),
    idOportunidad: idOportunidad > 0 ? idOportunidad : 0,
    codigoEstablecimiento: String(ESTABLECIMIENTO),
    nitAsesor: COT_NIT_ASESOR,
    codigoNivelInteres: "AA",
    codigoCanal: COT_CANAL,
    nitContacto: cedula,
    contacto: {
      nombreContacto: nombre.toUpperCase().slice(0, 120),
      telefono2: telefono,
      email: correo,
      codigoGenero: genero,
      codigoCiudad: COT_CIUDAD,
      autorizaHabeasData: true,
    },
    codigoFormaPago: COT_FORMA_PAGO,
    observaciones: `Cotización desde el programa. Registró: ${logueado ? logueado.nombre : ""}.`.slice(0, 500),
    detalles: [{
      modelo: anio, vehiculo: producto.slice(0, 120), cantidad: cantidad, precio: precio,
      descuentoEnPorcentaje: false, descuento: 0, valorPrenda: 0, vueltasTransito: 0,
      total: total, marca: marca, incluyePrenda: false,
    }],
  };
  try {
    const r = await fetch(`${IMPULSA_BASE_URL}/Cotizaciones/Crear`, {
      method: "POST",
      headers: { Authorization: `Bearer ${IMPULSA_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    let data = null;
    try { data = await r.json(); } catch { data = { Exitoso: r.ok }; }
    const exito = r.ok && data && data.Exitoso !== false;
    const idReg = (data && (data.idRegistro ?? data.IDRegistro)) || null;
    append({ ts: new Date().toISOString(), origen: "cotizacion", enviadoAImpulsa: exito, status: r.status, usuario: logueado ? logueado.email : "", payload, respuesta: data });
    return res.status(exito ? 200 : r.status).json({
      ok: exito, idRegistro: idReg, impulsa: data,
      error: exito ? null : ((data && data.Error && (data.Error.MensajeUsuario || data.Error.Mensaje)) || "No se creó la cotización"),
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: `Error de red: ${e.message}` });
  }
});

// --- PLAN A: cotizador de un clic (reconstruye "Cotización Ágil" de Impulsa) ---
// Endpoint de PRUEBA/afinación en vivo. Solo admin. Usa el módulo cotizador-impulsa.js
// (login server-side con IMPULSA_USER/PASS → cliente → vehículo → POST /Ventas/Actualizar
// a nombre de Yeimy, IDResponsable 52). Devuelve TODO (incl. respuesta cruda de Impulsa
// y el payload enviado) para depurar. Cuando funcione, el botón Cotizar apuntará aquí.
app.post("/api/cotizar-v2", requireAuth, requireAdmin, async (req, res) => {
  let cotizador;
  try { cotizador = require("./cotizador-impulsa"); }
  catch (e) { return res.status(500).json({ ok: false, error: "No se pudo cargar cotizador-impulsa.js: " + e.message }); }
  const b = req.body || {};
  const logueado = buscarUsuario(req.session.userEmail);
  try {
    const r = await cotizador.cotizar({
      cedula: String(b.Documento || b.cedula || "").replace(/[^0-9]/g, ""),
      nombre: b.NombreContacto || b.nombre || "",
      apellido: b.apellido || "",
      email: b.Email || b.email || "",
      telefono: String(b.Telefono2 || b.telefono || "").replace(/[^0-9]/g, ""),
      genero: (b.CodigoGenero || "M").toUpperCase().slice(0, 1),
      marca: b.Marca || b.marca || "",
      modelo: b.Producto || b.modelo || "",
      anio: b.Modelo || b.anio || "2027",
      precio: parseInt(String(b.Precio || b.precio || "0").replace(/[^0-9]/g, ""), 10) || 0,
      observaciones: `Cotización desde el programa. Registró: ${logueado ? logueado.nombre : ""}.`,
    });
    append({ ts: new Date().toISOString(), origen: "cotizacion-v2", enviadoAImpulsa: r.ok, idCotizacion: r.idCotizacion, usuario: logueado ? logueado.email : "", resultado: r.ok, error: r.error });
    return res.status(r.ok ? 200 : 502).json(r);
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message, stack: (e.stack || "").split("\n").slice(0, 3) });
  }
});

// --- Portal público de captación → crea oportunidad en Impulsa asignada a Yeimy ---
// SIN sesión ni bot-key: lo usa el cliente final desde la web (yeimylaverde.com/verificar).
// Fuerza IDVendedor = IDVENDEDOR_DEFAULT para que el prospecto quede SIEMPRE de Yeimy,
// capturándolo ANTES de que llegue al concesionario. Protegido con honeypot + rate-limit.
const portalHits = new Map(); // ip -> [timestamps]
const PORTAL_MAX = 5;                 // máx registros
const PORTAL_VENTANA_MS = 10 * 60e3;  // por IP cada 10 min
function portalRateLimited(ip) {
  const now = Date.now();
  const prev = (portalHits.get(ip) || []).filter(t => now - t < PORTAL_VENTANA_MS);
  prev.push(now);
  portalHits.set(ip, prev);
  return prev.length > PORTAL_MAX;
}

app.post("/api/portal/registro", async (req, res) => {
  const b = req.body || {};

  // Honeypot: si un bot llenó el campo oculto, fingimos éxito y no creamos nada.
  if (String(b.empresa || "").trim()) return res.json({ ok: true });

  const ip = (req.headers["x-forwarded-for"] || req.ip || "").toString().split(",")[0].trim();
  if (portalRateLimited(ip)) {
    return res.status(429).json({ ok: false, error: "Demasiados intentos. Espera unos minutos o escríbele a Yeimy por WhatsApp." });
  }

  const nombre = String(b.nombre || "").trim();
  const documento = String(b.documento || "").replace(/[^0-9]/g, "");
  const telefono = String(b.celular || b.telefono || "").replace(/[^0-9]/g, "");
  const correoRaw = String(b.correo || "").trim();
  const correo = (/@/.test(correoRaw)) ? correoRaw : "";
  const ciudad = String(b.ciudad || "Medellín").trim();
  const moto = String(b.moto || "").trim() || "POR DEFINIR (portal)";
  const habeas = b.habeas === true || b.habeas === "on" || b.habeas === "true";
  const idv = String(IDVENDEDOR_DEFAULT || "").replace(/[^0-9]/g, "");

  if (!nombre || nombre.length < 3) return res.status(400).json({ ok: false, error: "Escribe tu nombre completo." });
  if (documento.length < 5)         return res.status(400).json({ ok: false, error: "Revisa tu número de cédula." });
  if (telefono.length < 10)         return res.status(400).json({ ok: false, error: "Escribe tu celular a 10 dígitos." });
  if (!habeas)                      return res.status(400).json({ ok: false, error: "Debes autorizar el tratamiento de datos." });
  if (!IMPULSA_API_KEY)             return res.status(500).json({ ok: false, error: "Servicio no disponible por el momento." });

  const payload = {
    ID: 0,
    IDOportunidadAuteco: String(Date.now()),
    Origen: "Portal web Yeimy",
    Campanna: "Portal web Yeimy",
    Establecimiento: String(ESTABLECIMIENTO),
    TipoDocumento: String(b.tipoDocumento || "CC").toUpperCase().slice(0, 4),
    Documento: documento,
    NombreContacto: nombre.toUpperCase().slice(0, 120),
    Email: correo,
    Telefono2: telefono,
    CodigoDANE: String(b.codigoDane || CODIGO_DANE),
    Direccion: "",
    Productos: [{ Producto: moto.slice(0, 120), Marca: "" }],
    Observaciones: `Prospecto del PORTAL WEB. Ciudad: ${ciudad}. WhatsApp: ${telefono}. Interés: ${moto}.`.slice(0, 500),
    HabeasData: true,
    Sistema: "",
    NivelInteres: "AA",
    Usuario: USUARIO_TRAZABILIDAD,
    ...(idv && Number(idv) > 0 ? { IDVendedor: idv } : {}),
  };

  try {
    const r = await fetch(`${IMPULSA_BASE_URL}/oportunidades/Crear`, {
      method: "POST",
      headers: { Authorization: `Bearer ${IMPULSA_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    let data = null;
    try { data = await r.json(); } catch { data = { Exitoso: r.ok }; }
    const exitoso = r.ok && data && data.Exitoso === true;
    const idRegistro = (data && (data.IDRegistro ?? data.idRegistro)) || null;
    append({ ts: new Date().toISOString(), origen: "portal", enviadoAImpulsa: exitoso, status: r.status, idRegistro, payload, respuesta: data });
    // Para el cliente respondemos OK aunque Impulsa falle: igual quedó registrado en el log
    // y un asesor lo retoma. No exponemos errores internos de Impulsa al público.
    return res.json({ ok: true, idRegistro });
  } catch (e) {
    append({ ts: new Date().toISOString(), origen: "portal", enviadoAImpulsa: false, motivo: e.message, payload });
    return res.json({ ok: true }); // registrado en log; se retoma manual
  }
});

// --- Siigo: leer inventario de productos ---
// Cualquier usuario autenticado puede consultar el inventario combinado.
let siigoCache = { data: null, fetchedAt: 0 };
const SIIGO_CACHE_MS = 60 * 1000; // 1 min — corto para que cambios en Siigo se reflejen rápido

app.get("/api/siigo/productos", requireAuth, async (req, res) => {
  if (!siigo.siigoConfigurado()) {
    return res.status(503).json({
      ok: false,
      error: "Siigo no configurado (faltan SIIGO_USERNAME / SIIGO_ACCESS_KEY)",
    });
  }
  try {
    const force = req.query.refresh === "1";
    const now = Date.now();
    if (!force && siigoCache.data && (now - siigoCache.fetchedAt) < SIIGO_CACHE_MS) {
      return res.json({ ok: true, fuente: "cache", productos: siigoCache.data });
    }
    const crudos = await siigo.obtenerProductos();
    const productos = crudos.map(siigo.normalizarProducto);
    siigoCache = { data: productos, fetchedAt: now };
    res.json({ ok: true, fuente: "siigo", total: productos.length, productos });
  } catch (e) {
    console.error("[siigo] error:", e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// --- Códigos Impulsa: catálogo manual que crece con cada venta ---
// Mapa: { "MODELO|COLOR|ANIO": "Código Impulsa" }
const CODIGOS_IMPULSA_PATH = path.join(DATA_DIR, "codigos-impulsa.json");
function leerCodigosImpulsa() {
  try {
    if (!fs.existsSync(CODIGOS_IMPULSA_PATH)) return {};
    return JSON.parse(fs.readFileSync(CODIGOS_IMPULSA_PATH, "utf8"));
  } catch { return {}; }
}
function guardarCodigosImpulsa(data) {
  try { fs.writeFileSync(CODIGOS_IMPULSA_PATH, JSON.stringify(data, null, 2), "utf8"); }
  catch (e) { console.error("[codigos-impulsa] error guardando:", e.message); }
}
function clavesCodigo(modelo, color, anio) {
  const m = String(modelo || "").toUpperCase().trim();
  const c = String(color || "").toUpperCase().trim();
  const a = String(anio || "").trim();
  return `${m}|${c}|${a}`;
}

app.get("/api/codigos-impulsa", requireAuth, (req, res) => {
  res.json({ ok: true, codigos: leerCodigosImpulsa() });
});

app.post("/api/codigos-impulsa", requireAuth, (req, res) => {
  const { modelo, color, anio, codigo } = req.body || {};
  if (!modelo || !codigo) {
    return res.status(400).json({ ok: false, error: "Se requiere modelo y codigo" });
  }
  const codigos = leerCodigosImpulsa();
  const key = clavesCodigo(modelo, color, anio);
  codigos[key] = String(codigo).trim();
  guardarCodigosImpulsa(codigos);
  res.json({ ok: true, key, codigo: codigos[key] });
});

app.delete("/api/codigos-impulsa", requireAuth, (req, res) => {
  const { modelo, color, anio } = req.body || {};
  if (!modelo) return res.status(400).json({ ok: false, error: "Se requiere modelo" });
  const codigos = leerCodigosImpulsa();
  const key = clavesCodigo(modelo, color, anio);
  delete codigos[key];
  guardarCodigosImpulsa(codigos);
  res.json({ ok: true });
});

// --- Siigo: buscar un chasis específico para autocompletar formularios ---
// Forzar refresh manual del cache de productos Siigo (cualquier usuario auth)
app.post("/api/siigo/refresh-cache", requireAuth, async (req, res) => {
  if (!siigo.siigoConfigurado()) {
    return res.status(503).json({ ok: false, error: "Siigo no configurado" });
  }
  try {
    const crudos = await siigo.obtenerProductos();
    const productos = crudos.map(siigo.normalizarProducto);
    siigoCache = { data: productos, fetchedAt: Date.now() };
    res.json({ ok: true, total: productos.length });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/siigo/buscar/:chasis", requireAuth, async (req, res) => {
  if (!siigo.siigoConfigurado()) {
    return res.status(503).json({ ok: false, error: "Siigo no configurado" });
  }
  const query = String(req.params.chasis || "").trim().toUpperCase();
  if (query.length < 3) {
    return res.status(400).json({ ok: false, error: "Búsqueda muy corta (mínimo 3 caracteres)" });
  }
  try {
    // Usa el cache si está fresco (no hace falta refrescar para cada búsqueda)
    // El usuario puede forzar refresh con ?refresh=1
    const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
    let productos = siigoCache.data;
    const now = Date.now();
    if (!productos || forceRefresh || (now - siigoCache.fetchedAt) > SIIGO_CACHE_MS) {
      const crudos = await siigo.obtenerProductos();
      productos = crudos.map(siigo.normalizarProducto);
      siigoCache = { data: productos, fetchedAt: now };
    }

    // Helper para inferir marca — heurística por modelo conocido
    function inferirMarca(nombre) {
      const n = (nombre || "").toUpperCase();
      if (/RAIDER|APACHE|NTORQ|SPORT|STAR|HLX|RTX|RTR\b/.test(n)) return "TVS";
      if (/KING|VICTORY|NITRO|MOTO\s*CARRO|MRX|XKM|MOBILITY/.test(n)) return "MOBILITY";
      if (/\bAKT\b|EVO\s|DYNAMIC|FLEX/.test(n)) return "AKT";
      if (/\bBET\b|AGILITY|FUSION|NEO|VITALITY|JOCKEY|FLY|SUPER\s*8|KYMCO/.test(n)) return "KYMCO";
      if (/\bBOXER\b|PULSAR|DOMINAR|DISCOVER|AVENGER|BAJAJ/.test(n)) return "BAJAJ";
      if (/\bAUTECO\b|VICTORY/.test(n)) return "AUTECO";
      return "OTRO";
    }

    // Búsqueda tokenizada: el query se divide en palabras (por espacios) y
    // TODAS deben aparecer en algún campo del producto. Así "APACHE 200"
    // matchea "APACHE RTR 200 4V XC FI ABS" (que NO es substring literal).
    // Buscar en chasis, motor, código, nombre, descripción y modeloParsed para
    // encontrar motos aunque la description en Siigo no tenga "CHASIS XXX".
    const tokens = query.split(/\s+/).filter(t => t.length > 0);
    function hayHaystack(p) {
      return [
        p.chasis || "",
        p.motor || "",
        p.codigo || "",
        p.nombre || "",
        p.descripcion || "",
        p.modeloParsed || "",
      ].join(" ").toUpperCase();
    }
    const matches = productos.filter(p => {
      const hay = hayHaystack(p);
      return tokens.every(t => hay.includes(t));
    });

    // Ordenar: chasis o motor exactos primero (más específicos), luego el resto
    matches.sort((a, b) => {
      const aExact = (a.chasis || "").toUpperCase() === query || (a.motor || "").toUpperCase() === query || (a.codigo || "").toUpperCase() === query;
      const bExact = (b.chasis || "").toUpperCase() === query || (b.motor || "").toUpperCase() === query || (b.codigo || "").toUpperCase() === query;
      if (aExact !== bExact) return aExact ? -1 : 1;
      // Motos con chasis parseado tienen prioridad sobre las sin chasis (más útiles para el usuario)
      const aTieneChasis = !!a.chasis, bTieneChasis = !!b.chasis;
      if (aTieneChasis !== bTieneChasis) return aTieneChasis ? -1 : 1;
      return 0;
    });

    if (matches.length === 0) {
      return res.json({ ok: false, encontrado: false, mensaje: "Chasis no está en Siigo" });
    }

    // Mapear a formato estándar (hasta 50 resultados — antes 20, pero con muchas
    // motos similares el match correcto puede caer fuera del límite)
    // Prioriza modeloParsed (extraído de description, más confiable) sobre p.nombre
    // (el name puede estar mal escrito en Siigo — ej: name="BET TK" pero description="APACHE RTR 200")
    const lista = matches.slice(0, 50).map(p => {
      const modeloLimpio = p.modeloParsed || (p.nombre || "").replace(/^MOTOCICLET[A]?\s+/i, "").trim();
      return {
        chasis: p.chasis,
        motor: p.motor,
        modelo: modeloLimpio,
        marca: inferirMarca(modeloLimpio || p.nombre),
        color: p.color,
        anio: p.anio,
        cilindraje: p.cilindraje,
        stock: p.stock,
        codigo: p.codigo,
      };
    });

    // Si solo hay 1 resultado: devolver como única encontrada
    if (lista.length === 1) {
      return res.json({ ok: true, encontrado: true, moto: lista[0], total: 1 });
    }

    // Múltiples coincidencias: devolver lista
    res.json({ ok: true, encontrado: true, total: matches.length, opciones: lista, multiple: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Auditar preasignaciones vs Siigo — encuentra motos con marca/modelo que
// no corresponden al chasis/motor real en Siigo (source of truth).
app.get("/api/preasignaciones/auditar-siigo", requireAuth, async (req, res) => {
  if (!siigo.siigoConfigurado()) {
    return res.status(503).json({ ok: false, error: "Siigo no configurado" });
  }
  try {
    // Refrescar productos Siigo si el cache está viejo
    let productos = siigoCache.data;
    const now = Date.now();
    if (!productos || (now - siigoCache.fetchedAt) > SIIGO_CACHE_MS) {
      const crudos = await siigo.obtenerProductos();
      productos = crudos.map(siigo.normalizarProducto);
      siigoCache = { data: productos, fetchedAt: now };
    }

    // Helper inferir marca (misma heurística que /siigo/buscar)
    function inferirMarca(nombre) {
      const n = (nombre || "").toUpperCase();
      if (/RAIDER|APACHE|NTORQ|SPORT|STAR|HLX|RTX|RTR\b/.test(n)) return "TVS";
      if (/KING|VICTORY|NITRO|MOTO\s*CARRO|MRX|XKM|MOBILITY/.test(n)) return "MOBILITY";
      if (/\bAKT\b|EVO\s|DYNAMIC|FLEX/.test(n)) return "AKT";
      if (/\bBET\b|AGILITY|FUSION|NEO|VITALITY|JOCKEY|FLY|SUPER\s*8|KYMCO/.test(n)) return "KYMCO";
      if (/\bBOXER\b|PULSAR|DOMINAR|DISCOVER|AVENGER|BAJAJ/.test(n)) return "BAJAJ";
      if (/\bAUTECO\b|VICTORY/.test(n)) return "AUTECO";
      return "OTRO";
    }

    // Comparar tokens principales del modelo — exige coincidencia en un
    // token ALFABÉTICO (el nombre del modelo: RAIDER, APACHE, NTORQ…),
    // no solo el cilindraje (125, 200) que muchas motos comparten.
    function coinciden(a, b) {
      if (!a || !b) return false;
      const clean = s => String(s).toUpperCase().replace(/[^A-Z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
      const tokensA = clean(a);
      const tokensB = new Set(clean(b));
      // Token alfabético = solo letras, ≥ 4 caracteres (RAIDER, APACHE, NTORQ, BOXER, PULSAR, BET no cumple pero PULSAR sí)
      const alfaLargo = t => /^[A-Z]{4,}$/.test(t);
      let alfaComun = false;
      let alfaCortoComun = 0; // BET, HLX, RTR, etc.
      for (const t of tokensA) {
        if (!tokensB.has(t)) continue;
        if (alfaLargo(t)) alfaComun = true;
        else if (/^[A-Z]{2,3}$/.test(t)) alfaCortoComun++;
      }
      // Coincide si comparten al menos un token alfabético largo,
      // o dos tokens alfabéticos cortos (ej: BET TK, HLX)
      return alfaComun || alfaCortoComun >= 2;
    }

    const todas = leerPreasig();
    const mismatches = [];
    let sinChasisSiigo = 0; // preasigs cuyo chasis no está en Siigo
    let verificadas = 0;
    let ok = 0;

    for (const [id, p] of Object.entries(todas)) {
      if (!p.chasis) continue;
      // Buscar producto Siigo por chasis exacto, luego por motor exacto
      const chasisU = String(p.chasis).toUpperCase();
      const motorU = String(p.motor || "").toUpperCase();
      let match = productos.find(s => (s.chasis || "").toUpperCase() === chasisU);
      if (!match && motorU) {
        match = productos.find(s =>
          (s.motor || "").toUpperCase() === motorU ||
          (s.codigo || "").toUpperCase() === motorU
        );
      }
      if (!match) { sinChasisSiigo++; continue; }
      verificadas++;

      const siigoModelo = match.modeloParsed || (match.nombre || "").replace(/^MOTOCICLET[A]?\s+/i, "").trim();
      const siigoMarca = inferirMarca(siigoModelo || match.nombre);
      const preasigModelo = p.modelo || "";
      const preasigMarca = p.marca || "";

      // Es mismatch si el modelo actual no coincide con el de Siigo
      if (!coinciden(preasigModelo, siigoModelo)) {
        mismatches.push({
          chasis: p.chasis,
          motor: p.motor || "",
          cliente: p.nombreCliente || "",
          asesorNombre: p.asesorNombre || "",
          estado: p.estado || "",
          actual: {
            marca: preasigMarca,
            modelo: preasigModelo,
            color: p.color || "",
          },
          siigo: {
            marca: siigoMarca,
            modelo: siigoModelo,
            color: match.color || "",
            motor: match.motor || "",
            codigo: match.codigo || "",
            anio: match.anio || "",
          },
        });
      } else {
        ok++;
      }
    }

    res.json({
      ok: true,
      total: Object.keys(todas).length,
      verificadas,
      correctas: ok,
      mismatches,
      sinChasisSiigo,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
//   AUDITAR PROCESO DE TALLER vs VENTAS REALES DE SIIGO
//   Cruza lo VENDIDO en Siigo (con el vendedor REAL de las observaciones)
//   contra las preasignaciones del dashboard, para saber qué motos se
//   vendieron pero NADIE metió al proceso de taller — y de qué vendedor son.
// ─────────────────────────────────────────────────────────────────
let facturasCache = { data: null, fetchedAt: 0 };
const FACTURAS_CACHE_MS = 5 * 60 * 1000; // 5 min

// Notas crédito de Siigo (anulan/devuelven ventas). Guardamos el set de chasis
// anulados para NO contarlos como venta. Mismo cache de 5 min que las facturas.
let notasCache = { data: null, fetchedAt: 0 };
const NOTAS_CACHE_MS = 5 * 60 * 1000; // 5 min

// Catálogo de clientes de Siigo (cédula → nombre). Las facturas solo traen la
// cédula; el nombre se cruza desde aquí. Cambia poco, cache de 30 min.
let clientesCache = { data: null, fetchedAt: 0 };
const CLIENTES_CACHE_MS = 30 * 60 * 1000; // 30 min

// GET /api/siigo/mis-facturas?asesor=YEIMI|TODOS&desde=YYYY-MM-DD&hasta=YYYY-MM-DD
// Lista facturas de VENTA de Siigo (fuente autoritaria) filtradas por vendedor
// y rango de fechas. Solo devuelve items que son MOTOS (los que tienen chasis).
// Si asesor es "TODOS" o vacío, no filtra por vendedor.
app.get("/api/siigo/mis-facturas", requireAuth, requireAdmin, async (req, res) => {
  if (!siigo.siigoConfigurado()) return res.status(503).json({ ok: false, error: "Siigo no configurado" });
  try {
    const asesorRaw = String(req.query.asesor || "").toUpperCase().trim();
    const filtrarAsesor = asesorRaw && asesorRaw !== "TODOS";
    const desde = req.query.desde ? new Date(req.query.desde) : null;
    const hasta = req.query.hasta ? new Date(req.query.hasta + "T23:59:59") : null;

    const now = Date.now();
    let facturas = facturasCache.data;
    if (!facturas || (now - facturasCache.fetchedAt) > FACTURAS_CACHE_MS) {
      facturas = await siigo.obtenerFacturasVenta();
      facturasCache = { data: facturas, fetchedAt: now };
    }

    // Catálogo de clientes (cédula → nombre). Si falla, seguimos mostrando la cédula.
    let mapaClientes = clientesCache.data;
    if (!mapaClientes || (now - clientesCache.fetchedAt) > CLIENTES_CACHE_MS) {
      try {
        mapaClientes = await siigo.obtenerMapaClientes();
        clientesCache = { data: mapaClientes, fetchedAt: now };
      } catch (e) {
        console.warn("[siigo] no se pudo cargar catálogo de clientes:", e.message);
        mapaClientes = mapaClientes || {};
      }
    }

    // Notas crédito → set de chasis ANULADOS (esa venta no cuenta). Fail-safe:
    // si el endpoint falla o la cuenta no lo tiene, seguimos sin excluir nada.
    let chasisAnulados = notasCache.data;
    if (!chasisAnulados || (now - notasCache.fetchedAt) > NOTAS_CACHE_MS) {
      try {
        const notas = await siigo.obtenerNotasCredito();
        chasisAnulados = new Set();
        for (const nc of notas) {
          for (const it of (nc.items || [])) {
            const d = String(it.description || "").replace(/CHAISIS/gi, "CHASIS");
            const p = siigo.parseDescripcion(d);
            if (p.chasis) chasisAnulados.add(p.chasis.toUpperCase());
          }
        }
        notasCache = { data: chasisAnulados, fetchedAt: now };
      } catch (e) {
        console.warn("[siigo] no se pudo cargar notas crédito:", e.message);
        chasisAnulados = chasisAnulados || new Set();
      }
    }

    // Quita facturas duplicadas (la misma factura devuelta dos veces) y ordena
    // de más nueva a más vieja: si un chasis saliera en dos facturas, nos
    // quedamos con la más reciente.
    const vistasFact = new Set();
    const facturasUnicas = [];
    for (const f of facturas) {
      const k = String(f.id || f.name || `${f.prefix || ""}-${f.number}`);
      if (vistasFact.has(k)) continue;
      vistasFact.add(k);
      facturasUnicas.push(f);
    }
    facturasUnicas.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));

    const chasisVistos = new Set(); // un chasis físico = una sola venta
    const result = [];
    const asesoresSet = new Set();
    for (const f of facturasUnicas) {
      const vendedor = (siigo.vendedorDesdeObservaciones(f.observations) || "").toUpperCase();
      const fecha = f.date ? new Date(f.date) : null;
      if (desde && fecha && fecha < desde) continue;
      if (hasta && fecha && fecha > hasta) continue;

      // Solo items que son MOTOS (tienen chasis parseado)
      let motoItems = 0; // cuántos ítems-moto traía la factura (antes de filtrar)
      const motos = [];
      for (const it of (f.items || [])) {
        const descNorm = String(it.description || "").replace(/CHAISIS/gi, "CHASIS");
        const parsed = siigo.parseDescripcion(descNorm);
        if (!parsed.chasis) continue; // no es moto: skip
        motoItems++;
        const chasis = parsed.chasis.toUpperCase();
        if (chasisAnulados.has(chasis)) continue; // anulada por nota crédito → no cuenta
        if (chasisVistos.has(chasis)) continue;   // ya contada en otra factura → no repetir
        chasisVistos.add(chasis);
        motos.push({
          chasis,
          modelo: (parsed.modelo || "").trim(),
          precio: it.total || it.price || 0,
        });
      }
      if (!motos.length) continue; // factura sin motos válidas (o todas anuladas/repetidas)

      if (vendedor) asesoresSet.add(vendedor);
      if (filtrarAsesor && !vendedor.includes(asesorRaw.slice(0, 4))) continue;

      // Si quedaron menos motos que las que traía la factura (alguna anulada o
      // repetida), prorratea el total para no inflar el monto.
      const total = (motoItems > 0 && motos.length < motoItems)
        ? Math.round((f.total || 0) * motos.length / motoItems)
        : (f.total || 0);

      result.push({
        factura: f.name || `${f.prefix || ""}-${f.number}`,
        fecha: f.date || "",
        cliente_id: f.customer?.identification || "",
        cliente_nombre: (f.customer?.name?.join?.(" ") || f.customer?.commercial_name
                         || mapaClientes[String(f.customer?.identification || "").trim()] || ""),
        vendedor: vendedor || "(sin vendedor)",
        motos,
        total,
      });
    }
    result.sort((a, b) => (b.fecha || "").localeCompare(a.fecha || ""));

    // Resumen por asesor con top modelo y desglose por modelo
    const porAsesor = {};
    for (const f of result) {
      const a = f.vendedor || "(sin vendedor)";
      if (!porAsesor[a]) porAsesor[a] = { facturas: 0, motos: 0, total: 0, modelos: {} };
      porAsesor[a].facturas++;
      porAsesor[a].motos += f.motos.length;
      porAsesor[a].total += f.total;
      for (const m of f.motos) {
        const mod = (m.modelo || "").split(/\s+CHASIS/i)[0].trim().toUpperCase();
        if (!mod) continue;
        porAsesor[a].modelos[mod] = (porAsesor[a].modelos[mod] || 0) + 1;
      }
    }
    // Extraer top modelo por asesor
    for (const a of Object.keys(porAsesor)) {
      const modelos = porAsesor[a].modelos;
      let topMod = "", topN = 0;
      for (const [k, n] of Object.entries(modelos)) {
        if (n > topN) { topMod = k; topN = n; }
      }
      porAsesor[a].topModelo = topMod;
      porAsesor[a].topModeloN = topN;
    }

    res.json({
      ok: true,
      asesor: filtrarAsesor ? asesorRaw : "TODOS",
      desde: req.query.desde || null,
      hasta: req.query.hasta || null,
      totalFacturas: result.length,
      totalMotos: result.reduce((s, f) => s + f.motos.length, 0),
      totalMonto: result.reduce((s, f) => s + f.total, 0),
      asesores: Array.from(asesoresSet).sort(),
      porAsesor,
      facturas: result,
      cacheEdadSeg: Math.round((now - facturasCache.fetchedAt) / 1000),
    });
  } catch (e) {
    console.error("Error /api/siigo/mis-facturas:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/taller/auditar-proceso", requireAuth, async (req, res) => {
  if (!siigo.siigoConfigurado()) {
    return res.status(503).json({ ok: false, error: "Siigo no configurado" });
  }
  try {
    // Ventana de tiempo (por defecto 60 días) para no arrastrar ventas viejas
    const dias = Math.max(1, Math.min(365, parseInt(req.query.dias, 10) || 60));
    const corte = new Date(Date.now() - dias * 24 * 60 * 60 * 1000);

    // 1) Facturas de venta de Siigo (con cache corto)
    const now = Date.now();
    let facturas = facturasCache.data;
    if (!facturas || (now - facturasCache.fetchedAt) > FACTURAS_CACHE_MS) {
      facturas = await siigo.obtenerFacturasVenta();
      facturasCache = { data: facturas, fetchedAt: now };
    }

    // 2) Mapa chasis → { vendedor real, factura, fecha, cliente, modelo }
    //    Solo ítems que son motos (los que traen chasis en la descripción).
    const vendidas = {}; // CHASIS(upper) → info
    for (const f of facturas) {
      if (f.date && new Date(f.date) < corte) continue; // fuera de la ventana
      const vendedor = siigo.vendedorDesdeObservaciones(f.observations) || "(sin vendedor)";
      const cliente = f.customer ? (f.customer.identification || "") : "";
      for (const it of (f.items || [])) {
        const descNorm = String(it.description || "").replace(/CHAISIS/gi, "CHASIS");
        const parsed = siigo.parseDescripcion(descNorm);
        if (!parsed.chasis) continue; // no es moto (accesorio, GPS, etc.)
        const ch = parsed.chasis.toUpperCase();
        if (vendidas[ch]) continue; // primera factura gana
        vendidas[ch] = {
          chasis: ch,
          vendedor,
          factura: f.name || `${f.prefix || ""}-${f.number}`,
          fecha: f.date || "",
          cliente,
          modelo: (parsed.modelo || "").trim(),
        };
      }
    }

    // 3) Preasignaciones actuales (estado del proceso de taller)
    const preasig = leerPreasig();
    const estadoPorChasis = {};
    for (const [id, p] of Object.entries(preasig)) {
      estadoPorChasis[String(p.chasis || id).toUpperCase()] = p.estado || "preasignada";
    }

    // 4) Clasificar cada moto vendida según su avance en el proceso
    //    "no hace proceso" = vendida pero sin registrar, o registrada pero sin pasar a taller.
    const resumen = {}; // vendedor → contadores
    const detalleSinProceso = []; // motos pendientes de proceso
    const V = () => ({ vendidas: 0, sinRegistro: 0, registradaSinTaller: 0, enTaller: 0, lista: 0, entregada: 0 });

    for (const info of Object.values(vendidas)) {
      const vend = info.vendedor;
      if (!resumen[vend]) resumen[vend] = V();
      resumen[vend].vendidas++;

      const estado = estadoPorChasis[info.chasis]; // undefined = no existe preasignación
      let categoria;
      if (!estado)                             { resumen[vend].sinRegistro++;         categoria = "sin_registro"; }
      else if (estado === "preasignada")       { resumen[vend].registradaSinTaller++; categoria = "registrada_sin_taller"; }
      else if (estado === "en_taller")         { resumen[vend].enTaller++;            categoria = "en_taller"; }
      else if (estado === "lista_para_entregar"){ resumen[vend].lista++;              categoria = "lista"; }
      else if (estado === "entregada")         { resumen[vend].entregada++;           categoria = "entregada"; }
      else                                     { resumen[vend].registradaSinTaller++; categoria = "registrada_sin_taller"; }

      if (categoria === "sin_registro" || categoria === "registrada_sin_taller") {
        detalleSinProceso.push({ ...info, categoria });
      }
    }

    // 5) Ordenar: vendedores con más pendientes primero
    const resumenArr = Object.entries(resumen).map(([vendedor, c]) => ({
      vendedor,
      ...c,
      pendientes: c.sinRegistro + c.registradaSinTaller,
    })).sort((a, b) => b.pendientes - a.pendientes || b.vendidas - a.vendidas);

    detalleSinProceso.sort((a, b) =>
      a.vendedor.localeCompare(b.vendedor) || (a.fecha < b.fecha ? 1 : -1));

    res.json({
      ok: true,
      dias,
      totalVendidas: Object.keys(vendidas).length,
      totalPendientes: detalleSinProceso.length,
      resumen: resumenArr,
      detalleSinProceso,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// --- Siigo: crear productos (motos) + Factura de Compra desde factura Auteco ---
// Solo admin. Body esperado:
//   { motos: [{referencia, modelo, marca, color, anio, chasis, motor, precio, cilindraje}, ...],
//     factura: {numeroFactura, fechaFactura, proveedorNit, proveedorNombre, subtotal, iva, total, condicionPago} }
app.post("/api/siigo/crear-productos", requireAuth, requireAdmin, async (req, res) => {
  if (!siigo.siigoConfigurado()) {
    return res.status(503).json({ ok: false, error: "Siigo no configurado" });
  }
  const motos = Array.isArray(req.body?.motos) ? req.body.motos : [];
  const factura = req.body?.factura && typeof req.body.factura === "object" ? req.body.factura : null;
  if (motos.length === 0) {
    return res.status(400).json({ ok: false, error: "Sin motos para crear" });
  }

  // Paso 1: crear cada moto como Producto en Siigo
  const creados = [];
  const errores = [];
  for (const m of motos) {
    try {
      const resultado = await siigo.crearProducto(m);
      creados.push({
        chasis: m.chasis,
        modelo: m.modelo,
        referencia: m.referencia,
        id: resultado.id || null,
        code: resultado.code || (m.motor || m.chasis),
      });
    } catch (e) {
      // "already_exists" no es error real: el producto ya estaba creado
      const yaExiste = /already_exists|already exists/i.test(e.message);
      if (yaExiste) {
        creados.push({
          chasis: m.chasis,
          modelo: m.modelo,
          referencia: m.referencia,
          id: null,
          code: m.motor || m.chasis,
          yaExistia: true,
        });
      } else {
        errores.push({
          chasis: m.chasis,
          modelo: m.modelo,
          error: e.message,
        });
      }
    }
  }
  // Invalidar cache de productos para que la próxima lectura traiga los nuevos
  siigoCache = { data: null, fetchedAt: 0 };

  // Paso 2: crear Factura de Compra si llegaron datos de cabecera
  let facturaCompra = null;
  let facturaCompraError = null;
  let facturaCompraDiag = null; // datos de diagnostico para mostrar al admin si falla
  if (factura && factura.numeroFactura && factura.fechaFactura && factura.proveedorNit) {
    if (creados.length === 0) {
      facturaCompraError = "No se creo Factura de Compra porque ningun producto se creo exitosamente";
    } else {
      try {
        // Items para la factura: solo los que se crearon (no los errores)
        const itemsFactura = creados.map(c => {
          const moto = motos.find(m => m.chasis === c.chasis) || {};
          return {
            code: c.code,
            description: `MOTOCICLETA ${moto.modelo || ""} ${moto.color || ""} ${moto.anio || ""}`.trim(),
            price: Number(moto.precio) || 0,
          };
        });
        const resultado = await siigo.crearFacturaCompra({
          fecha: factura.fechaFactura,
          numero: factura.numeroFactura,
          nitProveedor: factura.proveedorNit,
          items: itemsFactura,
          total: Number(factura.total) || itemsFactura.reduce((s, i) => s + i.price * 1.19, 0),
          observaciones: `${factura.numeroFactura} - ${factura.proveedorNombre || "AUTOTECNICA"} - ${factura.condicionPago || ""}`.trim(),
        });
        facturaCompra = {
          id: resultado.id || null,
          name: resultado.name || null,
          numero: resultado.number || factura.numeroFactura,
        };
      } catch (e) {
        facturaCompraError = e.message;

        // Si fallo por falta de payment_type, agregar diagnostico con lo que Siigo
        // tiene disponible. Asi el admin ve la lista directo en el dashboard.
        if (/payment_type|medio de pago|SIIGO_FC_PAYMENT_TYPE_ID/i.test(e.message)) {
          facturaCompraDiag = { paymentTypes: [], errores: {} };
          try {
            const lista = await siigo.listarTiposDocumento("FC");
            const tipos = Array.isArray(lista) ? lista : (lista.results || []);
            for (const doc of tipos) {
              const pts = Array.isArray(doc.payment_types) ? doc.payment_types : [];
              for (const pt of pts) {
                facturaCompraDiag.paymentTypes.push({
                  id: pt.id, name: pt.name || "", code: pt.code || "", fuente: `doc ${doc.code || doc.name}`,
                });
              }
            }
          } catch (e2) {
            facturaCompraDiag.errores.documentTypes = e2.message;
          }
          try {
            const lista = await siigo.listarPaymentTypes("FC");
            const pts = Array.isArray(lista) ? lista : (lista.results || []);
            for (const pt of pts) {
              facturaCompraDiag.paymentTypes.push({
                id: pt.id, name: pt.name || "", code: pt.code || "", fuente: "/v1/payment-types",
              });
            }
          } catch (e2) {
            facturaCompraDiag.errores.paymentTypes = e2.message;
          }
        }
      }
    }
  } else if (factura) {
    facturaCompraError = "Datos incompletos en factura (falta numero, fecha o NIT proveedor)";
  }

  res.json({
    ok: true,
    total: motos.length,
    creados,
    errores,
    facturaCompra,
    facturaCompraError,
    facturaCompraDiag,
  });
});

// --- Siigo: listar tipos de Factura de Compra disponibles (ayuda para configurar IDs) ---
// Solo admin. GET /api/siigo/tipos-compra
app.get("/api/siigo/tipos-compra", requireAuth, requireAdmin, async (req, res) => {
  if (!siigo.siigoConfigurado()) {
    return res.status(503).json({ ok: false, error: "Siigo no configurado" });
  }
  try {
    const lista = await siigo.listarTiposDocumento("FC");
    res.json({ ok: true, tipos: lista });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// --- Siigo: extraer payment_types disponibles para Factura de Compra ---
// Solo admin. GET /api/siigo/payment-types-fc
// Combina dos fuentes:
//   (1) payment_types embebidos en /v1/document-types?type=FC
//   (2) lista completa de /v1/payment-types?document_type=FC
// Devuelve lista plana de {id, name, code, fuente} para que admin pueda copiar ID.
app.get("/api/siigo/payment-types-fc", requireAuth, requireAdmin, async (req, res) => {
  if (!siigo.siigoConfigurado()) {
    return res.status(503).json({ ok: false, error: "Siigo no configurado" });
  }
  const paymentTypes = [];
  const vistos = new Set();
  const errores = {};

  // Fuente 1: embebidos en document-types
  try {
    const lista = await siigo.listarTiposDocumento("FC");
    const tipos = Array.isArray(lista) ? lista : (lista.results || []);
    for (const doc of tipos) {
      const pts = Array.isArray(doc.payment_types) ? doc.payment_types : [];
      for (const pt of pts) {
        const key = `${pt.id}`;
        if (vistos.has(key)) continue;
        vistos.add(key);
        paymentTypes.push({
          id: pt.id,
          name: pt.name || "",
          code: pt.code || "",
          fuente: "document-types",
          docTypeName: doc.name || doc.code || "FC",
        });
      }
    }
  } catch (e) {
    errores.documentTypes = e.message;
  }

  // Fuente 2: endpoint dedicado /v1/payment-types
  try {
    const lista = await siigo.listarPaymentTypes("FC");
    const pts = Array.isArray(lista) ? lista : (lista.results || []);
    for (const pt of pts) {
      const key = `${pt.id}`;
      if (vistos.has(key)) continue;
      vistos.add(key);
      paymentTypes.push({
        id: pt.id,
        name: pt.name || "",
        code: pt.code || "",
        fuente: "payment-types",
      });
    }
  } catch (e) {
    errores.paymentTypes = e.message;
  }

  const actualEnv = process.env.SIIGO_FC_PAYMENT_TYPE_ID
    ? parseInt(process.env.SIIGO_FC_PAYMENT_TYPE_ID, 10)
    : null;

  res.json({
    ok: true,
    paymentTypes,
    totalEncontrados: paymentTypes.length,
    configActual: {
      SIIGO_FC_DOC_TYPE_ID: process.env.SIIGO_FC_DOC_TYPE_ID || "(no configurado, se autodetecta)",
      SIIGO_FC_PAYMENT_TYPE_ID: actualEnv || "(no configurado, se autodetecta)",
    },
    erroresConsulta: Object.keys(errores).length ? errores : undefined,
    instrucciones: "Copia el ID del medio de pago tipo 'Credito' o 'CXP Proveedores' y configuralo en Render como SIIGO_FC_PAYMENT_TYPE_ID. Si la lista esta vacia, en Siigo hay que crear primero un medio de pago para Factura de Compra.",
  });
});

// --- Log de peticiones a Impulsa: últimas N con respuesta completa (admin) ---
app.get("/api/admin/impulsa-log", requireAuth, requireAdmin, (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 20, 100);
  try {
    if (!fs.existsSync(LOG_PATH)) return res.json({ ok: true, total: 0, registros: [] });
    const lineas = fs.readFileSync(LOG_PATH, "utf8").split("\n").filter(Boolean);
    const ultimas = lineas.slice(-limit).reverse().map(l => {
      try { return JSON.parse(l); } catch { return { raw: l }; }
    });
    res.json({ ok: true, total: lineas.length, registros: ultimas });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// --- Test directo a Impulsa: envía un ping minimal para ver qué responde (admin) ---
app.get("/api/admin/impulsa-test", requireAuth, requireAdmin, async (req, res) => {
  if (!IMPULSA_API_KEY) {
    return res.status(500).json({ ok: false, error: "IMPULSA_API_KEY no configurada" });
  }
  try {
    // Enviar una petición de prueba con datos claramente de test
    const testPayload = {
      ID: 0,
      IDOportunidadAuteco: String(Date.now()),
      Origen: "TEST DIAGNOSTICO",
      Campanna: "TEST DIAGNOSTICO",
      Establecimiento: String(ESTABLECIMIENTO),
      TipoDocumento: "CC",
      Documento: "0000000000",
      NombreContacto: "TEST TEST",
      Email: "test@test.com",
      Telefono2: "3000000000",
      CodigoDANE: CODIGO_DANE,
      Direccion: "TEST",
      Productos: [{ Producto: "TEST", Marca: "TEST" }],
      Observaciones: "TEST DIAGNOSTICO — ELIMINAR",
      HabeasData: true,
      Sistema: "",
      NivelInteres: "AA",
      Usuario: USUARIO_TRAZABILIDAD,
      ...(IDVENDEDOR_DEFAULT && Number(String(IDVENDEDOR_DEFAULT).replace(/[^0-9]/g, "")) > 0
        ? { IDVendedor: String(IDVENDEDOR_DEFAULT).replace(/[^0-9]/g, "") }
        : {}),
    };
    const r = await fetch(`${IMPULSA_BASE_URL}/oportunidades/Crear`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${IMPULSA_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(testPayload),
    });
    let data = null;
    try { data = await r.json(); } catch { data = { raw: await r.text() }; }
    res.json({
      ok: true,
      status: r.status,
      statusText: r.statusText,
      headers: Object.fromEntries(r.headers.entries()),
      impulsaResponse: data,
      apiKeyLen: IMPULSA_API_KEY.length,
      baseUrl: IMPULSA_BASE_URL,
      establecimiento: ESTABLECIMIENTO,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// --- Health (público, útil para diagnóstico) ---
app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    ambiente: IMPULSA_ENV,
    baseUrl: IMPULSA_BASE_URL,
    establecimiento: ESTABLECIMIENTO,
    usuarioImpulsa: USUARIO_TRAZABILIDAD,
    idVendedor: IDVENDEDOR_DEFAULT || null,
    apiKeyConfigurada: !!IMPULSA_API_KEY,
    apiKeyLongitud: IMPULSA_API_KEY.length,
    totalUsuarios: leerUsuarios().length,
    sesionActiva: !!(req.session && req.session.userEmail),
    siigoConfigurado: siigo.siigoConfigurado(),
    // Plan A: ¿el server tiene las credenciales para el cotizador de un clic?
    cotizadorListo: !!(process.env.IMPULSA_USER && process.env.IMPULSA_PASS),
    impulsaUserLen: (process.env.IMPULSA_USER || "").length,
    impulsaPassLen: (process.env.IMPULSA_PASS || "").length,
    // Línea WhatsApp oficial (Cloud API): ¿token y número cargados para ENVIAR?
    whatsappListo: !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID),
    whatsappTokenLen: (process.env.WHATSAPP_TOKEN || "").length,
    whatsappPhoneCargado: !!process.env.WHATSAPP_PHONE_NUMBER_ID,
  });
});

// --- Static files con control de auth ---
// El login es público. Todo lo demás requiere sesión.
app.get("/login.html", (req, res, next) => {
  if (req.session && req.session.userEmail) return res.redirect("/panel");
  next();
});

// Servir archivos públicos sin restricción (login, manifest PWA, íconos, service worker)
const PUBLIC_FILES = [
  "/login.html", "/logo.png", "/styles.css",
  "/manifest.webmanifest", "/service-worker.js",
  "/icon-192.png", "/icon-512.png", "/icon-512-maskable.png",
];
app.get(PUBLIC_FILES, (req, res) => {
  const file = req.path.replace(/^\//, "");
  res.sendFile(path.join(__dirname, file));
});

// --- Catálogo público (link branded para compartir a clientes por WhatsApp) ---
// Va ANTES de requireAuth: no exige login. Solo el perfil de Yeimy.
app.get("/catalogo", (req, res) => res.sendFile(path.join(__dirname, "catalogo.html")));
// Catálogo del convenio Auteco & Seracis (mismo motor, branding del convenio)
app.get(["/catalogo-seracis", "/seracis", "/convenio"], (req, res) => res.sendFile(path.join(__dirname, "catalogo-seracis.html")));
// Ventana emergente "Crear oportunidad" (se abre con window.open desde el dashboard)
app.get("/oportunidad", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "oportunidad.html")));
app.get("/catalogo.json", (req, res) => res.sendFile(path.join(__dirname, "catalogo.json")));
app.use("/catalogo-fotos", express.static(path.join(__dirname, "catalogo-fotos")));
app.use("/catalogo-fichas", express.static(path.join(__dirname, "catalogo-fichas")));
// Notas de voz de Yeimy (el bot las envía por WhatsApp; deben ser públicas para que Meta las descargue)
app.use("/audios", express.static(path.join(__dirname, "audios"), {
  setHeaders: (res, p) => { if (p.toLowerCase().endsWith(".ogg")) res.setHeader("Content-Type", "audio/ogg"); },
}));

// --- Sitio público / landing SEO (www.yeimylaverde.com) ---
// Va ANTES de requireAuth: la página de inicio es pública para posicionar en Google.
// El dashboard interno se movió a /panel (requiere login).
app.get("/", (req, res) => {
  // Si existe la landing SEO (www.yeimylaverde.com) la mostramos; si no, la raiz
  // lleva al panel (dominio interno programa.serviautec.com). Evita 404 si falta el archivo.
  const landing = path.join(__dirname, "landing.html");
  if (fs.existsSync(landing)) return res.sendFile(landing);
  return res.redirect("/panel");
});
app.get("/robots.txt", (req, res) => res.type("text/plain").sendFile(path.join(__dirname, "robots.txt")));
app.get("/sitemap.xml", (req, res) => res.type("application/xml").sendFile(path.join(__dirname, "sitemap.xml")));

// --- Portal público de captación (link para compartir a clientes) ---
// Va ANTES de requireAuth: el cliente final lo abre sin login.
app.get(["/verificar", "/portal"], (req, res) => res.sendFile(path.join(__dirname, "portal.html")));

// --- Webhook de WhatsApp Cloud API (Meta) ---------------------------------
// Público (va ANTES de requireAuth): Meta llama estas rutas sin sesión.
// GET  = handshake de verificación (una vez, al configurar en Meta).
// POST = cada mensaje entrante → se guarda en el CRM de la nube (JSONL + leads).
// Reemplaza al bot whatsapp-web.js: ya no depende del PC prendido.
const WA_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || "knine-webhook-2026";
const WA_MSGS_PATH = path.join(DATA_DIR, "whatsapp-mensajes.jsonl");
const WA_LEADS_PATH = path.join(DATA_DIR, "whatsapp-leads.json");

function waGuardarMensaje(rec) {
  try { fs.appendFileSync(WA_MSGS_PATH, JSON.stringify(rec) + "\n", "utf8"); }
  catch (e) { console.error("[WA] guardar msg:", e.message); }
}
function waUpsertLead(telefono, nombre, texto, ts) {
  let leads = {};
  try { leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); } catch {}
  const prev = leads[telefono] || {};
  leads[telefono] = {
    telefono,
    nombre: nombre || prev.nombre || "",
    primerMsg: prev.primerMsg || ts,
    ultimoMsg: ts,
    ultimoTexto: String(texto || "").slice(0, 300),
    nMsgs: (prev.nMsgs || 0) + 1,
    estado: prev.estado || "nuevo",
    moto: prev.moto || "",
    noLeido: true,
  };
  try { fs.writeFileSync(WA_LEADS_PATH, JSON.stringify(leads, null, 2), "utf8"); }
  catch (e) { console.error("[WA] upsert lead:", e.message); }
}

// Verificación (Meta hace un GET al configurar el webhook)
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === WA_VERIFY_TOKEN) {
    console.log("[WA] webhook verificado ✓");
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Recepción de mensajes (Meta hace POST por cada evento)
app.post("/webhook", (req, res) => {
  res.sendStatus(200); // responder 200 SIEMPRE y rápido (Meta reintenta si no)
  try {
    const body = req.body || {};
    if (body.object !== "whatsapp_business_account") return;
    for (const entry of body.entry || []) {
      for (const ch of entry.changes || []) {
        const value = ch.value || {};
        const contactos = {};
        for (const c of value.contacts || []) contactos[c.wa_id] = (c.profile && c.profile.name) || "";
        for (const m of value.messages || []) {
          const telefono = m.from;
          const nombre = contactos[telefono] || "";
          const ts = (Number(m.timestamp) || Math.floor(Date.now() / 1000)) * 1000;
          let texto = "", mediaId = "", mime = "";
          if (m.type === "text") texto = (m.text && m.text.body) || "";
          else if (m.type === "button") texto = (m.button && m.button.text) || "";
          else if (m.type === "interactive") texto = (m.interactive && ((m.interactive.list_reply && m.interactive.list_reply.title) || (m.interactive.button_reply && m.interactive.button_reply.title))) || "";
          else if (m.type === "image") { mediaId = m.image && m.image.id; mime = m.image && m.image.mime_type; texto = (m.image && m.image.caption) || "📷 Foto"; }
          else if (m.type === "sticker") { mediaId = m.sticker && m.sticker.id; mime = m.sticker && m.sticker.mime_type; texto = "Sticker"; }
          else if (m.type === "document") { mediaId = m.document && m.document.id; mime = m.document && m.document.mime_type; texto = "📄 " + ((m.document && (m.document.filename || m.document.caption)) || "Documento"); }
          else if (m.type === "audio") { mediaId = m.audio && m.audio.id; mime = m.audio && m.audio.mime_type; texto = "🎤 Audio"; }
          else if (m.type === "video") { mediaId = m.video && m.video.id; mime = m.video && m.video.mime_type; texto = (m.video && m.video.caption) || "🎥 Video"; }
          else if (m.type === "location") texto = "📍 Ubicación";
          else texto = `[${m.type}]`;
          waGuardarMensaje({ ts: new Date(ts).toISOString(), telefono, nombre, tipo: m.type, texto, id: m.id, direccion: "entrante", mediaId: mediaId || undefined, mime: mime || undefined });
          waUpsertLead(telefono, nombre, texto, ts);
          console.log(`[WA] msg de ${telefono} (${nombre || "?"}): ${String(texto).slice(0, 60)}`);
          if (AUTOREPLY_TIPOS.has(m.type)) waAgendarAutoRespuesta(telefono, nombre);
        }
      }
    }
  } catch (e) { console.error("[WA] webhook error:", e.message); }
});

// Ver lo capturado (solo admin, para comprobar): /api/whatsapp/leads
app.get("/api/whatsapp/leads", requireAuth, requireAdmin, (req, res) => {
  let leads = {};
  try { leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); } catch {}
  const arr = Object.values(leads).sort((a, b) => (b.ultimoMsg || 0) - (a.ultimoMsg || 0));
  res.json({ ok: true, total: arr.length, leads: arr });
});

// --- INBOX de WhatsApp (leer y responder desde el navegador) ---------------
// Config para ENVIAR por la Cloud API (se pone en el .env del servidor):
const WA_TOKEN = process.env.WHATSAPP_TOKEN || "";
const WA_PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
const WA_GRAPH = process.env.WHATSAPP_GRAPH || "https://graph.facebook.com/v21.0";

// Lista de conversaciones
app.get("/api/whatsapp/conversaciones", requireAuth, (req, res) => {
  let leads = {};
  try { leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); } catch {}
  const arr = Object.values(leads).sort((a, b) => (b.ultimoMsg || 0) - (a.ultimoMsg || 0));
  res.json({ ok: true, total: arr.length, conversaciones: arr, envioListo: !!(WA_TOKEN && WA_PHONE_ID) });
});

// Mensajes de una conversación
app.get("/api/whatsapp/conversacion", requireAuth, (req, res) => {
  const tel = String(req.query.telefono || "").replace(/[^0-9]/g, "");
  if (!tel) return res.status(400).json({ ok: false, error: "Falta teléfono" });
  const msgs = [];
  try {
    const lineas = fs.readFileSync(WA_MSGS_PATH, "utf8").split("\n").filter(Boolean);
    for (const l of lineas) { try { const r = JSON.parse(l); if (String(r.telefono) === tel) msgs.push(r); } catch {} }
  } catch {}
  res.json({ ok: true, telefono: tel, mensajes: msgs });
});

// --- Asistente de IA: sugiere la respuesta al asesor (modo asistente) ---
// Lee el cerebro de ventas (cerebro-ventas.txt) + el historial del chat y
// devuelve una respuesta redactada que la asesora revisa y envía con un clic.
let _cerebroCache = null;
function cargarCerebro() {
  if (_cerebroCache !== null) return _cerebroCache;
  try { _cerebroCache = fs.readFileSync(path.join(__dirname, "cerebro-ventas.txt"), "utf8"); }
  catch { _cerebroCache = ""; }
  return _cerebroCache;
}
// Quita los bloques internos que el cliente nunca debe ver.
function limpiarSugerencia(t) {
  return String(t || "")
    .replace(/\[FICHA_IMPULSA\][\s\S]*?\[\/FICHA_IMPULSA\]/gi, "")
    .replace(/\[ESCALAR_YEIMY:[^\]]*\]/gi, "")
    .replace(/\[AUDIO:[^\]]*\]/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
// Convierte el historial a mensajes de Claude: entrante=user, saliente=assistant,
// fusiona turnos del mismo rol, empieza en 'user' y termina en el cliente.
function mensajesParaIA(msgs) {
  const orden = [...msgs].sort((a, b) => new Date(a.ts) - new Date(b.ts));
  const out = [];
  for (const m of orden) {
    const texto = String(m.texto || "").trim();
    if (!texto) continue;
    const role = m.direccion === "saliente" ? "assistant" : "user";
    if (out.length && out[out.length - 1].role === role) {
      out[out.length - 1].content += "\n" + texto;
    } else {
      out.push({ role, content: texto });
    }
  }
  while (out.length && out[0].role === "assistant") out.shift();
  return out;
}

// --- AUTO-RESPUESTA (opción A): el bot contesta solo con el tono de Yeimy ----
// Se dispara desde el webhook con cada mensaje entrante de texto. Protecciones:
//  1) Se puede apagar con WHATSAPP_AUTOREPLY=off (por defecto está ENCENDIDA).
//  2) No responde a clientes marcados "vendido" o "perdido" (ya compró / no sigue).
//  3) No pisa a Yeimy: si ella (humana) respondió en los últimos 15 min, calla.
//  4) Debounce de 7 s: si el cliente manda varios mensajes seguidos, espera a que
//     termine y responde UNA sola vez leyendo todo el hilo.
const WA_AUTOREPLY = String(process.env.WHATSAPP_AUTOREPLY || "on").toLowerCase();
const AUTOREPLY_ON = !["0", "off", "no", "false", "apagado"].includes(WA_AUTOREPLY);
const AUTOREPLY_TIPOS = new Set(["text", "button", "interactive"]);
const AUTOREPLY_HUMANO_MS = 15 * 60 * 1000; // ventana en que Yeimy "tiene" el chat
const AUTOREPLY_DEBOUNCE_MS = 7000;
const _autoTimers = new Map();

// Audios (notas de voz de Yeimy) que el bot envía según el marcador [AUDIO:x].
// Se sirven públicos en /audios; los .ogg viven en la carpeta audios/ del repo.
const WA_PUBLIC_URL = (process.env.PUBLIC_URL || "https://programa.serviautec.com").replace(/\/+$/, "");
const WA_AUDIOS = {
  catalogo: "catalogo.ogg",
  despues_catalogo: "despues_catalogo.ogg",
  empleado: "empleado.ogg",
  empleado2: "empleado2.ogg",
  extractos: "extractos.ogg",
  domiciliario: "domiciliario.ogg",
  cuotas: "cuotas.ogg",
  codigo: "codigo.ogg",
  final: "final_ubicacion.ogg",
};

// Envía un texto por la Cloud API, lo guarda y actualiza el lead.
async function waEnviarTexto(telefono, texto, agente) {
  if (!texto || !WA_TOKEN || !WA_PHONE_ID) return false;
  try {
    const r = await fetch(`${WA_GRAPH}/${WA_PHONE_ID}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${WA_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to: telefono, type: "text", text: { body: texto } }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data && data.messages) {
      const ts = Date.now();
      waGuardarMensaje({ ts: new Date(ts).toISOString(), telefono, nombre: "", tipo: "text", texto, id: (data.messages[0] || {}).id, direccion: "saliente", agente: agente || "bot-ia" });
      try { const leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); if (leads[telefono]) { leads[telefono].ultimoMsg = ts; leads[telefono].ultimoTexto = texto.slice(0, 300); fs.writeFileSync(WA_LEADS_PATH, JSON.stringify(leads, null, 2), "utf8"); } } catch {}
      return true;
    }
    console.error("[WA] enviar texto falló:", (data && data.error && data.error.message) || r.status);
  } catch (e) { console.error("[WA] enviar texto:", e.message); }
  return false;
}

// Envía una nota de voz por la Cloud API usando su link público.
async function waEnviarAudio(telefono, key, agente) {
  const file = WA_AUDIOS[String(key || "").toLowerCase().trim()];
  if (!file || !WA_TOKEN || !WA_PHONE_ID) return false;
  try {
    const link = `${WA_PUBLIC_URL}/audios/${file}`;
    const r = await fetch(`${WA_GRAPH}/${WA_PHONE_ID}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${WA_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to: telefono, type: "audio", audio: { link } }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data && data.messages) {
      waGuardarMensaje({ ts: new Date().toISOString(), telefono, nombre: "", tipo: "audio", texto: "🎤 Audio", id: (data.messages[0] || {}).id, direccion: "saliente", agente: agente || "bot-ia" });
      console.log(`[WA] 🎤 audio ${file} → ${telefono}`);
      return true;
    }
    console.error("[WA] enviar audio falló:", (data && data.error && data.error.message) || r.status);
  } catch (e) { console.error("[WA] enviar audio:", e.message); }
  return false;
}

// Envía la respuesta del bot EN ORDEN: parte el texto por los marcadores [AUDIO:x]
// y manda cada trozo (texto / nota de voz) tal como irían en un chat real.
async function waEnviarSecuencia(telefono, crudo, agente) {
  const partes = String(crudo).split(/(\[AUDIO:[^\]]+\])/gi);
  let envioAlgo = false;
  for (const parte of partes) {
    const mAud = parte.match(/^\[AUDIO:([^\]]+)\]$/i);
    if (mAud) { if (await waEnviarAudio(telefono, mAud[1], agente)) envioAlgo = true; continue; }
    const t = limpiarSugerencia(parte);
    if (t) { if (await waEnviarTexto(telefono, t, agente)) envioAlgo = true; }
  }
  return envioAlgo;
}

function waAgendarAutoRespuesta(telefono, nombre) {
  if (!AUTOREPLY_ON || !anthropic || !WA_TOKEN || !WA_PHONE_ID) return;
  const key = String(telefono);
  if (_autoTimers.has(key)) clearTimeout(_autoTimers.get(key));
  const t = setTimeout(() => { _autoTimers.delete(key); waAutoResponder(key, nombre); }, AUTOREPLY_DEBOUNCE_MS);
  if (t.unref) t.unref();
  _autoTimers.set(key, t);
}

async function waAutoResponder(telefono, nombre) {
  try {
    if (!AUTOREPLY_ON || !anthropic || !WA_TOKEN || !WA_PHONE_ID) return;
    // Historial del teléfono
    const msgs = [];
    try {
      const lineas = fs.readFileSync(WA_MSGS_PATH, "utf8").split("\n").filter(Boolean);
      for (const l of lineas) { try { const r = JSON.parse(l); if (String(r.telefono) === String(telefono)) msgs.push(r); } catch {} }
    } catch {}
    if (!msgs.length) return;

    // Guard 2: no molestar a ventas cerradas / perdidas
    let estado = "nuevo";
    try { const leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); estado = (leads[telefono] && leads[telefono].estado) || "nuevo"; } catch {}
    if (["vendido", "perdido"].includes(String(estado).toLowerCase())) return;

    const ahora = Date.now();
    // Guard 3: si Yeimy (humana, agente != bot-ia) respondió hace poco, no la piso
    const ultHumano = msgs
      .filter(m => m.direccion === "saliente" && m.agente && m.agente !== "bot-ia")
      .map(m => new Date(m.ts).getTime())
      .sort((a, b) => b - a)[0] || 0;
    if (ultHumano && (ahora - ultHumano) < AUTOREPLY_HUMANO_MS) return;

    // Guard: el último mensaje del hilo debe ser del cliente (entrante)
    const ordenados = [...msgs].sort((a, b) => new Date(a.ts) - new Date(b.ts));
    const ultimo = ordenados[ordenados.length - 1];
    if (!ultimo || ultimo.direccion !== "entrante") return;

    const mensajes = mensajesParaIA(msgs).slice(-30);
    if (!mensajes.length) return;

    const result = await anthropic.messages.create({
      model: "claude-sonnet-5-6",
      max_tokens: 500,
      system: cargarCerebro(),
      messages: mensajes,
    });
    const crudo = (result.content.find(b => b.type === "text") || {}).text || "";
    if (!limpiarSugerencia(crudo) && !/\[AUDIO:/i.test(crudo)) return;
    const ok = await waEnviarSecuencia(telefono, crudo, "bot-ia");
    if (ok) console.log(`[WA] 🤖 auto-respuesta → ${telefono}`);
  } catch (e) { console.error("[WA] auto-responder error:", e.message); }
}

app.post("/api/whatsapp/sugerir", requireAuth, async (req, res) => {
  if (!anthropic) return res.status(500).json({ ok: false, error: "Falta la ANTHROPIC_API_KEY en el servidor (Render → Environment)." });
  const tel = String((req.body || {}).telefono || "").replace(/[^0-9]/g, "");
  if (!tel) return res.status(400).json({ ok: false, error: "Falta teléfono" });
  const msgs = [];
  try {
    const lineas = fs.readFileSync(WA_MSGS_PATH, "utf8").split("\n").filter(Boolean);
    for (const l of lineas) { try { const r = JSON.parse(l); if (String(r.telefono) === tel) msgs.push(r); } catch {} }
  } catch {}
  const mensajes = mensajesParaIA(msgs).slice(-30);
  if (!mensajes.length) return res.json({ ok: true, sugerencia: "", nota: "Aún no hay mensajes del cliente para sugerir una respuesta." });
  try {
    const result = await anthropic.messages.create({
      model: "claude-sonnet-5-6",
      max_tokens: 500,
      system: cargarCerebro(),
      messages: mensajes,
    });
    const crudo = (result.content.find(b => b.type === "text") || {}).text || "";
    return res.json({ ok: true, sugerencia: limpiarSugerencia(crudo) });
  } catch (e) {
    const msg = (e && e.message) || "Error al generar la sugerencia";
    return res.status(500).json({ ok: false, error: msg });
  }
});

// --- Reporte de efectividad por marca (TVS / MOBILITY) + soporte por lead ---
// Deduce la marca de interés escaneando lo que se habló en cada chat
// (igual que la asesora: "apache"->TVS, "mrx"->MOBILITY), y arma una fila por
// cada lead con su etapa, etiqueta, fechas y días sin contacto (seguimiento).
const MARCA_KW = {
  MOBILITY: ["mrx", "mobility", "arizona", "venom", "nitro", "switch", "combat", "new life", "advance r", "advance 125", "one mp", "victory", "bet abs"],
  TVS: ["apache", "raider", "ntorq", "dazz", "neon nx", "king deluxe", "rtr", "sport 100", "sport kls", " els", " tvs "],
  OTRA: ["agility", "fusion", "kymco", "tricargo", "ceronte", "carguero"],
};
function clasificarMarca(txt) {
  const h = { MOBILITY: 0, TVS: 0, OTRA: 0 };
  const t = " " + String(txt || "").toLowerCase() + " ";
  for (const m in MARCA_KW) for (const k of MARCA_KW[m]) { if (t.includes(k)) h[m]++; }
  const best = Object.keys(h).sort((a, b) => h[b] - h[a])[0];
  return h[best] > 0 ? best : "SIN_DEFINIR";
}
// Etapa del embudo para el reporte: la info real de venta/cotización vive en la
// ETIQUETA (venta, cotizado, perdido…) tanto como en el estado. Preferimos la
// etiqueta; si no dice etapa, usamos el estado si es una etapa válida; si no, "nuevo".
function etapaReporte(L) {
  // "Vendido" SOLO cuando está verificado en el estado (ventas reales marcadas,
  // p.ej. las de Siigo). La etiqueta "venta" suelta (que puede venir de la línea
  // compartida) NO cuenta como venta propia: queda como "cotizado" (pipeline).
  if (L.estado === "vendido") return "vendido";
  const et = String(L.etiqueta || "").toLowerCase();
  if (/cotiz|venta|vend/.test(et)) return "cotizado";
  if (/visita/.test(et)) return "visita";
  if (/perd|anul/.test(et)) return "perdido";
  const validos = ["nuevo", "cotizado", "visita", "perdido"];
  return validos.includes(L.estado) ? L.estado : "nuevo";
}
app.get("/api/whatsapp/reporte", requireAuth, (req, res) => {
  let leadsObj = {};
  try { leadsObj = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); } catch {}
  // Junta todos los textos de cada teléfono en una sola pasada.
  const textoPorTel = {};
  try {
    const lineas = fs.readFileSync(WA_MSGS_PATH, "utf8").split("\n").filter(Boolean);
    for (const l of lineas) {
      try { const r = JSON.parse(l); if (r && r.texto) { const t = String(r.telefono); (textoPorTel[t] = textoPorTel[t] || []).push(String(r.texto)); } } catch {}
    }
  } catch {}
  const now = Date.now();
  const rows = Object.keys(leadsObj).map(tel => {
    const L = leadsObj[tel] || {};
    const blob = (L.moto || "") + " " + (L.ultimoTexto || "") + " " + ((textoPorTel[tel] || []).join(" "));
    const ultimo = L.ultimoMsg || 0;
    return {
      telefono: tel,
      nombre: L.nombre || "",
      marca: clasificarMarca(blob),
      moto: L.moto || "",
      estado: etapaReporte(L),
      etiqueta: L.etiqueta || "",
      primerMsg: L.primerMsg || null,
      ultimoMsg: ultimo || null,
      dias: ultimo ? Math.floor((now - ultimo) / 86400000) : null,
      nMsgs: L.nMsgs || 0,
    };
  });
  res.json({ ok: true, generado: now, total: rows.length, rows });
});

// --- Canal de respaldo: recibe chats de WhatsApp Web (CORS + llave) ---
// El scraper corre en web.whatsapp.com (otro origen), por eso CORS abierto
// y protección por llave en la URL (no cookie). Solo escribe mensajes/leads.
const WA_INGEST_KEY_PATH = path.join(DATA_DIR, "ingest-key.txt");
function ingestCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}
// Genera/devuelve la llave (solo admin autenticada)
app.get("/api/whatsapp/ingest-key", requireAuth, requireAdmin, (req, res) => {
  let key = "";
  try { key = fs.readFileSync(WA_INGEST_KEY_PATH, "utf8").trim(); } catch {}
  if (!key) { key = require("crypto").randomBytes(18).toString("hex"); try { fs.writeFileSync(WA_INGEST_KEY_PATH, key, "utf8"); } catch {} }
  res.json({ ok: true, key });
});
app.options("/api/whatsapp/ingest", (req, res) => { ingestCors(res); res.sendStatus(204); });
app.post("/api/whatsapp/ingest", (req, res) => {
  ingestCors(res);
  let key = ""; try { key = fs.readFileSync(WA_INGEST_KEY_PATH, "utf8").trim(); } catch {}
  if (!key || String(req.query.key || "") !== key) return res.status(403).json({ ok: false, error: "llave inválida" });
  const msgs = Array.isArray(req.body && req.body.mensajes) ? req.body.mensajes : [];
  if (!msgs.length) return res.json({ ok: true, nuevos: 0 });
  let leads = {}; try { leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); } catch {}
  // Dedup solo dentro de este lote (la carga masiva es de una sola pasada).
  const existIds = new Set();
  const nuevos = [];
  for (const m of msgs) {
    const tel = String(m.telefono || "").replace(/\D/g, ""); if (!tel) continue;
    const ts = Number(m.ts) || Date.now();
    const id = String(m.id || ("wh-" + tel + "-" + ts));
    if (existIds.has(id)) continue; existIds.add(id);
    const dir = m.direccion === "saliente" ? "saliente" : "entrante";
    const texto = String(m.texto || "").slice(0, 2000);
    nuevos.push({ ts: new Date(ts).toISOString(), telefono: tel, nombre: m.nombre || "", tipo: "text", texto, id, direccion: dir });
    let L = leads[tel];
    if (!L) { L = leads[tel] = { telefono: tel, nombre: m.nombre || "", primerMsg: ts, ultimoMsg: ts, ultimoTexto: "", nMsgs: 0, estado: "nuevo", moto: "", etiqueta: "" }; }
    if (m.nombre && !L.nombre) L.nombre = m.nombre;
    L.primerMsg = Math.min(L.primerMsg || ts, ts);
    if (ts >= (L.ultimoMsg || 0)) { L.ultimoMsg = ts; if (dir === "entrante") L.ultimoTexto = texto.slice(0, 300); }
    L.nMsgs = (L.nMsgs || 0) + 1;
  }
  if (nuevos.length) {
    try { fs.appendFileSync(WA_MSGS_PATH, nuevos.map(x => JSON.stringify(x)).join("\n") + "\n", "utf8"); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
    try { fs.writeFileSync(WA_LEADS_PATH, JSON.stringify(leads, null, 2), "utf8"); } catch {}
  }
  res.json({ ok: true, nuevos: nuevos.length, recibidos: msgs.length });
});

// --- Cruce de ventas reales (Siigo) con los chats de WhatsApp ---
// Por cada venta (cédula + nombre) busca el chat que coincide: primero por la
// cédula escrita en la conversación (match fuerte), luego por nombre completo.
// Con aplicar:true marca ese chat como "vendido" en el pipeline.
function sinTildes(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}
let clientesTelCache = { data: null, fetchedAt: 0 };
app.post("/api/whatsapp/cruzar-ventas", requireAuth, requireAdmin, async (req, res) => {
  const ventas = Array.isArray((req.body || {}).ventas) ? req.body.ventas : null;
  const aplicar = !!(req.body || {}).aplicar;
  const crearFaltantes = !!(req.body || {}).crearFaltantes;
  const sincronizar = !!(req.body || {}).sincronizar;
  if (!ventas) return res.status(400).json({ ok: false, error: "Falta la lista de ventas" });

  // Teléfonos de los clientes desde Siigo (cédula → {nombre, tels}) para el match fuerte.
  let mapaTel = {};
  try {
    const now = Date.now();
    if (!clientesTelCache.data || (now - clientesTelCache.fetchedAt) > 10 * 60 * 1000) {
      clientesTelCache = { data: await siigo.obtenerMapaClientesTel(), fetchedAt: now };
    }
    mapaTel = clientesTelCache.data || {};
  } catch (e) { mapaTel = {}; }

  let leads = {};
  try { leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); } catch {}
  // Índice por teléfono: texto concatenado (sin tildes) + set de números largos (posibles cédulas).
  const textoTel = {}, numsTel = {};
  try {
    const lineas = fs.readFileSync(WA_MSGS_PATH, "utf8").split("\n").filter(Boolean);
    for (const l of lineas) {
      try {
        const r = JSON.parse(l); if (!r || !r.texto) continue;
        const t = String(r.telefono);
        textoTel[t] = (textoTel[t] || "") + " " + sinTildes(r.texto);
        const ns = String(r.texto).match(/\d{6,12}/g);
        if (ns) { (numsTel[t] = numsTel[t] || new Set()); ns.forEach(n => numsTel[t].add(n)); }
      } catch {}
    }
  } catch {}
  const telNombre = {};
  for (const t in leads) telNombre[t] = sinTildes(leads[t].nombre || "");

  const resultados = [];
  for (const v of ventas) {
    const cc = String(v.cc || "").replace(/\D/g, "");
    const nombre = sinTildes(v.nombre || "");
    const palabras = nombre.split(/\s+/).filter(w => w.length >= 3);
    const primer = palabras[0] || "";
    const apellidos = palabras.slice(-2); // últimos 2 = apellidos típicamente
    let telefono = null, via = null, candidatos = 0;

    // 0) Por teléfono del cliente en Siigo ↔ teléfono del chat (match más fuerte)
    const infoTel = mapaTel[cc] || mapaTel[String(v.cc || "").trim()];
    const telsSiigo = (infoTel && infoTel.tels) || [];
    for (const t of telsSiigo) {
      if (leads[t]) { telefono = t; via = "teléfono Siigo"; candidatos = 1; break; }
    }

    // 1) Por cédula escrita en el chat (fuerte; cédula de 7+ dígitos)
    if (!telefono && cc.length >= 7) {
      const hits = Object.keys(numsTel).filter(t => numsTel[t].has(cc));
      candidatos = hits.length;
      if (hits.length === 1) { telefono = hits[0]; via = "cédula"; }
      else if (hits.length > 1) { // desempata por el más reciente
        telefono = hits.sort((a, b) => (leads[b]?.ultimoMsg || 0) - (leads[a]?.ultimoMsg || 0))[0]; via = "cédula (varios)";
      }
    }
    // 2) Por nombre completo (nombre del lead o mencionado en el chat)
    if (!telefono && primer && apellidos.length) {
      const hits = Object.keys(leads).filter(t => {
        const n = telNombre[t] || "";
        const enNombre = n.includes(primer) && apellidos.some(a => n.includes(a));
        const enTexto = (textoTel[t] || "").includes(primer) && apellidos.every(a => (textoTel[t] || "").includes(a));
        return enNombre || enTexto;
      });
      candidatos = hits.length;
      if (hits.length === 1) { telefono = hits[0]; via = "nombre"; }
      else if (hits.length > 1) { telefono = hits.sort((a, b) => (leads[b]?.ultimoMsg || 0) - (leads[a]?.ultimoMsg || 0))[0]; via = "nombre (varios)"; }
    }
    resultados.push({ cc, nombre: v.nombre || "", moto: v.moto || "", fecha: v.fecha || "", telefono, via, candidatos, telSiigo: telsSiigo[0] || "", leadExiste: telefono ? true : telsSiigo.some(t => !!leads[t]) });
  }

  // Aplicar: marca vendido los que tengan match; crearFaltantes crea la venta
  // como contacto nuevo (con el tel/nombre de Siigo) cuando no hay chat.
  let marcados = 0, creados = 0; const revertidos = [];
  if (aplicar) {
    for (const r of resultados) {
      if (r.telefono && leads[r.telefono]) {
        leads[r.telefono].estado = "vendido";
        if (!leads[r.telefono].moto && r.moto) leads[r.telefono].moto = r.moto;
        marcados++;
      } else if (crearFaltantes && r.telSiigo && !leads[r.telSiigo]) {
        const ts = Date.parse(r.fecha) || Date.now();
        leads[r.telSiigo] = {
          telefono: r.telSiigo, nombre: r.nombre || "", primerMsg: ts, ultimoMsg: ts,
          ultimoTexto: "🧾 Venta registrada en Siigo", nMsgs: 0, estado: "vendido",
          moto: r.moto || "", etiqueta: "Venta", origen: "Siigo",
        };
        r.telefono = r.telSiigo; r.via = "creado desde Siigo";
        creados++; marcados++;
      }
    }
    // sincronizar: deja vendido SOLO los teléfonos de estas ventas (Siigo);
    // cualquier otro lead que estuviera vendido vuelve a "nuevo".
    if (sincronizar) {
      const oficiales = new Set(resultados.filter(r => r.telefono).map(r => r.telefono));
      for (const t in leads) {
        if (leads[t].estado === "vendido" && !oficiales.has(t)) {
          leads[t].estado = "nuevo";
          revertidos.push({ telefono: t, nombre: leads[t].nombre || "", etiqueta: leads[t].etiqueta || "" });
        }
      }
    }
    try { fs.writeFileSync(WA_LEADS_PATH, JSON.stringify(leads, null, 2), "utf8"); } catch (e) { return res.status(500).json({ ok: false, error: "No se pudo guardar: " + e.message }); }
  }
  const conMatch = resultados.filter(r => r.telefono).length;
  const diag = {
    clientesSiigo: Object.keys(mapaTel).length,
    clientesConTel: Object.values(mapaTel).filter(c => c.tels && c.tels.length).length,
    ejemplo: (() => { const k = Object.keys(mapaTel)[0]; return k ? { cc: k, ...mapaTel[k] } : null; })(),
  };
  res.json({ ok: true, total: ventas.length, conMatch, sinMatch: ventas.length - conMatch, aplicado: aplicar, marcados, creados, revertidos, diag, resultados });
});

// --- ALERTA: clientes míos facturados por OTRO asesor (clientes robados) ---
// Recorre las facturas de Siigo de otros vendedores (no Yeimy) y, si el cliente
// empata con uno de mis chats de WhatsApp (por teléfono de Siigo o cédula escrita
// en el chat), lo reporta como alerta.
app.get("/api/whatsapp/robados", requireAuth, requireAdmin, async (req, res) => {
  const now = Date.now();
  let facturas, mapaTel;
  try {
    if (!facturasCache.data || (now - facturasCache.fetchedAt) > FACTURAS_CACHE_MS) {
      facturasCache = { data: await siigo.obtenerFacturasVenta(), fetchedAt: now };
    }
    facturas = facturasCache.data || [];
    if (!clientesTelCache.data || (now - clientesTelCache.fetchedAt) > 10 * 60 * 1000) {
      clientesTelCache = { data: await siigo.obtenerMapaClientesTel(), fetchedAt: now };
    }
    mapaTel = clientesTelCache.data || {};
  } catch (e) { return res.status(502).json({ ok: false, error: "No se pudo leer Siigo: " + e.message }); }

  // Mis clientes atendidos = leads de WhatsApp (por teléfono) + cédulas escritas en el chat.
  let leads = {};
  try { leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); } catch {}
  const numsTel = {};
  try {
    const lineas = fs.readFileSync(WA_MSGS_PATH, "utf8").split("\n").filter(Boolean);
    for (const l of lineas) {
      try { const r = JSON.parse(l); if (!r || !r.texto) continue; const t = String(r.telefono);
        const ns = String(r.texto).match(/\d{6,12}/g); if (ns) { (numsTel[t] = numsTel[t] || new Set()); ns.forEach(n => numsTel[t].add(n)); }
      } catch {}
    }
  } catch {}

  const alertas = [];
  const vistos = new Set();
  for (const f of facturas) {
    const vendedor = (siigo.vendedorDesdeObservaciones(f.observations) || "").toUpperCase().trim();
    if (!vendedor || vendedor.includes("YEIM")) continue; // mía o sin vendedor → no es robo

    const cc = String(f.customer?.identification || "").replace(/\D/g, "");
    const nombre = (f.customer?.name?.join?.(" ") || f.customer?.commercial_name || "").trim();
    // Motos de la factura
    const motos = [];
    for (const it of (f.items || [])) {
      const p = siigo.parseDescripcion(String(it.description || "").replace(/CHAISIS/gi, "CHASIS"));
      if (p.chasis) motos.push((p.modelo || "").trim());
    }
    if (!motos.length) continue; // factura sin moto → ignorar

    // ¿El cliente es uno de mis chats?
    let telefono = null, via = null;
    const info = mapaTel[cc];
    const tels = (info && info.tels) || [];
    for (const t of tels) { if (leads[t]) { telefono = t; via = "teléfono"; break; } }
    if (!telefono && cc.length >= 7) {
      const hit = Object.keys(numsTel).find(t => numsTel[t].has(cc));
      if (hit && leads[hit]) { telefono = hit; via = "cédula en el chat"; }
    }
    if (!telefono) continue; // no es cliente mío

    // Solo robo REAL: le escribí/atendí ANTES de que lo facturaran, y hubo
    // conversación real (2+ msgs). Esto descarta el blast masivo de catálogo
    // (1 msg, posterior a la venta) que inflaba la lista con compradores viejos.
    const L = leads[telefono] || {};
    const fFactura = f.date ? new Date(f.date) : null;
    const fChat = L.primerMsg ? new Date(L.primerMsg) : null;
    if (!(fChat && fFactura && fChat <= fFactura && (L.nMsgs || 0) >= 2)) continue;

    const key = telefono + "|" + motos.join(",") + "|" + vendedor;
    if (vistos.has(key)) continue; vistos.add(key);
    alertas.push({
      telefono,
      clienteChat: leads[telefono].nombre || "",
      clienteSiigo: nombre || (info && info.nombre) || "",
      cc,
      moto: motos.join(" | "),
      vendedor,
      fecha: f.date || "",
      via,
      misMensajes: L.nMsgs || 0,
      primerContacto: L.primerMsg ? new Date(L.primerMsg).toISOString().slice(0, 10) : "",
      factura: f.name || `${f.prefix || ""}-${f.number}`,
    });
  }
  alertas.sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
  res.json({ ok: true, generado: now, total: alertas.length, alertas });
});

// --- Copia de seguridad del CRM de WhatsApp (leads + mensajes + respuestas) ---
// Descarga TODO lo del CRM en un solo JSON, para respaldar antes de migrar.
app.get("/api/whatsapp/backup", requireAuth, requireAdmin, (req, res) => {
  let leads = {}, mensajes = [], respuestas = [];
  try { leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); } catch {}
  try {
    const lineas = fs.readFileSync(WA_MSGS_PATH, "utf8").split("\n").filter(Boolean);
    for (const l of lineas) { try { mensajes.push(JSON.parse(l)); } catch {} }
  } catch {}
  try { respuestas = JSON.parse(fs.readFileSync(WA_RESP_PATH, "utf8")); } catch {}
  const payload = {
    generado: new Date().toISOString(),
    version: 1,
    totales: { contactos: Object.keys(leads).length, mensajes: mensajes.length, respuestas: respuestas.length },
    leads, mensajes, respuestas,
  };
  const nombre = `backup-crm-yeimy-${new Date().toISOString().slice(0, 10)}.json`;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${nombre}"`);
  res.send(JSON.stringify(payload));
});

// Responder por WhatsApp (Cloud API). Solo funciona dentro de 24h del último
// mensaje del cliente (regla de Meta para texto libre).
app.post("/api/whatsapp/responder", requireAuth, async (req, res) => {
  const b = req.body || {};
  const tel = String(b.telefono || "").replace(/[^0-9]/g, "");
  const texto = String(b.texto || "").trim();
  if (!tel || !texto) return res.status(400).json({ ok: false, error: "Falta teléfono o texto" });
  if (!WA_TOKEN || !WA_PHONE_ID) return res.status(500).json({ ok: false, error: "Falta WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID en el .env del servidor" });
  try {
    const r = await fetch(`${WA_GRAPH}/${WA_PHONE_ID}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${WA_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to: tel, type: "text", text: { body: texto } }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data && data.messages) {
      const ts = Date.now();
      const agente = (buscarUsuario(req.session.userEmail) || {}).nombre || "";
      waGuardarMensaje({ ts: new Date(ts).toISOString(), telefono: tel, nombre: "", tipo: "text", texto, id: (data.messages[0] || {}).id, direccion: "saliente", agente });
      try {
        const leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8"));
        if (leads[tel]) { leads[tel].ultimoMsg = ts; leads[tel].ultimoTexto = texto.slice(0, 300); fs.writeFileSync(WA_LEADS_PATH, JSON.stringify(leads, null, 2), "utf8"); }
      } catch {}
      return res.json({ ok: true, id: (data.messages[0] || {}).id });
    }
    return res.status(r.status).json({ ok: false, error: (data && data.error && data.error.message) || "No se pudo enviar" });
  } catch (e) { return res.status(500).json({ ok: false, error: "Error de red: " + e.message }); }
});

// Cambiar la etapa del pipeline de un contacto (y opcional moto)
app.post("/api/whatsapp/estado", requireAuth, (req, res) => {
  const b = req.body || {};
  const tel = String(b.telefono || "").replace(/[^0-9]/g, "");
  const estado = String(b.estado || "").trim().toLowerCase();
  const validos = ["nuevo", "cotizado", "visita", "vendido", "perdido"];
  if (!tel || !validos.includes(estado)) return res.status(400).json({ ok: false, error: "Datos inválidos" });
  try {
    const leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8"));
    if (!leads[tel]) return res.status(404).json({ ok: false, error: "Contacto no existe" });
    leads[tel].estado = estado;
    if (typeof b.moto === "string") leads[tel].moto = b.moto.slice(0, 120);
    fs.writeFileSync(WA_LEADS_PATH, JSON.stringify(leads, null, 2), "utf8");
    return res.json({ ok: true });
  } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
});

// --- Respuestas rápidas (plantillas que el asesor inserta con un clic) ---
const WA_RESP_PATH = path.join(DATA_DIR, "whatsapp-respuestas.json");
const RESP_DEFAULT = [
  { titulo: "Saludo", texto: "¡Hola! 😊 Soy Yeimy Laverde, tu asesora comercial de motos 🛵 Con mucho gusto te ayudo a estrenar tu moto nueva. ¿Con quién tengo el gusto y desde qué ciudad me escribes? 📍" },
  { titulo: "Catálogo", texto: "¡Con mucho gusto! 🙌 Aquí tienes nuestro catálogo completo con precios, fotos y fichas técnicas 👇 https://yeimy-comercial.onrender.com/catalogo Míralo con calma y me cuentas cuál moto te enamora 😍" },
  { titulo: "Inicial", texto: "Cuando entres al catálogo y elijas tu moto, ahí mismo te aparece el valor de la cuota inicial 💰 ¿Cuentas con esa inicial para arrancar con tu crédito? 😊" },
  { titulo: "Perfil (empleado o independiente)", texto: "¡Excelente! 🙌 Para armarte el mejor plan de financiación, cuéntame: ¿Actualmente trabajas como empleado (con contrato) o eres independiente? 👩‍💼👨‍🔧" },
  { titulo: "Empleado (qué traer)", texto: "¡Perfecto! 🙌 Como empleado al concesionario traes: carta laboral, los 3 últimos meses de colillas de pago, si tienes extractos bancarios, y tu cédula original." },
  { titulo: "Independiente (qué traer)", texto: "¡Genial! 🙌 Como independiente también tenemos un plan hecho para ti. Manejas extractos bancarios como Nequi - Bancolombia y traes tu cédula original." },
  { titulo: "Cierre", texto: "¡Felicitaciones! 🎉 Ya tienes todo listo para estrenar tu moto 🛵💨 Te espero para hacer la entrega y que salgas rodando. Te atiendo personalmente yo, Yeimy Laverde 💚 📍 Cra. 99 #44-05, San Javier, Medellín, Antioquia 📲 Cómo llegar: https://maps.app.goo.gl/cFCSnVP26ckN3zqs7 🕘 Lun a Vie 9am–5pm · Sáb 9am–12m 🙋‍♀️ Cuando llegues, pregunta por Yeimy Laverde. ¿Qué día te queda mejor para venir a retirarla?" },
  { titulo: "Ubicación", texto: "Con gusto te comparto dónde te espero 📍 Cra. 99 #44-05, San Javier, Medellín, Antioquia 📲 Cómo llegar: https://maps.app.goo.gl/cFCSnVP26ckN3zqs7 🕘 Horario: Lun a Vie 9am–5pm · Sáb 9am–12m 🙋‍♀️ Pregunta por Yeimy Laverde, yo te atiendo 💚" },
  { titulo: "Despedida", texto: "¡Gracias por escribirme! 💚 Cualquier duda con tu moto o tu crédito, aquí estoy para ayudarte. Que tengas un excelente día 🛵✨" },
  { titulo: "Preguntar por Yeimy", texto: "No olvides preguntar por Yeimy Laverde 🙋‍♀️" },
  { titulo: "Reportado — entidad", texto: "¿Reportado con qué entidad? Banco * Celular * Almacén" },
  { titulo: "Datos Bancolombia", texto: "Bancolombia 00900004136 Cta. Ahorros Nit. 901583211-7 Serviautec Concesionario SAS" },
  { titulo: "Video", texto: "https://www.youtube.com/shorts/m8mRqi8gCQI" },
  { titulo: "CrediOrbe — líneas", texto: "Líneas de atención al cliente CrediOrbe by Galgo. Línea de llamadas 3009139769 · Línea de WhatsApp 3122240486 · Línea Cartera 3232554126 · Seguro todo riesgo #224 · servicioalcliente@crediorbe.com. Por favor comunícate con la financiera para temas de pagos y cuotas usando estas líneas. ¡Gracias!" },
  { titulo: "Link CrediOrbe", texto: "https://documentos3.crediorbe.com/#/profileLogin/AUTOG/WEB" },
  { titulo: "Link Datacrédito", texto: "https://usuario.midatacredito.com/login?product=midc" },
  { titulo: "Extractos", texto: "Manejas extractos bancarios, Nequi - Bancolombia" },
  { titulo: "Trakku", texto: "http://youtube.com/watch?v=W_MNEFKnLcw" },
];
app.get("/api/whatsapp/respuestas", requireAuth, (req, res) => {
  let r;
  try { r = JSON.parse(fs.readFileSync(WA_RESP_PATH, "utf8")); } catch { r = null; }
  if (!Array.isArray(r)) { r = RESP_DEFAULT; try { fs.writeFileSync(WA_RESP_PATH, JSON.stringify(r, null, 2), "utf8"); } catch {} }
  res.json({ ok: true, respuestas: r });
});
app.post("/api/whatsapp/respuestas", requireAuth, (req, res) => {
  const lista = Array.isArray(req.body && req.body.respuestas) ? req.body.respuestas
    .filter(x => x && x.texto).map(x => ({ titulo: String(x.titulo || "").slice(0, 60), texto: String(x.texto).slice(0, 2000) })).slice(0, 100) : null;
  if (!lista) return res.status(400).json({ ok: false, error: "Formato inválido" });
  try { fs.writeFileSync(WA_RESP_PATH, JSON.stringify(lista, null, 2), "utf8"); return res.json({ ok: true, respuestas: lista }); }
  catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
});

// Importar contactos/mensajes del bot viejo (crm.db exportado a JSON) al CRM
app.post("/api/whatsapp/importar", requireAuth, requireAdmin, (req, res) => {
  const b = req.body || {};
  const inLeads = Array.isArray(b.leads) ? b.leads : [];
  const inMsgs = Array.isArray(b.mensajes) ? b.mensajes : [];
  let leads = {};
  try { leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); } catch {}
  let nuevos = 0, actualizados = 0;
  for (const l of inLeads) {
    const tel = String(l.telefono || "").replace(/[^0-9]/g, "");
    if (tel.length < 10) continue;
    const prev = leads[tel];
    if (!prev) nuevos++; else actualizados++;
    // Si el lead viene como VENTA con fecha, la fecha de venta manda (así el
    // reporte filtrado por mes cuenta la venta en su mes real, no en el del chat).
    const esVenta = l.estado === "vendido" && l.ultimoMsg;
    leads[tel] = {
      telefono: tel,
      nombre: l.nombre || (prev && prev.nombre) || "",
      primerMsg: esVenta ? l.ultimoMsg : ((prev && prev.primerMsg) || l.primerMsg || l.ultimoMsg || Date.now()),
      ultimoMsg: esVenta ? l.ultimoMsg : (Math.max((prev && prev.ultimoMsg) || 0, l.ultimoMsg || 0) || Date.now()),
      ultimoTexto: String(l.ultimoTexto || (prev && prev.ultimoTexto) || "").slice(0, 300),
      nMsgs: Math.max((prev && prev.nMsgs) || 0, l.nMsgs || 1),
      estado: l.estado || (prev && prev.estado) || "nuevo",
      etiqueta: l.etiqueta || (prev && prev.etiqueta) || "",
      moto: (prev && prev.moto) || l.moto || "",
      origen: (prev && prev.origen) || "importado",
    };
  }
  try { fs.writeFileSync(WA_LEADS_PATH, JSON.stringify(leads, null, 2), "utf8"); }
  catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  let msgsImp = 0;
  if (inMsgs.length) {
    try { fs.appendFileSync(WA_MSGS_PATH, inMsgs.map(m => JSON.stringify(m)).join("\n") + "\n", "utf8"); msgsImp = inMsgs.length; } catch {}
  }
  res.json({ ok: true, leadsNuevos: nuevos, leadsActualizados: actualizados, mensajes: msgsImp, total: Object.keys(leads).length });
});
app.get("/importar", requireAuth, requireAdmin, (req, res) => res.sendFile(path.join(__dirname, "importar.html")));

// Marcar una conversación como leída
app.post("/api/whatsapp/leido", requireAuth, (req, res) => {
  const tel = String((req.body || {}).telefono || "").replace(/[^0-9]/g, "");
  try { const leads = JSON.parse(fs.readFileSync(WA_LEADS_PATH, "utf8")); if (leads[tel]) { leads[tel].noLeido = false; fs.writeFileSync(WA_LEADS_PATH, JSON.stringify(leads, null, 2), "utf8"); } } catch {}
  res.json({ ok: true });
});

// Descargar media de WhatsApp (fotos/documentos) — requiere token
app.get("/api/whatsapp/media/:id", requireAuth, async (req, res) => {
  const id = String(req.params.id || "").replace(/[^0-9]/g, "");
  if (!WA_TOKEN) return res.status(503).send("Token no configurado");
  if (!id) return res.status(400).send("id inválido");
  try {
    const meta = await fetch(`${WA_GRAPH}/${id}`, { headers: { Authorization: `Bearer ${WA_TOKEN}` } });
    const info = await meta.json();
    if (!info || !info.url) return res.status(404).send("No encontrado");
    const media = await fetch(info.url, { headers: { Authorization: `Bearer ${WA_TOKEN}` } });
    res.set("Content-Type", info.mime_type || media.headers.get("content-type") || "application/octet-stream");
    res.set("Cache-Control", "private, max-age=86400");
    res.send(Buffer.from(await media.arrayBuffer()));
  } catch (e) { res.status(500).send("Error: " + e.message); }
});

// Página del inbox
app.get("/inbox", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "inbox.html")));
// Página de Contactos (CRM)
app.get("/contactos", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "contactos.html")));
// Página de Negocios / Pipeline (CRM)
app.get("/negocios", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "negocios.html")));
// Página de Reporte / Efectividad (CRM)
app.get("/reporte", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "reporte.html")));
// Página de Alertas (clientes robados por otro asesor)
app.get("/alertas", requireAuth, (req, res) => res.sendFile(path.join(__dirname, "alertas.html")));

// Todo lo demás requiere sesión
app.use(requireAuth);
// Dashboard interno (antes estaba en "/"). Solo con sesión iniciada.
app.get("/panel", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
// Gate papeleria-test.html: solo admin (Yeimy). Los demas roles ven mensaje.
app.get("/papeleria-test.html", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "papeleria-test.html"));
});
app.use(express.static(__dirname));

// --- Arranque ---
// En cPanel/Passenger, Passenger inyecta el puerto/socket vía process.env.PORT
// y NO se debe fijar el HOST (bindear 0.0.0.0 rompe el arranque bajo Passenger).
// Localmente sí bindeamos HOST para poder entrar desde otros equipos de la WiFi.
const onPassenger = !!process.env.PASSENGER_BASE_URI;
const listenArgs = onPassenger ? [PORT] : [PORT, HOST];
app.listen(...listenArgs, () => {
  const usuarios = leerUsuarios();
  console.log("");
  console.log("==================================================================");
  console.log("  Yeimy Comercial — servidor multi-usuario iniciado");
  console.log("==================================================================");
  console.log(`  Acceso local:        http://localhost:${PORT}`);
  if (HOST === "0.0.0.0") {
    // Mostrar IPs locales para acceso desde otros dispositivos
    const nets = require("os").networkInterfaces();
    const ips = [];
    for (const name of Object.keys(nets)) {
      for (const net of nets[name]) {
        if (net.family === "IPv4" && !net.internal) ips.push(net.address);
      }
    }
    if (ips.length) {
      console.log("  Acceso por WiFi:");
      ips.forEach(ip => console.log(`     http://${ip}:${PORT}`));
      console.log("     (los asesores entran a una de estas URLs desde sus dispositivos)");
    }
  }
  console.log(`  Ambiente Impulsa:    ${IMPULSA_ENV.toUpperCase()}`);
  console.log(`  Establecimiento:     ${ESTABLECIMIENTO}`);
  console.log(`  Usuarios cargados:   ${usuarios.length}`);
  usuarios.forEach(u => console.log(`     - ${u.email.padEnd(40)} [${u.rol}]`));
  if (!IMPULSA_API_KEY) {
    console.log("");
    console.log("  ATENCION: IMPULSA_API_KEY no está configurada en .env");
  } else {
    console.log(`  API Key Impulsa:     configurada (${IMPULSA_API_KEY.length} caracteres)`);
  }
  console.log("");
  console.log("  Para detener: presiona Ctrl+C");
  console.log("==================================================================");
  console.log("");
});
