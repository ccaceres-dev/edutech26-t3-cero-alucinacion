// Prepara la demo en vivo: "la tutora marca la falta en Moodle y desde ahí arranca todo".
//  1) Crea la sesión de asistencia de HOY (si no existe) y marca a todos como Presentes.
//     En la demo, la tutora entra a Moodle → Asistencia → sesión de hoy y cambia a un alumno a "Ausente".
//  2) Imprime SQL que registra como "ya avisadas" las faltas anteriores: así el primer aviso
//     que recibe la familia es el que provoca la marca de hoy.
// Uso: node src/sesion-hoy.js | docker exec -i pulse-db psql -q -U pulse -d pulse
import { moodle } from './moodle.js';

const [curso] = (await moodle('core_course_get_courses_by_field', { field: 'shortname', value: '9A-2026' })).courses;
const contents = await moodle('core_course_get_contents', { courseid: curso.id });
const attendanceId = contents.flatMap((s) => s.modules).find((m) => m.modname === 'attendance')?.instance;
const usuarios = await moodle('core_enrol_get_enrolled_users', { courseid: curso.id });
const tutor = usuarios.find((u) => u.username === 'tutor9a');
const alumnos = usuarios.filter((u) => u.roles.some((r) => r.shortname === 'student'));

const hoyQuito = new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10);
const t = Math.floor(Date.parse(hoyQuito + 'T12:30:00Z') / 1000); // 07:30 en Quito
let sesiones = await moodle('mod_attendance_get_sessions', { attendanceid: attendanceId });
let hoy = sesiones.find((s) => new Date((s.sessdate - 5 * 3600) * 1000).toISOString().slice(0, 10) === hoyQuito);
if (!hoy) {
  await moodle('mod_attendance_add_session', {
    attendanceid: attendanceId, sessiontime: t, duration: 3600, description: 'Jornada (hoy)', addcalendarevent: false,
  });
  sesiones = await moodle('mod_attendance_get_sessions', { attendanceid: attendanceId });
  hoy = sesiones.find((s) => s.sessdate === t);
  console.error(`Sesión de hoy creada (${hoyQuito}, id ${hoy.id})`);
}
const P = hoy.statuses.find((x) => x.acronym === 'P').id;
for (const a of alumnos) {
  await moodle('mod_attendance_update_user_status', {
    sessionid: hoy.id, studentid: a.id, takenbyid: tutor.id, statusid: P, statusset: hoy.statusset,
  });
}
console.error(`Sesión de hoy: ${alumnos.length} alumnos marcados como Presentes. Lista para la demo.`);

// Faltas anteriores (sesiones que no son de hoy) → ya avisadas
const filas = [];
for (const s of sesiones.filter((x) => x.id !== hoy.id)) {
  const A = s.statuses.find((x) => x.acronym === 'A')?.id;
  const fecha = new Date((s.sessdate - 5 * 3600) * 1000).toISOString().slice(0, 10);
  for (const l of s.attendance_log || []) if (Number(l.statusid) === Number(A)) filas.push(`(${l.studentid}, ${s.id}, '${fecha}')`);
}
// En una sola transacción: el detector (cada minuto) nunca ve la tabla vacía → no reenvía avisos viejos
console.log('BEGIN;');
console.log('TRUNCATE avisos;');
if (filas.length) {
  console.log(`INSERT INTO avisos (moodle_userid, sessionid, fecha) VALUES\n${filas.join(',\n')}\nON CONFLICT DO NOTHING;`);
}
console.log('COMMIT;');
console.error(`${filas.length} faltas anteriores registradas como ya avisadas.`);
