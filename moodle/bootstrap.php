<?php
// Activa los web services de Moodle para Eight Pulse y genera un token para n8n.
// Se ejecuta dentro del contenedor:  php /tmp/bootstrap.php
// Solo usa APIs estándar de Moodle: nada que el colegio no pueda hacer desde la administración.

define('CLI_SCRIPT', true);
require('/var/www/html/config.php');
require_once($CFG->libdir . '/clilib.php');

global $DB;

// 1. Activar web services y el protocolo REST.
set_config('enablewebservices', 1);
$protocols = array_filter(explode(',', (string) get_config('core', 'webserviceprotocols')));
if (!in_array('rest', $protocols)) {
    $protocols[] = 'rest';
    set_config('webserviceprotocols', implode(',', $protocols));
}

// 2. Servicio externo con SOLO las funciones que Eight Pulse necesita (mínimo privilegio).
$functions = [
    'core_webservice_get_site_info',
    'core_user_create_users',
    'core_user_get_users_by_field',
    'core_course_create_courses',
    'core_course_get_courses_by_field',
    'core_course_get_contents',
    'core_enrol_get_enrolled_users',
    'enrol_manual_enrol_users',
    'mod_attendance_add_attendance',
    'mod_attendance_add_session',
    'mod_attendance_get_sessions',
    'mod_attendance_get_session',
    'mod_attendance_update_user_status',
];

$service = $DB->get_record('external_services', ['shortname' => 'eight_pulse']);
if (!$service) {
    $service = (object) [
        'name' => 'Eight Pulse',
        'shortname' => 'eight_pulse',
        'enabled' => 1,
        'restrictedusers' => 0,
        'downloadfiles' => 0,
        'uploadfiles' => 0,
        'timecreated' => time(),
        'timemodified' => time(),
    ];
    $service->id = $DB->insert_record('external_services', $service);
}
foreach ($functions as $fn) {
    if (!$DB->record_exists('external_functions', ['name' => $fn])) {
        cli_problem("La función $fn no existe en este Moodle (¿falta instalar mod_attendance?)");
        continue;
    }
    if (!$DB->record_exists('external_services_functions', ['externalserviceid' => $service->id, 'functionname' => $fn])) {
        $DB->insert_record('external_services_functions', (object) [
            'externalserviceid' => $service->id,
            'functionname' => $fn,
        ]);
    }
}

// 3. Token permanente para el admin (demo). En producción: un usuario de servicio con rol propio.
$admin = get_admin();
$existing = $DB->get_record('external_tokens', ['externalserviceid' => $service->id, 'userid' => $admin->id]);
if ($existing) {
    $token = $existing->token;
} else {
    $token = \core_external\util::generate_token(
        EXTERNAL_TOKEN_PERMANENT,
        $service,
        $admin->id,
        context_system::instance(),
        0,
        '',
        'Eight Pulse (n8n)'
    );
}

echo "MOODLE_TOKEN=$token\n";
