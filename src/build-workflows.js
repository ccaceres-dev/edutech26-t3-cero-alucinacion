// Genera los flujos de n8n de Eight Pulse en workflows/*.json
// Uso: node src/build-workflows.js
// Los JSON se generan desde aquí: no editarlos a mano.

import { writeFileSync } from 'node:fs';

const PG = { postgres: { id: 'pulsePostgres01', name: 'Pulse Postgres' } };
const SELF = 'http://localhost:5678/webhook'; // n8n llamándose a sí mismo dentro del contenedor

let seq = 0;
const node = (name, type, typeVersion, parameters, extra = {}) => ({
  id: `n${++seq}`, name, type, typeVersion, parameters, position: [0, 0], ...extra,
});
const code = (name, fn) => node(name, 'n8n-nodes-base.code', 2, { jsCode: fn.trim() });
const sql = (name, query, values) =>
  node(name, 'n8n-nodes-base.postgres', 2.6, {
    operation: 'executeQuery', query: query.trim(),
    options: values ? { queryReplacement: values } : {},
  }, { credentials: PG });
const webhook = (name, path, method = 'POST') =>
  node(name, 'n8n-nodes-base.webhook', 2, { httpMethod: method, path, responseMode: 'responseNode', options: {} },
    { webhookId: `eight-pulse-${path.replace(/\//g, '-')}` });
const respondJson = (name, body) =>
  node(name, 'n8n-nodes-base.respondToWebhook', 1.1, { respondWith: 'json', responseBody: body, options: {} });
const respondHtml = (name) =>
  node(name, 'n8n-nodes-base.respondToWebhook', 1.1, {
    respondWith: 'text', responseBody: '={{ $json.html }}',
    options: { responseHeaders: { entries: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }] } },
  });
const httpJson = (name, url, bodyExpr, extra = {}) =>
  node(name, 'n8n-nodes-base.httpRequest', 4.2, {
    method: 'POST', url, sendBody: true, specifyBody: 'json', jsonBody: bodyExpr, options: {}, ...extra,
  });
const ifTrue = (name, expr) =>
  node(name, 'n8n-nodes-base.if', 2.2, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
      conditions: [{ id: 'c1', leftValue: expr, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
      combinator: 'and',
    },
    options: {},
  });

// conexiones: [[desde, hacia, salida?], ...]
function workflow(name, nodes, links) {
  const connections = {};
  for (const [from, to, output = 0] of links) {
    const c = (connections[from.name] ??= { main: [] });
    while (c.main.length <= output) c.main.push([]);
    c.main[output].push({ node: to.name, type: 'main', index: 0 });
  }
  // posiciones automáticas por profundidad para que se vea ordenado en el editor
  const depth = new Map(nodes.map((n) => [n.name, 0]));
  for (let i = 0; i < nodes.length; i++) for (const [f, t] of links) depth.set(t.name, Math.max(depth.get(t.name), depth.get(f.name) + 1));
  const rows = {};
  for (const n of nodes) { const d = depth.get(n.name); rows[d] = (rows[d] ?? 0) + 1; n.position = [d * 240, (rows[d] - 1) * 180]; }
  return { name, nodes, connections, settings: { executionOrder: 'v1' } };
}

// id fijo por archivo: reimportar actualiza el flujo en vez de duplicarlo
const save = (file, wf) => { wf.id = `pulse${file.slice(0, 2)}wf`.padEnd(16, '0'); writeFileSync(new URL(`../workflows/${file}`, import.meta.url), JSON.stringify(wf, null, 2) + '\n'); console.log('✔', file); };

// ─────────────────────────────────────────────────────────────────────────────
// OpenAI: helpers comunes (Chat Completions con Structured Outputs)
// ─────────────────────────────────────────────────────────────────────────────
const OPENAI_AUTH = { parameters: [{ name: 'Authorization', value: "={{ 'Bearer ' + $env.OPENAI_API_KEY }}" }] };
// bodyNode: nodo Code que deja el cuerpo en json.openai (sin "model"); el modelo se elige aquí
const openaiChat = (name, bodyNode, modelExpr, extra = {}, timeout = 45000) => node(name, 'n8n-nodes-base.httpRequest', 4.2, {
  method: 'POST',
  url: 'https://api.openai.com/v1/chat/completions',
  sendHeaders: true,
  headerParameters: OPENAI_AUTH,
  sendBody: true, specifyBody: 'json',
  jsonBody: `={{ JSON.stringify({ ...$('${bodyNode}').first().json.openai, model: ${modelExpr} }) }}`,
  options: { timeout },
}, extra);
const MODELO = "($env.OPENAI_MODEL || 'gpt-4o-mini')";
const MODELO_RESPALDO = "($env.OPENAI_MODEL_RESPALDO || 'gpt-4o')";

// ─────────────────────────────────────────────────────────────────────────────
// 03 · Motor de riesgo (faltas) → alerta al DECE
//   🔴 Llegó al límite de faltas del periodo (LIMITE_FALTAS, por defecto 5; justificadas o no)
//   🟠 Faltas reiteradas sin justificar (3 o más seguidas)
// ─────────────────────────────────────────────────────────────────────────────
{
  const wh = webhook('POST /webhook/riesgo', 'riesgo');

  const contexto = sql('Contexto del alumno', `
SELECT
  COALESCE((SELECT json_agg(DISTINCT nivel) FROM alertas
      WHERE moodle_userid = $1 AND creado::date = CURRENT_DATE), '[]'::json) AS alertas_hoy,
  (SELECT to_char(max(enviado) AT TIME ZONE 'America/Guayaquil', 'DD/MM HH24:MI') FROM avisos WHERE moodle_userid = $1) AS avisado,
  (SELECT estado FROM solicitudes WHERE moodle_userid = $1 ORDER BY creado DESC LIMIT 1) AS ultima_solicitud
`, '={{ [Number($json.body.moodle_userid)] }}');

  const asistencia = node('Moodle: asistencia (conector)', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `={{ '${SELF}/asistencia?curso=' + encodeURIComponent($('POST /webhook/riesgo').first().json.body.curso || '9A-2026') }}`,
    options: { timeout: 30000 },
  }, { continueOnFail: true });

  const reglas = code('Reglas de riesgo', `
const body = $('POST /webhook/riesgo').first().json.body;
const id = Number(body.moodle_userid);
const c = $('Contexto del alumno').first().json;
const alertasHoy = c.alertas_hoy || [];
const asis = ($json.alumnos || []).find(a => Number(a.alumno) === id) || null;
const nombre = body.nombre || asis?.nombre || ('Alumno ' + id);

const LIMITE = Number($env.LIMITE_FALTAS || 5);
const sinJust = asis?.faltas || 0, just = asis?.justificadas || 0, total = sinJust + just;
const seguidas = asis?.faltasSeguidas || 0;
const dm = f => f.slice(8, 10) + '/' + f.slice(5, 7);
const familia = c.avisado
  ? 'Familia notificada por Telegram (' + c.avisado + ')' + (c.ultima_solicitud ? '; justificación ' + c.ultima_solicitud + '.' : '; aún sin respuesta.')
  : 'La familia aún no tiene Telegram vinculado: no se la pudo notificar.';

const alertas = [];
const add = (nivel, motivo, pregunta) => { if (!alertasHoy.includes(nivel)) alertas.push({ nivel, motivo, pregunta }); };

if (asis && total >= LIMITE) {
  add('rojo', 'Llegó al límite de faltas: ' + total + ' de ' + LIMITE + ' permitidas (' + sinJust + ' sin justificar, ' + just + ' justificadas). ' + familia,
    'Citar a la familia y a la tutora para revisar la situación antes de que afecte el año lectivo.');
}
if (asis && seguidas >= 3) {
  const fechas = (asis.faltasDetalle || []).slice(-seguidas).map(x => dm(x.fecha)).join(', ');
  add('naranja', 'Faltas reiteradas sin justificar: ' + seguidas + ' seguidas (' + fechas + '). ' + familia,
    'Llamar a la familia para conocer el motivo de las ausencias y ofrecer apoyo.');
}

return [{ json: { moodle_userid: id, nombre, alertas,
  contexto: { sin_justificar: sinJust, justificadas: just, total, limite: LIMITE, seguidas } } }];
`);

  const hayAlerta = ifTrue('¿Hay alertas nuevas?', '={{ $json.alertas.length > 0 }}');

  const guardarAlertas = sql('Guardar alertas', `
INSERT INTO alertas (moodle_userid, nombre, nivel, motivo, pregunta)
SELECT $1, $2, a.nivel, a.motivo, a.pregunta
FROM json_to_recordset($3::json) AS a(nivel text, motivo text, pregunta text)
RETURNING id, nivel
`, '={{ [$json.moodle_userid, $json.nombre, JSON.stringify($json.alertas)] }}');

  const armarMensaje = code('Armar mensaje al DECE', `
const r = $('Reglas de riesgo').first().json;
const icono = { rojo: '🔴', naranja: '🟠', amarillo: '🟡' };
const lineas = r.alertas.map(a => icono[a.nivel] + ' ' + a.motivo + '\\n💬 Sugerencia: ' + a.pregunta);
const texto = '*Ventanilla Única · Alerta para el DECE*\\n' + r.nombre + '\\n\\n' + lineas.join('\\n\\n') +
  '\\n\\nPanel: http://localhost:5679/webhook/panel/dece';
return [{ json: { texto, enviar: Boolean($env.EVOLUTION_URL && $env.DECE_PHONE) } }];
`);

  const enviar = ifTrue('¿WhatsApp configurado?', "={{ $('Armar mensaje al DECE').first().json.enviar }}");

  const whatsapp = node('WhatsApp al DECE (Evolution)', 'n8n-nodes-base.httpRequest', 4.2, {
    method: 'POST',
    url: "={{ $env.EVOLUTION_URL + '/message/sendText/' + ($env.EVOLUTION_INSTANCE || 'recorrido') }}",
    sendHeaders: true,
    headerParameters: { parameters: [{ name: 'apikey', value: '={{ $env.EVOLUTION_APIKEY }}' }] },
    sendBody: true, specifyBody: 'json',
    jsonBody: "={{ JSON.stringify({ number: $env.DECE_PHONE, text: $('Armar mensaje al DECE').first().json.texto }) }}",
    options: { timeout: 15000 },
  }, { continueOnFail: true });

  const telegram = httpJson('Telegram al DECE (flujo 07)', `${SELF}/telegram/dece`,
    '={{ JSON.stringify({ texto: $json.texto }) }}', { options: { timeout: 5000 } });
  telegram.onError = 'continueRegularOutput';

  const responder = respondJson('Responder', "={{ JSON.stringify($('Reglas de riesgo').first().json) }}");

  save('03-motor-riesgo.json', workflow('03 · Motor de riesgo (faltas) → alerta al DECE',
    [wh, contexto, asistencia, reglas, hayAlerta, guardarAlertas, armarMensaje, telegram, enviar, whatsapp, responder],
    [[wh, contexto], [contexto, asistencia], [asistencia, reglas], [reglas, hayAlerta],
     [hayAlerta, guardarAlertas, 0], [hayAlerta, responder, 1],
     [guardarAlertas, armarMensaje], [armarMensaje, telegram], [telegram, enviar], [enviar, whatsapp, 0], [enviar, responder, 1], [whatsapp, responder]]));
}

// ─────────────────────────────────────────────────────────────────────────────
// 04 · Paneles: secretaría (avisos y solicitudes) y DECE (alertas por faltas)
// ─────────────────────────────────────────────────────────────────────────────
{
  const CSS = `
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root{--bg:#f7f7f5;--card:#fff;--ink:#1d1d1f;--mut:#6e6e73;--line:#e5e5e7;--rojo:#d92d20;--naranja:#e8590c;--amarillo:#c99a06;--ok:#2f9e44}
  @media (prefers-color-scheme:dark){:root{--bg:#111113;--card:#1c1c1f;--ink:#f2f2f2;--mut:#a1a1a6;--line:#2c2c30}}
  *{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--ink)}
  main{max-width:960px;margin:0 auto;padding:28px 20px 60px}h1{font-size:24px;margin:0 0 4px}
  .sub{color:var(--mut);margin:0 0 24px}.grid{display:grid;gap:14px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px}
  .chip{display:inline-block;font-size:12px;font-weight:600;padding:2px 10px;border-radius:99px;color:#fff}
  .rojo{background:var(--rojo)}.naranja{background:var(--naranja)}.amarillo{background:var(--amarillo)}
  .row{display:flex;justify-content:space-between;gap:12px;align-items:baseline;flex-wrap:wrap}
  .name{font-weight:650;font-size:17px}.mut{color:var(--mut);font-size:13px}
  .q{margin-top:8px;padding:8px 12px;border-left:3px solid var(--line);color:var(--mut)}
  .bars{display:flex;gap:4px;align-items:flex-end;height:40px;margin-top:8px}
  .bars span{width:16px;border-radius:4px 4px 0 0;background:var(--mut);opacity:.75}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px;margin-bottom:14px}
  .kpi b{display:block;font-size:28px}.empty{color:var(--mut);text-align:center;padding:40px}
  table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px 4px;border-bottom:1px solid var(--line)}
</style>`;

  // DECE
  const whDece = webhook('GET /webhook/panel/dece', 'panel/dece', 'GET');
  const datosDece = sql('Alertas recientes', `
SELECT a.id, a.moodle_userid, a.nombre, a.nivel, a.motivo, a.pregunta, a.estado,
       to_char(a.creado AT TIME ZONE 'America/Guayaquil', 'DD/MM HH24:MI') AS cuando,
       COALESCE((SELECT json_agg(json_build_object('estado', s.estado, 'motivo', s.motivo,
                 'fechas', to_char(s.fecha_inicio, 'DD/MM') || CASE WHEN s.fecha_fin <> s.fecha_inicio THEN '–' || to_char(s.fecha_fin, 'DD/MM') ELSE '' END))
          FROM solicitudes s WHERE s.moodle_userid = a.moodle_userid AND s.creado > now() - interval '14 days'), '[]') AS justificaciones
FROM alertas a
WHERE a.creado > now() - interval '7 days'
ORDER BY CASE a.nivel WHEN 'rojo' THEN 0 WHEN 'naranja' THEN 1 ELSE 2 END, a.creado DESC
`);
  datosDece.alwaysOutputData = true;
  const htmlDece = code('HTML panel DECE', `
const CSS = ${JSON.stringify(CSS)};
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const rows = $input.all().map(i => i.json).filter(r => r.id);
const tarjetas = rows.map(r => \`
  <div class="card">
    <div class="row"><span class="name">\${esc(r.nombre)}</span><span class="chip \${r.nivel}">\${r.nivel.toUpperCase()}</span></div>
    <div class="mut">\${esc(r.cuando)} · estado: \${esc(r.estado)}</div>
    <p>\${esc(r.motivo)}</p>
    \${(r.justificaciones || []).map(j => '<div class="mut">📝 Justificación de la familia (' + esc(j.estado) + '): ' + esc(j.motivo) + ' · ' + esc(j.fechas) + '</div>').join('')}
    <div class="q">💬 \${esc(r.pregunta)}</div>
  </div>\`).join('');
const html = '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Ventanilla Única · DECE</title>' + CSS + '</head><body><main>' +
  '<h1>Panel DECE</h1><p class="sub">Alertas por faltas de los últimos 7 días: límite superado o faltas reiteradas sin justificar. Tú decides qué hacer.</p>' +
  '<div class="grid">' + (tarjetas || '<div class="card empty">Sin alertas. 🌱</div>') + '</div></main></body></html>';
return [{ json: { html } }];
`);
  const respDece = respondHtml('Responder HTML DECE');

  // Secretaría: solicitudes de la Ventanilla Única + fichas de familias (enlace personal de Telegram)
  // JS del navegador para la ficha (se inyecta tal cual en la página)
  const FAMILIA_JS = `
function enviarFicha(body) {
  return fetch('/webhook/panel/secretaria/familia', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(function (r) { return r.json(); })
    .then(function (j) { if (!j.ok) { alert(j.error || 'No se pudo guardar'); return; } location.hash = 'familias'; location.reload(); })
    .catch(function (e) { alert('Error: ' + e.message); });
}
function nuevaFicha() {
  var f = document.getElementById('ficha');
  f.reset(); f.usuario.value = '';
  document.getElementById('fichaTitulo').textContent = 'Nueva ficha de representante';
  filtrar('');
}
function editarFicha(btn) {
  var f = document.getElementById('ficha');
  var ids = JSON.parse(btn.getAttribute('data-ids'));
  f.usuario.value = btn.getAttribute('data-u');
  f.nombre.value = btn.getAttribute('data-nombre');
  f.telefono.value = btn.getAttribute('data-tel') || '';
  f.querySelectorAll('input[name=alumno]').forEach(function (c) { c.checked = ids.indexOf(Number(c.value)) >= 0; });
  document.getElementById('fichaTitulo').textContent = 'Editar ficha · ' + f.usuario.value + ' (el enlace se mantiene)';
  f.scrollIntoView({ behavior: 'smooth' });
}
function regenerar(u) {
  if (confirm('¿Generar un enlace nuevo para ' + u + '? El enlace anterior dejará de funcionar para registrarse.')) enviarFicha({ accion: 'regenerar', usuario: u });
}
function copiar(btn) {
  navigator.clipboard.writeText(btn.getAttribute('data-url')).then(function () { btn.textContent = '✔ Copiado'; setTimeout(function () { btn.textContent = 'Copiar'; }, 1500); });
}
function filtrar(t) {
  t = t.toLowerCase();
  document.querySelectorAll('#listaAlumnos label').forEach(function (l) { l.style.display = l.textContent.toLowerCase().indexOf(t) >= 0 ? '' : 'none'; });
}
document.getElementById('ficha').addEventListener('submit', function (e) {
  e.preventDefault();
  var f = e.target;
  var alumnos = Array.prototype.map.call(f.querySelectorAll('input[name=alumno]:checked'), function (c) { return { id: Number(c.value), nombre: c.getAttribute('data-nombre') }; });
  if (!f.nombre.value.trim()) { alert('Escribe el nombre del representante'); return; }
  if (!alumnos.length) { alert('Selecciona al menos un estudiante'); return; }
  enviarFicha({ accion: 'guardar', usuario: f.usuario.value, nombre: f.nombre.value.trim(), telefono: f.telefono.value.trim(), alumnos: alumnos });
});
`;
  const FAMILIA_CSS = `
.btn{display:inline-block;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:8px;padding:4px 10px;font-size:13px;cursor:pointer}
.btn.pri{background:#0a7cff;border-color:#0a7cff;color:#fff;font-weight:600;padding:8px 16px;font-size:14px}
.ficha{display:grid;grid-template-columns:1fr 1fr;gap:12px}.ficha label.f{display:block;font-size:13px;color:var(--mut)}
.ficha input[type=text],.ficha input[type=tel],.ficha input[type=search]{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit}
#listaAlumnos{grid-column:1/-1;max-height:220px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:8px;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:4px}
#listaAlumnos label{display:flex;gap:6px;align-items:center;font-size:14px;cursor:pointer}
.link{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all}
`;

  const whSec = webhook('GET /webhook/panel/secretaria', 'panel/secretaria', 'GET');
  const datosSec = sql('Solicitudes y avisos', `
SELECT
  (SELECT count(*) FROM avisos) AS faltas_notificadas,
  (SELECT count(DISTINCT moodle_userid) FROM avisos) AS familias_notificadas,
  COALESCE((SELECT json_agg(f ORDER BY f.usuario) FROM (
      SELECT r.usuario, min(r.nombre) AS nombre, min(r.codigo) AS codigo, min(r.telefono) AS telefono,
             string_agg(r.alumno, ', ' ORDER BY r.alumno) AS hijos, json_agg(r.moodle_userid) AS ids,
             EXISTS (SELECT 1 FROM telegram_vinculos v WHERE v.usuario = r.usuario AND v.rol = 'representante') AS vinculado
      FROM representantes r GROUP BY r.usuario) f), '[]'::json) AS familias,
  COALESCE((SELECT json_agg(x ORDER BY x.creado DESC) FROM (
SELECT id, creado, 'SOL-' || lpad(id::text, 4, '0') AS codigo, alumno, rep_nombre, motivo, estado, decidido_por, moodle_ok,
       tiene_certificado, jsonb_array_length(COALESCE(sesiones, '[]')) AS n_faltas,
       to_char(fecha_inicio, 'DD/MM') || CASE WHEN fecha_fin <> fecha_inicio THEN '–' || to_char(fecha_fin, 'DD/MM') ELSE '' END AS fechas,
       to_char(creado AT TIME ZONE 'America/Guayaquil', 'DD/MM HH24:MI') AS recibida,
       to_char(fecha_decision AT TIME ZONE 'America/Guayaquil', 'DD/MM HH24:MI') AS decidida,
       round(extract(epoch FROM (fecha_decision - creado)) / 60)::int AS minutos
FROM solicitudes ORDER BY creado DESC LIMIT 100) x), '[]'::json) AS solicitudes
`);
  datosSec.alwaysOutputData = true;
  // Estudiantes del curso en Moodle (para la lista de selección de la ficha)
  const alumnosSec = node('Moodle: estudiantes del curso (conector 01)', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `${SELF}/asistencia?curso=9A-2026`, options: { timeout: 30000 },
  }, { onError: 'continueRegularOutput' });
  const htmlSec = code('HTML panel secretaría', `
const CSS = ${JSON.stringify(CSS)};
const FAMILIA_CSS = ${JSON.stringify(FAMILIA_CSS)};
const FAMILIA_JS = ${JSON.stringify(FAMILIA_JS)};
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const d = $('Solicitudes y avisos').first().json;
const alumnosMoodle = ($json.alumnos || []).map(a => ({ id: a.alumno, nombre: a.nombre || ('Alumno ' + a.alumno) }))
  .sort((a, b) => a.nombre.localeCompare(b.nombre));
const rows = d.solicitudes || [];
const color = { pendiente: 'amarillo', aprobada: 'ok', rechazada: 'rojo' };
const n = e => rows.filter(r => r.estado === e).length;
const tiempos = rows.filter(r => r.minutos != null).map(r => r.minutos);
const prom = tiempos.length ? Math.round(tiempos.reduce((a, b) => a + b, 0) / tiempos.length) : null;
const filas = rows.map(r => '<tr><td><b>' + r.codigo + '</b><div class="mut">' + esc(r.recibida) + '</div></td>' +
  '<td>' + esc(r.alumno) + '<div class="mut">' + esc(r.rep_nombre) + '</div></td>' +
  '<td>' + esc(r.fechas) + '<div class="mut">' + r.n_faltas + ' falta(s)</div></td>' +
  '<td>' + esc(r.motivo) + (r.tiene_certificado ? ' 📎' : '') + '</td>' +
  '<td><span class="chip ' + color[r.estado] + '">' + r.estado.toUpperCase() + '</span>' +
  (r.decidido_por ? '<div class="mut">' + esc(r.decidido_por) + (r.minutos != null ? ' · ' + r.minutos + ' min' : '') + '</div>' : '') + '</td>' +
  '<td>' + (r.estado === 'aprobada' ? (r.moodle_ok ? '✅ Justificada' : '⚠️ Revisar') : '–') + '</td></tr>').join('');

// Ficha de representante: nombre, teléfono y estudiantes (lista de Moodle)
const ficha = '<div class="card" style="margin-top:14px" id="familias">' +
  '<div class="row"><span class="name" id="fichaTitulo">Nueva ficha de representante</span>' +
  '<button class="btn" type="button" onclick="nuevaFicha()">＋ Nueva</button></div>' +
  '<p class="mut">Al guardar se genera su <b>enlace personal</b>. Si editas una ficha para agregar otro estudiante, el enlace se mantiene.</p>' +
  '<form id="ficha" class="ficha"><input type="hidden" name="usuario">' +
  '<div><label class="f">Nombre del representante</label><input type="text" name="nombre" placeholder="Ej. Lucía Ruiz" autocomplete="off"></div>' +
  '<div><label class="f">Teléfono (opcional)</label><input type="tel" name="telefono" placeholder="Ej. 0991234567"></div>' +
  '<div style="grid-column:1/-1"><label class="f">Estudiante(s) · lista de Moodle (' + alumnosMoodle.length + ')</label>' +
  '<input type="search" placeholder="Buscar estudiante…" oninput="filtrar(this.value)"></div>' +
  '<div id="listaAlumnos">' + alumnosMoodle.map(a => '<label><input type="checkbox" name="alumno" value="' + a.id + '" data-nombre="' + esc(a.nombre) + '"> ' + esc(a.nombre) + '</label>').join('') + '</div>' +
  '<div style="grid-column:1/-1"><button class="btn pri" type="submit">Guardar y generar enlace</button></div>' +
  '</form></div>';

// Registro de familias: enlace personal de cada representante (se entrega en la matrícula)
const bot = $env.TELEGRAM_BOT_USERNAME || 'ventanilla_unica_bot';
const fams = d.familias || [];
const nVinc = fams.filter(f => f.vinculado).length;
const registro = '<div class="card" style="margin-top:14px"><div class="row"><span class="name">Registro de familias en Telegram</span>' +
  '<span class="mut">' + nVinc + ' de ' + fams.length + ' registradas</span></div>' +
  '<p class="mut">Cada familia recibe su enlace personal (o QR) en la matrícula. Un toque en <b>Iniciar</b> y queda vinculada a su(s) hijo(s): desde ahí recibe los avisos de faltas automáticamente.</p>' +
  '<table><tr><th>Representante</th><th>Estudiante(s)</th><th>Enlace personal</th><th>Estado</th><th></th></tr>' +
  fams.map(f => { const url = 'https://t.me/' + bot + '?start=' + f.codigo;
    return '<tr><td>' + esc(f.nombre) + '<div class="mut">' + esc(f.usuario) + (f.telefono ? ' · ' + esc(f.telefono) : '') + '</div></td><td>' + esc(f.hijos) + '</td>' +
      '<td><a class="link" href="' + url + '" target="_blank">' + esc(url) + '</a><div style="margin-top:4px">' +
      '<button class="btn" type="button" data-url="' + url + '" onclick="copiar(this)">Copiar</button> ' +
      '<button class="btn" type="button" onclick="regenerar(\\'' + esc(f.usuario) + '\\')">↻ Nuevo enlace</button></div></td>' +
      '<td>' + (f.vinculado ? '✅ Registrada' : '⏳ Pendiente') + '</td>' +
      '<td><button class="btn" type="button" data-u="' + esc(f.usuario) + '" data-nombre="' + esc(f.nombre) + '" data-tel="' + esc(f.telefono || '') +
      '" data-ids="' + esc(JSON.stringify(f.ids || [])) + '" onclick="editarFicha(this)">✎ Editar / agregar estudiante</button></td></tr>'; }).join('') + '</table></div>';

const html = '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Ventanilla Única · Secretaría</title>' + CSS +
  '<style>.ok{background:var(--ok)}' + FAMILIA_CSS + '</style></head><body><main>' +
  '<h1>Ventanilla Única · Secretaría</h1><p class="sub">Moodle registra la falta → el sistema avisa a la familia → la IA prepara la justificación → la tutora aprueba → Moodle se actualiza solo.</p>' +
  '<div class="kpis">' +
  '<div class="card kpi"><span class="mut">Faltas notificadas a familias</span><b>' + (d.faltas_notificadas ?? 0) + '</b><span class="mut">' + (d.familias_notificadas ?? 0) + ' familia(s)</span></div>' +
  '<div class="card kpi"><span class="mut">Pendientes</span><b>' + n('pendiente') + '</b></div>' +
  '<div class="card kpi"><span class="mut">Aprobadas</span><b>' + n('aprobada') + '</b></div>' +
  '<div class="card kpi"><span class="mut">Rechazadas</span><b>' + n('rechazada') + '</b></div>' +
  '<div class="card kpi"><span class="mut">Tiempo medio de aprobación</span><b>' + (prom == null ? '–' : prom + ' min') + '</b></div>' +
  '</div><div class="card"><table><tr><th>Solicitud</th><th>Alumno / representante</th><th>Faltas</th><th>Motivo</th><th>Estado</th><th>Moodle</th></tr>' +
  (filas || '<tr><td colspan="6" class="mut">Aún no hay solicitudes.</td></tr>') + '</table></div>' +
  ficha + registro + '<script>' + FAMILIA_JS + '</script></main></body></html>';
return [{ json: { html } }];
`);
  const respSec = respondHtml('Responder HTML secretaría');

  // Guardar ficha / generar enlace nuevo
  const whFam = webhook('POST /webhook/panel/secretaria/familia', 'panel/secretaria/familia');
  const validarFam = code('Validar ficha', `
const b = $json.body || {};
const usuario = String(b.usuario || '').trim().toLowerCase();
if (usuario && !/^rep[0-9]+$/.test(usuario)) return [{ json: { ok: false, error: 'Usuario no válido' } }];
if (b.accion === 'regenerar') {
  if (!usuario) return [{ json: { ok: false, error: 'Falta el usuario' } }];
  return [{ json: { ok: true, accion: 'regenerar', usuario } }];
}
const nombre = String(b.nombre || '').trim().slice(0, 120);
const telefono = String(b.telefono || '').replace(/[^0-9+]/g, '').slice(0, 20);
const alumnos = (Array.isArray(b.alumnos) ? b.alumnos : [])
  .map(a => ({ id: Number(a.id), nombre: String(a.nombre || '').slice(0, 120) })).filter(a => a.id > 0);
if (!nombre) return [{ json: { ok: false, error: 'Falta el nombre del representante' } }];
if (!alumnos.length) return [{ json: { ok: false, error: 'Selecciona al menos un estudiante' } }];
return [{ json: { ok: true, accion: 'guardar', usuario, nombre, telefono, alumnos } }];
`);
  const fichaOk = ifTrue('¿Ficha válida?', '={{ $json.ok }}');
  const esRegenerar = ifTrue('¿Nuevo enlace?', "={{ $json.accion === 'regenerar' }}");
  // Código del enlace: aleatorio (gen_random_uuid), no se puede adivinar
  const regenerar = sql('Generar enlace nuevo', `
WITH n AS MATERIALIZED (SELECT 'f' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 9) AS codigo)
UPDATE representantes r SET codigo = n.codigo      -- un solo código para toda la familia (no uno por fila)
FROM n
WHERE r.usuario = $1
RETURNING r.usuario, r.codigo
`, '={{ [$json.usuario] }}');
  const guardarFam = sql('Guardar ficha', `
WITH datos AS (
  SELECT COALESCE(NULLIF($1, ''), 'rep' || lpad((COALESCE((SELECT max(substring(usuario FROM 4)::int) FROM representantes
         WHERE usuario ~ '^rep[0-9]+$'), 0) + 1)::text, 2, '0')) AS usuario
), cod AS MATERIALIZED (
  SELECT COALESCE((SELECT min(r.codigo) FROM representantes r, datos d WHERE r.usuario = d.usuario),
                  'f' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 9)) AS codigo
), sel AS (
  SELECT a.id, a.nombre FROM json_to_recordset($4::json) AS a(id int, nombre text)
), quitar AS (   -- al editar: los estudiantes desmarcados dejan de estar asociados
  DELETE FROM representantes r USING datos d WHERE r.usuario = d.usuario AND r.moodle_userid NOT IN (SELECT id FROM sel)
)
INSERT INTO representantes (usuario, nombre, telefono, moodle_userid, alumno, codigo)
SELECT d.usuario, $2, NULLIF($3, ''), s.id, s.nombre, c.codigo FROM datos d, cod c, sel s
ON CONFLICT (usuario, moodle_userid) DO UPDATE SET nombre = EXCLUDED.nombre, telefono = EXCLUDED.telefono, alumno = EXCLUDED.alumno
RETURNING usuario, codigo
`, '={{ [$json.usuario, $json.nombre, $json.telefono, JSON.stringify($json.alumnos)] }}');
  const famResp = respondJson('Responder ficha', '={{ JSON.stringify({ ok: true, usuario: $json.usuario, codigo: $json.codigo }) }}');
  const famError = respondJson('Responder error de ficha', '={{ JSON.stringify({ ok: false, error: $json.error }) }}');

  save('04-paneles.json', workflow('04 · Paneles: secretaría (fichas de familias) y DECE',
    [whSec, datosSec, alumnosSec, htmlSec, respSec, whFam, validarFam, fichaOk, esRegenerar, regenerar, guardarFam, famResp, famError,
     whDece, datosDece, htmlDece, respDece],
    [[whSec, datosSec], [datosSec, alumnosSec], [alumnosSec, htmlSec], [htmlSec, respSec],
     [whFam, validarFam], [validarFam, fichaOk], [fichaOk, esRegenerar, 0], [fichaOk, famError, 1],
     [esRegenerar, regenerar, 0], [esRegenerar, guardarFam, 1], [regenerar, famResp], [guardarFam, famResp],
     [whDece, datosDece], [datosDece, htmlDece], [htmlDece, respDece]]));
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers compartidos por 07 y 08 (Telegram y Moodle)
// ─────────────────────────────────────────────────────────────────────────────
const TG = "'https://api.telegram.org/bot' + $env.TELEGRAM_BOT_TOKEN";

// Llama cualquier método de Telegram: el item trae { metodo, payload }
const telegramCall = (name) => node(name, 'n8n-nodes-base.httpRequest', 4.2, {
  method: 'POST', url: `={{ ${TG} + '/' + $json.metodo }}`,
  sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.payload) }}',
  options: { timeout: 15000 },
}, { onError: 'continueRegularOutput' });

// GET a la API REST de Moodle con parámetros (expresiones n8n)
const moodleGet = (name, wsfunction, params, extra = {}) => node(name, 'n8n-nodes-base.httpRequest', 4.2, {
  url: "={{ $env.MOODLE_URL + '/webservice/rest/server.php' }}",
  sendQuery: true,
  queryParameters: { parameters: [
    { name: 'wstoken', value: '={{ $env.MOODLE_TOKEN }}' },
    { name: 'wsfunction', value: wsfunction },
    { name: 'moodlewsrestformat', value: 'json' },
    ...Object.entries(params).map(([name, value]) => ({ name, value })),
  ] },
  options: { timeout: 20000 },
}, extra);

const switchPor = (name, outputs, expr) => node(name, 'n8n-nodes-base.switch', 3.2,
  { mode: 'expression', numberOutputs: outputs, output: expr, options: {} });

// ─────────────────────────────────────────────────────────────────────────────
// 07 · Bot de Telegram (un solo bot para todos):
//   - Representante: justifica faltas (→ 08 Ventanilla Única)
//   - Tutor/a: aprueba o rechaza con un botón (→ 08)
//   - DECE: recibe las alertas del motor de riesgo (03)
// Sin https ni túnel: n8n consulta a Telegram cada 3 s (getUpdates) y reenvía
// cada update a /webhook/telegram. Con https se puede usar el webhook directo.
// ─────────────────────────────────────────────────────────────────────────────
{
  // ── Sondeo ──
  const cada3s = node('Cada 3 segundos', 'n8n-nodes-base.scheduleTrigger', 1.2, {
    rule: { interval: [{ field: 'seconds', secondsInterval: 3 }] },
  });
  const offset = code('¿Bot configurado? + offset', `
if (!$env.TELEGRAM_BOT_TOKEN) return [];          // sin token, no hace nada
const s = $getWorkflowStaticData('global');
return [{ json: { offset: s.offset || 0 } }];
`);
  const getUpdates = node('Telegram: mensajes nuevos', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `={{ ${TG} + '/getUpdates?timeout=0&offset=' + $json.offset }}`, options: { timeout: 10000 },
  });
  const separarUpd = code('Guardar offset + separar', `
const res = $json.result || [];
if (res.length) $getWorkflowStaticData('global').offset = res[res.length - 1].update_id + 1;
return res.map(u => ({ json: u }));
`);
  const reenviar = httpJson('Procesar update', `${SELF}/telegram`, '={{ JSON.stringify($json) }}',
    { options: { timeout: 5000 } });
  reenviar.onError = 'continueRegularOutput';

  // ── Procesar un update ──
  const wh = node('POST /webhook/telegram', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'POST', path: 'telegram', responseMode: 'onReceived', options: {} }, { webhookId: 'eight-pulse-telegram' });
  // Cada update de Telegram se procesa UNA sola vez (dos sondeos pueden cruzarse y traer el mismo)
  const unaVez = sql('¿Ya procesado?', `
WITH ins AS (INSERT INTO telegram_updates (update_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING update_id)
SELECT (SELECT count(*) FROM ins)::int AS nuevo
`, '={{ [Number($json.body.update_id || 0)] }}');
  const leer = code('Leer mensaje', `
if (!Number($json.nuevo)) return [];        // ya se procesó este update: no responder dos veces
const u = $('POST /webhook/telegram').first().json.body || {};
if (u.callback_query) {                     // botón Aprobar / Rechazar
  const c = u.callback_query;
  return [{ json: { chat_id: c.from.id, quien: [c.from.first_name, c.from.last_name].filter(Boolean).join(' '),
    callback: true, texto: '', voz: null, foto: null } }];
}
const m = u.message;
if (!m) return [];
// En grupos solo vale /dece (el grupo recibe las alertas). Lo demás se hace en chat privado con el bot.
if (m.chat.type !== 'private' && !/^\\/dece\\b/i.test(m.text || '')) return [];
const doc = m.document && /^(image\\/|application\\/pdf)/.test(m.document.mime_type || '') ? m.document.file_id : null;
return [{ json: {
  chat_id: m.chat.id,
  quien: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' '),
  callback: false,
  texto: (m.text || m.caption || '').trim(),
  voz: m.voice?.file_id || m.audio?.file_id || null,
  mime: (m.voice?.mime_type || m.audio?.mime_type || 'audio/ogg').split(';')[0],
  foto: m.photo ? m.photo[m.photo.length - 1].file_id : doc,
} }];
`);
  const vinculo = sql('¿Quién es? (vínculo)',
    'SELECT moodle_userid, nombre, rol, usuario FROM telegram_vinculos WHERE chat_id = $1',
    '={{ [$json.chat_id] }}');
  vinculo.alwaysOutputData = true;

  const decidir = code('Decidir', `
const m = $('Leer mensaje').first().json;
const v = $json.rol ? $json : null;
const t = m.texto;
const base = { chat_id: m.chat_id, quien: m.quien, moodle_userid: v?.moodle_userid, nombre: v?.nombre, rol: v?.rol, usuario: v?.usuario };
const r = (accion, extra = {}) => [{ json: { ...base, accion, ...extra } }];
const primer = s => String(s || '').split(' ')[0];

if (m.callback) return r('decision');
if (/^\\/dece\\b/i.test(t)) return r('dece');

// "/start rep07", "/soy tutor9a" o, si aún no está vinculado, solo "est01"
const u = t.match(/^\\/(?:start|soy)\\s+(\\S+)/i)?.[1] || (!v && /^[a-z0-9._-]{3,30}$/i.test(t) ? t : null);
if (u) return r('vincular', { usuario: u.toLowerCase() });

if (!v) return r('responder', { respuesta:
  '👋 ¡Hola! Soy la Ventanilla Única de Eight Academy.\\n\\nPara empezar, escríbeme tu usuario:\\n• Representante: rep + número (ej. rep07)\\n• Tutor/a: tu usuario de Moodle (ej. tutor9a)' });

if (v.rol === 'representante') {
  if ((t && !t.startsWith('/')) || m.foto) return r('ventanilla', { texto: t, foto: m.foto });
  return r('responder', { respuesta: '👋 Hola, ' + primer(v.nombre) + '.\\nPara justificar una falta, cuéntame qué pasó. Por ejemplo:\\n"Mateo faltó el miércoles y jueves por gripe"\\n\\nSi tienes certificado médico, envíame la foto con el mensaje.' });
}
if (v.rol === 'tutor') return r('responder', { respuesta: '👩‍🏫 Aquí te llegarán las justificaciones de tu curso con los botones Aprobar / Rechazar.\\nPanel: http://localhost:5679/webhook/panel/secretaria' });
return r('responder', { respuesta: '🧭 Aquí recibirás las alertas del DECE por faltas reiteradas o límite de faltas.\\nPanel: http://localhost:5679/webhook/panel/dece' });
`);

  // 0 dece · 1 vincular · 2 ventanilla · 3 decisión · 4 responder
  const ruta = switchPor('¿Qué hacer?', 5,
    "={{ ({ dece: 0, vincular: 1, ventanilla: 2, decision: 3 })[$json.accion] ?? 4 }}");

  // DECE
  const guardarDece = sql('Registrar chat del DECE', `
INSERT INTO telegram_dece (chat_id, nombre) VALUES ($1, $2)
ON CONFLICT (chat_id) DO UPDATE SET nombre = EXCLUDED.nombre
RETURNING chat_id
`, '={{ [$json.chat_id, $json.quien] }}');
  const msgDece = code('Mensaje DECE registrado', `
return [{ json: { chat_id: $('Decidir').first().json.chat_id,
  respuesta: '✅ Este chat recibirá las alertas del DECE.' } }];
`);

  // Vincular: ¿representante (base propia) o usuario de Moodle (alumno / tutor / DECE)?
  const esRep = sql('¿Es representante?',
    // El enlace personal trae el código de la familia (?start=f3a9…); "rep07" queda como respaldo para la demo
    'SELECT usuario, nombre, moodle_userid FROM representantes WHERE codigo = $1 OR usuario = $1', '={{ [$json.usuario] }}');
  esRep.alwaysOutputData = true;
  const curso = moodleGet('Moodle: curso', 'core_course_get_courses_by_field',
    { field: 'shortname', value: '9A-2026' });
  const usuarios = moodleGet('Moodle: usuarios del curso', 'core_enrol_get_enrolled_users',
    { courseid: '={{ $json.courses[0].id }}' });
  const resVinculo = code('Resultado del vínculo', `
const d = $('Decidir').first().json;
const reps = $('¿Es representante?').all().map(i => i.json).filter(x => x.usuario);
const users = $input.all().map(i => i.json).filter(x => x && x.id);
if (reps.length) {
  const hijos = reps.map(x => users.find(u => u.id === Number(x.moodle_userid))?.firstname).filter(Boolean);
  return [{ json: { chat_id: d.chat_id, rol: 'representante', usuario: reps[0].usuario, moodle_userid: 0, nombre: reps[0].nombre,
    respuesta: '✅ ¡Listo, ' + reps[0].nombre.split(' ')[0] + '! Quedaste registrado/a como representante de ' + hijos.join(' y ') + '.\\n\\n' +
      'Cuando el colegio registre una falta en el sistema, te avisaré por aquí. Solo responde con el motivo (ej. "tuvo gripe") y, si tienes, la foto del certificado. ' +
      'La tutora lo aprueba desde su celular y queda registrado en el sistema del colegio.' } }];
}
const u = users.find(x => x.username === d.usuario);
if (!u) return [{ json: { chat_id: d.chat_id, rol: '', usuario: d.usuario, moodle_userid: 0, nombre: null,
  respuesta: '🤔 No encontré el usuario "' + d.usuario + '". Revísalo y escríbelo otra vez.' } }];
const roles = (u.roles || []).map(x => x.shortname);
if (roles.includes('student')) return [{ json: { chat_id: d.chat_id, rol: '', usuario: d.usuario, moodle_userid: 0, nombre: null,
  respuesta: '👋 Este canal es para familias, tutores y DECE. Pídele a tu representante que se registre.' } }];
const rol = roles.includes('editingteacher') ? 'tutor' : 'dece';
const nombre = u.fullname || (u.firstname + ' ' + u.lastname);
const textos = {
  tutor: '✅ ¡Listo, ' + u.firstname + '! Quedaste registrado/a como tutor/a.\\nAquí te llegarán las justificaciones de tus estudiantes con los botones Aprobar / Rechazar. Al aprobar, Moodle se actualiza solo.',
  dece: '✅ ¡Listo, ' + u.firstname + '! Quedaste registrado/a en el DECE.\\nAquí recibirás las alertas por faltas reiteradas o por llegar al límite de faltas. Tú decides qué hacer.',
};
return [{ json: { chat_id: d.chat_id, rol, usuario: d.usuario, moodle_userid: u.id, nombre, respuesta: textos[rol] } }];
`);
  const guardarVinculo = sql('Guardar vínculo', `
WITH v AS (
  INSERT INTO telegram_vinculos (chat_id, moodle_userid, nombre, rol, usuario)
  SELECT $1::bigint, NULLIF($2::int, 0), $3, $4, $5 WHERE $4 <> ''
  ON CONFLICT (chat_id) DO UPDATE SET moodle_userid = EXCLUDED.moodle_userid, nombre = EXCLUDED.nombre,
    rol = EXCLUDED.rol, usuario = EXCLUDED.usuario
  RETURNING chat_id
)
INSERT INTO telegram_dece (chat_id, nombre) SELECT $1::bigint, $3 WHERE $4 = 'dece'
ON CONFLICT (chat_id) DO NOTHING
`, '={{ [$json.chat_id, $json.moodle_userid, $json.nombre, $json.rol, $json.usuario] }}');
  guardarVinculo.alwaysOutputData = true;
  const tomarResp = code('Respuesta del vínculo', `return [{ json: $('Resultado del vínculo').first().json }];`);

  // Ventanilla Única (flujo 08): justificación del representante y decisión del tutor
  const ventanilla = httpJson('Ventanilla: nueva solicitud (08)', `${SELF}/ventanilla`,
    '={{ JSON.stringify({ chat_id: $json.chat_id, usuario: $json.usuario, nombre: $json.nombre, texto: $json.texto, foto: $json.foto }) }}',
    { options: { timeout: 120000 } });
  ventanilla.onError = 'continueRegularOutput';
  const decision = httpJson('Ventanilla: decisión del tutor (08)', `${SELF}/ventanilla/decision`,
    "={{ JSON.stringify($('POST /webhook/telegram').first().json.body) }}", { options: { timeout: 60000 } });
  decision.onError = 'continueRegularOutput';

  // Respuesta simple: { chat_id, respuesta } → sendMessage
  const aMensaje = code('Armar mensaje', `
return $input.all().map(i => ({ json: { metodo: 'sendMessage',
  payload: { chat_id: i.json.chat_id, text: String(i.json.respuesta || '') } } }));
`);
  const enviar = telegramCall('Telegram: responder');

  // ── Alertas del DECE por Telegram (lo llama el motor de riesgo 03) ──
  const whDece = node('POST /webhook/telegram/dece', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'POST', path: 'telegram/dece', responseMode: 'onReceived', options: {} }, { webhookId: 'eight-pulse-telegram-dece' });
  const chatsDece = sql('Chats del DECE', 'SELECT chat_id FROM telegram_dece');
  const armarDece = code('Alerta para cada chat', `
if (!$env.TELEGRAM_BOT_TOKEN) return [];
const texto = String($('POST /webhook/telegram/dece').first().json.body?.texto || '').replace(/\\*/g, '');
return $input.all().filter(i => i.json.chat_id).map(i => ({ json: { metodo: 'sendMessage', payload: { chat_id: i.json.chat_id, text: texto } } }));
`);
  const enviarDece = telegramCall('Telegram: alerta al DECE');

  const wf = workflow('07 · Bot de Telegram (representante, tutor, DECE)',
    [cada3s, offset, getUpdates, separarUpd, reenviar,
     wh, unaVez, leer, vinculo, decidir, ruta, guardarDece, msgDece, esRep, curso, usuarios, resVinculo, guardarVinculo, tomarResp,
     ventanilla, decision, aMensaje, enviar,
     whDece, chatsDece, armarDece, enviarDece],
    [[cada3s, offset], [offset, getUpdates], [getUpdates, separarUpd], [separarUpd, reenviar],
     [wh, unaVez], [unaVez, leer], [leer, vinculo], [vinculo, decidir], [decidir, ruta],
     [ruta, guardarDece, 0], [guardarDece, msgDece], [msgDece, aMensaje],
     [ruta, esRep, 1], [esRep, curso], [curso, usuarios], [usuarios, resVinculo], [resVinculo, guardarVinculo],
     [guardarVinculo, tomarResp], [tomarResp, aMensaje],
     [ruta, ventanilla, 2], [ruta, decision, 3], [ruta, aMensaje, 4],
     [aMensaje, enviar],
     [whDece, chatsDece], [chatsDece, armarDece], [armarDece, enviarDece]]);
  // El sondeo corre cada 3 s: no guardamos esas ejecuciones para no llenar el historial
  wf.settings.saveDataSuccessExecution = 'none';
  save('07-telegram.json', wf);
}

// ─────────────────────────────────────────────────────────────────────────────
// 08 · Ventanilla Única: justificación de faltas de punta a punta
//   Representante (Telegram) → IA extrae datos (texto + foto del certificado)
//   → se valida contra Moodle (¿es su hijo? ¿hay faltas esas fechas?) → solicitud
//   → tutor/a aprueba con un botón → Moodle: falta A → E (justificada)
//   → aviso al representante. La IA propone, la persona decide.
// ─────────────────────────────────────────────────────────────────────────────
{
  // ── A. Nueva solicitud ──
  const wh = node('POST /webhook/ventanilla', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'POST', path: 'ventanilla', responseMode: 'lastNode', options: {} }, { webhookId: 'eight-pulse-ventanilla' });
  const hijos = sql('Hijos del representante',
    'SELECT moodle_userid, nombre AS rep_nombre FROM representantes WHERE usuario = $1', '={{ [$json.body.usuario] }}');
  hijos.alwaysOutputData = true;
  const faltas = node('Moodle: faltas del curso (conector 01)', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `${SELF}/asistencia?curso=9A-2026`, options: { timeout: 30000 },
  });
  const traeFoto = ifTrue('¿Trae foto?', "={{ !!$('POST /webhook/ventanilla').first().json.body.foto }}");
  const ubicarFoto = node('Telegram: ubicar foto', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `={{ ${TG} + '/getFile?file_id=' + $('POST /webhook/ventanilla').first().json.body.foto }}`, options: { timeout: 10000 },
  });
  const bajarFoto = node('Telegram: descargar foto', 'n8n-nodes-base.httpRequest', 4.2, {
    url: "={{ 'https://api.telegram.org/file/bot' + $env.TELEGRAM_BOT_TOKEN + '/' + $json.result.file_path }}",
    options: { timeout: 20000, response: { response: { responseFormat: 'file' } } },
  });
  const fotoB64 = code('Foto a base64 (no se guarda)', `
const buf = await this.helpers.getBinaryDataBuffer(0, 'data');
const ruta = $('Telegram: ubicar foto').first().json.result?.file_path || '';
const mime = ruta.endsWith('.pdf') ? 'application/pdf' : ruta.endsWith('.png') ? 'image/png' : 'image/jpeg';
return [{ json: { foto_b64: buf.toString('base64'), foto_mime: mime } }];
`);

  const preparar = code('Preparar extracción', `
// Entrada: { chat_id, usuario (rep), nombre, texto, foto (file_id de Telegram) }
// Modo simulado para pruebas sin IA: { ..., analisis: {...} }
const b = $('POST /webhook/ventanilla').first().json.body;
const reps = $('Hijos del representante').all().map(i => i.json).filter(r => r.moodle_userid);
const asis = $('Moodle: faltas del curso (conector 01)').first().json.alumnos || [];
const hijos = reps.map(r => {
  const a = asis.find(x => x.alumno === Number(r.moodle_userid)) || {};
  return { id: Number(r.moodle_userid), nombre: a.nombre || ('Alumno ' + r.moodle_userid), faltas: a.faltasDetalle || [] };
});
const hoy = new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10);
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const diaDe = f => DIAS[new Date(f + 'T12:00:00Z').getUTCDay()];
const base = { chat_id: b.chat_id, rep_usuario: b.usuario, rep_nombre: reps[0]?.rep_nombre || b.nombre || null,
  texto: b.texto || '', foto_file_id: b.foto || null, hijos, hoy };

if (b.analisis) return [{ json: { ...base, modo: 'simulado', analisis: b.analisis } }];

const contexto = hijos.map(h => '- ' + h.nombre + ': faltas sin justificar el ' +
  (h.faltas.map(f => diaDe(f.fecha) + ' ' + f.fecha).join(', ') || 'ninguna')).join('\\n');
const PROMPT = \`Eres la Ventanilla Única de un colegio en Quito. Un representante (padre, madre o tutor legal)
escribió por Telegram. Hoy es \${diaDe(hoy)} \${hoy} (zona America/Guayaquil).

Sus hijos/as en el colegio y las faltas que Moodle tiene registradas:
\${contexto}

Extrae SOLO lo que el mensaje (y la imagen, si hay) dice. NO inventes nada:
- tipo: "justificacion" (justificar una o varias faltas), "certificado" (pide un certificado),
  "pension" (pregunta por pagos) u "otro".
- estudiante_nombre: el nombre del hijo/a mencionado, o "" si no lo dice.
- fecha_inicio / fecha_fin: YYYY-MM-DD. Resuelve fechas relativas ("ayer", "el lunes", "esta semana")
  contra la fecha de hoy y las faltas registradas. "" si el mensaje no da ninguna pista de fecha.
  Si es un solo día, fecha_fin = fecha_inicio.
- motivo: motivo de la falta en pocas palabras (ej. "gripe", "cita médica", "calamidad doméstica"), o "".
- tiene_certificado_medico: true solo si la imagen es un certificado médico o el mensaje dice que lo adjunta.
- datos_faltantes: lista de lo que falta para tramitarla ("estudiante", "fecha", "motivo").
- respuesta_sugerida: una frase corta y amable para el representante, en español.\`;

const content = [{ type: 'text', text: 'Mensaje del representante: ' + (b.texto || '(sin texto, solo adjunto)') }];
if ($json.foto_b64) {
  const dataUrl = 'data:' + $json.foto_mime + ';base64,' + $json.foto_b64;
  content.push($json.foto_mime === 'application/pdf'
    ? { type: 'file', file: { filename: 'certificado.pdf', file_data: dataUrl } }
    : { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } });
}

const schema = {
  type: 'object',
  properties: {
    tipo: { type: 'string', enum: ['justificacion', 'certificado', 'pension', 'otro'] },
    estudiante_nombre: { type: 'string' }, fecha_inicio: { type: 'string' }, fecha_fin: { type: 'string' },
    motivo: { type: 'string' }, tiene_certificado_medico: { type: 'boolean' },
    datos_faltantes: { type: 'array', items: { type: 'string' } }, respuesta_sugerida: { type: 'string' },
  },
  required: ['tipo', 'estudiante_nombre', 'fecha_inicio', 'fecha_fin', 'motivo', 'tiene_certificado_medico', 'datos_faltantes', 'respuesta_sugerida'],
  additionalProperties: false,
};
const openai = {
  temperature: 0,
  response_format: { type: 'json_schema', json_schema: { name: 'solicitud_ventanilla', strict: true, schema } },
  messages: [{ role: 'system', content: PROMPT }, { role: 'user', content }],
};
return [{ json: { ...base, modo: 'openai', openai } }];
`);

  const usarIA = ifTrue('¿Usar OpenAI?', "={{ $json.modo === 'openai' }}");
  const iaPrincipal = openaiChat('OpenAI: extraer datos', 'Preparar extracción', MODELO, { onError: 'continueRegularOutput' });
  const falloIA = ifTrue('¿Falló el principal?', '={{ !$json.choices }}');
  const iaRespaldo = openaiChat('OpenAI: respaldo', 'Preparar extracción', MODELO_RESPALDO, { onError: 'continueRegularOutput' });

  const validar = code('Validar solicitud (cero alucinación)', `
// La IA propone; aquí se valida contra Moodle. Si falta algo, se pregunta: no se inventa.
const p = $('Preparar extracción').first().json;
let a = null;
if (p.modo === 'simulado') a = p.analisis;
else {
  const msg = $json.choices?.[0]?.message;
  // Sin datos si hubo error, rechazo del modelo o respuesta cortada: se le pide reintentar
  if (msg && !msg.refusal && $json.choices[0].finish_reason === 'stop') { try { a = JSON.parse(msg.content || ''); } catch {} }
}

const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const fmt = f => { const d = new Date(f + 'T12:00:00Z'); return DIAS[d.getUTCDay()] + ' ' + d.getUTCDate() + '/' + (d.getUTCMonth() + 1); };
const norm = s => String(s || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase();
const out = (respuesta, extra = {}) => [{ json: { accion: 'responder', chat_id: p.chat_id, respuesta, analisis: a, ...extra } }];

if (!a) return out('😕 No pude procesar tu mensaje en este momento. Intenta otra vez en unos minutos, por favor.');
if (!p.hijos.length) return out('No encuentro estudiantes asociados a tu usuario. Comunícate con secretaría, por favor.');
if (a.tipo !== 'justificacion') return out(a.tipo === 'otro'
  ? (a.respuesta_sugerida || 'Por aquí puedo ayudarte a justificar faltas. Cuéntame qué día faltó tu hijo/a y por qué.')
  : 'Por ahora por este canal solo tramito justificaciones de faltas. Para ' + (a.tipo === 'pension' ? 'pensiones' : 'certificados') + ', comunícate con secretaría.');

// ¿De qué hijo/a? Debe ser uno de los suyos en Moodle
const n = norm(a.estudiante_nombre);
let hijo = n ? p.hijos.find(h => n.includes(norm(h.nombre).split(' ')[0])) : null;
if (!hijo && p.hijos.length === 1) hijo = p.hijos[0];
if (!hijo) { const conFaltas = p.hijos.filter(h => h.faltas.length); if (conFaltas.length === 1) hijo = conFaltas[0]; }
if (!hijo) return out('¿De cuál de tus hijos/as es la justificación: ' + p.hijos.map(h => h.nombre.split(' ')[0]).join(' o ') + '? Escríbeme de nuevo con su nombre, la fecha y el motivo.');
const nom = hijo.nombre.split(' ')[0];

const pend = hijo.faltas;
if (!pend.length) return out('✅ ' + hijo.nombre + ' no tiene faltas sin justificar en el sistema. No hace falta hacer nada. 🙂');
const lista = pend.map(f => fmt(f.fecha)).join(', ');
// Sin fecha: responde al aviso del colegio → se refiere a todas sus faltas pendientes (la tutora confirma)
if (!a.motivo) return out('📝 ¿Cuál fue el motivo de la falta de ' + nom + '? Escríbeme de nuevo con la fecha y el motivo (ej. "faltó el ' + fmt(pend[0].fecha) + ' por gripe").');

const fi = a.fecha_inicio || pend[0].fecha, ff = a.fecha_inicio ? (a.fecha_fin || a.fecha_inicio) : pend[pend.length - 1].fecha;
const ses = pend.filter(f => f.fecha >= fi && f.fecha <= ff);
if (!ses.length) return out('🤔 No encuentro faltas sin justificar de ' + nom + ' ' + (fi === ff ? 'el ' + fmt(fi) : 'entre el ' + fmt(fi) + ' y el ' + fmt(ff)) +
  '. En el sistema tiene faltas el ' + lista + '. ¿Me confirmas la fecha?');

return [{ json: { accion: 'crear', chat_id: p.chat_id, rep_usuario: p.rep_usuario, rep_nombre: p.rep_nombre,
  moodle_userid: hijo.id, alumno: hijo.nombre, fecha_inicio: ses[0].fecha, fecha_fin: ses[ses.length - 1].fecha,
  motivo: a.motivo, tiene_certificado: !!a.tiene_certificado_medico, certificado_file_id: p.foto_file_id,
  sesiones: ses, fechas_txt: ses.map(f => fmt(f.fecha)).join(', '), mensaje_original: p.texto, analisis: a } }];
`);

  const crear = ifTrue('¿Crear solicitud?', "={{ $json.accion === 'crear' }}");
  const guardar = sql('Guardar solicitud', `
INSERT INTO solicitudes (rep_usuario, rep_nombre, rep_chat_id, moodle_userid, alumno, fecha_inicio, fecha_fin, motivo,
  tiene_certificado, certificado_file_id, sesiones, mensaje_original)
VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8, $9, NULLIF($10, ''), $11::jsonb, $12)
RETURNING id
`, '={{ [$json.rep_usuario, $json.rep_nombre, $json.chat_id, $json.moodle_userid, $json.alumno, $json.fecha_inicio, $json.fecha_fin, $json.motivo, $json.tiene_certificado, $json.certificado_file_id || "", JSON.stringify($json.sesiones), $json.mensaje_original] }}');
  const tutores = sql('Tutores (Telegram)', "SELECT chat_id FROM telegram_vinculos WHERE rol = 'tutor'");
  tutores.alwaysOutputData = true;
  const mensajes = code('Mensajes: representante y tutor', `
const s = $('Validar solicitud (cero alucinación)').first().json;
const id = $('Guardar solicitud').first().json.id;
const cod = 'SOL-' + String(id).padStart(4, '0');
const chats = $input.all().map(i => i.json.chat_id).filter(Boolean);
const m = [];
m.push({ metodo: 'sendMessage', payload: { chat_id: s.chat_id, text:
  '📨 Recibido. Solicitud ' + cod + '\\n\\nEstudiante: ' + s.alumno + '\\nFaltas: ' + s.fechas_txt + '\\nMotivo: ' + s.motivo +
  (s.certificado_file_id ? '\\nCertificado: adjunto 📎' : '') + '\\n\\nLa envié a la tutora para su aprobación. Te aviso apenas responda.' } });
// Un PDF se reenvía como documento (Telegram rechaza un PDF enviado como foto)
let esPdf = false;
try { esPdf = $('Foto a base64 (no se guarda)').first().json.foto_mime === 'application/pdf'; } catch {}
for (const t of chats) {
  if (s.certificado_file_id) m.push(esPdf
    ? { metodo: 'sendDocument', payload: { chat_id: t, document: s.certificado_file_id, caption: '📎 Certificado (PDF) de ' + cod } }
    : { metodo: 'sendPhoto', payload: { chat_id: t, photo: s.certificado_file_id, caption: '📎 Adjunto de ' + cod } });
  m.push({ metodo: 'sendMessage', payload: { chat_id: t,
    text: '📝 Nueva justificación ' + cod + '\\n\\nEstudiante: ' + s.alumno + '\\nRepresentante: ' + (s.rep_nombre || '') +
      '\\nFaltas: ' + s.fechas_txt + '\\nMotivo: ' + s.motivo + '\\nCertificado médico: ' + (s.tiene_certificado ? 'sí' : 'no') +
      '\\n\\nMensaje: "' + (s.mensaje_original || '') + '"\\n\\n🤖 La IA preparó estos datos. Tú decides:',
    reply_markup: { inline_keyboard: [[{ text: '✅ Aprobar', callback_data: 'aprobar:' + id }, { text: '❌ Rechazar', callback_data: 'rechazar:' + id }]] } } });
}
return m.map(x => ({ json: { ...x, codigo: cod, id } }));
`);
  const respuestaSimple = code('Mensaje al representante', `
return [{ json: { metodo: 'sendMessage', payload: { chat_id: $json.chat_id, text: $json.respuesta } } }];
`);
  const enviar = telegramCall('Telegram: enviar');
  const resultado = code('Resultado', `
const v = $('Validar solicitud (cero alucinación)').first().json;
let codigo = null;
try { codigo = $('Mensajes: representante y tutor').first().json.codigo; } catch {}
return [{ json: { ok: true, accion: v.accion, codigo, respuesta: v.respuesta || null, alumno: v.alumno || null,
  fechas: v.fechas_txt || null, motivo: v.motivo || null, analisis_ia: v.analisis, mensajes: $input.all().length } }];
`);

  // ── B. Decisión del tutor (botón) ──
  const whDec = node('POST /webhook/ventanilla/decision', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'POST', path: 'ventanilla/decision', responseMode: 'lastNode', options: {} }, { webhookId: 'eight-pulse-ventanilla-decision' });
  const leerDec = code('Leer decisión', `
const c = $json.body?.callback_query;
if (!c) throw new Error('Falta callback_query');
const [accion, id] = String(c.data || '').split(':');
return [{ json: { accion, id: Number(id), tutor_chat: c.from.id, callback_id: c.id,
  msg_chat: c.message?.chat?.id, msg_id: c.message?.message_id } }];
`);
  const buscarSol = sql('Solicitud + tutor', `
SELECT s.*, (SELECT row_to_json(v) FROM telegram_vinculos v WHERE v.chat_id = $2 AND v.rol = 'tutor') AS tutor
FROM solicitudes s WHERE s.id = $1
`, '={{ [$json.id, $json.tutor_chat] }}');
  buscarSol.alwaysOutputData = true;
  const validarDec = code('Validar decisión', `
const d = $('Leer decisión').first().json;
const s = $json;
const negar = text => [{ json: { valida: false, s, mensajes: [{ metodo: 'answerCallbackQuery', payload: { callback_query_id: d.callback_id, text, show_alert: true } }] } }];
if (!s.id) return negar('No encuentro esa solicitud.');
if (!s.tutor) return negar('Solo un/a tutor/a registrado/a puede decidir.');
if (s.estado !== 'pendiente') return negar('Esta solicitud ya fue ' + s.estado + '.');
if (!['aprobar', 'rechazar'].includes(d.accion)) return negar('Acción no válida.');
return [{ json: { valida: true, aprobar: d.accion === 'aprobar', s } }];
`);
  const valida = ifTrue('¿Decisión válida?', '={{ $json.valida }}');
  const soloAviso = code('Aviso al tutor', `return $json.mensajes.map(m => ({ json: m }));`);
  const aprobar = ifTrue('¿Aprobar?', '={{ $json.aprobar }}');
  const porSesion = code('Una falta por item', `
const s = $json.s;
return (s.sesiones || []).map(f => ({ json: { sessionid: f.sessionid, studentid: s.moodle_userid,
  takenbyid: s.tutor.moodle_userid, statusid: f.statusid, statusset: f.statusset || 0 } }));
`);
  const moodleJustificar = moodleGet('Moodle: marcar falta como justificada (E)', 'mod_attendance_update_user_status', {
    sessionid: '={{ $json.sessionid }}', studentid: '={{ $json.studentid }}', takenbyid: '={{ $json.takenbyid }}',
    statusid: '={{ $json.statusid }}', statusset: '={{ $json.statusset }}',
  }, { onError: 'continueRegularOutput' });
  // Moodle responde "OK" (un string JSON): leerlo como texto
  moodleJustificar.parameters.options.response = { response: { responseFormat: 'text' } };
  const moodleOk = code('¿Moodle OK?', `
const r = $input.all().map(i => i.json);
const ok = r.length > 0 && r.every(x => { const t = typeof x.data === 'string' ? x.data : JSON.stringify(x); return t.includes('OK') && !/exception|errorcode|"error"/.test(t); });
return [{ json: { moodle_ok: ok, detalle: r } }];
`);
  const actualizar = sql('Actualizar solicitud', `
UPDATE solicitudes SET estado = $2, decidido_por = $3, fecha_decision = now(), moodle_ok = $4
WHERE id = $1 AND estado = 'pendiente'
RETURNING id
`, "={{ [$('Validar decisión').first().json.s.id, $('Validar decisión').first().json.aprobar ? 'aprobada' : 'rechazada', $('Validar decisión').first().json.s.tutor.nombre, $json.moodle_ok ?? null] }}");
  const notificar = code('Notificar a todos', `
const v = $('Validar decisión').first().json;
const d = $('Leer decisión').first().json;
const s = v.s;
let moodleOk = null;
try { moodleOk = $('¿Moodle OK?').first().json.moodle_ok; } catch {}
const cod = 'SOL-' + String(s.id).padStart(4, '0');
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const fmt = f => { const x = new Date(String(f).slice(0, 10) + 'T12:00:00Z'); return DIAS[x.getUTCDay()] + ' ' + x.getUTCDate() + '/' + (x.getUTCMonth() + 1); };
const fechas = (s.sesiones || []).map(f => fmt(f.fecha)).join(', ');
const tutor = s.tutor.nombre;
const m = [];
if (v.aprobar) {
  m.push({ metodo: 'answerCallbackQuery', payload: { callback_query_id: d.callback_id,
    text: moodleOk ? '✅ Aprobada y registrada en Moodle' : '⚠️ Aprobada, pero Moodle no respondió: revisar en secretaría', show_alert: !moodleOk } });
  if (d.msg_chat) m.push({ metodo: 'editMessageText', payload: { chat_id: d.msg_chat, message_id: d.msg_id,
    text: '✅ APROBADA por ' + tutor + '\\n' + cod + ' · ' + s.alumno + '\\nFaltas: ' + fechas + ' · ' + s.motivo +
      (moodleOk ? '\\n\\nMoodle: faltas marcadas como justificadas.' : '\\n\\n⚠️ Moodle no se actualizó.') } });
  if (s.rep_chat_id) m.push({ metodo: 'sendMessage', payload: { chat_id: s.rep_chat_id,
    text: '✅ Tu justificación ' + cod + ' fue aprobada por ' + tutor + '.\\n\\nLas faltas de ' + s.alumno.split(' ')[0] + ' del ' + fechas +
      ' ya figuran como justificadas en el sistema del colegio. ¡Gracias!' } });
} else {
  m.push({ metodo: 'answerCallbackQuery', payload: { callback_query_id: d.callback_id, text: 'Solicitud rechazada' } });
  if (d.msg_chat) m.push({ metodo: 'editMessageText', payload: { chat_id: d.msg_chat, message_id: d.msg_id,
    text: '❌ RECHAZADA por ' + tutor + '\\n' + cod + ' · ' + s.alumno + '\\nFaltas: ' + fechas + ' · ' + s.motivo } });
  if (s.rep_chat_id) m.push({ metodo: 'sendMessage', payload: { chat_id: s.rep_chat_id,
    text: '❌ Tu justificación ' + cod + ' no fue aprobada por ' + tutor + '. Si necesitas más información, comunícate con la tutora o con secretaría.' } });
}
return m.map(x => ({ json: x }));
`);
  const enviarDec = telegramCall('Telegram: avisos de la decisión');
  const resultadoDec = code('Resultado de la decisión', `
const v = $('Validar decisión').first().json;
let moodle_ok = null;
try { moodle_ok = $('¿Moodle OK?').first().json.moodle_ok; } catch {}
let moodle_detalle = null;
try { moodle_detalle = $('¿Moodle OK?').first().json.detalle; } catch {}
return [{ json: { ok: v.valida, solicitud: v.s?.id, estado: v.valida ? (v.aprobar ? 'aprobada' : 'rechazada') : v.s?.estado, moodle_ok, moodle_detalle } }];
`);

  // ¿Re-evaluar riesgo tras la justificación? (las faltas E ya no cuentan)
  const reevaluar = httpJson('Re-evaluar riesgo (03)', `${SELF}/riesgo`,
    "={{ JSON.stringify({ moodle_userid: $('Validar decisión').first().json.s.moodle_userid, nombre: $('Validar decisión').first().json.s.alumno, curso: '9A-2026' }) }}",
    { options: { timeout: 30000 } });
  reevaluar.onError = 'continueRegularOutput';
  reevaluar.executeOnce = true;

  save('08-ventanilla-unica.json', workflow('08 · Ventanilla Única: justificación de faltas → Moodle',
    [wh, hijos, faltas, traeFoto, ubicarFoto, bajarFoto, fotoB64, preparar, usarIA, iaPrincipal, falloIA, iaRespaldo, validar,
     crear, guardar, tutores, mensajes, respuestaSimple, enviar, resultado,
     whDec, leerDec, buscarSol, validarDec, valida, soloAviso, aprobar, porSesion, moodleJustificar, moodleOk, actualizar,
     notificar, enviarDec, reevaluar, resultadoDec],
    [[wh, hijos], [hijos, faltas], [faltas, traeFoto],
     [traeFoto, ubicarFoto, 0], [ubicarFoto, bajarFoto], [bajarFoto, fotoB64], [fotoB64, preparar], [traeFoto, preparar, 1],
     [preparar, usarIA], [usarIA, iaPrincipal, 0], [usarIA, validar, 1],
     [iaPrincipal, falloIA], [falloIA, iaRespaldo, 0], [falloIA, validar, 1], [iaRespaldo, validar],
     [validar, crear], [crear, guardar, 0], [guardar, tutores], [tutores, mensajes], [mensajes, enviar],
     [crear, respuestaSimple, 1], [respuestaSimple, enviar], [enviar, resultado],
     [whDec, leerDec], [leerDec, buscarSol], [buscarSol, validarDec], [validarDec, valida],
     [valida, aprobar, 0], [valida, soloAviso, 1], [soloAviso, enviarDec],
     [aprobar, porSesion, 0], [porSesion, moodleJustificar], [moodleJustificar, moodleOk], [moodleOk, actualizar],
     [aprobar, actualizar, 1], [actualizar, notificar], [notificar, enviarDec], [enviarDec, reevaluar], [reevaluar, resultadoDec]]));
}

// ─────────────────────────────────────────────────────────────────────────────
// 05 · Detector de faltas: Moodle registra la falta → el sistema avisa a la familia
//      y pide la justificación; luego evalúa el riesgo (03) de cada alumno con faltas.
//      Cada minuto (detecta las faltas apenas la tutora las marca en Moodle) o a mano: POST /webhook/barrido
// ─────────────────────────────────────────────────────────────────────────────
{
  // Revisa Moodle cada minuto: la tutora marca "Ausente" y en menos de un minuto la familia recibe el aviso.
  // (Cada falta se avisa una sola vez; las alertas al DECE no se repiten el mismo día.)
  const cron = node('Cada minuto (Moodle)', 'n8n-nodes-base.scheduleTrigger', 1.2, {
    rule: { interval: [{ field: 'minutes', minutesInterval: 1 }] },
  });
  const manual = node('POST /webhook/barrido', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'POST', path: 'barrido', responseMode: 'lastNode', options: {} }, { webhookId: 'eight-pulse-barrido' });
  const asistencia = node('Moodle: faltas del curso (conector 01)', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `${SELF}/asistencia?curso=9A-2026`, options: { timeout: 30000 },
  });

  // Rama A: avisar a las familias (una sola vez por falta)
  const vinculos = sql('Representantes con Telegram', `
SELECT r.moodle_userid, r.nombre AS rep_nombre, v.chat_id
FROM representantes r JOIN telegram_vinculos v ON v.usuario = r.usuario AND v.rol = 'representante'
`);
  vinculos.alwaysOutputData = true;
  const avisados = sql('Faltas ya notificadas', 'SELECT moodle_userid, sessionid FROM avisos');
  avisados.alwaysOutputData = true;
  avisados.executeOnce = true;
  const nuevos = code('Avisos nuevos a familias', `
const alumnos = $('Moodle: faltas del curso (conector 01)').first().json.alumnos || [];
const reps = $('Representantes con Telegram').all().map(i => i.json).filter(r => r.chat_id);
const ya = new Set($('Faltas ya notificadas').all().map(i => i.json).filter(x => x.sessionid).map(x => x.moodle_userid + ':' + x.sessionid));
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const fmt = f => { const d = new Date(f + 'T12:00:00Z'); return DIAS[d.getUTCDay()] + ' ' + d.getUTCDate() + '/' + (d.getUTCMonth() + 1); };
const out = [];
for (const a of alumnos) {
  const pend = a.faltasDetalle || [];
  const nuevas = pend.filter(f => !ya.has(a.alumno + ':' + f.sessionid));
  if (!nuevas.length) continue;
  for (const r of reps.filter(r => Number(r.moodle_userid) === a.alumno)) {
    out.push({ json: { moodle_userid: a.alumno, chat_id: r.chat_id, faltas: nuevas.map(f => ({ sessionid: f.sessionid, fecha: f.fecha })),
      metodo: 'sendMessage', payload: { chat_id: r.chat_id, text:
        '📋 Hola, ' + String(r.rep_nombre).split(' ')[0] + '. Le escribe la Ventanilla Única de Eight Academy.\\n\\n' +
        'En el sistema del colegio, ' + a.nombre + ' tiene ' + (pend.length === 1 ? 'una falta sin justificar' : pend.length + ' faltas sin justificar') + ':\\n' +
        pend.map(f => '• ' + fmt(f.fecha)).join('\\n') +
        '\\n\\n¿Nos cuenta el motivo? Responda a este mensaje (por ejemplo: "tuvo gripe") y, si tiene, envíe la foto del certificado. ' +
        'La tutora lo revisará y quedará registrado en el sistema.' } } });
  }
}
return out;
`);
  const enviarAvisos = telegramCall('Telegram: avisar a la familia');
  const enviados = code('¿Se envió?', `
const src = $('Avisos nuevos a familias').all();
return $input.all().map((it, i) => ({ json: { ok: !!it.json.ok, moodle_userid: src[i].json.moodle_userid,
  chat_id: src[i].json.chat_id, faltas: src[i].json.faltas } })).filter(x => x.json.ok);
`);
  const registrar = sql('Registrar avisos', `
INSERT INTO avisos (moodle_userid, sessionid, fecha, rep_chat_id)
SELECT $1, f.sessionid, f.fecha::date, $2 FROM json_to_recordset($3::json) AS f(sessionid int, fecha text)
ON CONFLICT DO NOTHING
`, '={{ [$json.moodle_userid, $json.chat_id, JSON.stringify($json.faltas)] }}');

  // Rama B: evaluar riesgo de cada alumno con faltas (alertas al DECE)
  const separar = code('Alumnos con faltas', `
return ($json.alumnos || []).filter(a => (a.faltas || 0) + (a.justificadas || 0) > 0)
  .map(a => ({ json: { moodle_userid: a.alumno, nombre: a.nombre, curso: '9A-2026' } }));
`);
  const evaluar = httpJson('Evaluar riesgo (03)', `${SELF}/riesgo`, '={{ JSON.stringify($json) }}');
  const resumen = code('Resumen', `
const r = $input.all().map(i => i.json);
let avisos = [];
try { avisos = $('¿Se envió?').all().map(i => i.json); } catch {}
return [{ json: {
  familias_notificadas: avisos.length,
  faltas_notificadas: avisos.reduce((n, a) => n + a.faltas.length, 0),
  alumnos_con_faltas: r.length,
  alertas_dece: r.filter(x => (x.alertas || []).length).map(x => ({ nombre: x.nombre, niveles: x.alertas.map(a => a.nivel) })),
} }];
`);

  const wf05 = (workflow('05 · Detector de faltas → aviso a la familia + DECE',
    [cron, manual, asistencia, vinculos, avisados, nuevos, enviarAvisos, enviados, registrar, separar, evaluar, resumen],
    [[cron, asistencia], [manual, asistencia], [asistencia, vinculos], [asistencia, separar],
     [vinculos, avisados], [avisados, nuevos], [nuevos, enviarAvisos], [enviarAvisos, enviados], [enviados, registrar],
     [separar, evaluar], [evaluar, resumen]]));
  // corre cada minuto: no guardar las ejecuciones exitosas
  wf05.settings.saveDataSuccessExecution = 'none';
  save('05-detector-faltas.json', wf05);
}
