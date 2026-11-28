// Genera los flujos de n8n de Eight Pulse en workflows/*.json
// Uso: node src/build-workflows.js
// Los JSON se generan desde aquí: no editarlos a mano.

import { readFileSync, writeFileSync } from 'node:fs';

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
  :root{color-scheme:light;--bg:#f4f1ea;--card:#fff;--ink:#1f2a37;--mut:#5f6b7a;--line:#e3ddd0;--azul:#1e3a5f;--azul2:#2c5282;--oro:#d4a017;
        --rojo:#c0392b;--naranja:#d9730d;--amarillo:#b7950b;--ok:#2e7d4f}
  *{box-sizing:border-box}body{margin:0;font:15px/1.55 "Nunito","Segoe UI",system-ui,sans-serif;background:var(--bg);color:var(--ink)}
  .top{background:linear-gradient(135deg,var(--azul),var(--azul2));color:#fff;border-bottom:4px solid var(--oro)}
  .top .in{max-width:1040px;margin:0 auto;padding:18px 20px;display:flex;align-items:center;gap:16px}
  .escudo{width:52px;height:52px;flex:none;border-radius:12px;background:#fff;display:grid;place-items:center;font-size:28px;box-shadow:0 2px 6px rgba(0,0,0,.2)}
  .top .inst{font-size:12px;letter-spacing:.08em;text-transform:uppercase;opacity:.85}
  .top h1{color:#fff;font-size:24px;margin:2px 0 0;font-weight:800}
  .top .curso{margin-left:auto;text-align:right;font-size:13px;opacity:.9}
  .top .curso b{display:block;font-size:15px;color:var(--oro)}
  main{max-width:1040px;margin:0 auto;padding:22px 20px 60px}
  .sub{color:var(--mut);margin:0 0 22px;padding:12px 16px;background:#fffaf0;border:1px solid #f0e2bd;border-left:4px solid var(--oro);border-radius:10px}
  .grid{display:grid;gap:14px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px 20px;box-shadow:0 1px 3px rgba(31,42,55,.06)}
  .chip{display:inline-block;font-size:11px;font-weight:800;letter-spacing:.04em;padding:3px 10px;border-radius:99px;color:#fff}
  .rojo{background:var(--rojo)}.naranja{background:var(--naranja)}.amarillo{background:var(--amarillo)}
  .row{display:flex;justify-content:space-between;gap:12px;align-items:baseline;flex-wrap:wrap}
  .name{font-weight:800;font-size:17px;color:var(--azul)}.mut{color:var(--mut);font-size:13px}
  .q{margin-top:10px;padding:10px 14px;border-left:4px solid var(--oro);background:#fffaf0;border-radius:0 8px 8px 0;color:var(--ink)}
  .bars{display:flex;gap:4px;align-items:flex-end;height:40px;margin-top:8px}
  .bars span{width:16px;border-radius:4px 4px 0 0;background:var(--azul2);opacity:.75}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px;margin-bottom:16px}
  .kpi{border-top:4px solid var(--azul2)}.kpi b{display:block;font-size:32px;font-weight:800;color:var(--azul);line-height:1.2;margin-top:4px}
  .kpi:nth-child(1){border-top-color:var(--oro)}.kpi:nth-child(2){border-top-color:var(--amarillo)}
  .kpi:nth-child(3){border-top-color:var(--ok)}.kpi:nth-child(4){border-top-color:var(--rojo)}.kpi:nth-child(5){border-top-color:var(--azul2)}
  .empty{color:var(--mut);text-align:center;padding:40px}
  table{width:100%;border-collapse:collapse}
  th{text-align:left;padding:10px 8px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--azul);background:#eef2f7;border-bottom:2px solid #d5deea}
  td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--line);vertical-align:top}
  tr:hover td{background:#faf8f3}
  h2.sec{font-size:15px;color:var(--azul);margin:26px 0 10px;text-transform:uppercase;letter-spacing:.06em}
</style>`;
  // Encabezado institucional común a los paneles (colegio ficticio de la demo)
  const TOP = (icono, titulo) => `<header class="top"><div class="in"><div class="escudo">${icono}</div>` +
    `<div><div class="inst">Unidad Educativa · demo (ficticia)</div><h1>${titulo}</h1></div>` +
    `<div class="curso">Curso<b>9.º EGB "A" · 2026</b></div></div></header>`;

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
const html = '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Ventanilla Única · DECE</title>' + CSS + '</head><body>' + ${JSON.stringify(TOP('🧭', 'DECE · Alertas por faltas'))} + '<main>' +
  '<p class="sub">Alertas por faltas de los últimos 7 días: límite superado o faltas reiteradas sin justificar. Tú decides qué hacer.</p>' +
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
.btn{display:inline-block;border:1px solid #cfd8e3;background:#fff;color:var(--azul);border-radius:8px;padding:5px 12px;font-size:13px;font-weight:700;cursor:pointer}
.btn:hover{background:#eef2f7}
.btn.pri{background:var(--azul);border-color:var(--azul);color:#fff;font-weight:800;padding:10px 20px;font-size:14px}
.btn.pri:hover{background:var(--azul2)}
.ficha{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:8px}.ficha label.f{display:block;font-size:13px;font-weight:700;color:var(--azul);margin-bottom:4px}
.ficha input[type=text],.ficha input[type=tel],.ficha input[type=search]{width:100%;padding:10px 12px;border:1px solid #cfd8e3;border-radius:8px;background:#fbfcfe;color:var(--ink);font:inherit}
.ficha input:focus{outline:2px solid var(--oro);border-color:var(--oro)}
#listaAlumnos{grid-column:1/-1;max-height:240px;overflow:auto;border:1px solid var(--line);border-radius:10px;padding:10px;background:#fcfbf8;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:4px}
#listaAlumnos label{display:flex;gap:8px;align-items:center;font-size:14px;cursor:pointer;padding:4px 8px;border-radius:6px}
#listaAlumnos label:hover{background:#eef2f7}#listaAlumnos input{accent-color:var(--azul)}
.link{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all;color:var(--azul2)}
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
  '<style>.ok{background:var(--ok)}' + FAMILIA_CSS + '</style></head><body>' + ${JSON.stringify(TOP('🏫', 'Ventanilla Única · Secretaría'))} + '<main>' +
  '<p class="sub">📋 Moodle registra la falta → el sistema avisa a la familia → la IA prepara la justificación → la tutora aprueba → Moodle se actualiza solo.</p>' +
  '<div class="kpis">' +
  '<div class="card kpi"><span class="mut">🔔 Faltas notificadas a familias</span><b>' + (d.faltas_notificadas ?? 0) + '</b><span class="mut">' + (d.familias_notificadas ?? 0) + ' familia(s)</span></div>' +
  '<div class="card kpi"><span class="mut">⏳ Pendientes</span><b>' + n('pendiente') + '</b></div>' +
  '<div class="card kpi"><span class="mut">✅ Aprobadas</span><b>' + n('aprobada') + '</b></div>' +
  '<div class="card kpi"><span class="mut">❌ Rechazadas</span><b>' + n('rechazada') + '</b></div>' +
  '<div class="card kpi"><span class="mut">⏱️ Tiempo medio de aprobación</span><b>' + (prom == null ? '–' : prom + ' min') + '</b></div>' +
  '</div><h2 class="sec">📝 Solicitudes de justificación</h2><div class="card"><table><tr><th>Solicitud</th><th>Alumno / representante</th><th>Faltas</th><th>Motivo</th><th>Estado</th><th>Moodle</th></tr>' +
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
  if (m.foto) return r('ventanilla', { texto: t, foto: m.foto });          // certificado → Ventanilla (08)
  if (t && !t.startsWith('/')) return r('consulta', { texto: t });         // texto → 10 decide: pregunta o justificación
  return r('responder', { respuesta: '👋 Hola, ' + primer(v.nombre) + '.\\nPuedes preguntarme por sus notas, tareas o asistencia (ej. "¿Cómo va Mateo en sus notas?").\\nPara justificar una falta, cuéntame qué pasó. Por ejemplo:\\n"Mateo faltó el miércoles y jueves por gripe"\\n\\nSi tienes certificado médico, envíame la foto con el mensaje.' });
}
if (v.rol === 'tutor') return r('responder', { respuesta: '👩‍🏫 Aquí te llegarán las justificaciones de tu curso con los botones Aprobar / Rechazar.\\nPanel: http://localhost:5679/webhook/panel/secretaria' });
return r('responder', { respuesta: '🧭 Aquí recibirás las alertas del DECE por faltas reiteradas o límite de faltas.\\nPanel: http://localhost:5679/webhook/panel/dece' });
`);

  // 0 dece · 1 vincular · 2 ventanilla · 3 decisión · 4 responder · 5 consulta
  const ruta = switchPor('¿Qué hacer?', 6,
    "={{ ({ dece: 0, vincular: 1, ventanilla: 2, decision: 3, consulta: 5 })[$json.accion] ?? 4 }}");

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
  // Consulta del representante (10): notas, tareas, asistencia… o, si es una justificación, la pasa a la Ventanilla
  const consulta = httpJson('Consulta de la familia (10)', `${SELF}/consulta`,
    '={{ JSON.stringify({ chat_id: $json.chat_id, texto: $json.texto }) }}',
    { sendHeaders: true, headerParameters: { parameters: [{ name: 'x-pulse-interno', value: '={{ $env.PULSE_INTERNAL_TOKEN || "" }}' }] }, options: { timeout: 120000 } });
  consulta.onError = 'continueRegularOutput';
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
     ventanilla, decision, consulta, aMensaje, enviar,
     whDece, chatsDece, armarDece, enviarDece],
    [[cada3s, offset], [offset, getUpdates], [getUpdates, separarUpd], [separarUpd, reenviar],
     [wh, unaVez], [unaVez, leer], [leer, vinculo], [vinculo, decidir], [decidir, ruta],
     [ruta, guardarDece, 0], [guardarDece, msgDece], [msgDece, aMensaje],
     [ruta, esRep, 1], [esRep, curso], [curso, usuarios], [usuarios, resVinculo], [resVinculo, guardarVinculo],
     [guardarVinculo, tomarResp], [tomarResp, aMensaje],
     [ruta, ventanilla, 2], [ruta, decision, 3], [ruta, aMensaje, 4], [ruta, consulta, 5],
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

// ═════════════════════════════════════════════════════════════════════════════
// BOT DE CONSULTAS (Carlos) · bot aparte, con su propio token
//   09 · Bot de consultas (Telegram) → 10 · Consulta de padres → 11 · Conector con detalle por día
//   No toca el bot de avisos ni el flujo de justificación (01, 03, 04, 05, 07, 08).
// ═════════════════════════════════════════════════════════════════════════════
const TGC = "'https://api.telegram.org/bot' + $env.TELEGRAM_CONSULTAS_TOKEN";
const telegramCallC = (name) => node(name, 'n8n-nodes-base.httpRequest', 4.2, {
  method: 'POST', url: `={{ ${TGC} + '/' + $json.metodo }}`,
  sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.payload) }}',
  options: { timeout: 15000 },
}, { onError: 'continueRegularOutput' });
const INTERNO = { sendHeaders: true, headerParameters: { parameters: [{ name: 'x-pulse-interno', value: '={{ $env.PULSE_INTERNAL_TOKEN || "" }}' }] } };

// ─────────────────────────────────────────────────────────────────────────────
// 11 · Conector Moodle con detalle por día (para el bot de consultas)
//   Copia del conector 01 con más campos (sesiones, presentes, %, detalle). El 01 del E2E no se toca.
// ─────────────────────────────────────────────────────────────────────────────
{
  const w = JSON.parse(readFileSync(new URL('../workflows/01-conector-moodle-asistencia.json', import.meta.url), 'utf8'));
  delete w.id; delete w.versionId; delete w.meta; delete w.active; delete w.pinData;
  w.name = '11 · Conector Moodle con detalle por día (consultas)';
  const wh = w.nodes.find(n => n.type === 'n8n-nodes-base.webhook');
  wh.parameters.path = 'consulta/asistencia';
  wh.webhookId = 'eight-pulse-consulta-asistencia';
  w.nodes.find(n => n.name === 'Normalizar (formato común)').parameters.jsCode = "// Formato común del conector: { alumno, nombre, fecha, estado }\n// El motor de riesgo solo conoce este formato: cambiar Moodle por Runachay = cambiar este flujo.\n// Cada sesión de asistencia llega como un item\nconst sesiones = $input.all().map(i => i.json).filter(s => s && s.attendance_log);\nconst MAPA = { P: 'presente', A: 'falta', L: 'atraso', E: 'justificada' };\nconst filas = [];\nfor (const s of sesiones) {\n  const estados = Object.fromEntries((s.statuses || []).map(x => [String(x.id), x.acronym]));\n  const idJustificada = (s.statuses || []).find(x => x.acronym === 'E')?.id;\n  const nombres = Object.fromEntries((s.users || []).map(u => [u.id, `${u.firstname} ${u.lastname}`]));\n  const fecha = new Date((s.sessdate - 5 * 3600) * 1000).toISOString().slice(0, 10);\n  for (const log of (s.attendance_log || [])) {\n    filas.push({\n      alumno: log.studentid,\n      nombre: nombres[log.studentid] || null,\n      fecha,\n      estado: MAPA[estados[String(log.statusid)]] || 'desconocido',\n      // Para justificar la falta en Moodle (Ventanilla Única)\n      sessionid: s.id, statusset: s.statusset || 0, statusid_justificada: idJustificada\n    });\n  }\n}\n// Resumen por alumno: faltas sin justificar seguidas al final del periodo + detalle de faltas\nconst porAlumno = {};\nfor (const f of filas.sort((a, b) => a.fecha.localeCompare(b.fecha))) {\n  const p = porAlumno[f.alumno] ??= { alumno: f.alumno, nombre: f.nombre, faltas: 0, atrasos: 0, faltasSeguidas: 0, faltasDetalle: [],\n    sesiones: 0, presentes: 0, justificadas: 0, porcentaje: 0, detalle: [] };\n  // Campos agregados para la consulta de padres (flujo 10): no cambian los anteriores\n  p.sesiones++;\n  p.detalle.push({ fecha: f.fecha, estado: f.estado });\n  if (f.estado === 'presente') p.presentes++;\n  if (f.estado === 'justificada') p.justificadas++;\n  if (f.estado === 'falta') {\n    p.faltas++; p.faltasSeguidas++;\n    p.faltasDetalle.push({ fecha: f.fecha, sessionid: f.sessionid, statusset: f.statusset, statusid: f.statusid_justificada });\n  } else { p.faltasSeguidas = 0; }\n  if (f.estado === 'atraso') p.atrasos++;\n}\n// % de asistencia = días que asistió (presente o atraso) / días con sesión\nfor (const p of Object.values(porAlumno)) p.porcentaje = p.sesiones ? Math.round(100 * (p.presentes + p.atrasos) / p.sesiones) : 0;\nreturn [{ json: { registros: filas.length, alumnos: Object.values(porAlumno) } }];";
  w.nodes.forEach((n, i) => { n.id = 'c11-' + i; });
  save('11-conector-consultas.json', w);
}

// ─────────────────────────────────────────────────────────────────────────────
// 09 · Bot de consultas (Telegram): registro con enlace/usuario → verificación (10) → consultas (10)
// ─────────────────────────────────────────────────────────────────────────────
{
  const TECLADO = { keyboard: [[{ text: '📱 Compartir mi número', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true };
  const cada3s = node('Cada 3 segundos', 'n8n-nodes-base.scheduleTrigger', 1.2, {
    rule: { interval: [{ field: 'seconds', secondsInterval: 3 }] },
  });
  const offset = code('¿Bot configurado? + offset', `
if (!$env.TELEGRAM_CONSULTAS_TOKEN) return [];          // sin token, no hace nada
const s = $getWorkflowStaticData('global');
return [{ json: { offset: s.offset || 0 } }];
`);
  const getUpdates = node('Telegram: mensajes nuevos', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `={{ ${TGC} + '/getUpdates?timeout=0&offset=' + $json.offset }}`, options: { timeout: 10000 },
  });
  const separarUpd = code('Guardar offset + separar', `
const res = $json.result || [];
if (res.length) $getWorkflowStaticData('global').offset = res[res.length - 1].update_id + 1;
return res.map(u => ({ json: u }));
`);
  const reenviar = httpJson('Procesar update', `${SELF}/consultas/telegram`, '={{ JSON.stringify($json) }}',
    { options: { timeout: 5000 } });
  reenviar.onError = 'continueRegularOutput';

  const wh = node('POST /webhook/consultas/telegram', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'POST', path: 'consultas/telegram', responseMode: 'onReceived', options: {} }, { webhookId: 'eight-pulse-consultas-telegram' });
  const unaVez = sql('¿Ya procesado?', `
WITH ins AS (INSERT INTO consulta_updates (update_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING update_id)
SELECT (SELECT count(*) FROM ins)::int AS nuevo
`, '={{ [Number($json.body.update_id || 0)] }}');
  const leer = code('Leer mensaje', `
if (!Number($json.nuevo)) return [];        // ya se procesó este update
const m = $('POST /webhook/consultas/telegram').first().json.body?.message;
if (!m || m.chat.type !== 'private') return [];   // solo chats privados
return [{ json: { chat_id: m.chat.id, from_id: m.from?.id, texto: (m.text || '').trim(),
  contacto: m.contact ? { phone: m.contact.phone_number, user_id: m.contact.user_id } : null } }];
`);
  const vinculo = sql('¿Quién es? (consultas)', `
SELECT v.usuario, v.verif_paso,
  EXISTS (SELECT 1 FROM verificaciones x WHERE x.chat_id = v.chat_id AND x.usuario = v.usuario) AS verificado
FROM consulta_vinculos v WHERE v.chat_id = $1
`, '={{ [$json.chat_id] }}');
  vinculo.alwaysOutputData = true;
  const decidir = code('Decidir', `
const m = $('Leer mensaje').first().json;
const v = $json.usuario ? $json : null;
const t = m.texto;
const base = { chat_id: m.chat_id, from_id: m.from_id };
const r = (accion, extra = {}) => [{ json: { ...base, accion, ...extra } }];
// Registro: enlace personal (?start=código) o "/soy rep07" o, si no está registrado, solo "rep07"
const u = t.match(/^\\/(?:start|soy)\\s+(\\S+)/i)?.[1] || (!v && /^rep[0-9]{2,}$/i.test(t) ? t : null);
if (u) return r('registrar', { usuario: u.toLowerCase() });
if (!v) return r('responder', { respuesta: '👋 Soy el asistente de consultas de Eight Academy.\\nAbre el enlace personal que te dio el colegio o escribe tu usuario de representante (ej. rep07).' });
if (!v.verificado) return r('verificar', { contacto: m.contacto, codigo: /^[0-9]{6}$/.test(t) ? t : null });
if (t) return r('consulta', { texto: t });
return r('responder', { respuesta: 'Escríbeme tu pregunta, por ejemplo: "¿Cómo le fue a Mateo esta semana?"' });
`);
  const ruta = switchPor('¿Qué hacer?', 4, "={{ ({ registrar: 0, verificar: 1, consulta: 2 })[$json.accion] ?? 3 }}");
  const registrar = sql('Registrar representante', `
WITH r AS (SELECT usuario FROM representantes WHERE usuario = $2 OR codigo = $2 LIMIT 1)
INSERT INTO consulta_vinculos (chat_id, usuario, verif_paso)
SELECT $1::bigint, r.usuario, CASE WHEN $3 <> '' THEN 'esperando_codigo' ELSE 'esperando_contacto' END FROM r
ON CONFLICT (chat_id) DO UPDATE SET usuario = EXCLUDED.usuario, verif_paso = EXCLUDED.verif_paso, telefono_verificado = NULL
RETURNING usuario
`, '={{ [$json.chat_id, $json.usuario, $env.DEMO_CODIGO || ""] }}');
  registrar.alwaysOutputData = true;
  const msgRegistro = code('Mensaje de registro', `
const d = $('Decidir').first().json;
const TECLADO = ${JSON.stringify(TECLADO)};
if (!$json.usuario) return [{ json: { metodo: 'sendMessage', payload: { chat_id: d.chat_id,
  text: '🤔 No encontré ese usuario. Revisa el enlace o el usuario que te dio el colegio.' } } }];
if ($env.DEMO_CODIGO) return [{ json: { metodo: 'sendMessage', payload: { chat_id: d.chat_id,
  text: '🔐 Para proteger la información de los estudiantes, escribe tu código de verificación de 6 dígitos (modo demo).' } } }];
return [{ json: { metodo: 'sendMessage', payload: { chat_id: d.chat_id, reply_markup: TECLADO,
  text: '🔐 Para proteger la información de los estudiantes, verifica tu identidad:\\n\\n1️⃣ Toca "📱 Compartir mi número".\\n2️⃣ Escribe el código de 6 dígitos que te entregó el colegio.' } } }];
`);
  const verificar = httpJson('Verificación (10)', `${SELF}/consulta/verificar`,
    '={{ JSON.stringify({ chat_id: $json.chat_id, from_id: $json.from_id, contacto: $json.contacto, codigo: $json.codigo }) }}',
    { ...INTERNO, options: { timeout: 30000 } });
  verificar.onError = 'continueRegularOutput';
  const consulta = httpJson('Consulta (10)', `${SELF}/consulta`,
    '={{ JSON.stringify({ chat_id: $json.chat_id, texto: $json.texto }) }}',
    { ...INTERNO, options: { timeout: 90000 } });
  consulta.onError = 'continueRegularOutput';
  const aMensaje = code('Armar mensaje', `
return $input.all().map(i => ({ json: { metodo: 'sendMessage', payload: { chat_id: i.json.chat_id, text: String(i.json.respuesta || '') } } }));
`);
  const enviar = telegramCallC('Telegram: responder');

  const wf = workflow('09 · Bot de consultas (Telegram, bot aparte)',
    [cada3s, offset, getUpdates, separarUpd, reenviar, wh, unaVez, leer, vinculo, decidir, ruta,
     registrar, msgRegistro, verificar, consulta, aMensaje, enviar],
    [[cada3s, offset], [offset, getUpdates], [getUpdates, separarUpd], [separarUpd, reenviar],
     [wh, unaVez], [unaVez, leer], [leer, vinculo], [vinculo, decidir], [decidir, ruta],
     [ruta, registrar, 0], [registrar, msgRegistro], [msgRegistro, enviar],
     [ruta, verificar, 1], [ruta, consulta, 2], [ruta, aMensaje, 3], [aMensaje, enviar]]);
  wf.settings.saveDataSuccessExecution = 'none';
  save('09-bot-consultas.json', wf);
}

// ─────────────────────────────────────────────────────────────────────────────
// 10 · Consulta de padres sobre sus hijos (asistencia, %, novedades de la semana)
//   Seguridad:
//   1. Identidad: el representante comparte SU número (Telegram lo verifica y debe ser su propio
//      contacto) + código de vinculación del colegio (hash, vence, 3 intentos). Sin eso, cero datos.
//   2. Autorización: la identidad sale de la base por chat_id (no del mensaje); el alumno se elige
//      solo entre sus representados; si nombra a otro, respuesta genérica.
//   3. La IA solo clasifica qué pregunta y de qué periodo; las respuestas son plantillas con datos de Moodle.
//   4. Bienestar: nunca transcripciones ni alertas rojas/naranjas; solo ánimo promedio y la alerta
//      amarilla por faltas (la familia ya conoce las faltas).
//   5. Log de cada consulta e intento; máximo 20 consultas por hora por chat.
// ─────────────────────────────────────────────────────────────────────────────
{
  // Las llamadas internas (07 → 10) llevan un token si PULSE_INTERNAL_TOKEN está definido
  const CHECK_INTERNO = `
const tok = $env.PULSE_INTERNAL_TOKEN;
if (tok && (($json.headers || {})['x-pulse-interno'] !== tok)) throw new Error('Llamada interna no autorizada');
`;
  const TECLADO_CONTACTO = { keyboard: [[{ text: '📱 Compartir mi número', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true };

  // Mensaje final común: { chat_id, respuesta, teclado?, quitar_teclado?, log: { usuario, moodle_userid, tipo, periodo, resultado } }
  const mensaje = (name) => code(name, `
const TECLADO = ${JSON.stringify(TECLADO_CONTACTO)};
return $input.all().map(i => {
  const j = i.json;
  const payload = { chat_id: j.chat_id, text: String(j.respuesta || '') };
  if (j.teclado) payload.reply_markup = TECLADO;
  else if (j.quitar_teclado) payload.reply_markup = { remove_keyboard: true };
  return { json: { metodo: 'sendMessage', payload, log: { chat_id: j.chat_id, ...(j.log || {}) } } };
});
`);
  // Va después de Telegram (cuya respuesta reemplaza el item): el log se toma del mensaje por emparejamiento
  const registrarLog = (name, msgNode) => {
    const L = `($json.log ?? $('${msgNode}').item.json.log)`;
    return sql(name, `
INSERT INTO consultas_log (chat_id, usuario, moodle_userid, tipo, periodo, resultado)
VALUES ($1, NULLIF($2, ''), NULLIF($3, 0), $4, NULLIF($5, ''), $6)
RETURNING id
`, `={{ [${L}.chat_id, ${L}.usuario || "", ${L}.moodle_userid || 0, ${L}.tipo || "consulta", ${L}.periodo || "", ${L}.resultado || "ok"] }}`);
  };

  // ── A. Verificación de identidad (teléfono + código) ──
  const whV = node('POST /webhook/consulta/verificar', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'POST', path: 'consulta/verificar', responseMode: 'lastNode', options: {} },
    { webhookId: 'eight-pulse-consulta-verificar' });
  const leerV = code('Leer verificación', CHECK_INTERNO + `
const b = $json.body || {};
if (!b.chat_id) throw new Error('Falta chat_id');
return [{ json: { chat_id: b.chat_id, from_id: b.from_id, contacto: b.contacto || null,
  codigo: /^\\d{6}$/.test(String(b.codigo || '').trim()) ? String(b.codigo).trim() : null } }];
`);
  // La identidad sale de la base (por chat_id), nunca del mensaje
  const estadoV = sql('Estado del vínculo', `
SELECT v.usuario, v.verif_paso, v.telefono_verificado,
  (SELECT array_agg(DISTINCT r.telefono) FROM representantes r WHERE r.usuario = v.usuario) AS telefonos
FROM consulta_vinculos v WHERE v.chat_id = $1
`, '={{ [$json.chat_id] }}');
  estadoV.alwaysOutputData = true;
  const decidirV = code('Decidir verificación', `
const d = $('Leer verificación').first().json;
const v = $json;
const out = (respuesta, tipo, extra = {}) => [{ json: { accion: 'responder', chat_id: d.chat_id, respuesta, ...extra,
  log: { usuario: v.usuario || '', tipo, resultado: tipo } } }];
if (!v.usuario)
  return out('Para verificarte, primero escribe tu usuario de representante (ej. rep07).', 'verificacion_sin_proceso');
const ult9 = s => String(s || '').replace(/\\D/g, '').slice(-9);
if (d.contacto) {
  // Telegram confirma el número, pero hay que exigir que sea el contacto de QUIEN escribe
  if (String(d.contacto.user_id || '') !== String(d.from_id || ''))
    return out('🔒 Ese contacto no es el tuyo. Usa el botón "📱 Compartir mi número" para enviar tu propio número.', 'verificacion_contacto_ajeno', { teclado: true });
  const coincide = (v.telefonos || []).some(t => ult9(t).length === 9 && ult9(t) === ult9(d.contacto.phone));
  if (!coincide)
    return out('🔒 Tu número no coincide con el que el colegio tiene registrado para ' + v.usuario + '. Comunícate con secretaría para actualizarlo.', 'verificacion_telefono_no_coincide', { quitar_teclado: true });
  return [{ json: { accion: 'telefono_ok', chat_id: d.chat_id, usuario: v.usuario, telefono: String(d.contacto.phone).replace(/\\D/g, '') } }];
}
if (d.codigo) {
  if (v.verif_paso !== 'esperando_codigo')
    return out('Primero comparte tu número con el botón "📱 Compartir mi número".', 'verificacion_falta_telefono', { teclado: true });
  return [{ json: { accion: 'codigo', chat_id: d.chat_id, usuario: v.usuario, codigo: d.codigo, telefono: v.telefono_verificado } }];
}
return v.verif_paso === 'esperando_codigo'
  ? out('🔐 Escribe el código de 6 dígitos que te entregó el colegio.', 'verificacion_instrucciones')
  : out('🔐 Para proteger la información de los estudiantes, primero verifica tu identidad:\\n\\n1️⃣ Toca "📱 Compartir mi número".\\n2️⃣ Escribe el código de 6 dígitos que te entregó el colegio.', 'verificacion_instrucciones', { teclado: true });
`);
  const rutaV = switchPor('¿Qué paso?', 3, "={{ ({ responder: 0, telefono_ok: 1, codigo: 2 })[$json.accion] }}");
  const guardarTel = sql('Guardar teléfono verificado', `
UPDATE consulta_vinculos SET verif_paso = 'esperando_codigo', telefono_verificado = $2 WHERE chat_id = $1 RETURNING chat_id
`, '={{ [$json.chat_id, $json.telefono] }}');
  const msgTel = code('Pedir código', `
const d = $('Decidir verificación').first().json;
return [{ json: { chat_id: d.chat_id, quitar_teclado: true,
  respuesta: '✅ Número verificado.\\n\\n🔐 Ahora escribe el código de 6 dígitos que te entregó el colegio (vence en 7 días; tienes 3 intentos).',
  log: { usuario: d.usuario, tipo: 'verificacion_telefono_ok', resultado: 'ok' } } }];
`);
  // El código se compara en Postgres con su hash: nunca se guarda en claro
  const intento = sql('Intento de código', `
UPDATE codigos_vinculacion SET intentos = intentos + 1
WHERE usuario = $1 AND usado_en IS NULL
RETURNING intentos, vence > now() AS vigente,
  codigo_hash = encode(sha256(convert_to($1 || ':' || $2, 'UTF8')), 'hex') AS coincide
`, '={{ [$json.usuario, $json.codigo] }}');
  intento.alwaysOutputData = true;
  const evaluar = code('Evaluar código', `
const d = $('Decidir verificación').first().json;
const c = $json;
const out = (respuesta, tipo) => [{ json: { accion: 'responder', chat_id: d.chat_id, respuesta, log: { usuario: d.usuario, tipo, resultado: tipo } } }];
// Modo demo: código fijo (DEMO_CODIGO). En producción, código de un solo uso emitido por secretaría.
if ($env.DEMO_CODIGO && d.codigo === $env.DEMO_CODIGO) return [{ json: { accion: 'verificado', chat_id: d.chat_id, usuario: d.usuario, telefono: d.telefono || '' } }];
if (c.intentos === undefined || c.intentos === null) return out('No hay un código vigente para tu usuario. Pide uno nuevo en secretaría.', 'verificacion_sin_codigo');
if (!c.vigente) return out('⌛ Tu código venció. Pide uno nuevo en secretaría.', 'verificacion_codigo_vencido');
if (c.intentos > 3) return out('🔒 Superaste los 3 intentos. Por seguridad, pide un código nuevo en secretaría.', 'verificacion_bloqueada');
if (!c.coincide) return out('❌ Código incorrecto. Te quedan ' + (3 - c.intentos) + ' intento(s).', 'verificacion_codigo_incorrecto');
return [{ json: { accion: 'verificado', chat_id: d.chat_id, usuario: d.usuario, telefono: d.telefono } }];
`);
  const okCodigo = ifTrue('¿Código correcto?', "={{ $json.accion === 'verificado' }}");
  const completar = sql('Completar verificación', `
WITH usado AS (UPDATE codigos_vinculacion SET usado_en = now() WHERE usuario = $2 AND usado_en IS NULL RETURNING usuario),
     ver AS (INSERT INTO verificaciones (chat_id, usuario, telefono) VALUES ($1, $2, $3)
             ON CONFLICT (chat_id, usuario) DO UPDATE SET telefono = EXCLUDED.telefono, verificado_en = now() RETURNING chat_id)
UPDATE consulta_vinculos SET verif_paso = NULL WHERE chat_id = $1
RETURNING (SELECT string_agg(DISTINCT split_part(r.nombre, ' ', 1), '') FROM representantes r WHERE r.usuario = $2) AS nombre
`, '={{ [$json.chat_id, $json.usuario, $json.telefono || ""] }}');
  const msgOk = code('Bienvenida verificada', `
const d = $('Evaluar código').first().json;
return [{ json: { chat_id: d.chat_id, quitar_teclado: true,
  respuesta: '✅ ¡Listo' + ($json.nombre ? ', ' + $json.nombre : '') + '! Verificamos tu identidad.\\n\\nAhora puedes:\\n• Preguntar cómo va tu hijo/a: "¿Cómo le fue a Mateo esta semana?" o "¿Qué porcentaje de asistencia tiene?"\\n\\nPara justificar una falta, usa el bot de avisos del colegio.',
  log: { usuario: d.usuario, tipo: 'verificacion_completa', resultado: 'ok' } } }];
`);
  const msgV = mensaje('Mensaje de verificación');
  const enviarV = telegramCallC('Telegram: verificación');
  const logV = registrarLog('Log de verificación', 'Mensaje de verificación');

  // ── B. Consulta ──
  const whC = node('POST /webhook/consulta', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'POST', path: 'consulta', responseMode: 'lastNode', options: {} },
    { webhookId: 'eight-pulse-consulta' });
  const leerC = code('Leer consulta', CHECK_INTERNO + `
// Entrada: { chat_id, texto }. Modo simulado para pruebas sin IA: { ..., analisis: { tipo, periodo, hijo } }
const b = $json.body || {};
if (!b.chat_id) throw new Error('Falta chat_id');
return [{ json: { chat_id: b.chat_id, texto: String(b.texto || '').trim(), analisis: b.analisis || null } }];
`);
  const autorizar = sql('¿Quién pregunta? (verificación y límite)', `
-- La familia se identificó con su enlace personal secreto en el bot de avisos (07): eso es la verificación
SELECT v.usuario, true AS verificado,
  (SELECT count(*) FROM consultas_log l WHERE l.chat_id = v.chat_id AND l.creado > now() - interval '1 hour'
     AND l.tipo NOT LIKE 'verificacion%')::int AS consultas_hora,
  (SELECT json_agg(json_build_object('id', r.moodle_userid, 'rep_nombre', r.nombre)) FROM representantes r WHERE r.usuario = v.usuario) AS hijos,
  (SELECT json_build_object('pregunta', c.pregunta, 'respuesta', c.respuesta) FROM consulta_contexto c
     WHERE c.chat_id = v.chat_id AND c.actualizado > now() - interval '20 minutes') AS previo
FROM telegram_vinculos v WHERE v.chat_id = $1 AND v.rol = 'representante'
`, '={{ [$json.chat_id] }}');
  autorizar.alwaysOutputData = true;
  const checkAut = code('Autorizar', `
const d = $('Leer consulta').first().json;
const a = $json;
const negar = (respuesta, resultado, extra = {}) => [{ json: { autorizado: false, chat_id: d.chat_id, respuesta, ...extra,
  log: { usuario: a.usuario || '', tipo: 'denegada', resultado } } }];
if (!a.usuario || !a.verificado)
  return negar('🔒 Para consultar información de tus hijos primero debes verificar tu identidad. Escribe tu usuario de representante (ej. rep07).', 'no_verificado');
if (a.consultas_hora >= 20) return negar('⏳ Hiciste muchas consultas en la última hora. Intenta de nuevo más tarde.', 'limite');
const hijos = (a.hijos || []).filter(h => h.id);
if (!hijos.length) return negar('No encuentro estudiantes asociados a tu usuario. Comunícate con secretaría.', 'sin_hijos');
return [{ json: { autorizado: true, chat_id: d.chat_id, usuario: a.usuario, rep_nombre: hijos[0].rep_nombre, hijos_ids: hijos.map(h => Number(h.id)), previo: a.previo || null } }];
`);
  const autorizado = ifTrue('¿Autorizado?', '={{ $json.autorizado }}');
  const asistencia = node('Moodle: asistencia (conector 01)', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `${SELF}/consulta/asistencia?curso=9A-2026`, options: { timeout: 30000 },
  });
  const prepC = code('Preparar clasificación', `
const d = $('Leer consulta').first().json;
const a = $('Autorizar').first().json;
// Filtro de seguridad: de todo el curso, quedan SOLO los hijos del representante verificado
const hijos = ($json.alumnos || []).filter(x => a.hijos_ids.includes(Number(x.alumno)));
const base = { chat_id: d.chat_id, usuario: a.usuario, rep_nombre: a.rep_nombre, texto: d.texto, hijos };
if (d.analisis) return [{ json: { ...base, modo: 'simulado', analisis: d.analisis } }];

const PROMPT = \`Eres la Ventanilla Única de un colegio. Un representante verificado escribe por Telegram.
Sus hijos/as en el colegio: \${hijos.map(h => h.nombre.split(' ')[0]).join(', ')}.

Clasifica SOLO lo que pide. No respondas la pregunta ni inventes datos:
- tipo: "semana" (cómo le fue / asistencia día por día), "porcentaje" (porcentaje o cuántas faltas lleva),
  "justificaciones" (estado de una justificación enviada), "bienestar" (cómo está, ánimo, DECE),
  "notas" (calificaciones, cómo va en las materias, promedio), "tareas" (deberes, tareas pendientes,
  entregas, fechas de entrega), "general" (resumen o novedades), "justificacion" (está JUSTIFICANDO una falta: cuenta un motivo
  como "faltó por gripe"), u "otro" (saludo u otra cosa).
- periodo: "esta_semana" (por defecto), "semana_pasada" o "periodo" (todo el periodo / en total).
- filtro_tareas: solo si pregunta por tareas: "atrasadas" (atrasadas, vencidas, que no entregó), "pendientes" (por entregar),
  "entregadas", o "" (todas).
- Si el mensaje es una repregunta corta ("¿por qué?", "¿y en inglés?", "¿y la semana pasada?"), usa la
  CONVERSACIÓN PREVIA para decidir tipo, materia, hijo y periodo.
- materia: la materia por la que pregunta (ej. "Lengua", "Matemática", "Inglés"), o "" si no nombra una.
- hijo: el nombre del estudiante tal como lo escribió el representante, o "" si no nombra a nadie.
  Si pregunta por alguien que NO está en la lista de sus hijos, clasifica igual la pregunta (no uses "otro")
  y pon ese nombre en hijo: el sistema decide qué responder.\`;
const schema = {
  type: 'object',
  properties: {
    tipo: { type: 'string', enum: ['semana', 'porcentaje', 'notas', 'tareas', 'justificaciones', 'bienestar', 'general', 'justificacion', 'otro'] },
    periodo: { type: 'string', enum: ['esta_semana', 'semana_pasada', 'periodo'] },
    hijo: { type: 'string' },
    materia: { type: 'string' },
    filtro_tareas: { type: 'string', enum: ['', 'atrasadas', 'pendientes', 'entregadas'] },
  },
  required: ['tipo', 'periodo', 'hijo', 'materia', 'filtro_tareas'],
  additionalProperties: false,
};
const openai = {
  temperature: 0,
  response_format: { type: 'json_schema', json_schema: { name: 'consulta_padres', strict: true, schema } },
  messages: [{ role: 'system', content: PROMPT + (a.previo ? '\\n\\nCONVERSACIÓN PREVIA (hace pocos minutos):\\nPregunta: ' + a.previo.pregunta + '\\nRespuesta: ' + String(a.previo.respuesta).slice(0, 600) : '') },
    { role: 'user', content: 'Mensaje del representante: ' + d.texto }],
};
return [{ json: { ...base, modo: 'openai', openai } }];
`);
  const usarIA = ifTrue('¿Usar OpenAI?', "={{ $json.modo === 'openai' }}");
  const iaPrincipal = openaiChat('OpenAI: clasificar consulta', 'Preparar clasificación', MODELO, { onError: 'continueRegularOutput' }, 30000);
  const falloIA = ifTrue('¿Falló el principal?', '={{ !$json.choices }}');
  const iaRespaldo = openaiChat('OpenAI: respaldo', 'Preparar clasificación', MODELO_RESPALDO, { onError: 'continueRegularOutput' }, 30000);

  const resolver = code('Resolver hijo (solo sus representados)', `
const p = $('Preparar clasificación').first().json;
const out = (respuesta, resultado, extra = {}) => [{ json: { accion: 'responder', chat_id: p.chat_id, respuesta, ...extra,
  log: { usuario: p.usuario, tipo: 'consulta', resultado } } }];
let a = null;
if (p.modo === 'simulado') a = p.analisis;
else {
  const msg = $json.choices?.[0]?.message;
  if (msg && !msg.refusal && $json.choices[0].finish_reason === 'stop') { try { a = JSON.parse(msg.content || ''); } catch {} }
}
if (!a) return out('😕 No pude procesar tu mensaje en este momento. Intenta otra vez en unos minutos.', 'error_ia');
if (a.tipo === 'justificacion') return [{ json: { accion: 'ventanilla', chat_id: p.chat_id, usuario: p.usuario, rep_nombre: p.rep_nombre, texto: p.texto,
  log: { usuario: p.usuario, tipo: 'justificacion', resultado: 'derivada_ventanilla' } } }];
const primeros = p.hijos.map(h => h.nombre.split(' ')[0]).join(' o ');

// Solo cuentan las palabras que escribió el representante y solo se busca entre SUS hijos
const norm = s => String(s || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z\\s]/g, ' ').trim();
const escrito = new Set(norm(p.texto).split(/\\s+/));
const pedido = p.modo === 'simulado' ? norm(a.hijo) : norm(a.hijo).split(/\\s+/).filter(w => escrito.has(w)).join(' ');
let hijo = null;
if (pedido) {
  const t = pedido.split(/\\s+/);
  const m = p.hijos.filter(h => { const w = norm(h.nombre).split(/\\s+/); return t.every(x => w.some(y => y.startsWith(x))); });
  if (m.length !== 1) return out('🔒 Solo puedo darte información de tus representados: ' + p.hijos.map(h => h.nombre.split(' ')[0]).join(', ') + '.', 'otro_alumno');
  hijo = m[0];
}
// El nombre (si lo hay) ya se validó: recién ahora se atiende el saludo u otra cosa
if (a.tipo === 'otro') return out('👋 Puedo contarte cómo va ' + primeros + ': notas, tareas pendientes con sus fechas, asistencia de la semana, porcentaje de asistencia, estado de justificaciones y bienestar.\\nEjemplo: "¿Cómo le fue a ' + p.hijos[0].nombre.split(' ')[0] + ' esta semana?"\\n\\nPara justificar una falta, cuéntame qué pasó (ej. "faltó el lunes por gripe").', 'ayuda');
if (!hijo) {
  if (p.hijos.length !== 1) return out('¿De quién quieres saber: ' + primeros + '?', 'pregunta_hijo');
  hijo = p.hijos[0];
}

// Periodo (America/Guayaquil): semana de lunes a domingo
const hoy = new Date(Date.now() - 5 * 3600e3); hoy.setUTCHours(12, 0, 0, 0);
const lunes = new Date(hoy); lunes.setUTCDate(hoy.getUTCDate() - ((hoy.getUTCDay() + 6) % 7));
const iso = x => x.toISOString().slice(0, 10);
const mas = (x, n) => { const y = new Date(x); y.setUTCDate(y.getUTCDate() + n); return y; };
let desde, hasta;
if (a.periodo === 'semana_pasada') { desde = iso(mas(lunes, -7)); hasta = iso(mas(lunes, -1)); }
else if (a.periodo === 'periodo') { desde = (hijo.detalle || [])[0]?.fecha || iso(lunes); hasta = iso(hoy); }
else { desde = iso(lunes); hasta = iso(mas(lunes, 6)); }
return [{ json: { accion: 'datos', chat_id: p.chat_id, usuario: p.usuario, tipo: a.tipo, periodo: a.periodo, materia: a.materia || '', filtro_tareas: a.filtro_tareas || '', desde, hasta,
  hijo: { id: Number(hijo.alumno), nombre: hijo.nombre, sesiones: hijo.sesiones, presentes: hijo.presentes, atrasos: hijo.atrasos,
    faltas: hijo.faltas, justificadas: hijo.justificadas, porcentaje: hijo.porcentaje, detalle: hijo.detalle || [] } } }];
`);
  const rutaC = switchPor('¿Qué responder?', 3, "={{ ({ responder: 0, ventanilla: 1, datos: 2 })[$json.accion] }}");

  // Datos propios de la base, SIEMPRE filtrados por el alumno ya autorizado
  const aVentanilla = httpJson('Ventanilla: es una justificación (08)', `${SELF}/ventanilla`,
    '={{ JSON.stringify({ chat_id: $json.chat_id, usuario: $json.usuario, nombre: $json.rep_nombre, texto: $json.texto }) }}',
    { options: { timeout: 120000 } });
  aVentanilla.onError = 'continueRegularOutput';
  const academico = node('Moodle: notas y tareas (12)', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `={{ '${SELF}/consulta/academico?alumno=' + $json.hijo.id }}`, options: { timeout: 30000 },
  }, { onError: 'continueRegularOutput' });
  const novedades = sql('Justificaciones y bienestar (solo de este alumno)', `
SELECT
  (SELECT coalesce(json_agg(json_build_object('id', s.id, 'estado', s.estado, 'fecha_inicio', s.fecha_inicio, 'fecha_fin', s.fecha_fin, 'motivo', s.motivo) ORDER BY s.creado DESC), '[]')
     FROM solicitudes s WHERE s.moodle_userid = $1 AND s.creado > now() - interval '30 days') AS solicitudes,
  -- Las alertas del DECE son por faltas (límite o reiteradas): a la familia solo se le dice que existe, sin detalle
  EXISTS (SELECT 1 FROM alertas al WHERE al.moodle_userid = $1 AND al.creado > now() - interval '14 days') AS alerta_faltas
`, "={{ [$('Resolver hijo (solo sus representados)').first().json.hijo.id, $('Resolver hijo (solo sus representados)').first().json.desde, $('Resolver hijo (solo sus representados)').first().json.hasta] }}");
  const responder = code('Armar respuesta (plantilla)', `
const r = $('Resolver hijo (solo sus representados)').first().json;
const n = $json;
const h = r.hijo;
const nom = h.nombre.split(' ')[0];
const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const ICONO = { presente: '✅', atraso: '⏰', falta: '❌', justificada: '📝' };
const dm = f => { const x = new Date(String(f).slice(0, 10) + 'T12:00:00Z'); return x.getUTCDate() + '/' + (x.getUTCMonth() + 1); };
const dias = h.detalle.filter(x => x.fecha >= r.desde && x.fecha <= r.hasta);
const asistio = dias.filter(x => x.estado === 'presente' || x.estado === 'atraso').length;
const pct = dias.length ? Math.round(100 * asistio / dias.length) : null;
const sinJust = dias.filter(x => x.estado === 'falta');
const etiqueta = { esta_semana: 'esta semana', semana_pasada: 'la semana pasada', periodo: 'en el periodo' }[r.periodo];

const bloqueSemana = () => {
  if (!dias.length) return '📊 ' + nom + ': no hay clases registradas ' + etiqueta + '.';
  const l = ['📊 ' + nom + ' · ' + (r.periodo === 'periodo' ? 'del ' : 'semana del ') + dm(dias[0].fecha) + ' al ' + dm(dias[dias.length - 1].fecha)];
  if (r.periodo !== 'periodo') l.push(dias.map(x => DIAS[new Date(x.fecha + 'T12:00:00Z').getUTCDay()] + ' ' + dm(x.fecha) + ' ' + ICONO[x.estado]).join(' · '));
  l.push('Asistencia ' + etiqueta + ': ' + pct + ' % (' + asistio + ' de ' + dias.length + ' días)');
  if (sinJust.length) l.push('⚠️ ' + sinJust.length + ' falta(s) sin justificar: ' + sinJust.map(x => dm(x.fecha)).join(', ') + '. Si hubo un motivo, cuéntamelo aquí.');
  return l.join('\\n');
};
const total = 'Todo el periodo: ' + h.porcentaje + ' % (' + (h.presentes + h.atrasos) + ' de ' + h.sesiones + ' días)';
const bloquePorcentaje = () => '📈 Asistencia de ' + nom + '\\n• ' +
  (r.periodo === 'periodo' ? total : (pct === null ? 'Sin clases ' + etiqueta : etiqueta[0].toUpperCase() + etiqueta.slice(1) + ': ' + pct + ' %') + ' · ' + total) + '\\n' +
  '• Faltas sin justificar: ' + h.faltas + ' · Justificadas: ' + h.justificadas + ' · Atrasos: ' + h.atrasos;
const EST = { pendiente: '⏳ pendiente', aprobada: '✅ aprobada', rechazada: '❌ rechazada' };
const bloqueJust = () => {
  const s = n.solicitudes || [];
  if (!s.length) return '📝 Justificaciones: ninguna en los últimos 30 días.';
  return '📝 Justificaciones de ' + nom + ':\\n' + s.slice(0, 5).map(x => '• SOL-' + String(x.id).padStart(4, '0') + ' · ' + dm(x.fecha_inicio) +
    (x.fecha_fin && String(x.fecha_fin).slice(0, 10) !== String(x.fecha_inicio).slice(0, 10) ? '–' + dm(x.fecha_fin) : '') + ' · ' + (x.motivo || '') + ' · ' + (EST[x.estado] || x.estado)).join('\\n');
};
const bloqueBienestar = () => {
  const l = ['💬 Bienestar de ' + nom];
  if (n.alerta_faltas) l.push('⚠️ El DECE está al tanto de sus faltas y se comunicará contigo.');
  else l.push('Sin alertas del DECE en las últimas dos semanas.');
  l.push('Si quieres conversar con el DECE, comunícate con el colegio.');
  return l.join('\\n');
};
const ac = (() => { try { return $('Moodle: notas y tareas (12)').first().json || {}; } catch { return {}; } })();
// Filtro por materia ("¿cómo va en Lengua?"): la materia es lo que va antes de " · " en el nombre de la tarea
const sinTilde = x => String(x || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase();
const materiaDe = n => String(n || '').split(' · ')[0];
const materias = [...new Set([...(ac.notas || []), ...(ac.tareas || [])].map(x => materiaDe(x.nombre)))];
const pedida = sinTilde(r.materia).replace(/^(la |el )?(materia de |clase de )?/, '').trim();
const SIN = { lenguaje: 'lengua', literatura: 'lengua', castellano: 'lengua', ingles: 'ingles', matematicas: 'matematica', mate: 'matematica',
  ciencias: 'ciencias', sociales: 'sociales', historia: 'sociales' };
const clave = pedida ? (SIN[pedida] || pedida) : '';
const deMateria = x => !clave || sinTilde(materiaDe(x.nombre)).includes(clave) || clave.split(' ').some(w => w.length > 3 && sinTilde(materiaDe(x.nombre)).includes(w));
const materiaNoEncontrada = () => '🤔 No encuentro la materia "' + r.materia + '" para ' + nom + '. Materias con registros: ' + materias.join(', ') + '.';
const bloqueNotas = () => {
  const todas = (ac.notas || []).filter(x => x.nota !== null);
  const ns = todas.filter(deMateria);
  if (clave && !(ac.notas || []).some(deMateria)) return materiaNoEncontrada();
  if (clave && !ns.length) {
    // Explica POR QUÉ no hay nota, con el estado real de sus tareas en esa materia
    const mat = materias.find(m => deMateria({ nombre: m }));
    const tm = (ac.tareas || []).filter(deMateria);
    const porque = tm.map(t => t.estado === 'pendiente' ? 'la tarea "' + t.nombre.split(' · ').slice(1).join(' · ') + '" vence el ' + t.vence_txt + ' y aún no se califica'
      : t.estado === 'vencida' ? 'la tarea "' + t.nombre.split(' · ').slice(1).join(' · ') + '" venció el ' + t.vence_txt + ' y no fue entregada'
      : 'la tarea "' + t.nombre.split(' · ').slice(1).join(' · ') + '" fue entregada y está por calificar').join('; ');
    return '📚 ' + nom + ' todavía no tiene nota en ' + mat + (porque ? ': ' + porque + '.' : '.');
  }
  if (!ns.length) return '📚 ' + nom + ' todavía no tiene notas registradas.';
  if (clave) return '📚 ' + materiaDe(ns[0].nombre) + ' · ' + nom + ' (sobre 10)\\n' + ns.map(x => '• ' + x.nombre.split(' · ').slice(1).join(' · ') + ': ' + x.nota).join('\\n');
  return '📚 Notas de ' + nom + ' (sobre 10)\\n' + ns.map(x => '• ' + x.nombre + ': ' + x.nota).join('\\n') +
    '\\nPromedio: ' + ac.promedio + ' / 10';
};
const bloqueTareas = () => {
  if (clave && !(ac.tareas || []).some(deMateria)) return materiaNoEncontrada();
  // Filtro por estado: "atrasadas" = vencidas sin entregar; "pendientes" = por entregar (incluye atrasadas); "entregadas"
  const F = { atrasadas: ['vencida'], pendientes: ['pendiente', 'vencida'], entregadas: ['entregada'] }[r.filtro_tareas];
  const ts = (ac.tareas || []).filter(deMateria).filter(x => !F || F.includes(x.estado));
  const TIT = { atrasadas: 'Tareas atrasadas', pendientes: 'Tareas por entregar', entregadas: 'Tareas entregadas' }[r.filtro_tareas] || 'Tareas';
  if (!ts.length) return F ? '🎉 ' + nom + ' no tiene ' + TIT.toLowerCase() + '.' : '🗂️ ' + nom + ' no tiene tareas registradas.';
  const ICO = { entregada: '✅', pendiente: '⏳', vencida: '❌' };
  const txt = { entregada: 'entregada', pendiente: 'pendiente', vencida: 'vencida, sin entregar' };
  return '🗂️ ' + TIT + ' de ' + nom + '\\n' + ts.map(x => ICO[x.estado] + ' ' + x.nombre + ' · ' + (x.estado === 'pendiente' ? 'vence ' : 'venció ') + x.vence_txt +
    ' · ' + txt[x.estado] + (x.nota !== null && x.nota !== undefined ? ' · nota ' + x.nota + '/10' : '')).join('\\n');
};
const BLOQUES = { semana: [bloqueSemana], porcentaje: [bloquePorcentaje], notas: [bloqueNotas], tareas: [bloqueTareas],
  justificaciones: [bloqueJust], bienestar: [bloqueBienestar],
  general: [bloqueNotas, bloqueTareas, bloqueSemana, bloqueJust] };
const respuesta = (BLOQUES[r.tipo] || BLOQUES.general).map(f => f()).join('\\n\\n');
return [{ json: { chat_id: r.chat_id, respuesta, log: { usuario: r.usuario, moodle_userid: h.id, tipo: r.tipo, periodo: r.periodo, resultado: 'ok' } } }];
`);
  const contexto = sql('Guardar contexto (memoria corta)', `
INSERT INTO consulta_contexto (chat_id, pregunta, respuesta) VALUES ($1, $2, $3)
ON CONFLICT (chat_id) DO UPDATE SET pregunta = EXCLUDED.pregunta, respuesta = EXCLUDED.respuesta, actualizado = now()
`, "={{ [$json.chat_id, $('Leer consulta').first().json.texto, $json.respuesta] }}");
  contexto.onError = 'continueRegularOutput';
  const msgC = mensaje('Mensaje de la consulta');
  const enviarC = telegramCall('Telegram: respuesta de la consulta');   // un solo bot: attendance
  const logC = registrarLog('Log de la consulta', 'Mensaje de la consulta');
  const resultadoC = code('Resultado de la consulta', `
let m = [];
try { m = $('Mensaje de la consulta').all().map(i => i.json); } catch {}   // en la derivación a la Ventanilla no hay mensaje propio
const r = $('Resolver hijo (solo sus representados)').isExecuted ? $('Resolver hijo (solo sus representados)').first().json : null;
return [{ json: { ok: true, respuesta: m[0]?.payload?.text || null, log: m[0]?.log || r?.log || null } }];
`);

  save('10-consulta-padres.json', workflow('10 · Consulta de padres (bot de consultas): verificación + asistencia, % y novedades',
    [whV, leerV, estadoV, decidirV, rutaV, guardarTel, msgTel, intento, evaluar, okCodigo, completar, msgOk, msgV, enviarV, logV,
     whC, leerC, autorizar, checkAut, autorizado, asistencia, prepC, usarIA, iaPrincipal, falloIA, iaRespaldo, resolver, rutaC,
     aVentanilla, academico, novedades, responder, contexto, msgC, enviarC, logC, resultadoC],
    [[whV, leerV], [leerV, estadoV], [estadoV, decidirV], [decidirV, rutaV],
     [rutaV, msgV, 0], [rutaV, guardarTel, 1], [guardarTel, msgTel], [msgTel, msgV],
     [rutaV, intento, 2], [intento, evaluar], [evaluar, okCodigo], [okCodigo, completar, 0], [completar, msgOk], [msgOk, msgV], [okCodigo, msgV, 1],
     [msgV, enviarV], [enviarV, logV],
     [whC, leerC], [leerC, autorizar], [autorizar, checkAut], [checkAut, autorizado],
     [autorizado, asistencia, 0], [autorizado, msgC, 1],
     [asistencia, prepC], [prepC, usarIA], [usarIA, iaPrincipal, 0], [usarIA, resolver, 1],
     [iaPrincipal, falloIA], [falloIA, iaRespaldo, 0], [falloIA, resolver, 1], [iaRespaldo, resolver],
     [resolver, rutaC], [rutaC, msgC, 0], [rutaC, aVentanilla, 1], [rutaC, academico, 2], [academico, novedades], [novedades, responder], [responder, msgC], [responder, contexto],
     [msgC, enviarC], [enviarC, logC], [logC, resultadoC]]));
}

// ─────────────────────────────────────────────────────────────────────────────
// 12 · Notas y tareas de un alumno desde Moodle (para el bot de consultas)
//   GET /webhook/consulta/academico?alumno=<moodle_userid>  (solo lectura)
// ─────────────────────────────────────────────────────────────────────────────
{
  const wh = node('GET /webhook/consulta/academico', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'GET', path: 'consulta/academico', responseMode: 'lastNode', options: {} }, { webhookId: 'eight-pulse-consulta-academico' });
  const curso = moodleGet('Moodle: curso', 'core_course_get_courses_by_field', { field: 'shortname', value: '9A-2026' });
  const tareas = moodleGet('Moodle: tareas del curso', 'mod_assign_get_assignments', { 'courseids[0]': '={{ $json.courses[0].id }}' });
  const notas = moodleGet('Moodle: notas del alumno', 'gradereport_user_get_grade_items', {
    courseid: "={{ $('Moodle: curso').first().json.courses[0].id }}",
    userid: "={{ $('GET /webhook/consulta/academico').first().json.query.alumno }}",
  });
  const entregas = node('Moodle: entregas', 'n8n-nodes-base.httpRequest', 4.2, {
    url: "={{ $env.MOODLE_URL + '/webservice/rest/server.php?wstoken=' + $env.MOODLE_TOKEN + '&wsfunction=mod_assign_get_submissions&moodlewsrestformat=json&' + ($('Moodle: tareas del curso').first().json.courses[0].assignments || []).map((x, i) => 'assignmentids[' + i + ']=' + x.id).join('&') }}",
    options: { timeout: 20000 },
  });
  const armar = code('Notas y tareas (formato común)', `
const alumno = Number($('GET /webhook/consulta/academico').first().json.query.alumno);
const asigs = $('Moodle: tareas del curso').first().json.courses?.[0]?.assignments || [];
const items = $('Moodle: notas del alumno').first().json.usergrades?.[0]?.gradeitems || [];
const subs = $json.assignments || [];
const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const quito = t => new Date((t - 5 * 3600) * 1000);
const fmt = t => { const d = quito(t); return DIAS[d.getUTCDay()] + ' ' + d.getUTCDate() + '/' + (d.getUTCMonth() + 1); };
const ahora = Date.now() / 1000;
const r1 = x => Math.round(x * 10) / 10;
const notaDe = id => { const it = items.find(i => i.itemmodule === 'assign' && Number(i.iteminstance) === Number(id));
  return it && it.graderaw !== null ? r1(10 * it.graderaw / (it.grademax || 10)) : null; };
const tareas = asigs.map(a => {
  const sub = (subs.find(x => Number(x.assignmentid) === Number(a.id))?.submissions || []).find(x => Number(x.userid) === alumno);
  const entregada = sub?.status === 'submitted';
  const estado = entregada ? 'entregada' : (a.duedate && a.duedate < ahora ? 'vencida' : 'pendiente');
  return { nombre: a.name, vence: a.duedate, vence_txt: a.duedate ? fmt(a.duedate) : 'sin fecha', estado, nota: notaDe(a.id) };
}).sort((x, y) => x.vence - y.vence);
const notas = items.filter(i => i.itemmodule === 'assign').map(i => ({ nombre: i.itemname, nota: i.graderaw !== null ? r1(10 * i.graderaw / (i.grademax || 10)) : null }));
const conNota = notas.filter(n => n.nota !== null);
const promedio = conNota.length ? r1(conNota.reduce((t, n) => t + n.nota, 0) / conNota.length) : null;
return [{ json: { alumno, notas, promedio, tareas } }];
`);
  save('12-notas-tareas.json', workflow('12 · Notas y tareas desde Moodle (bot de consultas)',
    [wh, curso, tareas, notas, entregas, armar],
    [[wh, curso], [curso, tareas], [tareas, notas], [notas, entregas], [entregas, armar]]));
}
