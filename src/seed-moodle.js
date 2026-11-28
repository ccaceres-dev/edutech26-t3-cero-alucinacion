// Crea en Moodle un curso de demo con 30 alumnos SINTÉTICOS y 10 días de asistencia.
// Usa solo la API pública de Moodle (web services), igual que lo haría el colegio.
//
// Uso:  MOODLE_TOKEN=xxxx node src/seed-moodle.js
//
// Casos que deja preparados para la demo:
//   est07 "Mateo Ruiz"      -> faltó los 3 últimos días sin justificar (señal para el motor de riesgo)
//   est12 "Valentina Cruz"  -> atrasos frecuentes
//   est15                   -> llega al límite de faltas (5): 3 justificadas + 2 sin justificar → 🔴 DECE
//   el resto                -> asistencia normal con algún atraso aleatorio

import { moodle } from './moodle.js';

const NOMBRES = [
  'Sofía', 'Lucas', 'Camila', 'Diego', 'Isabella', 'Martín', 'Mateo', 'Emilia', 'Joaquín', 'Renata',
  'Samuel', 'Valentina', 'Tomás', 'Antonella', 'Benjamín', 'Daniela', 'Nicolás', 'Paula', 'Sebastián', 'Julieta',
  'Gabriel', 'Mía', 'Andrés', 'Luciana', 'Felipe', 'Victoria', 'Emiliano', 'Sara', 'Adrián', 'Florencia',
];
const APELLIDOS = [
  'Mora', 'Paredes', 'Salazar', 'Vega', 'León', 'Ortiz', 'Ruiz', 'Andrade', 'Castro', 'Herrera',
  'Benítez', 'Cruz', 'Espinosa', 'Guerrero', 'Jaramillo', 'Lozada', 'Molina', 'Naranjo', 'Proaño', 'Quintana',
  'Ramos', 'Silva', 'Tapia', 'Uquillas', 'Villacís', 'Yánez', 'Zambrano', 'Aguirre', 'Bravo', 'Cevallos',
];

const pad = (n) => String(n).padStart(2, '0');

// Pseudoaleatorio con semilla fija: la demo siempre sale igual.
let seed = 42;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

async function ensureUser(u) {
  const found = await moodle('core_user_get_users_by_field', { field: 'username', values: [u.username] });
  if (found.length) return found[0].id;
  const [created] = await moodle('core_user_create_users', { users: [u] });
  return created.id;
}

// Últimos N días hábiles (lunes a viernes), a las 07:30 de Quito (UTC-5 = 12:30 UTC).
function lastSchoolDays(n) {
  const days = [];
  const d = new Date();
  while (days.length < n) {
    d.setUTCDate(d.getUTCDate() - 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) {
      days.unshift(Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 30) / 1000));
    }
  }
  return days;
}

async function main() {
  const site = await moodle('core_webservice_get_site_info');
  console.log(`Conectado a "${site.sitename}" como ${site.username}`);

  // Curso
  let course = (await moodle('core_course_get_courses_by_field', { field: 'shortname', value: '9A-2026' })).courses[0];
  if (!course) {
    [course] = await moodle('core_course_create_courses', {
      courses: [{ fullname: '9no EGB A - Tutoría', shortname: '9A-2026', categoryid: 1,
        startdate: Math.floor(Date.UTC(2026, 8, 1) / 1000) }], // antes de las sesiones: Attendance oculta las previas al inicio
    });
  }
  console.log(`Curso id=${course.id}`);

  // Tutor (rol editingteacher = 3) y DECE (rol teacher sin edición = 4)
  const tutorId = await ensureUser({
    username: 'tutor9a', password: 'Tutor-Demo-2026!', firstname: 'Andrea', lastname: 'Tutora',
    email: 'tutor9a@ejemplo.invalid',
  });
  const deceId = await ensureUser({
    username: 'dece', password: 'Dece-Demo-2026!', firstname: 'Paola', lastname: 'DECE',
    email: 'dece@ejemplo.invalid',
  });

  // 30 alumnos (rol student = 5)
  const students = [];
  for (let i = 1; i <= 30; i++) {
    const id = await ensureUser({
      username: `est${pad(i)}`, password: `Est-Demo-${pad(i)}!`, firstname: NOMBRES[i - 1],
      lastname: APELLIDOS[i - 1], email: `est${pad(i)}@ejemplo.invalid`,
    });
    students.push({ id, n: i });
  }

  await moodle('enrol_manual_enrol_users', {
    enrolments: [
      { roleid: 3, userid: tutorId, courseid: course.id },
      { roleid: 4, userid: deceId, courseid: course.id },
      { roleid: 3, userid: 2, courseid: course.id }, // admin: para ver el curso desde su Dashboard en la demo
      ...students.map((s) => ({ roleid: 5, userid: s.id, courseid: course.id })),
    ],
  });
  console.log(`Matriculados: tutor, DECE y ${students.length} alumnos`);

  // Actividad de asistencia
  const contents = await moodle('core_course_get_contents', { courseid: course.id });
  let attendanceId = contents.flatMap((s) => s.modules).find((m) => m.modname === 'attendance')?.instance;
  if (!attendanceId) {
    ({ attendanceid: attendanceId } = await moodle('mod_attendance_add_attendance', {
      courseid: course.id, name: 'Asistencia diaria',
    }));
  }
  console.log(`Asistencia id=${attendanceId}`);

  // 10 sesiones (una por día hábil) si aún no existen
  const existing = await moodle('mod_attendance_get_sessions', { attendanceid: attendanceId });
  if (existing.length === 0) {
    for (const t of lastSchoolDays(10)) {
      await moodle('mod_attendance_add_session', {
        attendanceid: attendanceId, sessiontime: t, duration: 3600, description: 'Jornada', addcalendarevent: false,
      });
    }
  }

  // Marcar asistencia
  const hoyQuito = new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10);
  // La sesión de HOY la prepara src/sesion-hoy.js (todos presentes, para marcar la falta en vivo)
  const sessions = (await moodle('mod_attendance_get_sessions', { attendanceid: attendanceId }))
    .filter((s) => new Date((s.sessdate - 5 * 3600) * 1000).toISOString().slice(0, 10) < hoyQuito);
  sessions.sort((a, b) => a.sessdate - b.sessdate);
  for (const [idx, s] of sessions.entries()) {
    const st = Object.fromEntries(s.statuses.map((x) => [x.acronym, x.id])); // P, A, L, E
    const daysFromEnd = sessions.length - 1 - idx;
    for (const stu of students) {
      let code = rand() < 0.07 ? 'L' : 'P';
      if (rand() < 0.03) code = 'A';
      if (stu.n === 12 && rand() < 0.6) code = 'L';
      // Mateo: 2 faltas previas; en la demo la tutora lo marca ausente HOY → 3 seguidas → 🟠 DECE
      if (stu.n === 7 && daysFromEnd < 2) code = 'A';
      // est15: llega al límite de faltas (5): 3 ya justificadas al inicio + 2 sin justificar
      if (stu.n === 15 && [9, 7, 5].includes(daysFromEnd)) code = 'E';
      if (stu.n === 15 && [3, 1].includes(daysFromEnd)) code = 'A';
      await moodle('mod_attendance_update_user_status', {
        sessionid: s.id, studentid: stu.id, takenbyid: tutorId, statusid: st[code], statusset: s.statusset,
      });
    }
  }
  console.log(`Asistencia registrada en ${sessions.length} sesiones. Listo.`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
