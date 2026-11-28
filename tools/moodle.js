// Cliente mínimo de la API REST de Moodle (web services).
// Es el mismo contrato que usa n8n con el nodo HTTP Request.

const MOODLE_URL = process.env.MOODLE_URL || 'http://127.0.0.1:8081';
const MOODLE_TOKEN = process.env.MOODLE_TOKEN;

// Moodle espera arrays "aplanados": users[0][username]=x
function flatten(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v !== null && typeof v === 'object') flatten(v, key, out);
    else if (v !== undefined) out.append(key, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  }
  return out;
}

export async function moodle(wsfunction, params = {}) {
  if (!MOODLE_TOKEN) throw new Error('Falta MOODLE_TOKEN (ver README, paso de bootstrap)');
  const body = flatten(params);
  body.append('wstoken', MOODLE_TOKEN);
  body.append('wsfunction', wsfunction);
  body.append('moodlewsrestformat', 'json');
  const res = await fetch(`${MOODLE_URL}/webservice/rest/server.php`, { method: 'POST', body });
  const data = await res.json();
  if (data && data.exception) throw new Error(`${wsfunction}: ${data.errorcode} - ${data.message}`);
  return data;
}
