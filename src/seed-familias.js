// Representantes sintéticos (uno por alumno; rep01 tiene además a un segundo hijo).
// Cada familia recibe un CÓDIGO personal para su enlace de registro en Telegram:
//   https://t.me/<bot>?start=<codigo>   → un toque y queda vinculada a su hijo/a.
// El código se deriva del usuario + MOODLE_TOKEN: es estable entre reinicios y no se puede adivinar.
// Uso: node src/seed-familias.js | docker exec -i pulse-db psql -q -U pulse -d pulse
// SOLO DATOS SINTÉTICOS.
import { createHash } from 'node:crypto';
import { moodle } from './moodle.js';

const NOMBRES = ['Lucía', 'Carmen', 'Jorge', 'Patricia', 'Diego', 'Rosa', 'Lucía', 'Fernando', 'Mónica', 'Pablo',
  'Gabriela', 'Andrés', 'Verónica', 'Ricardo', 'Elena', 'Marco', 'Silvia', 'Héctor', 'Daniela', 'Luis',
  'Paola', 'Raúl', 'Cristina', 'Javier', 'Natalia', 'Óscar', 'Adriana', 'Iván', 'Teresa', 'Manuel'];

const codigo = (usuario) => 'f' + createHash('sha256').update(usuario + ':' + (process.env.MOODLE_TOKEN || 'demo')).digest('hex').slice(0, 9);

const [curso] = (await moodle('core_course_get_courses_by_field', { field: 'shortname', value: '9A-2026' })).courses;
const alumnos = (await moodle('core_enrol_get_enrolled_users', { courseid: curso.id }))
  .filter((u) => u.roles.some((r) => r.shortname === 'student'))
  .sort((a, b) => a.username.localeCompare(b.username));

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const fila = (usuario, nombre, tel, a) =>
  `(${q(usuario)}, ${q(nombre)}, ${q(tel)}, ${a.id}, ${q(a.firstname + ' ' + a.lastname)}, ${q(codigo(usuario))})`;
const filas = alumnos.map((a, i) => {
  const n = a.username.replace(/\D/g, '');
  return fila('rep' + n, NOMBRES[i % NOMBRES.length] + ' ' + a.lastname, '5939990000' + n, a);
});
// rep01 también es representante del alumno 02 (para probar "¿de cuál de tus hijos?")
if (alumnos[1]) filas.push(fila('rep01', NOMBRES[0] + ' ' + alumnos[0].lastname, '593999000001', alumnos[1]));

console.log('ALTER TABLE representantes ADD COLUMN IF NOT EXISTS alumno TEXT;');
console.log('ALTER TABLE representantes ADD COLUMN IF NOT EXISTS codigo TEXT;');
console.log('DELETE FROM representantes;');
console.log(`INSERT INTO representantes (usuario, nombre, telefono, moodle_userid, alumno, codigo) VALUES\n${filas.join(',\n')};`);
console.error(`-- ${filas.length} filas de representantes`);
