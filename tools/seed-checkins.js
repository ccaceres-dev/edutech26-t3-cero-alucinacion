// Genera SQL con 7 días hábiles de check-ins SINTÉTICOS para los 30 alumnos del curso 9A-2026.
// Los ids salen de Moodle (API), así que hay que correr antes seed-moodle.js.
//
// Uso:
//   set -a; . ./.env; set +a; node tools/seed-checkins.js | docker exec -i pulse-db psql -U pulse -d pulse
//
// Casos preparados para la demo:
//   est07 Mateo Ruiz   → ánimo bajando 4,3,2,2 y luego 3 faltas seguidas en Moodle  → 🟡 al correr el barrido
//   est01 Sofía Mora   → 2 días seguidos con ánimo 2: si HOY hace un check-in triste → 🟠 en vivo
//   el resto           → ánimo normal (3–5), niveles A2–B2 y errores típicos

import { moodle } from './moodle.js';

const ERRORES = ['past simple', 'subject-verb agreement', 'pronunciation: th', 'prepositions', 'ninguno', 'word order'];
const FRASES = {
  bien: ["I'm feeling good because I played football yesterday.", "I feel happy, my test was easy.", "I'm fine, a bit tired but okay."],
  mal: ["I don't feel very good. I'm tired and sad.", "Not good. I had problems at home.", "I feel bad, I don't want to talk much."],
};

let seed = 7;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const q = (s) => (s === null ? 'NULL' : `'${String(s).replace(/'/g, "''")}'`);

// Días hábiles anteriores a hoy (hora de Quito), del más antiguo al más reciente
function previousSchoolDays(n) {
  const out = [];
  const d = new Date(Date.now() - 5 * 3600e3);
  while (out.length < n) {
    d.setUTCDate(d.getUTCDate() - 1);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.unshift(d.toISOString().slice(0, 10));
  }
  return out;
}

const course = (await moodle('core_course_get_courses_by_field', { field: 'shortname', value: '9A-2026' })).courses[0];
const users = await moodle('core_enrol_get_enrolled_users', { courseid: course.id });
const students = users.filter((u) => /^est\d+$/.test(u.username)).sort((a, b) => a.username.localeCompare(b.username));

const dias = previousSchoolDays(7);
const NIVELES = ['A2', 'A2', 'B1', 'B1', 'B1', 'B2'];
const sqlLines = [
  `DELETE FROM checkins WHERE fecha >= '${dias[0]}';`,
  `DELETE FROM alertas;`,
];

for (const s of students) {
  const nombre = `${s.firstname} ${s.lastname}`;
  const nivel = pick(NIVELES);
  dias.forEach((fecha, i) => {
    let animo = 3 + Math.floor(rand() * 3); // 3..5
    let ausente = false;

    if (s.username === 'est07') {
      // Mateo: 4 días con ánimo bajando y luego deja de venir (3 faltas en Moodle)
      const curva = [4, 4, 3, 2, 2];
      if (i < 4) animo = curva[i + 1] ?? 2; else ausente = true;
      if (i === 0) animo = 4;
    }
    if (s.username === 'est01' && i >= dias.length - 2) animo = 2; // Sofía: 2 días bajos antes de hoy
    if (ausente) return;

    const frase = animo <= 2 ? pick(FRASES.mal) : pick(FRASES.bien);
    sqlLines.push(
      `INSERT INTO checkins (moodle_userid, nombre, fecha, idioma, transcripcion, nivel_cefr, consejo, error_comun, animo, energia, riesgo) VALUES ` +
      `(${s.id}, ${q(nombre)}, '${fecha}', 'en', ${q(frase)}, '${nivel}', ${q('Nice job! Try to use the past simple: "I played". (¡Bien! Usa el pasado simple.)')}, ` +
      `${q(pick(ERRORES))}, ${animo}, ${Math.max(1, animo - (rand() < 0.3 ? 1 : 0))}, 'ninguno');`,
    );
  });
}

console.log(sqlLines.join('\n'));
console.error(`-- ${students.length} alumnos, días ${dias[0]} a ${dias.at(-1)}`);
