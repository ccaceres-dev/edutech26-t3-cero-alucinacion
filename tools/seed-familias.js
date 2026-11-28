// Representantes sintéticos (uno por alumno; rep01 tiene además a un segundo hijo).
// Uso: node tools/seed-familias.js | docker exec -i pulse-db psql -q -U pulse -d pulse
// SOLO DATOS SINTÉTICOS.
import { moodle } from './moodle.js';

const NOMBRES = ['Lucía', 'Carmen', 'Jorge', 'Patricia', 'Diego', 'Rosa', 'Lucía', 'Fernando', 'Mónica', 'Pablo',
  'Gabriela', 'Andrés', 'Verónica', 'Ricardo', 'Elena', 'Marco', 'Silvia', 'Héctor', 'Daniela', 'Luis',
  'Paola', 'Raúl', 'Cristina', 'Javier', 'Natalia', 'Óscar', 'Adriana', 'Iván', 'Teresa', 'Manuel'];

const [curso] = (await moodle('core_course_get_courses_by_field', { field: 'shortname', value: '9A-2026' })).courses;
const alumnos = (await moodle('core_enrol_get_enrolled_users', { courseid: curso.id }))
  .filter((u) => u.roles.some((r) => r.shortname === 'student'))
  .sort((a, b) => a.username.localeCompare(b.username));

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const filas = alumnos.map((a, i) => {
  const n = a.username.replace(/\D/g, '');
  return `(${q('rep' + n)}, ${q(NOMBRES[i % NOMBRES.length] + ' ' + a.lastname)}, ${q('5939990000' + n)}, ${a.id})`;
});
// rep01 también es representante del alumno 02 (para probar "¿de cuál de tus hijos?")
const a2 = alumnos[1];
if (a2) filas.push(`('rep01', ${q(NOMBRES[0] + ' ' + alumnos[0].lastname)}, '593999000001', ${a2.id})`);

console.log('DELETE FROM representantes;');
console.log(`INSERT INTO representantes (usuario, nombre, telefono, moodle_userid) VALUES\n${filas.join(',\n')};`);
console.error(`-- ${filas.length} filas de representantes`);
