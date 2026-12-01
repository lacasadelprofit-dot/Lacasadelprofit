// /api/cal-sync — Portal del programa ↔ Google Calendar
// Lee el calendario del participante (dirección secreta iCal) y marca solos los hábitos
// del día cuando encuentra un evento que coincide con las palabras clave de cada área.
//
// Variables de entorno en Vercel (ya existen): SUPABASE_SERVICE_KEY, CRON_SECRET
// Tabla privada: calendario_conexiones (ver 4_BASE_DE_DATOS/62_calendario_conexiones.sql)
//
// POST /api/cal-sync  body: { accion, email, code, inscId, url? }
//   accion = 'conectar'    guarda la dirección y sincroniza
//          = 'sync'        sincroniza (lo llama el portal al abrir y el botón 🔄)
//          = 'desconectar' borra la dirección
// GET (cron diario de Vercel) → sincroniza todas las conexiones.
//
// Qué marca: eventos que ya pasaron en el último año (365 días, aunque sean de antes del inicio del programa),
// con el detalle día por día. Los años anteriores (hasta 10) se guardan resumidos por mes en data.calHist.
// Un evento cuenta para un área si su título contiene alguna palabra clave (data.calClaves[area], o si no hay,
// las palabras del hábito elegido). Si el participante desmarca algo que vino del calendario,
// queda en data.calIgnorar y no se vuelve a marcar.

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://vffmnyjjawvvctcqzkvj.supabase.co';
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
const AREAS = ['espiritual', 'mental', 'fisica', 'social'];
const TZ_DEF = 'America/Sao_Paulo';
const DIAS_ATRAS = 365;      // detalle día por día (habDet / habTrack)
const HIST_ANIOS = 10;       // años anteriores: resumen por mes en data.calHist
const HIST_ACT_MAX = 15;     // actividades distintas que se guardan por área y mes
const HOSTS_OK = /^(calendar\.google\.com|outlook\.live\.com|outlook\.office365\.com|outlook\.office\.com|p\d+-caldav\.icloud\.com)$/i;

const H = () => ({ apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' });
async function sb(path, opt = {}) {
  const r = await fetch(SUPABASE_URL + '/rest/v1/' + path, { ...opt, headers: { ...H(), ...(opt.headers || {}) } });
  const t = await r.text();
  if (!r.ok) throw new Error(path.split('?')[0] + ': ' + r.status + ' ' + t.slice(0, 200));
  return t ? JSON.parse(t) : null;
}
const fila = async (tabla, id) => ((await sb(`${tabla}?id=eq.${encodeURIComponent(id)}&select=id,data`)) || [])[0] || null;

// ── utilidades de fecha (todo en días 'AAAA-MM-DD') ──
const dUTC = s => new Date(s + 'T00:00:00Z');
const dStr = d => d.toISOString().slice(0, 10);
const sumar = (s, n) => { const d = dUTC(s); d.setUTCDate(d.getUTCDate() + n); return dStr(d); };
const hoyEn = tz => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
function fechaLocal(valor, params, tz) {
  // valor: 20261120 | 20261120T080000 | 20261120T110000Z
  const m = String(valor).match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/);
  if (!m) return null;
  const dia = `${m[1]}-${m[2]}-${m[3]}`;
  if (!m[4]) return { dia, ms: Date.parse(dia + 'T00:00:00Z'), todoElDia: true };
  if (m[7]) { // UTC → día en la zona del calendario
    const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return { dia: `${p.year}-${p.month}-${p.day}`, hora: `${p.hour}:${p.minute}`, ms };
  }
  // hora local (con TZID o flotante): el día ya es el correcto; la hora la aproximamos en UTC-3
  return { dia, hora: `${m[4]}:${m[5]}`, ms: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] + 3, +m[5], +m[6]) };
}

// ── lectura del .ics ──
function parsearIcs(txt) {
  const lineas = txt.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r?\n/);
  const tzCal = (lineas.find(l => l.startsWith('X-WR-TIMEZONE:')) || '').slice(14).trim() || TZ_DEF;
  const calNombre = (lineas.find(l => l.startsWith('X-WR-CALNAME:')) || '').slice(13).trim().toLowerCase();
  const evs = []; let ev = null;
  for (const l of lineas) {
    if (l === 'BEGIN:VEVENT') { ev = { exdate: [] }; continue; }
    if (l === 'END:VEVENT') { if (ev) evs.push(ev); ev = null; continue; }
    if (!ev) continue;
    const i = l.indexOf(':'); if (i < 0) continue;
    const izq = l.slice(0, i), val = l.slice(i + 1);
    const [nombre, ...ps] = izq.split(';');
    const params = Object.fromEntries(ps.map(p => p.split('=')));
    if (nombre === 'ATTENDEE' || nombre === 'ORGANIZER') {
      const cn = String(params.CN || '').replace(/^"|"$/g, '').trim(), mail = (val.match(/mailto:(.+)$/i) || [])[1] || '';
      (ev.gente = ev.gente || []).push({ cn, mail: mail.toLowerCase(), org: nombre === 'ORGANIZER' });
    }
    else if (nombre === 'DESCRIPTION') ev.desc = val.replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\n/gi, ' ').slice(0, 500);
    else if (nombre === 'SUMMARY') ev.titulo = val.replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\n/gi, ' ').replace(/\\\\/g, '\\');
    else if (nombre === 'DTSTART') ev.inicio = { val, params };
    else if (nombre === 'DTEND') ev.fin = { val, params };
    else if (nombre === 'DURATION') ev.duracion = val;
    else if (nombre === 'RRULE') ev.rrule = Object.fromEntries(val.split(';').map(p => p.split('=')));
    else if (nombre === 'EXDATE') val.split(',').forEach(v => ev.exdate.push({ val: v, params }));
    else if (nombre === 'RECURRENCE-ID') ev.recId = { val, params };
    else if (nombre === 'UID') ev.uid = val;
    else if (nombre === 'STATUS') ev.estado = val;
  }
  return { tzCal, evs, calNombre };
}

const DOW = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
// Devuelve las fechas (días) de un evento entre desde y hasta, expandiendo repeticiones simples
function ocurrencias(ev, desde, hasta, tz, excluir) {
  const ini = fechaLocal(ev.inicio.val, ev.inicio.params, tz); if (!ini) return [];
  const fuera = new Set([...(ev.exdate || []).map(x => fechaLocal(x.val, x.params, tz)?.dia), ...(excluir || [])]);
  const r = ev.rrule;
  if (!r) return ini.dia >= desde && ini.dia <= hasta ? [{ dia: ini.dia, ms: ini.ms, hora: ini.hora }] : [];
  const freq = r.FREQ, intv = Math.max(1, parseInt(r.INTERVAL || '1', 10));
  const until = r.UNTIL ? fechaLocal(r.UNTIL, {}, tz)?.dia : null;
  const count = r.COUNT ? parseInt(r.COUNT, 10) : null;
  const byday = r.BYDAY ? r.BYDAY.split(',').map(x => x.replace(/^[+-]?\d+/, '')) : null;
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) return [];
  const iniD = dUTC(ini.dia), out = [];
  const lunesDe = d => { const x = new Date(d); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x; };
  let n = 0;
  for (let s = ini.dia, guard = 0; s <= hasta && guard < 40000; s = sumar(s, 1), guard++) {
    if (until && s > until) break;
    const d = dUTC(s);
    let ok = false;
    if (freq === 'DAILY') ok = Math.round((d - iniD) / 864e5) % intv === 0 && (!byday || byday.includes(DOW[d.getUTCDay()]));
    else if (freq === 'WEEKLY') {
      const sem = Math.round((lunesDe(d) - lunesDe(iniD)) / (7 * 864e5));
      ok = sem % intv === 0 && (byday ? byday.includes(DOW[d.getUTCDay()]) : d.getUTCDay() === iniD.getUTCDay());
    } else if (freq === 'MONTHLY') {
      const meses = (d.getUTCFullYear() - iniD.getUTCFullYear()) * 12 + d.getUTCMonth() - iniD.getUTCMonth();
      ok = meses % intv === 0 && d.getUTCDate() === iniD.getUTCDate() && !byday;
    } else if (freq === 'YEARLY') ok = d.getUTCMonth() === iniD.getUTCMonth() && d.getUTCDate() === iniD.getUTCDate();
    if (!ok) continue;
    n++;
    if (count && n > count) break;
    if (s >= desde && !fuera.has(s)) out.push({ dia: s, ms: ini.ms + (d - iniD), hora: ini.hora });
  }
  return out;
}

// minutos que duró el evento (null si es de todo el día o no tiene fin)
function duracionMin(ev, tz) {
  const ini = fechaLocal(ev.inicio.val, ev.inicio.params, tz);
  if (!ini || ini.todoElDia) return null;
  if (ev.fin) { const f = fechaLocal(ev.fin.val, ev.fin.params, tz); if (f && f.ms > ini.ms) return Math.min(24 * 60, Math.round((f.ms - ini.ms) / 60000)); }
  const m = String(ev.duracion || '').match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?/);
  if (m && (m[1] || m[2] || m[3])) return Math.min(24 * 60, (+m[1] || 0) * 1440 + (+m[2] || 0) * 60 + (+m[3] || 0));
  return null;
}

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const VACIAS = new Set(['para', 'con', 'una', 'uno', 'los', 'las', 'del', 'por', 'que', 'cada', 'dia', 'dias', 'minutos', 'min', 'hacer', 'mis', 'tus', 'sus', 'mas', 'menos', 'veces', 'semana', 'antes', 'despues', 'sin', 'todo', 'todos', 'diario', 'diaria']);
const raices = txt => norm(txt).split(/[^a-z0-9ñ]+/).filter(w => w.length >= 4 && !VACIAS.has(w)).map(w => w.slice(0, 5));
// áreas: las 4 base + las extra del programa (programa.areasExtra = [{key, nombre, ...}], se definen en el admin)
async function areasDe(insc) {
  const extra = [];
  try {
    const p = insc.programaId ? await fila('programas', insc.programaId) : null;
    ((p && p.data && p.data.areasExtra) || []).forEach(a => { if (a && a.key && !AREAS.includes(a.key)) extra.push({ key: a.key, nombre: a.nombre || a.key }); });
  } catch (e) { /* si no se puede leer el programa, siguen las 4 base */ }
  return { lista: [...AREAS, ...extra.map(a => a.key)], nombres: Object.fromEntries(extra.map(a => [a.key, a.nombre])) };
}
function clavesDe(insc, areas) {
  const out = {};
  const lista0 = areas ? areas.lista : AREAS;
  lista0.forEach(a => {
    // las palabras que escribís SE SUMAN a las automáticas; con "-palabra" sacás una automática
    const manualRaw = (insc.calClaves && insc.calClaves[a]) || [];
    const manualL = (Array.isArray(manualRaw) ? manualRaw : String(manualRaw).split(',')).map(x => String(x).trim()).filter(Boolean);
    const sacar = manualL.filter(x => x.startsWith('-')).map(x => norm(x.slice(1)).trim());
    const h = insc.habitosElegidos && insc.habitosElegidos[a];
    // automáticas: raíz de cada palabra del hábito ("meditar" → "medit") o, si no hay hábito, del nombre del área ("Acción" → "accio")
    let auto = raices(h && (h.nom || h.nombre));
    if (!auto.length && areas && areas.nombres[a]) auto = raices(areas.nombres[a]);
    let lista = [...auto, ...manualL.filter(x => !x.startsWith('-'))];
    // 🎯 actividades de foco del área: sus palabras (o la raíz de su nombre) también cuentan
    (insc.foco || []).filter(x => x && x.area === a).forEach(x => {
      const pal = (Array.isArray(x.claves) ? x.claves : String(x.claves || '').split(',')).map(y => y.trim()).filter(Boolean);
      lista = [...lista, ...(pal.length ? pal : raices(x.nombre))];
    });
    out[a] = [...new Set(lista.map(x => norm(x).trim()).filter(x => x.length >= 3 && !sacar.includes(x)))];
  });
  return out;
}

// 👥 PERSONAS: con quién pasás el tiempo. Del título ("Café con Pedro", "Almuerzo con Ana y Lucía"), de los invitados
// del evento, de las sesiones y de lo cargado a mano. data.personas['AAAA-MM-DD'] = {Nombre: [min, veces]} (último año),
// data.personasHist['AAAA-MM'] = {Nombre: [min, veces]} (años anteriores).
const P_ART = new Set(['mi', 'mis', 'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'su', 'sus', 'tu', 'tus', 'de', 'del', 'al', 'nuestro', 'nuestra']);
const P_NO = new Set(['ganas', 'todo', 'todos', 'nada', 'calma', 'tiempo', 'amor', 'foco', 'paz', 'fe', 'energia', 'alegria', 'cuidado', 'atencion', 'musica', 'agua']);
function limpiarNombre(x) {
  const w = String(x || '').replace(/["“”()[\]]/g, ' ').trim().split(/\s+/).filter(p => p && !P_ART.has(p.toLowerCase())).slice(0, 2);
  const n = w.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ').replace(/[.,;:!?]+$/, '');
  return n.length >= 2 && /[a-záéíóúñü]/i.test(n) && !P_NO.has(norm(n)) ? n.slice(0, 40) : '';
}
function personasDeTitulo(t) {
  const m = String(t || '').match(/(?:^|\s)(?:con|with|c\/)\s+(.+)$/i); if (!m) return [];
  const resto = m[1].split(/\s(?:en|para|por|a las|a la|desde|hasta|sobre|de las|de la|\d)|\s*[@\-–(|·]/i)[0];
  return [...new Set(resto.split(/\s*(?:,|\sy\s|\se\s|&|\+|\/)\s*/i).map(limpiarNombre).filter(Boolean))].slice(0, 6);
}
function personasDeEvento(ev, yo, calNombre) {
  const out = personasDeTitulo(ev.titulo);
  (ev.gente || []).forEach(g => {
    if (g.org) return;
    if (g.mail && (g.mail === calNombre || (yo.mail && g.mail === yo.mail))) return;
    const n = limpiarNombre(g.cn && !g.cn.includes('@') ? g.cn : '');
    if (n && !out.some(o => norm(o) === norm(n))) out.push(n);
  });
  return out.filter(n => !yo.nombre || (norm(n) !== norm(yo.nombre) && !norm(yo.nombre).startsWith(norm(n) + ' ')));
}

// sesiones del sistema: recibidas (a su nombre o con su serId) y dadas (con su nombre como facilitador)
async function sesionesDe(insc) {
  const ser = insc.serId ? await fila('seres', insc.serId) : null;
  const nombre = String((ser && ser.data && ser.data.nombre) || '').trim();
  const out = new Map();
  const sel = 'select=id,data';
  const listas = [];
  if (insc.serId) listas.push(['rec', await sb(`sessions?data->>serId=eq.${encodeURIComponent(insc.serId)}&${sel}`)]);
  if (nombre) {
    listas.push(['rec', await sb(`sessions?data->>ser=ilike.${encodeURIComponent(nombre)}&${sel}`)]);
    // dadas: el facilitador tiene que coincidir con el nombre (o empezar igual: "Juan Cruz" ↔ "Juan Cruz Alonso")
    const dos = nombre.split(/\s+/).slice(0, 2).join(' ');
    const cand = await sb(`sessions?data->>facilitador=ilike.${encodeURIComponent('*' + dos + '*')}&${sel}`);
    const n = norm(nombre);
    listas.push(['dad', (cand || []).filter(r => { const fz = norm(r.data && r.data.facilitador); return fz && (fz === n || fz.startsWith(n) || n.startsWith(fz)); })]);
  }
  for (const [tipo, filas] of listas) for (const r of (filas || [])) {
    const d = r.data || {}, dia = String(d.fecha || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || /cancel|no asist|anulad/i.test(d.estado || '')) continue;
    const yo = tipo === 'dad' && norm(d.ser) !== norm(nombre);
    const key = r.id;
    if (out.has(key) && !yo) continue;
    const quien = String(d.ser || '').trim().split(/\s+/)[0];
    out.set(key, { id: r.id, dia, hora: (m => m ? m[1].padStart(2, '0') + ':' + m[2] : null)(String(d.hora || '').match(/^(\d{1,2}):(\d{2})/)), min: +d.duracion > 0 ? +d.duracion : 60,
      titulo: (yo ? 'Sesión dada · ' : 'Sesión recibida · ') + String(d.sesion || 'Sesión').trim().slice(0, 40) + (yo && quien ? ' · ' + quien : ''),
      persona: limpiarNombre(yo ? d.ser : d.facilitador) });
  }
  return [...out.values()];
}

async function sincronizar(inscId, url) {
  const row = await fila('inscripciones', inscId);
  if (!row) throw new Error('No existe la inscripción');
  const insc = row.data || {};
  let txt = 'BEGIN:VCALENDAR\nEND:VCALENDAR'; // sin calendario: solo se leen las sesiones del sistema
  if (url) {
    const r = await fetch(url, { headers: { 'User-Agent': 'portal-programa-cal-sync' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(r.status === 404 ? 'El calendario no existe o la dirección cambió. Volvé a pegarla.' : 'El calendario respondió ' + r.status);
    txt = await r.text();
  }
  if (!txt.includes('BEGIN:VCALENDAR')) throw new Error('Esa dirección no es un calendario (.ics).');
  const { tzCal, evs, calNombre } = parsearIcs(txt);
  const tz = (() => { try { new Intl.DateTimeFormat('en', { timeZone: tzCal }); return tzCal; } catch { return TZ_DEF; } })();
  const hoy = hoyEn(tz), ahora = Date.now();
  let desde = sumar(hoy, -DIAS_ATRAS);
  const desdeHist = sumar(hoy, -HIST_ANIOS * 366);

  // repeticiones modificadas: la ocurrencia original se saca de la serie
  const modificadas = {};
  evs.filter(e => e.recId && e.uid).forEach(e => { const d = fechaLocal(e.recId.val, e.recId.params, tz)?.dia; if (d) (modificadas[e.uid] = modificadas[e.uid] || []).push(d); });

  const areasP = await areasDe(insc);
  const AREAS_P = areasP.lista;
  const claves = clavesDe(insc, areasP);
  const ignorar = insc.calIgnorar || {};
  const ignorarEv = insc.calIgnorarEv || {}; // actividades sueltas que el participante borró del detalle
  const habTrack = insc.habTrack || {};
  const calMarcas = insc.calMarcas || {};
  let nuevos = 0; const detectados = [], sinCoincidir = new Map(), sinArea = new Map();
  const marcadoAhora = new Set(); // 'día|área' que el calendario o las sesiones marcaron en esta lectura
  const personas = {}, personasHist = {}, vistoPer = new Set(), sinAreaDia = {}, sinAreaMes = {}, rutinaMes = {}; // por mes: {min, n} de todo el historial
  // etiquetas por área: #clave, #nombre del área y su ícono (🌀🧠💪🤝 y los de las áreas del programa)
  const ICOS = { espiritual: ['🌀'], mental: ['🧠'], fisica: ['💪'], social: ['🤝'] };
  try { const pr = insc.programaId ? await fila('programas', insc.programaId) : null; ((pr && pr.data && pr.data.areasExtra) || []).forEach(a => { if (a && a.key && a.ico) ICOS[a.key] = [a.ico]; }); } catch (e) { }
  // el nombre de la actividad sin las etiquetas (#fisica, 💪…)
  const sinEtiquetas = txt => { let x = String(txt || '').replace(/(^|\s)#[\p{L}\d_]+/gu, ' '); Object.values(ICOS).flat().forEach(i => { x = x.split(i).join(' '); }); return x.replace(/\s+/g, ' ').trim() || String(txt || '').trim(); };
  const etiquetasDe = txt => {
    const tn = norm(txt), out = { areas: [], rutina: /#rutina\b/.test(tn) };
    AREAS_P.forEach(a => {
      const nom = norm((areasP.nombres && areasP.nombres[a]) || a).replace(/\s+/g, '');
      if (new RegExp('#(' + a + '|' + nom + ')\\b').test(tn) || (ICOS[a] || []).some(i => txt.includes(i))) out.areas.push(a);
    });
    return out;
  };
  // 📊 conteo del último año: eventos totales, cruzados con un área, sueño, sin área, y cuántas veces cruzó cada palabra
  const conteo = { total: 0, cruzados: 0, sueno: 0, sinArea: 0, sesiones: 0, multiArea: 0 }, palabras = {};
  AREAS_P.forEach(a => { palabras[a] = {}; (claves[a] || []).forEach(k => { palabras[a][k] = 0; }); });
  let yo = { nombre: '', mail: '' };
  try { const sr = insc.serId ? await fila('seres', insc.serId) : null; yo = { nombre: String((sr && sr.data && sr.data.nombre) || ''), mail: String((sr && sr.data && sr.data.email) || '').toLowerCase() }; } catch (e) { }
  const sumarPersona = (dia, n, min, clave) => {
    if (clave) { if (vistoPer.has(clave)) return; vistoPer.add(clave); }
    const o = dia < desde ? ((personasHist[dia.slice(0, 7)] = personasHist[dia.slice(0, 7)] || {})) : (personas[dia] = personas[dia] || {});
    const x = o[n] = o[n] || [0, 0]; x[0] += min || 0; x[1]++;
  };
  // 😴 SUEÑO: eventos "Dormir" / "Sueño" (o las palabras de data.suenoClaves). No son hábitos: se guardan aparte,
  // en el día en que te despertás. data.sueno['AAAA-MM-DD'] = {min, ini, fin, src:'cal'|'manual'}; años anteriores en data.suenoHist['AAAA-MM'] = {min, noches}
  // 🧺 RUTINA: comer, bañarse, peluquería… no son hábitos ni quedan "sin área". data.rutinaClaves (o sugeridas).
  // data.rutina['AAAA-MM-DD'] = {min, n, t:[títulos]} del último año. Si el evento es de un área, gana el área.
  const RUTINA_DEF = ['desayuno', 'almuerzo', 'almorzar', 'cena', 'cenar', 'comer', 'comida', 'merienda', 'ducha', 'bañar', 'baño', 'pelu', 'corte de pelo', 'cortarme el pelo', 'barber', 'supermercado', 'compras', 'limpieza', 'limpiar', 'lavar ropa', 'lavanderia', 'tramite', 'banco', 'cocinar'];
  const clavesRutina = (Array.isArray(insc.rutinaClaves) ? insc.rutinaClaves : RUTINA_DEF).map(x => norm(x).trim()).filter(x => x.length >= 3);
  const rutina = {};
  // ↪ "Mover": títulos que NO van a cierta área aunque tengan una de sus palabras. data.calExcluir[área] = ['título normalizado', …]
  const excluir = insc.calExcluir || {};
  const excluido = (a, t) => (excluir[a] || []).some(x => norm(x).trim() === t.trim());
  const clavesSueno = (Array.isArray(insc.suenoClaves) && insc.suenoClaves.length ? insc.suenoClaves : ['dormi', 'sueno', 'sleep']).map(x => norm(x).trim()).filter(x => x.length >= 3);
  const suenoIgn = insc.suenoIgnorar || {};
  const sueCal = {}, suenoHist = {};
  const diaYHora = ms => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map(x => [x.type, x.value])); return { dia: p.year + '-' + p.month + '-' + p.day, hora: p.hour + ':' + p.minute }; };
  const calDet = {}; // calDet[día][área] = [{t, min, h, src:'cal', id}]: qué actividad fue y cuánto duró
  // historial de años anteriores (antes de 'desde'): calHist['AAAA-MM'][área] = {min, veces, act:{título:{t,min,veces,conMin}}}
  const calHist = {};
  const sumarHist = (dia, a, titulo, min) => {
    const mes = dia.slice(0, 7), o = ((calHist[mes] = calHist[mes] || {})[a] = calHist[mes][a] || { min: 0, veces: 0, act: {} });
    o.min += min || 0; o.veces++;
    const k = norm(titulo).trim().slice(0, 60), x = o.act[k] = o.act[k] || { t: titulo.trim().slice(0, 60), min: 0, veces: 0, conMin: 0 };
    x.min += min || 0; x.veces++; if (min) x.conMin++;
  };
  for (const ev of evs) {
    if (!ev.inicio || !ev.titulo || ev.estado === 'CANCELLED') continue;
    const t = norm(ev.titulo);
    const min = duracionMin(ev, tz);
    if (!clavesSueno.some(k => t.includes(k))) {
      const pers = personasDeEvento(ev, yo, calNombre);
      if (pers.length) for (const oc of ocurrencias(ev, desdeHist, hoy, tz, ev.rrule ? modificadas[ev.uid] : null)) {
        if (oc.ms > ahora) continue;
        pers.forEach(n => sumarPersona(oc.dia, n, min, norm(n) + '@' + oc.dia + '@' + (oc.hora || ev.uid)));
      }
    }
    if (clavesSueno.some(k => t.includes(k))) {
      if (min) for (const oc of ocurrencias(ev, desdeHist, hoy, tz, ev.rrule ? modificadas[ev.uid] : null)) {
        const finMs = oc.ms + min * 60000;
        if (finMs > ahora) continue; // todavía no te despertaste
        const fin = diaYHora(finMs), dia = fin.dia;
        if (suenoIgn[dia]) continue;
        if (dia >= desde) { conteo.total++; conteo.sueno++; }
        if (dia < desde) { const m = dia.slice(0, 7), o = suenoHist[m] = suenoHist[m] || { min: 0, noches: 0, dias: {} }; o.min += min; o.dias[dia] = 1; continue; }
        (sueCal[dia] = sueCal[dia] || []).push([oc.ms, finMs]); // tramos: después se juntan los que se pisan
      }
      continue; // el sueño no cuenta como hábito
    }
    // 🏷 etiqueta en Google: "#fisica" / "💪" en el título o la descripción → esa área (o #rutina / #sueño), sin depender de palabras
    const etq = etiquetasDe(ev.titulo + ' ' + (ev.desc || ''));
    const areas = etq.areas.length ? etq.areas : (etq.rutina ? [] : AREAS_P.filter(a => claves[a].some(k => t.includes(k)) && !excluido(a, t)));
    const esRutina = etq.rutina || (!areas.length && clavesRutina.some(k => t.includes(k)));
    for (const oc of ocurrencias(ev, desdeHist, hoy, tz, ev.rrule ? modificadas[ev.uid] : null)) {
      if (oc.ms > ahora) continue; // solo lo que ya pasó
      const mesOc = oc.dia.slice(0, 7);
      if (esRutina) {
        const rm = rutinaMes[mesOc] = rutinaMes[mesOc] || { min: 0, n: 0 }; rm.min += min || 0; rm.n++;
        if (oc.dia < desde) continue;
        if (oc.dia >= desde) {
          conteo.total++; conteo.rutina = (conteo.rutina || 0) + 1;
          const r = rutina[oc.dia] = rutina[oc.dia] || { min: 0, n: 0, t: [] };
          r.min += min || 0; r.n++; if (r.t.length < 6) r.t.push(ev.titulo.trim().slice(0, 40) + (min ? ' ' + min + 'm' : ''));
        }
        continue;
      }
      if (oc.dia >= desde) {
        conteo.total++;
        if (areas.length) { conteo.cruzados++; if (areas.length > 1) conteo.multiArea++; areas.forEach(a => (claves[a] || []).forEach(k => { if (t.includes(k)) palabras[a][k] = (palabras[a][k] || 0) + 1; })); }
        else conteo.sinArea++;
      }
      if (!areas.length) { const sm = sinAreaMes[mesOc] = sinAreaMes[mesOc] || { min: 0, n: 0 }; sm.min += min || 0; sm.n++; if (oc.dia < desde) continue; }
      if (oc.dia < desde) { // años anteriores: solo al resumen
        areas.forEach(a => { if (!ignorar[oc.dia + '|' + a] && !ignorarEv[(ev.uid || ev.titulo) + '@' + oc.dia]) sumarHist(oc.dia, a, ev.titulo, min); });
        continue;
      }
      if (!areas.length) {
        if (oc.dia >= sumar(hoy, -7)) sinCoincidir.set(ev.titulo, oc.dia);
        // todos los eventos del último año que no son de ningún área, agrupados por título
        if (oc.dia >= sumar(hoy, -90)) { const l = sinAreaDia[oc.dia] = sinAreaDia[oc.dia] || []; if (l.length < 12) l.push({ t: ev.titulo.trim().slice(0, 80), h: oc.hora || null, min: min || null }); }
        const k = norm(ev.titulo).trim().slice(0, 60), x = sinArea.get(k) || { titulo: ev.titulo.trim().slice(0, 80), veces: 0, ultimo: '', min: 0 };
        x.veces++; x.min += min || 0; if (oc.dia > x.ultimo) x.ultimo = oc.dia; sinArea.set(k, x);
        continue;
      }
      for (const a of areas) {
        if (ignorar[oc.dia + '|' + a]) continue;
        habTrack[oc.dia] = habTrack[oc.dia] || {};
        calMarcas[oc.dia] = calMarcas[oc.dia] || {};
        if (!habTrack[oc.dia][a]) { habTrack[oc.dia][a] = true; nuevos++; }
        calMarcas[oc.dia][a] = ev.titulo.slice(0, 80); marcadoAhora.add(oc.dia + '|' + a);
        const idEv = (ev.uid || ev.titulo) + '@' + oc.dia;
        if (!ignorarEv[idEv]) {
          calDet[oc.dia] = calDet[oc.dia] || {};
          (calDet[oc.dia][a] = calDet[oc.dia][a] || []).push({ t: sinEtiquetas(ev.titulo).slice(0, 80), min, h: oc.hora || null, src: 'cal', id: idEv });
        }
        detectados.push({ dia: oc.dia, area: a, titulo: ev.titulo.slice(0, 80), min, hora: oc.hora || null });
      }
    }
  }
  // 🌀 SESIONES del sistema (tabla sessions): las que diste como facilitador y las que recibiste cuentan en Espiritual
  // (o en el área de data.sesionesArea; 'no' = no contarlas). 60 min cada una. Si ya está en el calendario a la misma hora, no se repite.
  let sesionesN = 0;
  const areaSes = insc.sesionesArea === 'no' ? null : (AREAS_P.includes(insc.sesionesArea) ? insc.sesionesArea : 'espiritual');
  if (areaSes) {
    try {
      for (const x of await sesionesDe(insc)) {
        if (x.persona && x.dia <= hoy && x.dia >= desdeHist) sumarPersona(x.dia, x.persona, x.min, norm(x.persona) + '@' + x.dia + '@' + (x.hora || x.id));
        if (x.dia > hoy || x.dia < desdeHist) continue;
        if (ignorar[x.dia + '|' + areaSes] || ignorarEv['ses' + x.id + '@' + x.dia]) continue;
        sesionesN++; if (x.dia >= desde) conteo.sesiones++;
        if (x.dia < desde) { sumarHist(x.dia, areaSes, x.titulo, x.min); continue; }
        const ya = ((calDet[x.dia] || {})[areaSes] || []).some(e => x.hora && e.h === x.hora);
        habTrack[x.dia] = habTrack[x.dia] || {}; calMarcas[x.dia] = calMarcas[x.dia] || {};
        if (!habTrack[x.dia][areaSes]) { habTrack[x.dia][areaSes] = true; nuevos++; }
        calMarcas[x.dia][areaSes] = x.titulo; marcadoAhora.add(x.dia + '|' + areaSes);
        if (!ya) { calDet[x.dia] = calDet[x.dia] || {}; (calDet[x.dia][areaSes] = calDet[x.dia][areaSes] || []).push({ t: x.titulo, min: x.min, h: x.hora, src: 'cal', ses: true, id: 'ses' + x.id + '@' + x.dia }); }
        detectados.push({ dia: x.dia, area: areaSes, titulo: x.titulo, min: x.min, hora: x.hora });
      }
    } catch (e) { /* si no se pueden leer las sesiones, sigue el resto */ }
  }
  // recortar: por mes y área quedan las actividades con más tiempo / más veces
  Object.values(calHist).forEach(m => Object.values(m).forEach(o => {
    const top = Object.entries(o.act).sort((x, y) => y[1].min - x[1].min || y[1].veces - x[1].veces).slice(0, HIST_ACT_MAX);
    o.act = Object.fromEntries(top);
  }));
  const mesesHist = Object.keys(calHist).sort();
  const calSync = { cuando: new Date().toISOString(), nuevos, detectados: detectados.length, desde, hasta: hoy, histDesde: mesesHist[0] || null,
    eventosLeidos: evs.length, conteo, palabras, sesiones: sesionesN, conCalendario: !!url, sinAreaTitulos: sinArea.size, sinAreaVeces: [...sinArea.values()].reduce((s, x) => s + x.veces, 0) };
  // se vuelve a leer justo antes de guardar, para no pisar lo que el portal haya guardado mientras tanto
  const fresca = (await fila('inscripciones', inscId))?.data || insc;
  const ign = fresca.calIgnorar || {};
  const ht = fresca.habTrack || {};
  Object.entries(habTrack).forEach(([d, o]) => Object.entries(o || {}).forEach(([a, v]) => {
    if (v && calMarcas[d] && calMarcas[d][a] && !ign[d + '|' + a]) { ht[d] = ht[d] || {}; ht[d][a] = true; }
  }));
  // detalle: en los días leídos, lo que vino del calendario se reemplaza; lo cargado a mano se conserva
  const det = fresca.habDet || {};
  for (let d = desde; d <= hoy; d = sumar(d, 1)) {
    AREAS_P.forEach(a => {
      const manual = ((det[d] || {})[a] || []).filter(x => x.src !== 'cal');
      const cal = ign[d + '|' + a] ? [] : ((calDet[d] || {})[a] || []);
      const todo = [...cal, ...manual];
      if (todo.length) { det[d] = det[d] || {}; det[d][a] = todo; }
      else if (det[d]) delete det[d][a];
    });
    if (det[d] && !Object.keys(det[d]).length) delete det[d];
  }
  // ✓ viejos: en el último año, si un día+área lo había marcado el calendario y en esta lectura ya no lo marca nada
  // (ni el calendario, ni una sesión, ni algo cargado a mano), se saca el ✓ y la marca. Lo marcado a mano sin calendario no se toca.
  const marcasFinal = { ...(fresca.calMarcas || {}), ...calMarcas };
  let desmarcados = 0;
  Object.keys(marcasFinal).forEach(d => {
    if (d < desde || d > hoy) return;
    Object.keys(marcasFinal[d] || {}).forEach(a => {
      if (marcadoAhora.has(d + '|' + a)) return;
      if (((det[d] || {})[a] || []).length) return;
      if (ht[d] && ht[d][a]) { ht[d][a] = false; desmarcados++; }
      delete marcasFinal[d][a];
    });
    if (!Object.keys(marcasFinal[d]).length) delete marcasFinal[d];
  });
  calSync.desmarcados = desmarcados;
  // lo que vino del calendario y ya quedó fuera del último año pasa al resumen (calHist); acá se borra para no duplicar
  Object.keys(det).forEach(d => {
    if (d >= desde) return;
    Object.keys(det[d]).forEach(a => { if (det[d][a]) { det[d][a] = det[d][a].filter(x => x.src !== 'cal'); if (!det[d][a].length) delete det[d][a]; } });
    if (!Object.keys(det[d]).length) delete det[d];
  });
  // sueño: en el último año, lo del calendario se reemplaza y lo cargado a mano se conserva
  const sueno = fresca.sueno || {};
  Object.keys(sueno).forEach(d => { if (sueno[d] && sueno[d].src === 'cal') delete sueno[d]; });
  Object.entries(sueCal).forEach(([d, tramos]) => {
    if (sueno[d] || (fresca.suenoIgnorar || {})[d]) return;
    tramos.sort((a, b) => a[0] - b[0]);
    let min = 0, cur = null;
    tramos.forEach(([a, b]) => { if (cur && a <= cur[1]) cur[1] = Math.max(cur[1], b); else { if (cur) min += cur[1] - cur[0]; cur = [a, b]; } });
    if (cur) min += cur[1] - cur[0];
    sueno[d] = { min: Math.round(min / 60000), ini: diaYHora(tramos[0][0]).hora, fin: diaYHora(Math.max(...tramos.map(x => x[1]))).hora, src: 'cal' };
  });
  Object.values(suenoHist).forEach(o => { o.noches = Object.keys(o.dias).length; delete o.dias; });
  Object.entries(det).forEach(([d, o]) => Object.values(o || {}).forEach(l => (l || []).forEach(x => {
    if (x.src === 'cal' || d > hoy || d < desdeHist) return;
    personasDeTitulo(x.t).forEach(n => sumarPersona(d, n, +x.min || 0, norm(n) + '@' + d + '@' + x.id));
  })));
  const nueva = { ...fresca, sinAreaDia, sinAreaMes, rutinaMes, rutina, personas, personasHist, habTrack: ht, habDet: det, calMarcas: marcasFinal, calHist, sueno, suenoHist, calSync, calConectado: !!url };
  await sb(`inscripciones?id=eq.${encodeURIComponent(inscId)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ data: nueva }) });
  return {
    habTrack: nueva.habTrack, habDet: nueva.habDet, calMarcas: nueva.calMarcas, calHist, sueno, suenoHist, personas, personasHist, rutina, rutinaClaves: clavesRutina, sinAreaDia, sinAreaMes, rutinaMes, calSync,
    detectados: detectados.sort((a, b) => b.dia.localeCompare(a.dia)).slice(0, 40),
    sinCoincidir: [...sinCoincidir].sort((a, b) => b[1].localeCompare(a[1])).slice(0, 15).map(([titulo, dia]) => ({ titulo: titulo.slice(0, 80), dia })),
    claves,
    sinArea: [...sinArea.values()].sort((a, b) => b.veces - a.veces || b.ultimo.localeCompare(a.ultimo)).slice(0, 150)
  };
}

async function validar(email, code, inscId) {
  const row = await fila('inscripciones', inscId);
  if (!row) return null;
  const insc = row.data || {};
  if (String(insc.code || '').trim().toUpperCase() !== String(code || '').trim().toUpperCase().replace(/\s/g, '')) return null;
  const ser = await fila('seres', insc.serId);
  if (!ser || String(ser.data?.email || '').trim().toLowerCase() !== String(email || '').trim().toLowerCase()) return null;
  return row;
}

function limpiarUrl(u) {
  let s = String(u || '').trim().replace(/^webcals?:\/\//i, 'https://');
  let url; try { url = new URL(s); } catch { return null; }
  if (url.protocol !== 'https:' || !HOSTS_OK.test(url.hostname)) return null;
  return url.toString();
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (!KEY) return res.status(500).json({ ok: false, error: 'Falta SUPABASE_SERVICE_KEY en Vercel.' });

  // Cron diario: todas las conexiones
  const auth = req.headers.authorization || '';
  const cron = !!req.headers['x-vercel-cron'] || !!(process.env.CRON_SECRET && auth === 'Bearer ' + process.env.CRON_SECRET);
  if (req.method === 'GET') {
    if (!cron) return res.status(401).json({ ok: false });
    const conexiones = (await sb('calendario_conexiones?select=id,data')) || [];
    const resultado = [];
    for (const c of conexiones) {
      try { const r = await sincronizar(c.id, c.data.url); resultado.push({ id: c.id, nuevos: r.calSync.nuevos }); }
      catch (e) { resultado.push({ id: c.id, error: e.message }); }
    }
    return res.status(200).json({ ok: true, resultado });
  }
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Usá POST' });

  const { accion, email, code, inscId, url } = req.body || {};
  if (!email || !code || !inscId) return res.status(400).json({ ok: false, error: 'Faltan datos.' });
  try {
    if (!(await validar(email, code, inscId))) return res.status(401).json({ ok: false, error: 'Sesión no válida. Volvé a entrar al portal.' });
    const guardar = data => sb('calendario_conexiones?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([{ id: inscId, data, updated_at: new Date().toISOString() }]) });

    if (accion === 'desconectar') {
      await sb(`calendario_conexiones?id=eq.${encodeURIComponent(inscId)}`, { method: 'DELETE' });
      const row = await fila('inscripciones', inscId);
      await sb(`inscripciones?id=eq.${encodeURIComponent(inscId)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ data: { ...(row.data || {}), calConectado: false } }) });
      return res.status(200).json({ ok: true });
    }
    if (accion === 'conectar') {
      const limpia = limpiarUrl(url);
      if (!limpia) return res.status(400).json({ ok: false, error: 'Pegá la "Dirección secreta en formato iCal" de Google Calendar (empieza con https://calendar.google.com/…).' });
      const r = await sincronizar(inscId, limpia); // si la dirección no anda, tira error y no se guarda
      await guardar({ url: limpia, conectado: new Date().toISOString(), ultima_sync: r.calSync.cuando });
      return res.status(200).json({ ok: true, ...r });
    }
    // sync
    const con = await fila('calendario_conexiones', inscId);
    if (!con || !con.data?.url) { const r0 = await sincronizar(inscId, null); return res.status(200).json({ ok: true, conectado: false, ...r0 }); }
    const r = await sincronizar(inscId, con.data.url);
    await guardar({ ...con.data, ultima_sync: r.calSync.cuando, ultimo_error: '' });
    return res.status(200).json({ ok: true, conectado: true, ...r });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// funciones compartidas con /api/telegram (mismas áreas, palabras clave y fechas)
module.exports.util = { personasDeTitulo, sb, fila, norm, raices, areasDe, clavesDe, sumar, hoyEn, validar, sincronizar, TZ_DEF };
