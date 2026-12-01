// /api/telegram — Portal del programa ↔ Telegram (@Avisos_jcc_bot)
//
// 1. Todos los días a las 21:00 (Brasil) le manda a cada participante vinculado "Tu día":
//    hábitos, tiempo, sueño, energía/ánimo, avance del foco y aviso si va atrasado.
//    Cada 21 días desde el inicio del programa suma el "Resumen de 21 días" (comparado con los 21 anteriores).
// 2. Lo que el participante le escribe al bot se anota en el portal:
//    "dormí 7:30, energía 4, ánimo 5, gym 60, ayer meditación 20, lo mejor: sesión en la playa"
//
// Usa el token que ya está en avisos_config (43_avisos_telegram.sql) y la tabla privada telegram_vinculos (63).
// GET  (cron diario de Vercel, o con CRON_SECRET)       → envíos del día
// POST desde Telegram (con el secreto en el encabezado) → mensajes del bot
// POST {accion:'vincular'|'estado'|'desvincular', email, code, inscId} desde el portal

const crypto = require('crypto');
const { sb, fila, norm, raices, areasDe, clavesDe, sumar, hoyEn, validar, sincronizar, TZ_DEF } = require('./cal-sync.js').util;
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
const BASE = { espiritual: ['🌀', 'Espiritual'], mental: ['🧠', 'Mental'], fisica: ['💪', 'Física'], social: ['🤝', 'Social'] };

// ── Telegram ──
async function token() {
  const r = (await sb('avisos_config?clave=eq.telegram_token&select=valor')) || [];
  if (!r[0] || !r[0].valor) throw new Error('No está el token del bot en avisos_config.');
  return r[0].valor;
}
async function tg(tok, metodo, body) {
  const r = await fetch(`https://api.telegram.org/bot${tok}/${metodo}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error('Telegram: ' + (j.description || r.status));
  return j.result;
}
const enviar = (tok, chat, texto) => tg(tok, 'sendMessage', { chat_id: chat, text: texto, parse_mode: 'HTML', disable_web_page_preview: true });
const secretoDe = tok => crypto.createHash('sha256').update('lcp-portal:' + tok).digest('hex').slice(0, 48);
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// ── fechas y formato ──
const hoyBR = () => hoyEn(TZ_DEF);
const lunes = d => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x.toISOString().slice(0, 10); };
const diaSemana = d => ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'][new Date(d + 'T12:00:00Z').getUTCDay()];
const fd = d => d.slice(8) + '/' + d.slice(5, 7);
const diasEntre = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5);
const fmtMin = m => { m = Math.round(+m || 0); if (!m) return '0'; const h = Math.floor(m / 60), r = m % 60; return h ? h + 'h' + (r ? ' ' + r + 'm' : '') : r + 'm'; };
const f1 = n => (Math.round(n * 10) / 10).toString().replace('.', ',');
const rango = (desde, hasta) => { const o = []; for (let d = desde; d <= hasta; d = sumar(d, 1)) o.push(d); return o; };

// áreas con ícono y nombre (las 4 base + las extra del programa)
async function areasInfo(insc) {
  const out = Object.entries(BASE).map(([k, [ico, nom]]) => ({ k, ico, nom }));
  try {
    const p = insc.programaId ? await fila('programas', insc.programaId) : null;
    ((p && p.data && p.data.areasExtra) || []).forEach(a => { if (a && a.key && !BASE[a.key]) out.push({ k: a.key, ico: a.ico || '⭐', nom: a.nombre || a.key }); });
  } catch (e) { }
  return out;
}

// ── cálculos sobre los datos de la inscripción ──
const det = (insc, d, a) => (((insc.habDet || {})[d] || {})[a]) || [];
const focoClaves = f => { const p = (Array.isArray(f.claves) ? f.claves : String(f.claves || '').split(',')).map(x => norm(x).trim()).filter(x => x.length >= 3); return p.length ? p : raices(f.nombre); };
const esDelFoco = (f, t) => focoClaves(f).some(k => norm(t).includes(k));
function focoAvance(insc, f, hoy) {
  const desde = f.meta?.periodo === 'mes' ? hoy.slice(0, 8) + '01' : lunes(hoy);
  let veces = 0, min = 0;
  rango(desde, hoy).forEach(d => det(insc, d, f.area).forEach(x => { if (esDelFoco(f, x.t)) { veces++; min += +x.min || 0; } }));
  const horas = f.meta?.unidad === 'horas', meta = +f.meta?.cant || 0, valor = horas ? min / 60 : veces;
  const total = f.meta?.periodo === 'mes' ? new Date(Date.UTC(+hoy.slice(0, 4), +hoy.slice(5, 7), 0)).getUTCDate() : 7;
  const pasados = diasEntre(desde, hoy) + 1, quedan = total - pasados;
  return { veces, min, horas, meta, valor, ok: meta && valor >= meta, atrasado: meta && valor < meta * pasados / total - 0.01 && valor < meta, quedan, periodo: f.meta?.periodo === 'mes' ? 'mes' : 'semana' };
}
function racha(insc, hoy) {
  const ht = insc.habTrack || {}; let s = 0, d = hoy;
  if (!Object.values(ht[d] || {}).some(Boolean)) d = sumar(d, -1); // si hoy todavía no marcó, cuenta desde ayer
  while (s < 400 && Object.values(ht[d] || {}).some(Boolean)) { s++; d = sumar(d, -1); }
  return s;
}
const meta = insc => (+insc.suenoMeta > 0 ? +insc.suenoMeta : 7.5) * 60;

function textoFoco(insc, A, hoy, soloAtrasos) {
  const lin = [];
  (insc.foco || []).filter(f => f && f.nombre).forEach(f => {
    const a = focoAvance(insc, f, hoy), ar = A.find(x => x.k === f.area) || { ico: '⭐' };
    const v = a.horas ? f1(a.valor) + ' h' : a.veces, m = a.meta ? (a.horas ? a.meta + ' h' : a.meta) : '';
    if (soloAtrasos) {
      if (!a.atrasado || a.quedan < 0) return;
      const falta = a.horas ? f1(a.meta - a.valor) + ' h' : (a.meta - a.veces) + (a.meta - a.veces === 1 ? ' vez' : ' veces');
      lin.push(`⚠️ ${ar.ico} <b>${esc(f.nombre)}</b>: llevás ${v} de ${m}. Te ${a.horas || a.meta - a.veces !== 1 ? 'faltan' : 'falta'} ${falta} y quedan ${a.quedan} día${a.quedan === 1 ? '' : 's'} de${a.periodo === 'mes' ? 'l mes' : ' la semana'}.`);
    } else lin.push(`${a.ok ? '✅' : ar.ico} ${esc(f.nombre)} ${v}${m ? '/' + m : ''}${a.periodo === 'mes' ? ' (mes)' : ''}`);
  });
  return lin;
}

// 👥 las 5 personas de la semana las escribe el participante (data.personasSemana['lunes AAAA-MM-DD'] = {lista, fecha, src});
// lo que detecta el calendario (data.personas) se muestra como ayuda
function personasCalendario(insc, desde, hasta, n) {
  const m = new Map();
  Object.entries(insc.personas || {}).forEach(([d, o]) => { if (d < desde || d > hasta) return; Object.entries(o || {}).forEach(([p, [min, v]]) => { const k = norm(p); const x = m.get(k) || { p, min: 0, v: 0 }; x.min += min || 0; x.v += v || 0; m.set(k, x); }); });
  return [...m.values()].sort((a, b) => b.min - a.min || b.v - a.v).slice(0, n || 5);
}
function cierreSemana(insc, A, hoy) {
  const lun = lunes(hoy), dias = rango(lun, hoy), ht = insc.habTrack || {}, S = insc.sueno || {}, AN = insc.animo || {};
  const L = [`📅 <b>Cierre de la semana</b> · ${fd(lun)} → ${fd(hoy)}`, ''];
  L.push('✅ ' + A.map(a => `${a.ico} ${dias.filter(d => ht[d] && ht[d][a.k]).length}/7`).join(' · '));
  const min = dias.reduce((t, d) => t + A.reduce((u, a) => u + det(insc, d, a.k).reduce((w, x) => w + (+x.min || 0), 0), 0), 0);
  if (min) L.push(`⏱ Tiempo dedicado: ${fmtMin(min)}`);
  const no = dias.filter(d => S[d] && S[d].min); if (no.length) L.push(`😴 Sueño: ${fmtMin(no.reduce((t, d) => t + S[d].min, 0) / no.length)} promedio`);
  const e = dias.map(d => (AN[d] || {}).e).filter(Boolean); if (e.length) L.push(`⚡ Energía ${f1(e.reduce((t, x) => t + x, 0) / e.length)}`);
  const fo = textoFoco(insc, A, hoy, false); if (fo.length) L.push('🎯 ' + fo.join(' · '));
  const ya = (insc.personasSemana || {})[lun];
  L.push('');
  if (ya && ya.lista && ya.lista.length) L.push('👥 <b>Tus personas de la semana</b>: ' + ya.lista.map(esc).join(' · '));
  else {
    L.push('👥 <b>¿Cuáles fueron las 5 personas con las que más tiempo pasaste esta semana?</b>');
    const ayuda = personasCalendario(insc, lun, hoy, 6);
    if (ayuda.length) L.push('   <i>Según tu calendario: ' + ayuda.map(x => esc(x.p) + (x.min ? ' ' + fmtMin(x.min) : '')).join(' · ') + '</i>');
    L.push('💬 Respondé: <i>personas: …, …, …, …, …</i>');
  }
  return L.join('\n');
}

function mensajeDia(insc, A, hoy, nombre) {
  const ht = (insc.habTrack || {})[hoy] || {}, S = (insc.sueno || {})[hoy], an = (insc.animo || {})[hoy] || {}, di = (insc.diario || {})[hoy];
  const L = [`🌙 <b>Tu día${nombre ? ', ' + esc(nombre) : ''}</b> · ${diaSemana(hoy)} ${fd(hoy)}`, ''];
  const habs = A.map(a => { const l = det(insc, hoy, a.k), m = l.reduce((s, x) => s + (+x.min || 0), 0); return `${a.ico} ${ht[a.k] ? '✓' : '—'}${m ? ' ' + fmtMin(m) : ''}`; });
  L.push('✅ ' + habs.join(' · '));
  const acts = A.flatMap(a => det(insc, hoy, a.k).map(x => esc(x.t) + (x.min ? ' ' + fmtMin(x.min) : '')));
  if (acts.length) L.push('   ' + acts.slice(0, 6).join(', ') + (acts.length > 6 ? '…' : ''));
  const totMin = A.reduce((s, a) => s + det(insc, hoy, a.k).reduce((t, x) => t + (+x.min || 0), 0), 0);
  if (totMin) L.push(`⏱ Hoy: ${fmtMin(totMin)}`);
  L.push(S ? `😴 Anoche: ${fmtMin(S.min)}${S.ini && S.fin ? ` (${S.ini}→${S.fin})` : ''}${S.min < meta(insc) ? ' · bajo la meta' : ''}` : '😴 Anoche: sin dato');
  if (an.e || an.a) L.push(`${an.e ? '⚡ ' + an.e : ''}${an.e && an.a ? ' · ' : ''}${an.a ? '😊 ' + an.a : ''}`);
  const fo = textoFoco(insc, A, hoy, false);
  if (fo.length) L.push('', '🎯 <b>Foco</b>', ...fo.map(x => '   ' + x));
  const atr = textoFoco(insc, A, hoy, true);
  if (atr.length) L.push('', ...atr);
  const r = racha(insc, hoy);
  if (r > 1) L.push('', `🔥 Racha: ${r} días`);
  const reg = ((insc.registro || {})[hoy] || []).filter(x => x.tipo !== 'mejor');
  if (di) L.push('', `✨ <i>${esc(di)}</i>`);
  if (reg.length) L.push(di ? '' : '', '📓 <b>Tu registro de hoy</b>', ...reg.slice(-8).map(x => `   ${REG_ICO[x.tipo] || '📝'} ${esc(x.texto.length > 160 ? x.texto.slice(0, 160) + '…' : x.texto)}`));
  const falta = [];
  if (!S) falta.push('dormí 7:30');
  if (!an.e) falta.push('energía 4');
  if (!an.a) falta.push('ánimo 4');
  if (!di) falta.push('lo mejor: …');
  if (!reg.some(x => x.tipo === 'palabra')) falta.push('palabra: …');
  if (falta.length) L.push('', `💬 Respondé para anotar: <i>${falta.join(', ')}</i>`);
  if (new Date(hoy + 'T12:00:00Z').getUTCDay() === 0) L.push('', '━━━━━━━━━━━━', cierreSemana(insc, A, hoy));
  return L.join('\n');
}

function datos21(insc, A, desde, hasta) {
  const dias = rango(desde, hasta), ht = insc.habTrack || {}, S = insc.sueno || {}, AN = insc.animo || {};
  const porArea = A.map(a => {
    const hechos = dias.filter(d => ht[d] && ht[d][a.k]).length; let min = 0; const act = new Map();
    dias.forEach(d => det(insc, d, a.k).forEach(x => { min += +x.min || 0; const k = raices(x.t)[0] || norm(x.t).slice(0, 12); const v = act.get(k) || { t: x.t, n: 0, min: 0 }; v.n++; v.min += +x.min || 0; act.set(k, v); }));
    return { ...a, hechos, min, act: [...act.values()].sort((p, q) => q.min - p.min || q.n - p.n) };
  });
  const noches = dias.filter(d => S[d] && S[d].min), sue = noches.length ? noches.reduce((s, d) => s + S[d].min, 0) / noches.length : null;
  const prom = k => { const v = dias.map(d => (AN[d] || {})[k]).filter(Boolean); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
  const activos = dias.filter(d => Object.values(ht[d] || {}).some(Boolean)).length;
  return { porArea, min: porArea.reduce((s, a) => s + a.min, 0), sue, bajo: noches.filter(d => S[d].min < meta(insc)).length, noches: noches.length, e: prom('e'), a: prom('a'), activos, diario: dias.filter(d => (insc.diario || {})[d]).map(d => [d, insc.diario[d]]) };
}
// 🔄 CICLOS DE 21 DÍAS desde el inicio del programa. data.puntajes['cN'] = {desde, hasta, fecha, valores:{area: 1-10}}
function inicioCiclos(insc) { return (insc.fechaInicio || '').slice(0, 10) || null; }
function cicloDe(insc, dia) {
  const ini = inicioCiclos(insc); if (!ini || dia < ini) return null;
  const n = Math.floor(diasEntre(ini, dia) / 21) + 1, desde = sumar(ini, (n - 1) * 21);
  return { n, desde, hasta: sumar(desde, 20), dia: diasEntre(desde, dia) + 1 };
}
// a qué ciclo va un puntaje: al que termina hoy, o al anterior si estás en los 3 primeros días del nuevo y el anterior no tiene puntaje
function cicloParaPuntuar(insc, hoy) {
  const c = cicloDe(insc, hoy); if (!c) return null;
  if (c.dia <= 3 && c.n > 1 && !((insc.puntajes || {})['c' + (c.n - 1)])) return cicloDe(insc, sumar(c.desde, -1));
  return c;
}

function mensaje21(insc, A, hoy, ciclo) {
  const desde = sumar(hoy, -20), ant = datos21(insc, A, sumar(desde, -21), sumar(desde, -1)), x = datos21(insc, A, desde, hoy);
  const flecha = (n, v) => v == null || n == null ? '' : n > v + 0.05 ? ' ↑' : n < v - 0.05 ? ' ↓' : ' =';
  const L = [`🌿 <b>Resumen de 21 días</b>${ciclo ? ' · ciclo ' + ciclo : ''}`, `${fd(desde)} → ${fd(hoy)}`, ''];
  L.push(`📅 Días activos: <b>${x.activos}/21</b>${flecha(x.activos, ant.activos)}`);
  L.push(`⏱ Tiempo dedicado: <b>${fmtMin(x.min)}</b>${flecha(x.min, ant.min)}${ant.min ? ' (antes ' + fmtMin(ant.min) + ')' : ''}`);
  // 🔍 cada una de las áreas: días, tiempo, actividades, foco y cómo te puntuaste (vs el ciclo anterior y tu meta)
  const cic = cicloDe(insc, hoy), P = insc.puntajes || {}, pAct = cic && P['c' + cic.n], pAnt = cic && P['c' + (cic.n - 1)];
  const vis = (insc.progreso && insc.progreso._vision) || {};
  L.push('', '🔍 <b>Área por área</b>');
  x.porArea.forEach(a => {
    const an = ant.porArea.find(q => q.k === a.k) || {};
    const foco = (insc.foco || []).filter(fz => fz && fz.area === a.k).map(fz => { let n = 0; rango(desde, hoy).forEach(d => det(insc, d, a.k).forEach(e => { if (esDelFoco(fz, e.t)) n++; })); return '🎯 ' + esc(fz.nombre) + ' ' + n + '×'; });
    const pa = pAct && pAct.valores && pAct.valores[a.k], pb = pAnt && pAnt.valores && pAnt.valores[a.k], meta = vis[a.k] && vis[a.k].nivelIdeal;
    L.push(`${a.ico} <b>${esc(a.nom)}</b> — ${a.hechos}/21 días${flecha(a.hechos, an.hechos)}${a.min ? ' · ' + fmtMin(a.min) : ''}`);
    const det2 = [...a.act.slice(0, 3).map(v => esc(v.t) + ' ' + v.n + '×'), ...foco];
    if (det2.length) L.push('   ' + det2.join(' · '));
    if (pa || pb || meta) L.push('   ' + (pa ? `Tu puntaje: <b>${pa}</b>${pb ? ' (antes ' + pb + (pa > pb ? ' ↑' : pa < pb ? ' ↓' : ' =') + ')' : ''}` : pb ? 'Ciclo anterior: ' + pb : '') + (meta ? `${pa || pb ? ' · ' : ''}meta ${meta}` : ''));
  });
  if (x.sue != null) L.push(`😴 Sueño: <b>${fmtMin(x.sue)}</b> promedio${flecha(x.sue, ant.sue)} · ${x.bajo} de ${x.noches} noches bajo la meta`);
  if (x.e != null || x.a != null) L.push(`${x.e != null ? '⚡ Energía ' + f1(x.e) + flecha(x.e, ant.e) : ''}${x.e != null && x.a != null ? ' · ' : ''}${x.a != null ? '😊 Ánimo ' + f1(x.a) + flecha(x.a, ant.a) : ''}`);
  // lo más fuerte y lo más flojo
  const conDias = x.porArea.filter(a => BASE[a.k] || a.hechos);
  if (conDias.length > 1) {
    const s = [...conDias].sort((p, q) => q.hechos - p.hechos);
    L.push('', `💪 Lo más constante: ${s[0].ico} ${esc(s[0].nom)} (${s[0].hechos} días)`, `🌱 Para el próximo ciclo: ${s[s.length - 1].ico} ${esc(s[s.length - 1].nom)} (${s[s.length - 1].hechos} días)`);
  }
  if (x.diario.length) L.push('', `✨ Lo mejor de estos días:`, ...x.diario.slice(-3).map(([d, t]) => `   ${fd(d)} · <i>${esc(t)}</i>`));
  const R = insc.registro || {}, delCiclo = tipo => rango(desde, hoy).flatMap(d => (R[d] || []).filter(r => r.tipo === tipo).map(r => [d, r.texto]));
  const pal = delCiclo('palabra'), apr = delCiclo('aprendizaje'), gra = delCiclo('gratitud');
  if (pal.length) L.push('', '🔤 Tus palabras: ' + pal.map(([, t]) => '<b>' + esc(t.slice(0, 30)) + '</b>').join(' · '));
  if (apr.length) L.push('', '💡 Aprendizajes:', ...apr.slice(-5).map(([d, t]) => `   ${fd(d)} · ${esc(t.slice(0, 200))}`));
  const PS = Object.entries(insc.personasSemana || {}).filter(([k]) => k >= lunes(desde) && k <= hoy);
  if (PS.length) {
    const cuenta = new Map(); PS.forEach(([, v]) => (v.lista || []).forEach(p => { const k = norm(p); const x = cuenta.get(k) || { p, n: 0 }; x.n++; cuenta.set(k, x); }));
    const top = [...cuenta.values()].sort((a, b) => b.n - a.n);
    L.push('', `👥 Tus personas en estas ${PS.length} semana${PS.length === 1 ? '' : 's'}: ` + top.slice(0, 8).map(x => esc(x.p) + (x.n > 1 ? ' ×' + x.n : '')).join(' · '));
  }
  if (gra.length) L.push('', `🙏 ${gra.length} momento${gra.length === 1 ? '' : 's'} de gratitud anotado${gra.length === 1 ? '' : 's'}`);
  if (!pAct) L.push('', '📊 <b>¿Cómo te puntuás en cada área este ciclo?</b> (1 a 10)', `💬 Respondé: <i>puntaje: ${A.map(() => '_').join(' ')}</i>  en el orden ${A.map(a => a.ico).join('')}`, '   o por nombre: <i>puntaje: espiritual 8, social 6…</i>');
  return L.join('\n');
}

// ── leer lo que el participante le escribe al bot ──
// 📓 REGISTRO DEL DÍA: data.registro['AAAA-MM-DD'] = [{tipo, texto, hora, src, id}]
const REG_TIPOS = [
  { tipo: 'mejor', ico: '✨', re: /^(lo mejor(?: de hoy| del dia| del día)?(?: fue)?|mejor|diario)\s*[:\-]?\s*/i },
  { tipo: 'palabra', ico: '🔤', re: /^(palabra(?: del (?:dia|día))?)\s*[:\-]?\s*/i },
  { tipo: 'aprendizaje', ico: '💡', re: /^(aprendizaje|aprend[ií]|hoy aprend[ií])\s*[:\-]?\s*/i },
  { tipo: 'gratitud', ico: '🙏', re: /^(gratitud|agradezco|agradecido|agradecida|gracias por)\s*[:\-]?\s*/i },
  { tipo: 'nota', ico: '📝', re: /^(nota|registro|idea|reflexi[oó]n)\s*[:\-]?\s*/i }
];
const REG_ICO = Object.fromEntries(REG_TIPOS.map(t => [t.tipo, t.ico]));
const horaBR = () => new Intl.DateTimeFormat('en-GB', { timeZone: TZ_DEF, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
function parseMin(v) {
  v = norm(v).trim().replace(',', '.');
  let m = v.match(/^(\d{1,2})\s*[:h]\s*(\d{1,2})?\s*m?\w*$/); if (m) return (+m[1]) * 60 + (+(m[2] || 0));
  m = v.match(/^(\d{1,2}(?:\.\d+)?)\s*(h|hs|hora|horas)?$/); if (m) return Math.round(parseFloat(m[1]) * 60);
  return null;
}
async function anotar(inscId, texto) {
  const row = await fila('inscripciones', inscId); if (!row) throw new Error('No encuentro tu inscripción.');
  const insc = row.data || {}, A = await areasInfo(insc), cl = clavesDe(insc, await areasDe(insc)), hoy = hoyBR();
  const nombresArea = {}; A.forEach(a => { nombresArea[norm(a.nom)] = a.k; nombresArea[a.k] = a.k; });
  const ok = [], dudas = [], ops = [];
  const registrar = (d, tipo, texto) => {
    if (tipo === 'aprendizaje') texto = texto.replace(/^que\s+/i, ''); // "aprendí que…" → "…"
    texto = texto.trim(); texto = texto.charAt(0).toUpperCase() + texto.slice(1);
    const item = { tipo, texto: texto.slice(0, 1000), hora: horaBR(), src: 'telegram', id: 'tr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5) };
    insc.registro = insc.registro || {}; (insc.registro[d] = insc.registro[d] || []).push(item);
    if (tipo === 'mejor') { insc.diario = insc.diario || {}; insc.diario[d] = item.texto.slice(0, 300); ops.push({ c: 'diario', d, v: insc.diario[d] }); }
    ops.push({ c: 'reg', d, v: item });
    ok.push(REG_ICO[tipo] + ' ' + (tipo === 'nota' ? 'nota guardada' : tipo === 'mejor' ? 'lo mejor del día' : tipo) + (d !== hoy ? ' (' + fd(d) + ')' : ''));
  };
  // 📊 "puntaje: 8 6 7 5 6 7" (en el orden de las áreas) o "puntaje: espiritual 8, social 6"
  {
    const mpu = String(texto).trim().match(/^(?:mi\s+)?(?:puntajes?|puntuaci[oó]n|me\s+pongo|me\s+puntu[oó])\s*[:\-]?\s*([\s\S]+)$/i);
    if (mpu) {
      const c = cicloParaPuntuar(insc, hoy);
      if (!c) dudas.push('Para puntuar ciclos, tu programa necesita una fecha de inicio. Pedísela a tu facilitador.');
      else {
        const valores = {}, cuerpo = mpu[1];
        const nombres = {}; A.forEach(a => { nombres[norm(a.nom)] = a.k; nombres[a.k] = a.k; });
        const porNombre = [...cuerpo.matchAll(/([a-záéíóúñü]+)\s*[:=]?\s*(10|[1-9])\b/gi)].filter(m => nombres[norm(m[1])]);
        const palabrasArea = [...cuerpo.matchAll(/([a-záéíóúñü]{3,})\s*[:=]?\s*(?:10|[1-9])\b/gi)].map(m => m[1]);
        if (porNombre.length) porNombre.forEach(m => { valores[nombres[norm(m[1])]] = +m[2]; });
        else if (!palabrasArea.length) (cuerpo.match(/\b(10|[1-9])\b/g) || []).slice(0, A.length).forEach((n, i) => { valores[A[i].k] = +n; }); // solo números: en el orden de las áreas
        const noReconocidas = palabrasArea.filter(w => !nombres[norm(w)]);
        if (noReconocidas.length) dudas.push('No reconocí: ' + noReconocidas.map(esc).join(', ') + '. Tus áreas son: ' + A.map(a => a.ico + ' ' + esc(a.nom)).join(', '));
        if (Object.keys(valores).length) {
          insc.puntajes = insc.puntajes || {};
          const prev = insc.puntajes['c' + c.n] || {};
          const v = { desde: c.desde, hasta: c.hasta, fecha: hoy, valores: { ...(prev.valores || {}), ...valores } };
          insc.puntajes['c' + c.n] = v; ops.push({ c: 'punt', k: 'c' + c.n, v });
          // el puntaje también es tu "Hoy" en Mi Visión
          insc.progreso = insc.progreso || {}; insc.progreso._vision = insc.progreso._vision || {};
          Object.entries(valores).forEach(([k, n]) => { insc.progreso._vision[k] = { ...(insc.progreso._vision[k] || {}), nivelActual: n }; });
          ops.push({ c: 'visHoy', v: valores });
          ok.push('📊 ciclo ' + c.n + ': ' + A.filter(a => valores[a.k]).map(a => a.ico + ' ' + valores[a.k]).join(' · '));
          const faltan = A.filter(a => !v.valores[a.k]); if (faltan.length) dudas.push('Te falta puntuar: ' + faltan.map(a => a.ico + ' ' + esc(a.nom)).join(', '));
          texto = '';
        } else {
          if (!dudas.length) dudas.push('No entendí el puntaje. Probá: <i>puntaje: 8 6 7 5 6 7</i> (en el orden ' + A.map(a => a.ico).join('') + ')');
          texto = ''; // era un puntaje: no se lee como actividad
        }
      }
    }
  }
  // 👥 "personas: Pedro, Ana, María…" → las personas de la semana (si es lunes, de la semana que terminó)
  {
    const mp = String(texto).trim().match(/^(?:las\s+)?(?:\d\s+)?personas(?:\s+de\s+(?:la|esta)\s+semana)?\s*[:\-]\s*([\s\S]+)$/i);
    if (mp) {
      const lista = mp[1].split(/\s*(?:,|;|\n|\sy\s|\se\s|·|\/)\s*/i).map(x => x.trim().replace(/^\d+[.)-]\s*/, '')).filter(Boolean).map(x => x.charAt(0).toUpperCase() + x.slice(1)).slice(0, 10);
      if (lista.length) {
        const semana = new Date(hoy + 'T12:00:00Z').getUTCDay() === 1 ? lunes(sumar(hoy, -1)) : lunes(hoy);
        const v = { lista, fecha: hoy, src: 'telegram' };
        insc.personasSemana = insc.personasSemana || {}; insc.personasSemana[semana] = v;
        ops.push({ c: 'perSem', k: semana, v });
        ok.push('👥 tus personas de la semana del ' + fd(semana) + ': ' + lista.map(esc).join(' · '));
        texto = '';
      }
    }
  }
  // si el mensaje entero empieza con "palabra:", "aprendizaje:", "nota:"… se guarda completo (aunque tenga comas)
  {
    let t = String(texto).trim(), d = hoy;
    if (/^anteayer\b/i.test(t)) { d = sumar(hoy, -2); t = t.replace(/^anteayer\s*/i, ''); } else if (/^ayer\b/i.test(t)) { d = sumar(hoy, -1); t = t.replace(/^ayer\s*/i, ''); }
    const tp = REG_TIPOS.find(x => x.re.test(t));
    if (tp && t.replace(tp.re, '').trim()) { registrar(d, tp.tipo, t.replace(tp.re, '')); texto = ''; }
  } // ops: registro de cambios para que el portal abierto no los pise al guardar
  const partes = String(texto).split(/[\n,;]+|\s\+\s/).map(x => x.trim()).filter(Boolean);
  partes.forEach((orig, i) => {
    let o = orig, d = hoy;
    if (/^anteayer\b/i.test(o)) { d = sumar(hoy, -2); o = o.replace(/^anteayer\s*/i, ''); }
    else if (/^ayer\b/i.test(o)) { d = sumar(hoy, -1); o = o.replace(/^ayer\s*/i, ''); }
    const n = norm(o).trim(); let m;
    { const tp = REG_TIPOS.find(x => x.re.test(o)); if (tp && o.replace(tp.re, '').trim()) { registrar(d, tp.tipo, o.replace(tp.re, '')); return; } }
    if ((m = n.match(/^(dormi\w*|sueno|sleep)\s*:?\s*(.+)$/))) {
      const min = parseMin(m[2]); if (!min || min < 30 || min > 18 * 60) { dudas.push(`No entendí las horas de «${esc(orig)}». Probá: dormí 7:30`); return; }
      insc.sueno = insc.sueno || {}; insc.sueno[d] = { min, ini: null, fin: null, src: 'manual' };
      if (insc.suenoIgnorar) delete insc.suenoIgnorar[d]; ops.push({ c: 'sueno', d, v: insc.sueno[d] }); ok.push('😴 ' + fmtMin(min)); return;
    }
    if ((m = n.match(/^(energia|⚡)\s*:?\s*([1-5])\b/)) || (m = n.match(/^(animo|😊)\s*:?\s*([1-5])\b/))) {
      const k = /^(energia|⚡)/.test(m[1]) ? 'e' : 'a';
      insc.animo = insc.animo || {}; insc.animo[d] = { ...(insc.animo[d] || {}), [k]: +m[2] }; ops.push({ c: 'animo', d, k, v: +m[2] });
      ok.push((k === 'e' ? '⚡ ' : '😊 ') + m[2]); return;
    }
    // actividad: "gym 60", "meditación 20 min", "caminata 1h", "llamar clientes 30 acción"
    // primero se saca el nombre del área (puede ir en cualquier lugar), después se leen los minutos
    let min = null, nom = o, area = null;
    const palabras = o.split(/\s+/);
    const iA = palabras.findIndex(w => nombresArea[norm(w)]);
    if (iA >= 0) { area = nombresArea[norm(palabras[iA])]; palabras.splice(iA, 1); nom = palabras.join(' ').trim(); }
    if ((m = nom.match(/^(.*?)\s*(\d+(?:[.,]\d+)?)\s*(min\w*|m|h|hs|hora|horas)?\.?$/i))) {
      nom = m[1].trim(); const q = parseFloat(m[2].replace(',', '.')); min = /^h/i.test(m[3] || '') ? Math.round(q * 60) : Math.round(q);
    }
    if (!nom) nom = area ? (A.find(a => a.k === area) || {}).nom || 'Hábito' : '';
    if (!nom) { dudas.push(`No entendí «${esc(orig)}».`); return; }
    if (!area) { const f = (insc.foco || []).find(f => f && esDelFoco(f, nom)); if (f) area = f.area; }
    if (!area) area = A.map(a => a.k).find(k => (cl[k] || []).some(c => norm(nom).includes(c))) || null;
    if (!area) { dudas.push(`No supe de qué área es «${esc(nom)}». Mandalo con el área, ej: <i>${esc(nom)}${min ? ' ' + min : ''} ${esc((A[0] || {}).nom || 'física').toLowerCase()}</i>`); return; }
    if (min != null && (min < 1 || min > 1440)) min = null;
    const t = nom.charAt(0).toUpperCase() + nom.slice(1);
    insc.habDet = insc.habDet || {}; insc.habDet[d] = insc.habDet[d] || {};
    const item = { t: t.slice(0, 80), min, h: null, src: 'manual', id: 'tg' + Date.now().toString(36) + i };
    (insc.habDet[d][area] = insc.habDet[d][area] || []).push(item); ops.push({ c: 'act', d, a: area, v: item });
    insc.habTrack = insc.habTrack || {}; insc.habTrack[d] = insc.habTrack[d] || {}; insc.habTrack[d][area] = true;
    if (insc.habOff) delete insc.habOff[d + '|' + area];
    const ar = A.find(a => a.k === area);
    ok.push(`${ar ? ar.ico : '✓'} ${esc(t)}${min ? ' ' + fmtMin(min) : ''}${d !== hoy ? ' (' + fd(d) + ')' : ''}`);
  });
  if (!ok.length && dudas.length && String(texto).trim().length >= 12 && !/\d/.test(texto)) {
    dudas.length = 0; registrar(hoy, 'nota', String(texto));
    dudas.push('<i>(Si era una actividad, mandala con minutos: «caminata 30»)</i>');
  }
  if (ok.length) {
    const fresca = (await fila('inscripciones', inscId))?.data || {};
    const nueva = { ...fresca };
    ['habDet', 'habTrack', 'sueno', 'animo', 'diario', 'registro', 'personasSemana', 'puntajes', 'progreso', 'habOff', 'suenoIgnorar'].forEach(k => { if (insc[k] !== undefined) nueva[k] = insc[k]; });
    nueva.tgLog = [...(fresca.tgLog || []), { ts: Date.now(), ops }].slice(-40);
    await sb(`inscripciones?id=eq.${encodeURIComponent(inscId)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ data: nueva }) });
  }
  return { ok, dudas };
}
const AYUDA = [
  '📲 <b>Cómo anotar desde acá</b>', '',
  'Escribí todo junto, separado por comas:',
  '<i>dormí 7:30, energía 4, ánimo 5, gym 60, lo mejor: sesión en la playa</i>', '',
  '• <b>Actividad</b>: nombre + minutos → <i>meditación 20</i>, <i>caminata 1h</i>',
  '   Si no sé el área, agregala: <i>llamar clientes 30 acción</i>',
  '• <b>Sueño</b>: <i>dormí 7:30</i> · <i>dormí 6.5</i>',
  '• <b>Energía / ánimo</b> del 1 al 5: <i>energía 4</i> · <i>ánimo 3</i>',
  '• <b>Registro del día</b>: <i>lo mejor: …</i> · <i>palabra: …</i> · <i>aprendizaje: …</i> · <i>gratitud: …</i> · <i>nota: …</i>',
  '   (si escribís algo suelto, lo guardo como nota del día)',
  '• Para otro día: <i>ayer gym 45</i>',
  '• <b>Domingo, cierre de semana</b>: <i>personas: Pedro, Ana, María, Lucía, Sofi</i>',
  '• <b>Cada 21 días, tu puntaje por área</b> (1 a 10): <i>puntaje: 8 6 7 5 6 7</i>', '',
  'Comandos: /hoy (tu día) · /resumen (últimos 21 días) · /ayuda'
].join('\n');

// ── envíos del día (cron) ──
async function enviosDelDia(tok, soloChat) {
  const V = (await sb('telegram_vinculos?select=id,data')) || [];
  const hoy = hoyBR(), res = [];
  for (const v of V) {
    if (soloChat && v.id !== soloChat) continue;
    try {
      const inscId = v.data.inscId;
      // primero se lee el calendario, para que el resumen tenga lo de hoy
      try { const c = await fila('calendario_conexiones', inscId); await sincronizar(inscId, (c && c.data && c.data.url) || null); } catch (e) { } // calendario + sesiones del sistema
      const insc = (await fila('inscripciones', inscId))?.data; if (!insc) continue;
      const A = await areasInfo(insc);
      await enviar(tok, v.id, mensajeDia(insc, A, hoy, v.data.nombre));
      const ini = insc.fechaInicio || (v.data.desde || '').slice(0, 10), dias = ini ? diasEntre(ini, hoy) + 1 : 0;
      if (dias >= 21 && dias % 21 === 0) await enviar(tok, v.id, mensaje21(insc, A, hoy, dias / 21));
      res.push({ chat: v.id, ok: true, ciclo21: dias >= 21 && dias % 21 === 0 });
    } catch (e) { res.push({ chat: v.id, error: e.message }); }
  }
  return res;
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (!KEY) return res.status(500).json({ ok: false, error: 'Falta SUPABASE_SERVICE_KEY en Vercel.' });
  let tok;
  try { tok = await token(); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }

  // 1) cron diario
  if (req.method === 'GET') {
    const auth = req.headers.authorization || '';
    const cron = !!req.headers['x-vercel-cron'] || !!(process.env.CRON_SECRET && auth === 'Bearer ' + process.env.CRON_SECRET);
    if (!cron) return res.status(401).json({ ok: false });
    return res.status(200).json({ ok: true, enviados: await enviosDelDia(tok) });
  }
  if (req.method !== 'POST') return res.status(405).json({ ok: false });

  // 2) mensajes que llegan desde Telegram
  if (req.headers['x-telegram-bot-api-secret-token']) {
    if (req.headers['x-telegram-bot-api-secret-token'] !== secretoDe(tok)) return res.status(401).json({ ok: false });
    const msg = (req.body || {}).message;
    if (!msg || !msg.chat || typeof msg.text !== 'string') return res.status(200).json({ ok: true });
    const chat = String(msg.chat.id), txt = msg.text.trim();
    try {
      const st = txt.match(/^\/start\s+([a-z0-9]{8,20})$/i);
      if (st) {
        const r = (await sb(`inscripciones?data->>tgCodigo=eq.${encodeURIComponent(st[1])}&select=id,data`)) || [];
        if (!r[0]) { await enviar(tok, chat, 'Ese enlace ya no es válido. Generá uno nuevo en el portal → Hábitos → 📲 Conectar Telegram.'); return res.status(200).json({ ok: true }); }
        let nombre = '';
        try { const s = await fila('seres', r[0].data.serId); nombre = String((s && s.data && s.data.nombre) || '').split(' ')[0]; } catch (e) { }
        await sb('telegram_vinculos?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([{ id: chat, data: { inscId: r[0].id, nombre, desde: new Date().toISOString() }, updated_at: new Date().toISOString() }]) });
        await enviar(tok, chat, `🌿 ¡Listo${nombre ? ', ' + esc(nombre) : ''}! Quedó conectado con tu portal.\nTodos los días a las 21:00 te mando tu día, y cada 21 días un resumen.\n\n` + AYUDA);
        return res.status(200).json({ ok: true });
      }
      const v = await fila('telegram_vinculos', chat);
      if (!v) { await enviar(tok, chat, 'Para usarme, conectá tu cuenta desde el portal → Hábitos → 📲 Conectar Telegram.'); return res.status(200).json({ ok: true }); }
      if (/^\/(ayuda|help|start)\b/i.test(txt)) { await enviar(tok, chat, AYUDA); return res.status(200).json({ ok: true }); }
      if (/^\/(hoy|dia)\b/i.test(txt) || /^\/(resumen|21)\b/i.test(txt)) {
        const insc = (await fila('inscripciones', v.data.inscId))?.data || {}, A = await areasInfo(insc), hoy = hoyBR();
        await enviar(tok, chat, /^\/(hoy|dia)/i.test(txt) ? mensajeDia(insc, A, hoy, v.data.nombre) : mensaje21(insc, A, hoy, (cicloDe(insc, hoy) || {}).n || 0));
        return res.status(200).json({ ok: true });
      }
      const { ok, dudas } = await anotar(v.data.inscId, txt);
      const resp = [];
      if (ok.length) resp.push('✓ Anotado: ' + ok.join(' · '));
      resp.push(...dudas);
      if (!ok.length && !dudas.length) resp.push('No entendí 🙈\n\n' + AYUDA);
      await enviar(tok, chat, resp.join('\n'));
    } catch (e) {
      try { await enviar(tok, chat, '⚠️ No pude anotarlo: ' + esc(e.message)); } catch (e2) { }
    }
    return res.status(200).json({ ok: true }); // siempre 200, así Telegram no reintenta
  }

  // 3) desde el portal: vincular / estado / desvincular
  const { accion, email, code, inscId } = req.body || {};
  if (!email || !code || !inscId) return res.status(400).json({ ok: false, error: 'Faltan datos.' });
  try {
    const row = await validar(email, code, inscId);
    if (!row) return res.status(401).json({ ok: false, error: 'Sesión no válida. Volvé a entrar al portal.' });
    const vincs = (await sb(`telegram_vinculos?data->>inscId=eq.${encodeURIComponent(inscId)}&select=id`)) || [];
    if (accion === 'estado') return res.status(200).json({ ok: true, vinculado: vincs.length > 0 });
    if (accion === 'desvincular') {
      for (const v of vincs) await sb(`telegram_vinculos?id=eq.${encodeURIComponent(v.id)}`, { method: 'DELETE' });
      return res.status(200).json({ ok: true, vinculado: false });
    }
    if (accion === 'probar') {
      if (!vincs.length) return res.status(400).json({ ok: false, error: 'Todavía no está conectado.' });
      return res.status(200).json({ ok: true, enviados: await enviosDelDia(tok, vincs[0].id) });
    }
    // vincular: se asegura de que Telegram mande los mensajes acá y arma el enlace con un código propio
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const url = `https://${host}/api/telegram`;
    const info = await tg(tok, 'getWebhookInfo', {});
    if (info.url !== url) {
      await tg(tok, 'setWebhook', { url, secret_token: secretoDe(tok), allowed_updates: ['message'] });
      await tg(tok, 'setMyCommands', { commands: [{ command: 'hoy', description: 'Tu día' }, { command: 'resumen', description: 'Últimos 21 días' }, { command: 'ayuda', description: 'Cómo anotar' }] });
    }
    const fresca = (await fila('inscripciones', inscId))?.data || {};
    let codigo = fresca.tgCodigo;
    if (!codigo) {
      codigo = crypto.randomBytes(8).toString('hex').slice(0, 12);
      await sb(`inscripciones?id=eq.${encodeURIComponent(inscId)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ data: { ...fresca, tgCodigo: codigo } }) });
    }
    const me = await tg(tok, 'getMe', {});
    return res.status(200).json({ ok: true, vinculado: vincs.length > 0, link: `https://t.me/${me.username}?start=${codigo}`, bot: me.username });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
};
