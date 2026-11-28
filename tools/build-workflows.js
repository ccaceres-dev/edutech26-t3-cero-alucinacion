// Genera los flujos de n8n de Eight Pulse en workflows/*.json
// Uso: node tools/build-workflows.js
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
// 02 · Check-in de voz: nota de voz → transcripción (OpenAI) → análisis (gpt-4o-mini)
//      → check-in → motor de riesgo
// ─────────────────────────────────────────────────────────────────────────────
{
  const wh = webhook('POST /webhook/checkin', 'checkin');

  const preparar = code('Preparar análisis', `
// Entrada (JSON):
//   moodle_userid  (obligatorio) id del alumno en Moodle
//   nombre         (opcional)
//   audio_base64 + mime  → se transcribe y se analiza con OpenAI (el audio NO se guarda)
//   texto                → alternativa sin audio (va directo al análisis)
//   analisis             → modo simulado/respaldo: se salta la IA (demo sin internet)
const b = $json.body || {};
if (!b.moodle_userid) throw new Error('Falta moodle_userid');

if (b.analisis) return [{ json: { ...b, modo: 'simulado' } }];
if (!b.audio_base64 && !b.texto) throw new Error('Envía audio_base64, texto o analisis');

return [{ json: {
  moodle_userid: b.moodle_userid, nombre: b.nombre || null, curso: b.curso || '9A-2026', modo: 'openai',
  audio_base64: b.audio_base64 || null, mime: b.mime || 'audio/ogg', texto: b.texto || '',
} }];
`);

  const usarIA = ifTrue('¿Usar OpenAI?', "={{ $json.modo === 'openai' }}");
  const traeAudio = ifTrue('¿Trae audio?', '={{ !!$json.audio_base64 }}');

  const audioArchivo = code('Audio a archivo (no se guarda)', `
// OpenAI deduce el formato por la extensión: Telegram manda ogg/opus y la app web, webm.
const mime = String($json.mime || 'audio/ogg').split(';')[0].trim();
const EXT = { 'audio/ogg': 'ogg', 'audio/oga': 'ogg', 'audio/opus': 'ogg', 'audio/webm': 'webm', 'video/webm': 'webm',
  'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav' };
const ext = EXT[mime] || 'ogg';
const binary = await this.helpers.prepareBinaryData(Buffer.from($json.audio_base64, 'base64'), 'nota.' + ext, mime);
return [{ json: {}, binary: { audio: binary } }];
`);

  const transcribir = node('OpenAI: transcribir audio', 'n8n-nodes-base.httpRequest', 4.2, {
    method: 'POST',
    url: 'https://api.openai.com/v1/audio/transcriptions',
    sendHeaders: true,
    headerParameters: OPENAI_AUTH,
    sendBody: true,
    contentType: 'multipart-form-data',
    bodyParameters: { parameters: [
      { parameterType: 'formBinaryData', name: 'file', inputDataFieldName: 'audio' },
      { name: 'model', value: "={{ $env.OPENAI_MODEL_TRANSCRIPCION || 'gpt-4o-mini-transcribe' }}" },
    ] },
    options: { timeout: 60000 },
  }, { retryOnFail: true, maxTries: 2 });

  const armar = code('Armar análisis', `
// Llega la transcripción ({ text }) o, sin audio, el texto que mandó el alumno.
const prev = $('Preparar análisis').first().json;
const texto = String($json.text ?? prev.texto ?? '').trim();

const PROMPT = \`Eres el asistente del ritual matutino de un colegio bilingüe en Quito.
Un alumno de 12 a 17 años respondió en voz alta: "How are you feeling today, and why?".
Puede haber respondido en inglés o en español. Recibes la TRANSCRIPCIÓN de lo que dijo
(no el audio), así que no evalúes la pronunciación.

Devuelve SOLO el JSON pedido:
- transcripcion: la transcripción recibida, sin cambios.
- idioma: "en" o "es".
- nivel_cefr: nivel estimado de inglés (A1, A2, B1, B2, C1). Si habló en español, "NA".
- consejo: UN consejo corto y amable para mejorar su inglés, a su nivel, en inglés simple,
  seguido de la traducción al español entre paréntesis. Empieza reconociendo algo que hizo bien.
- error_comun: etiqueta corta del error principal de gramática o vocabulario (ej. "past simple",
  "subject-verb agreement"). "ninguno" si no hay.
- animo: 1 (muy mal) a 5 (muy bien), según lo que dice.
- energia: 1 a 5.
- riesgo: "palabra_riesgo" si menciona autolesión, ideas de muerte, acoso/bullying,
  violencia o maltrato en casa, abuso, o que alguien le hace daño. Si no, "ninguno".
- frase_riesgo: la frase exacta que motivó el riesgo, o "".
No diagnostiques. No inventes. Si la transcripción está vacía o no se entiende, transcripcion = "" y animo = 3.\`;

const schema = {
  type: 'object',
  properties: {
    transcripcion: { type: 'string' },
    idioma: { type: 'string', enum: ['en', 'es'] },
    nivel_cefr: { type: 'string', enum: ['A1', 'A2', 'B1', 'B2', 'C1', 'NA'] },
    consejo: { type: 'string' },
    error_comun: { type: 'string' },
    animo: { type: 'integer' },
    energia: { type: 'integer' },
    riesgo: { type: 'string', enum: ['ninguno', 'palabra_riesgo'] },
    frase_riesgo: { type: 'string' },
  },
  required: ['transcripcion', 'idioma', 'nivel_cefr', 'consejo', 'error_comun', 'animo', 'energia', 'riesgo', 'frase_riesgo'],
  additionalProperties: false,
};

const openai = {
  temperature: 0.2,
  response_format: { type: 'json_schema', json_schema: { name: 'checkin', strict: true, schema } },
  messages: [
    { role: 'system', content: PROMPT },
    { role: 'user', content: 'Transcripción del alumno: ' + (texto || '(vacía)') },
  ],
};
// Importante: el audio no se reenvía a ningún otro nodo ni se guarda.
return [{ json: { moodle_userid: prev.moodle_userid, nombre: prev.nombre, curso: prev.curso, texto, openai } }];
`);

  // Cascada: si el modelo principal falla o se queda sin cuota, se usa el de respaldo.
  const llamarIA = openaiChat('OpenAI: modelo principal', 'Armar análisis', MODELO, { onError: 'continueRegularOutput' }, 30000);
  const fallo = ifTrue('¿Falló el principal?', '={{ !$json.choices }}');
  const respaldo = openaiChat('OpenAI: modelo de respaldo', 'Armar análisis', MODELO_RESPALDO, { retryOnFail: true, maxTries: 2 }, 30000);

  const leerIA = code('Leer respuesta de OpenAI', `
const prev = $('Armar análisis').first().json;
const msg = $json.choices?.[0]?.message || {};
if (msg.refusal) throw new Error('OpenAI rechazó la solicitud: ' + msg.refusal);
const txt = msg.content || '{}';
let analisis;
try { analisis = JSON.parse(txt); } catch { throw new Error('OpenAI no devolvió JSON: ' + txt.slice(0, 200)); }
// La transcripción oficial es la del servicio de transcripción, no la que reescriba el modelo
if (prev.texto) analisis.transcripcion = prev.texto;
return [{ json: { moodle_userid: prev.moodle_userid, nombre: prev.nombre, curso: prev.curso, analisis } }];
`);

  const normalizar = code('Normalizar + red de seguridad', `
const j = $json;
const a = j.analisis || {};
const clamp = (v, d = 3) => Math.min(5, Math.max(1, Math.round(Number(v) || d)));

// Red de seguridad: aunque la IA no lo marque, ciertas palabras SIEMPRE escalan al DECE.
const RIESGO = /(suicid|matarme|me quiero morir|no quiero vivir|hacerme daño|cortarme|kill myself|want to die|hurt myself|self[- ]harm|me pegan|me golpea|abus|bullying|me molestan todos|acoso|they hit me|nobody likes me)/i;
const texto = a.transcripcion || '';
const riesgo = (a.riesgo === 'palabra_riesgo' || RIESGO.test(texto)) ? 'palabra_riesgo' : 'ninguno';

return [{ json: {
  moodle_userid: Number(j.moodle_userid),
  nombre: j.nombre || null,
  curso: j.curso || '9A-2026',
  idioma: a.idioma === 'es' ? 'es' : 'en',
  transcripcion: texto,
  nivel_cefr: a.nivel_cefr || 'NA',
  consejo: a.consejo || '',
  error_comun: a.error_comun || 'ninguno',
  animo: clamp(a.animo),
  energia: clamp(a.energia),
  riesgo,
  frase_riesgo: a.frase_riesgo || (riesgo !== 'ninguno' ? (texto.match(RIESGO) || [''])[0] : ''),
} }];
`);

  const guardar = sql('Guardar check-in', `
INSERT INTO checkins (moodle_userid, nombre, idioma, transcripcion, nivel_cefr, consejo, error_comun, animo, energia, riesgo)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
ON CONFLICT (moodle_userid, fecha) DO UPDATE SET
  nombre = EXCLUDED.nombre, idioma = EXCLUDED.idioma, transcripcion = EXCLUDED.transcripcion,
  nivel_cefr = EXCLUDED.nivel_cefr, consejo = EXCLUDED.consejo, error_comun = EXCLUDED.error_comun,
  animo = EXCLUDED.animo, energia = EXCLUDED.energia, riesgo = EXCLUDED.riesgo, creado = now()
RETURNING id
`, '={{ [$json.moodle_userid, $json.nombre, $json.idioma, $json.transcripcion, $json.nivel_cefr, $json.consejo, $json.error_comun, $json.animo, $json.energia, $json.riesgo] }}');

  const riesgo = httpJson('Evaluar riesgo', `${SELF}/riesgo`,
    "={{ JSON.stringify({ moodle_userid: $('Normalizar + red de seguridad').first().json.moodle_userid, nombre: $('Normalizar + red de seguridad').first().json.nombre, curso: $('Normalizar + red de seguridad').first().json.curso }) }}",
    { options: { timeout: 30000 } });

  // Al alumno solo le devolvemos el feedback de inglés. Las alertas NO se le muestran.
  const respuesta = respondJson('Responder al alumno', `={{ JSON.stringify({
  ok: true,
  consejo: $('Normalizar + red de seguridad').first().json.consejo,
  nivel_cefr: $('Normalizar + red de seguridad').first().json.nivel_cefr,
  transcripcion: $('Normalizar + red de seguridad').first().json.transcripcion,
  mensaje: 'Thanks for sharing! / ¡Gracias por compartir!',
  _demo_alertas: $json.alertas
}) }}`);

  save('02-checkin-voz.json', workflow('02 · Check-in de voz (OpenAI)',
    [wh, preparar, usarIA, traeAudio, audioArchivo, transcribir, armar, llamarIA, fallo, respaldo, leerIA, normalizar, guardar, riesgo, respuesta],
    [[wh, preparar], [preparar, usarIA], [usarIA, traeAudio, 0], [usarIA, normalizar, 1],
     [traeAudio, audioArchivo, 0], [traeAudio, armar, 1], [audioArchivo, transcribir], [transcribir, armar],
     [armar, llamarIA], [llamarIA, fallo], [fallo, respaldo, 0], [fallo, leerIA, 1], [respaldo, leerIA], [leerIA, normalizar],
     [normalizar, guardar], [guardar, riesgo], [riesgo, respuesta]]));
}

// ─────────────────────────────────────────────────────────────────────────────
// 03 · Motor de riesgo: historial de ánimo + asistencia de Moodle → alerta al DECE
// ─────────────────────────────────────────────────────────────────────────────
{
  const wh = webhook('POST /webhook/riesgo', 'riesgo');

  const historial = sql('Historial del alumno', `
SELECT
  COALESCE((SELECT json_agg(c ORDER BY c.fecha) FROM (
      SELECT fecha::text, animo, energia, riesgo, transcripcion, nombre
      FROM checkins WHERE moodle_userid = $1 AND fecha > CURRENT_DATE - 21) c), '[]'::json) AS historial,
  COALESCE((SELECT json_agg(DISTINCT nivel) FROM alertas
      WHERE moodle_userid = $1 AND creado::date = CURRENT_DATE), '[]'::json) AS alertas_hoy
`, '={{ [Number($json.body.moodle_userid)] }}');

  const asistencia = node('Moodle: asistencia (conector)', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `={{ '${SELF}/asistencia?curso=' + encodeURIComponent($('POST /webhook/riesgo').first().json.body.curso || '9A-2026') }}`,
    options: { timeout: 30000 },
  }, { continueOnFail: true });

  const reglas = code('Reglas de riesgo', `
const body = $('POST /webhook/riesgo').first().json.body;
const id = Number(body.moodle_userid);
const { historial = [], alertas_hoy = [] } = $('Historial del alumno').first().json;
const asis = ($json.alumnos || []).find(a => Number(a.alumno) === id) || null;
const nombre = body.nombre || asis?.nombre || historial.at(-1)?.nombre || ('Alumno ' + id);

const hoy = new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10); // hora de Quito
const ultimo = historial.at(-1);
const animos = historial.map(h => h.animo);
const prom = xs => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;

const alertas = [];
const add = (nivel, motivo, pregunta) => { if (!alertas_hoy.includes(nivel)) alertas.push({ nivel, motivo, pregunta }); };

// 🔴 Palabras de riesgo en el check-in de hoy: inmediata
if (ultimo && ultimo.fecha === hoy && ultimo.riesgo !== 'ninguno') {
  add('rojo',
    'En su check-in de hoy mencionó algo que requiere atención inmediata: "' + (ultimo.transcripcion || '').slice(0, 160) + '"',
    'Hola, ¿tienes unos minutos para conversar? Quería saber cómo estás de verdad.');
}

// 🟠 3 check-ins seguidos con ánimo bajo (≤ 2), o caída brusca frente a su propio promedio
const ult3 = animos.slice(-3);
const previos = animos.slice(0, -1);
if (ult3.length === 3 && ult3.every(a => a <= 2)) {
  add('naranja', 'Tres check-ins seguidos con ánimo bajo (' + ult3.join(', ') + ' de 5).',
    'He notado que estos días has estado más bajoneado/a. ¿Pasó algo que quieras contarme?');
} else if (ultimo && ultimo.fecha === hoy && previos.length >= 3 && ultimo.animo <= prom(previos) - 2) {
  add('naranja', 'Caída brusca de ánimo hoy (' + ultimo.animo + ' de 5; su promedio es ' + prom(previos).toFixed(1) + ').',
    '¿Cómo te fue ayer y esta mañana? Te noto distinto/a hoy.');
}

// 🟡 Señal cruzada: ánimo a la baja + faltas sin justificar en Moodle
const tendencia = animos.length >= 4 && prom(animos.slice(-3)) <= prom(animos.slice(0, -3)) - 1;
if (asis && asis.faltasSeguidas >= 2 && (tendencia || ult3.some(a => a <= 2))) {
  add('amarillo', 'Su ánimo venía bajando (' + animos.slice(-4).join(' → ') + ') y ahora lleva ' + asis.faltasSeguidas + ' faltas seguidas sin justificar en Moodle.',
    'Llamar al representante para saber cómo está y si necesita apoyo para volver.');
} else if (asis && asis.faltasSeguidas >= 3) {
  add('amarillo', 'Lleva ' + asis.faltasSeguidas + ' faltas seguidas sin justificar en Moodle.',
    'Contactar al tutor y al representante para conocer el motivo de las ausencias.');
}

return [{ json: {
  moodle_userid: id, nombre, alertas,
  contexto: { checkins: historial.length, animos: animos.slice(-7), asistencia: asis },
} }];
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
const texto = '*Eight Pulse · Alerta para DECE*\\n' + r.nombre + '\\n\\n' + lineas.join('\\n\\n') +
  '\\n\\nEsta alerta no es un diagnóstico. Revisa el panel: http://localhost:5679/webhook/panel/dece';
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

  // Telegram al DECE (flujo 07). Si no hay bot configurado, el 07 no hace nada.
  const telegram = httpJson('Telegram al DECE (flujo 07)', `${SELF}/telegram/dece`,
    '={{ JSON.stringify({ texto: $json.texto }) }}', { options: { timeout: 5000 } });
  telegram.onError = 'continueRegularOutput';

  const responder = respondJson('Responder', "={{ JSON.stringify($('Reglas de riesgo').first().json) }}");

  save('03-motor-riesgo.json', workflow('03 · Motor de riesgo → alerta al DECE',
    [wh, historial, asistencia, reglas, hayAlerta, guardarAlertas, armarMensaje, telegram, enviar, whatsapp, responder],
    [[wh, historial], [historial, asistencia], [asistencia, reglas], [reglas, hayAlerta],
     [hayAlerta, guardarAlertas, 0], [hayAlerta, responder, 1],
     [guardarAlertas, armarMensaje], [armarMensaje, telegram], [telegram, enviar], [enviar, whatsapp, 0], [enviar, responder, 1], [whatsapp, responder]]));
}

// ─────────────────────────────────────────────────────────────────────────────
// 04 · Paneles: DECE (individual) y docente (solo agregado)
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
       COALESCE((SELECT json_agg(c.animo ORDER BY c.fecha) FROM (
          SELECT animo, fecha FROM checkins WHERE moodle_userid = a.moodle_userid ORDER BY fecha DESC LIMIT 7) c), '[]') AS animos,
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
const barras = xs => '<div class="bars" title="Ánimo últimos días (1–5)">' +
  xs.map(a => '<span style="height:' + (a * 8) + 'px"></span>').join('') + '</div>';
const tarjetas = rows.map(r => \`
  <div class="card">
    <div class="row"><span class="name">\${esc(r.nombre)}</span><span class="chip \${r.nivel}">\${r.nivel.toUpperCase()}</span></div>
    <div class="mut">\${esc(r.cuando)} · estado: \${esc(r.estado)}</div>
    <p>\${esc(r.motivo)}</p>
    \${barras(r.animos || [])}
    \${(r.justificaciones || []).map(j => '<div class="mut">📝 Justificación de la familia (' + esc(j.estado) + '): ' + esc(j.motivo) + ' · ' + esc(j.fechas) + '</div>').join('')}
    <div class="q">💬 \${esc(r.pregunta)}</div>
  </div>\`).join('');
const html = '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Eight Pulse · DECE</title>' + CSS + '</head><body><main>' +
  '<h1>Panel DECE</h1><p class="sub">Alertas de los últimos 7 días. La IA no diagnostica: tú decides qué hacer.</p>' +
  '<div class="grid">' + (tarjetas || '<div class="card empty">Sin alertas. 🌱</div>') + '</div></main></body></html>';
return [{ json: { html } }];
`);
  const respDece = respondHtml('Responder HTML DECE');

  // Docente
  const whDoc = webhook('GET /webhook/panel/docente', 'panel/docente', 'GET');
  const datosDoc = sql('Resumen agregado del curso', `
SELECT
  (SELECT count(*) FROM checkins WHERE fecha = CURRENT_DATE) AS checkins_hoy,
  (SELECT round(avg(animo)::numeric, 1) FROM checkins WHERE fecha = CURRENT_DATE) AS animo_hoy,
  (SELECT COALESCE(json_agg(d ORDER BY d.fecha), '[]') FROM (
      SELECT fecha::text, round(avg(animo)::numeric, 1) AS animo, count(*) AS n
      FROM checkins WHERE fecha > CURRENT_DATE - 14 GROUP BY fecha) d) AS animo_por_dia,
  (SELECT COALESCE(json_agg(n ORDER BY n.nivel_cefr), '[]') FROM (
      SELECT nivel_cefr, count(DISTINCT moodle_userid) AS alumnos FROM checkins
      WHERE fecha > CURRENT_DATE - 14 AND nivel_cefr <> 'NA' GROUP BY nivel_cefr) n) AS niveles,
  (SELECT COALESCE(json_agg(e), '[]') FROM (
      SELECT error_comun, count(*) AS veces FROM checkins
      WHERE fecha > CURRENT_DATE - 7 AND error_comun <> 'ninguno' GROUP BY error_comun ORDER BY 2 DESC LIMIT 5) e) AS errores
`);
  const htmlDoc = code('HTML panel docente', `
const CSS = ${JSON.stringify(CSS)};
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const d = $json;
const top = (d.errores || [])[0];
const barras = (d.animo_por_dia || []).map(x => '<span title="' + x.fecha + ': ' + x.animo + '" style="height:' + (x.animo * 8) + 'px"></span>').join('');
const niveles = (d.niveles || []).map(n => '<tr><td>' + esc(n.nivel_cefr) + '</td><td>' + n.alumnos + ' alumnos</td></tr>').join('');
const errores = (d.errores || []).map(e => '<tr><td>' + esc(e.error_comun) + '</td><td>' + e.veces + ' veces</td></tr>').join('');
const html = '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Eight Pulse · Docente</title>' + CSS + '</head><body><main>' +
  '<h1>Panel docente · 9no EGB A</h1><p class="sub">Solo datos agregados del grupo. El detalle individual de bienestar lo ve únicamente el DECE.</p>' +
  '<div class="kpis">' +
  '<div class="card kpi"><span class="mut">Check-ins hoy</span><b>' + (d.checkins_hoy ?? 0) + '</b></div>' +
  '<div class="card kpi"><span class="mut">Ánimo del grupo hoy</span><b>' + (d.animo_hoy ?? '–') + ' / 5</b></div>' +
  '<div class="card kpi"><span class="mut">Error más común (7 días)</span><b style="font-size:18px">' + esc(top ? top.error_comun : '–') + '</b></div>' +
  '</div><div class="grid">' +
  '<div class="card"><div class="name">Ánimo promedio del grupo (14 días)</div><div class="bars" style="height:44px">' + barras + '</div></div>' +
  '<div class="card"><div class="name">Niveles de speaking</div><table>' + (niveles || '<tr><td class="mut">Sin datos</td></tr>') + '</table></div>' +
  '<div class="card"><div class="name">Para la clase de mañana: errores frecuentes</div><table>' + (errores || '<tr><td class="mut">Sin datos</td></tr>') + '</table></div>' +
  '</div></main></body></html>';
return [{ json: { html } }];
`);
  const respDoc = respondHtml('Responder HTML docente');

  // Secretaría: solicitudes de la Ventanilla Única
  const whSec = webhook('GET /webhook/panel/secretaria', 'panel/secretaria', 'GET');
  const datosSec = sql('Solicitudes', `
SELECT id, 'SOL-' || lpad(id::text, 4, '0') AS codigo, alumno, rep_nombre, motivo, estado, decidido_por, moodle_ok,
       tiene_certificado, jsonb_array_length(COALESCE(sesiones, '[]')) AS n_faltas,
       to_char(fecha_inicio, 'DD/MM') || CASE WHEN fecha_fin <> fecha_inicio THEN '–' || to_char(fecha_fin, 'DD/MM') ELSE '' END AS fechas,
       to_char(creado AT TIME ZONE 'America/Guayaquil', 'DD/MM HH24:MI') AS recibida,
       to_char(fecha_decision AT TIME ZONE 'America/Guayaquil', 'DD/MM HH24:MI') AS decidida,
       round(extract(epoch FROM (fecha_decision - creado)) / 60)::int AS minutos
FROM solicitudes ORDER BY creado DESC LIMIT 100
`);
  datosSec.alwaysOutputData = true;
  const htmlSec = code('HTML panel secretaría', `
const CSS = ${JSON.stringify(CSS)};
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const rows = $input.all().map(i => i.json).filter(r => r.id);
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
const html = '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Ventanilla Única · Secretaría</title>' + CSS +
  '<style>.ok{background:var(--ok)}</style></head><body><main>' +
  '<h1>Ventanilla Única · Secretaría</h1><p class="sub">Justificaciones recibidas por Telegram. La IA prepara los datos; la tutora aprueba; Moodle se actualiza solo.</p>' +
  '<div class="kpis">' +
  '<div class="card kpi"><span class="mut">Pendientes</span><b>' + n('pendiente') + '</b></div>' +
  '<div class="card kpi"><span class="mut">Aprobadas</span><b>' + n('aprobada') + '</b></div>' +
  '<div class="card kpi"><span class="mut">Rechazadas</span><b>' + n('rechazada') + '</b></div>' +
  '<div class="card kpi"><span class="mut">Tiempo medio de respuesta</span><b>' + (prom == null ? '–' : prom + ' min') + '</b></div>' +
  '</div><div class="card"><table><tr><th>Solicitud</th><th>Alumno / representante</th><th>Faltas</th><th>Motivo</th><th>Estado</th><th>Moodle</th></tr>' +
  (filas || '<tr><td colspan="6" class="mut">Aún no hay solicitudes.</td></tr>') + '</table></div></main></body></html>';
return [{ json: { html } }];
`);
  const respSec = respondHtml('Responder HTML secretaría');

  save('04-paneles.json', workflow('04 · Paneles DECE, docente y secretaría',
    [whDece, datosDece, htmlDece, respDece, whDoc, datosDoc, htmlDoc, respDoc, whSec, datosSec, htmlSec, respSec],
    [[whDece, datosDece], [datosDece, htmlDece], [htmlDece, respDece], [whDoc, datosDoc], [datosDoc, htmlDoc], [htmlDoc, respDoc],
     [whSec, datosSec], [datosSec, htmlSec], [htmlSec, respSec]]));
}

// ─────────────────────────────────────────────────────────────────────────────
// 06 · App de check-in (respaldo de la web): graba la voz en el navegador y la envía a /checkin
// ─────────────────────────────────────────────────────────────────────────────
{
  const wh = webhook('GET /webhook/app', 'app', 'GET');
  const asistencia = node('Moodle: alumnos del curso', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `${SELF}/asistencia?curso=9A-2026`, options: { timeout: 30000 },
  });
  const html = code('HTML app de check-in', `
const alumnos = ($json.alumnos || []).map(a => ({ id: a.alumno, nombre: a.nombre })).sort((a, b) => a.nombre.localeCompare(b.nombre));
const page = \`<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Good morning, Eight!</title>
<style>
  :root{--bg:#f7f7f5;--card:#fff;--ink:#1d1d1f;--mut:#6e6e73;--acc:#0a7cff;--rec:#d92d20}
  @media (prefers-color-scheme:dark){:root{--bg:#111113;--card:#1c1c1f;--ink:#f2f2f2;--mut:#a1a1a6}}
  body{margin:0;font:16px/1.5 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--ink);display:grid;place-items:center;min-height:100vh}
  main{width:min(460px,92vw);background:var(--card);border-radius:20px;padding:28px;box-shadow:0 10px 40px #0001;text-align:center}
  h1{margin:0 0 4px;font-size:26px}.q{font-size:20px;margin:18px 0}.mut{color:var(--mut);font-size:14px}
  select{width:100%;padding:10px;border-radius:10px;font-size:16px;margin:8px 0 4px}
  button{border:0;border-radius:999px;font-size:18px;font-weight:600;padding:16px 28px;margin:10px 4px;cursor:pointer;background:var(--acc);color:#fff}
  button.rec{background:var(--rec)}button:disabled{opacity:.4}
  #out{margin-top:18px;text-align:left;white-space:pre-wrap}.tip{background:#0a7cff14;border-radius:12px;padding:12px 14px}
</style></head><body><main>
<h1>Good morning! ☀️</h1><p class="mut">Ritual de Positivismo y Felicidad · 30 segundos</p>
<select id="alumno">\${alumnos.map(a => '<option value="' + a.id + '">' + a.nombre + '</option>').join('')}</select>
<p class="q"><b>How are you feeling today, and why?</b></p>
<p class="mut">Puedes responder en español si lo prefieres.</p>
<button id="btn">🎙️ Hablar</button>
<div id="out"></div>
<script>
const btn = document.getElementById('btn'), out = document.getElementById('out');
let rec, chunks = [], timer;
btn.onclick = async () => {
  if (rec && rec.state === 'recording') { rec.stop(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    rec = new MediaRecorder(stream); chunks = [];
    rec.ondataavailable = e => chunks.push(e.data);
    rec.onstop = async () => {
      clearTimeout(timer); stream.getTracks().forEach(t => t.stop());
      btn.className = ''; btn.textContent = '⏳ Analizando...'; btn.disabled = true;
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
      const b64 = await new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result.split(',')[1]); f.readAsDataURL(blob); });
      const sel = document.getElementById('alumno');
      try {
        const res = await fetch('/webhook/checkin', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ moodle_userid: Number(sel.value), nombre: sel.selectedOptions[0].text, audio_base64: b64, mime: blob.type.split(';')[0] }) });
        const j = await res.json();
        out.innerHTML = j.ok ? '<p class="mut">You said:</p><p>“' + (j.transcripcion || '') + '”</p><div class="tip">💡 ' + (j.consejo || '') + '</div><p class="mut">Nivel estimado: ' + j.nivel_cefr + ' · ' + j.mensaje + '</p>'
                             : '<p>No se pudo analizar. Intenta de nuevo.</p>';
      } catch (e) { out.textContent = 'Error: ' + e.message; }
      btn.disabled = false; btn.textContent = '🎙️ Hablar otra vez';
    };
    rec.start(); btn.className = 'rec'; btn.textContent = '⏹️ Terminar'; out.textContent = '';
    timer = setTimeout(() => rec.state === 'recording' && rec.stop(), 30000);
  } catch (e) { out.textContent = 'No hay acceso al micrófono: ' + e.message + ' (usa http://localhost o https)'; }
};
</script></main></body></html>\`;
return [{ json: { html: page } }];
`);
  const resp = respondHtml('Responder app');
  save('06-app-checkin.json', workflow('06 · App de check-in (respaldo)',
    [wh, asistencia, html, resp], [[wh, asistencia], [asistencia, html], [html, resp]]));
}

// ─────────────────────────────────────────────────────────────────────────────
// 05 · Barrido diario: evalúa a TODOS los alumnos (detecta faltas aunque no hagan check-in)
// ─────────────────────────────────────────────────────────────────────────────
{
  const cron = node('Lunes a viernes 10:00', 'n8n-nodes-base.scheduleTrigger', 1.2, {
    rule: { interval: [{ field: 'cronExpression', expression: '0 10 * * 1-5' }] },
  });
  const manual = node('POST /webhook/barrido', 'n8n-nodes-base.webhook', 2,
    { httpMethod: 'POST', path: 'barrido', responseMode: 'lastNode', options: {} }, { webhookId: 'eight-pulse-barrido' });
  const asistencia = node('Moodle: asistencia del curso', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `${SELF}/asistencia?curso=9A-2026`, options: { timeout: 30000 },
  });
  const separar = code('Un item por alumno', `
return ($json.alumnos || []).map(a => ({ json: { moodle_userid: a.alumno, nombre: a.nombre, curso: '9A-2026' } }));
`);
  const evaluar = httpJson('Evaluar riesgo (cada alumno)', `${SELF}/riesgo`, '={{ JSON.stringify($json) }}');
  const resumen = code('Resumen', `
const r = $input.all().map(i => i.json);
const conAlerta = r.filter(x => (x.alertas || []).length);
return [{ json: { evaluados: r.length, con_alerta: conAlerta.map(x => ({ nombre: x.nombre, niveles: x.alertas.map(a => a.nivel) })) } }];
`);
  save('05-barrido-diario.json', workflow('05 · Barrido diario de riesgo',
    [cron, manual, asistencia, separar, evaluar, resumen],
    [[cron, asistencia], [manual, asistencia], [asistencia, separar], [separar, evaluar], [evaluar, resumen]]));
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
//   - Alumno: nota de voz del ritual (→ 02 check-in, valor agregado de inglés)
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
  const leer = code('Leer mensaje', `
const u = $json.body || {};
if (u.callback_query) {                     // botón Aprobar / Rechazar
  const c = u.callback_query;
  return [{ json: { chat_id: c.from.id, quien: [c.from.first_name, c.from.last_name].filter(Boolean).join(' '),
    callback: true, texto: '', voz: null, foto: null } }];
}
const m = u.message;
if (!m) return [];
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
  '👋 ¡Hola! Soy la Ventanilla Única de Eight Academy.\\n\\nPara empezar, escríbeme tu usuario:\\n• Representante: rep + número (ej. rep07)\\n• Tutor/a: tu usuario de Moodle\\n• Estudiante: tu usuario de Moodle (ej. est01)' });

if (v.rol === 'representante') {
  if ((t && !t.startsWith('/')) || m.foto) return r('ventanilla', { texto: t, foto: m.foto });
  return r('responder', { respuesta: '👋 Hola, ' + primer(v.nombre) + '.\\nPara justificar una falta, cuéntame qué pasó. Por ejemplo:\\n"Mateo faltó el miércoles y jueves por gripe"\\n\\nSi tienes certificado médico, envíame la foto con el mensaje.' });
}
if (v.rol === 'alumno') {
  if (m.voz) return r('voz', { file_id: m.voz, mime: m.mime });
  if (t && !t.startsWith('/')) return r('texto', { texto: t });
  return r('responder', { respuesta: '☀️ Good morning, ' + primer(v.nombre) + '!\\nSend me a voice note: How are you feeling today, and why?\\n(Puedes responder en español.)' });
}
if (v.rol === 'tutor') return r('responder', { respuesta: '👩‍🏫 Aquí te llegarán las justificaciones de tu curso con los botones Aprobar / Rechazar.\\nPanel: http://localhost:5679/webhook/panel/secretaria' });
return r('responder', { respuesta: '🧭 Aquí recibirás las alertas de bienestar del DECE.\\nPanel: http://localhost:5679/webhook/panel/dece' });
`);

  // 0 dece · 1 vincular · 2 check-in · 3 ventanilla · 4 decisión · 5 responder
  const ruta = switchPor('¿Qué hacer?', 6,
    "={{ ({ dece: 0, vincular: 1, voz: 2, texto: 2, ventanilla: 3, decision: 4 })[$json.accion] ?? 5 }}");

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
    'SELECT usuario, nombre, moodle_userid FROM representantes WHERE usuario = $1', '={{ [$json.usuario] }}');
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
  return [{ json: { chat_id: d.chat_id, rol: 'representante', usuario: d.usuario, moodle_userid: 0, nombre: reps[0].nombre,
    respuesta: '✅ ¡Listo, ' + reps[0].nombre.split(' ')[0] + '! Quedaste registrado/a como representante de ' + hijos.join(' y ') + '.\\n\\n' +
      'Cuando tu hijo/a falte, escríbeme qué pasó (ej. "faltó ayer por gripe") y, si tienes, la foto del certificado. ' +
      'Yo preparo la solicitud y la tutora la aprueba desde aquí. Te aviso cuando quede registrada en el sistema del colegio.' } }];
}
const u = users.find(x => x.username === d.usuario);
if (!u) return [{ json: { chat_id: d.chat_id, rol: '', usuario: d.usuario, moodle_userid: 0, nombre: null,
  respuesta: '🤔 No encontré el usuario "' + d.usuario + '". Revísalo y escríbelo otra vez.' } }];
const roles = (u.roles || []).map(x => x.shortname);
const rol = roles.includes('student') ? 'alumno' : roles.includes('editingteacher') ? 'tutor' : 'dece';
const nombre = u.fullname || (u.firstname + ' ' + u.lastname);
const textos = {
  alumno: '✅ ¡Listo, ' + u.firstname + '!\\n\\n☀️ Cada mañana mándame una nota de voz de 30 segundos:\\nHow are you feeling today, and why?\\n\\nTe devuelvo un consejo de inglés a tu nivel. Tu audio no se guarda.',
  tutor: '✅ ¡Listo, ' + u.firstname + '! Quedaste registrado/a como tutor/a.\\nAquí te llegarán las justificaciones de tus estudiantes con los botones Aprobar / Rechazar. Al aprobar, Moodle se actualiza solo.',
  dece: '✅ ¡Listo, ' + u.firstname + '! Quedaste registrado/a en el DECE.\\nAquí recibirás las alertas de bienestar. La IA no diagnostica: tú decides.',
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

  // Check-in del alumno (valor agregado: inglés + bienestar)
  const esVoz = ifTrue('¿Nota de voz?', "={{ $json.accion === 'voz' }}");
  const getFile = node('Telegram: ubicar audio', 'n8n-nodes-base.httpRequest', 4.2, {
    url: `={{ ${TG} + '/getFile?file_id=' + $json.file_id }}`, options: { timeout: 10000 },
  });
  const bajar = node('Telegram: descargar audio', 'n8n-nodes-base.httpRequest', 4.2, {
    url: "={{ 'https://api.telegram.org/file/bot' + $env.TELEGRAM_BOT_TOKEN + '/' + $json.result.file_path }}",
    options: { timeout: 20000, response: { response: { responseFormat: 'file' } } },
  });
  const aBase64 = code('Audio a base64 (no se guarda)', `
const d = $('Decidir').first().json;
const buf = await this.helpers.getBinaryDataBuffer(0, 'data');
return [{ json: { chat_id: d.chat_id, moodle_userid: d.moodle_userid, nombre: d.nombre,
  audio_base64: buf.toString('base64'), mime: d.mime } }];
`);
  const checkin = httpJson('Check-in (flujo 02)', `${SELF}/checkin`,
    '={{ JSON.stringify({ moodle_userid: $json.moodle_userid, nombre: $json.nombre, audio_base64: $json.audio_base64, mime: $json.mime, texto: $json.texto }) }}',
    { options: { timeout: 90000 } });
  checkin.onError = 'continueRegularOutput';
  const feedback = code('Feedback de inglés', `
const d = $('Decidir').first().json;
const r = $json;
const respuesta = r.ok
  ? '🗣️ You said:\\n"' + (r.transcripcion || '') + '"\\n\\n💡 ' + (r.consejo || '') + '\\n\\n📈 Nivel estimado: ' + r.nivel_cefr + '\\n' + r.mensaje
  : '😕 No pude analizar tu audio. Intenta otra vez en un momento.';
return [{ json: { chat_id: d.chat_id, respuesta } }];
`);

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

  const wf = workflow('07 · Bot de Telegram (representante, tutor, alumno, DECE)',
    [cada3s, offset, getUpdates, separarUpd, reenviar,
     wh, leer, vinculo, decidir, ruta, guardarDece, msgDece, esRep, curso, usuarios, resVinculo, guardarVinculo, tomarResp,
     esVoz, getFile, bajar, aBase64, checkin, feedback, ventanilla, decision, aMensaje, enviar,
     whDece, chatsDece, armarDece, enviarDece],
    [[cada3s, offset], [offset, getUpdates], [getUpdates, separarUpd], [separarUpd, reenviar],
     [wh, leer], [leer, vinculo], [vinculo, decidir], [decidir, ruta],
     [ruta, guardarDece, 0], [guardarDece, msgDece], [msgDece, aMensaje],
     [ruta, esRep, 1], [esRep, curso], [curso, usuarios], [usuarios, resVinculo], [resVinculo, guardarVinculo],
     [guardarVinculo, tomarResp], [tomarResp, aMensaje],
     [ruta, esVoz, 2], [esVoz, getFile, 0], [getFile, bajar], [bajar, aBase64], [aBase64, checkin], [esVoz, checkin, 1],
     [checkin, feedback], [feedback, aMensaje],
     [ruta, ventanilla, 3], [ruta, decision, 4], [ruta, aMensaje, 5],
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
if (!hijo) return out('¿De cuál de tus hijos/as es la justificación: ' + p.hijos.map(h => h.nombre.split(' ')[0]).join(' o ') + '? Escríbeme de nuevo con su nombre, la fecha y el motivo.');
const nom = hijo.nombre.split(' ')[0];

const pend = hijo.faltas;
if (!pend.length) return out('✅ ' + hijo.nombre + ' no tiene faltas sin justificar en el sistema. No hace falta hacer nada. 🙂');
const lista = pend.map(f => fmt(f.fecha)).join(', ');
if (!a.fecha_inicio) return out('📅 ¿Qué día(s) faltó ' + nom + '? En el sistema tiene faltas sin justificar el ' + lista + '.\\nEscríbeme de nuevo con la fecha y el motivo.');
if (!a.motivo) return out('📝 ¿Cuál fue el motivo de la falta de ' + nom + '? Escríbeme de nuevo con la fecha y el motivo (ej. "faltó el ' + fmt(pend[0].fecha) + ' por gripe").');

const fi = a.fecha_inicio, ff = a.fecha_fin || a.fecha_inicio;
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
for (const t of chats) {
  if (s.certificado_file_id) m.push({ metodo: 'sendPhoto', payload: { chat_id: t, photo: s.certificado_file_id, caption: '📎 Adjunto de ' + cod } });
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
