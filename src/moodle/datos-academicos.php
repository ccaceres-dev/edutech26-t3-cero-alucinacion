<?php
// Datos académicos SINTÉTICOS para las consultas de la familia: tareas con fecha de entrega, entregas y notas (0–10)
// en el curso 9A-2026. También habilita en el servicio eight_pulse las funciones para leerlos.
// Uso: docker cp src/moodle/datos-academicos.php pulse-moodle:/tmp/ && docker exec pulse-moodle php /tmp/datos-academicos.php
define('CLI_SCRIPT', true);
require('/var/www/html/config.php');
set_exception_handler(function ($e) { echo get_class($e) . ': ' . $e->getMessage() . "
" . ($e->debuginfo ?? '') . "
" . $e->getTraceAsString() . "
"; exit(1); });
require_once($CFG->dirroot . '/course/modlib.php');
require_once($CFG->dirroot . '/mod/assign/locallib.php');

\core\session\manager::set_user(get_admin());
$course = $DB->get_record('course', ['shortname' => '9A-2026'], '*', MUST_EXIST);
$tutor  = $DB->get_record('user', ['username' => 'tutor9a'], '*', MUST_EXIST);

// 1) Funciones de lectura en el servicio eight_pulse (mínimo privilegio: solo lectura)
$service = $DB->get_record('external_services', ['shortname' => 'eight_pulse'], '*', MUST_EXIST);
foreach (['gradereport_user_get_grade_items', 'mod_assign_get_assignments', 'mod_assign_get_submissions'] as $fn) {
    if (!$DB->record_exists('external_services_functions', ['externalserviceid' => $service->id, 'functionname' => $fn])) {
        $DB->insert_record('external_services_functions', (object)['externalserviceid' => $service->id, 'functionname' => $fn]);
        echo "Servicio eight_pulse: + $fn\n";
    }
}

// 2) Tareas (fechas relativas a hoy, hora de Quito)
$hoy = new DateTime('today', new DateTimeZone('America/Guayaquil'));
$dia = function (int $d) use ($hoy) { $x = clone $hoy; $x->modify(($d >= 0 ? '+' : '') . $d . ' days'); $x->setTime(23, 59); return $x->getTimestamp(); };
$tareas = [
    ['Matemática · Taller de ecuaciones',        -8, 'calificada'],
    ['Lengua · Ensayo "Mi barrio"',              -4, 'calificada'],
    ['Ciencias Naturales · Informe de laboratorio', -2, 'calificada'],   // Mateo estuvo enfermo: no la entregó
    ['Inglés · Presentación oral',                4, 'abierta'],
    ['Estudios Sociales · Mapa conceptual',       7, 'abierta'],
];

$alumnos = array_values(get_enrolled_users(context_course::instance($course->id), 'mod/assign:submit'));
$alumnos = array_filter($alumnos, fn($u) => preg_match('/^est\d+$/', $u->username));
mt_srand(2026);

foreach ($tareas as [$nombre, $dias, $tipo]) {
    $existe = $DB->get_record('assign', ['course' => $course->id, 'name' => $nombre]);
    if (!$existe) {
        $mi = (object)[
            'modulename' => 'assign', 'module' => $DB->get_field('modules', 'id', ['name' => 'assign']),
            'course' => $course->id, 'section' => 1, 'visible' => 1,
            'name' => $nombre, 'intro' => 'Tarea de demostración (datos ficticios).', 'introformat' => FORMAT_HTML,
            'alwaysshowdescription' => 1, 'submissiondrafts' => 0, 'requiresubmissionstatement' => 0,
            'sendnotifications' => 0, 'sendlatenotifications' => 0, 'sendstudentnotifications' => 0,
            'allowsubmissionsfromdate' => $dia($dias - 7), 'duedate' => $dia($dias), 'cutoffdate' => 0, 'gradingduedate' => 0,
            'grade' => 10, 'teamsubmission' => 0, 'requireallteammemberssubmit' => 0, 'blindmarking' => 0,
            'markingworkflow' => 0, 'markingallocation' => 0, 'attemptreopenmethod' => 'none', 'maxattempts' => -1,
            'assignsubmission_onlinetext_enabled' => 1, 'assignfeedback_comments_enabled' => 1,
            'completion' => 0, 'cmidnumber' => '', 'gradecat' => 0, 'preventsubmissionnotingroup' => 0,
        ];
        $mi = add_moduleinfo($mi, $course);
        $cm = get_coursemodule_from_id('assign', $mi->coursemodule, 0, false, MUST_EXIST);
        echo "Tarea creada: $nombre (vence en $dias días)\n";
    } else {
        $cm = get_coursemodule_from_instance('assign', $existe->id, $course->id, false, MUST_EXIST);
        $DB->set_field('assign', 'duedate', $dia($dias), ['id' => $existe->id]);
        $DB->set_field('assign', 'allowsubmissionsfromdate', $dia($dias - 7), ['id' => $existe->id]);
    }
    $assign = new assign(context_module::instance($cm->id), $cm, $course);

    foreach ($alumnos as $u) {
        $esMateo = $u->username === 'est07';
        $entrega = $tipo === 'calificada' ? !($esMateo && $dias === -2) && mt_rand(1, 100) > 6
                                          : ($esMateo ? false : mt_rand(1, 100) > 55);
        $sub = $assign->get_user_submission($u->id, true);
        $sub->status = $entrega ? ASSIGN_SUBMISSION_STATUS_SUBMITTED : ASSIGN_SUBMISSION_STATUS_NEW;
        $sub->timemodified = $entrega ? $dia($dias) - 3600 * mt_rand(2, 40) : time();
        $DB->update_record('assign_submission', $sub);

        if ($tipo === 'calificada' && $entrega) {
            $nota = $esMateo ? ($dias === -8 ? 7.5 : 8.0) : round(mt_rand(55, 100) / 10, 1);
            $g = $assign->get_user_grade($u->id, true);
            $g->grade = $nota;
            $g->grader = $tutor->id;
            $assign->update_grade($g);
        }
    }
}
echo "Listo: " . count($tareas) . " tareas, " . count($alumnos) . " alumnos con entregas y notas.\n";
