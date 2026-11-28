# Datos

## Declaración

**Todos los datos del proyecto son sintéticos**, inventados por el equipo para la demo. No
corresponden a estudiantes, familias ni docentes reales; cualquier coincidencia es casual.
Los correos usan el dominio reservado `ejemplo.invalid` y los teléfonos son ficticios
(`5939990000XX`). No se usan ni se suben datos personales reales en ninguna etapa.

## Dónde viven los datos de la demo (v2)

Los datos ya **no** están en CSV: se generan con scripts y se cargan en Moodle y en la base `pulse`.

| Dónde | Qué | Lo genera |
|---|---|---|
| **Moodle** | Curso `9A-2026`, 30 alumnos (`est01`–`est30`), tutora `tutor9a` (Andrea), DECE `dece` (Paola), 10 días de asistencia + sesión de hoy | [`src/seed-moodle.js`](../src/seed-moodle.js) |
| **Postgres `pulse` · `representantes`** | `rep01`–`rep30`, uno por alumno; `rep01` tiene además un segundo hijo (para probar "¿de cuál de tus hijos?") | [`src/seed-familias.js`](../src/seed-familias.js) |
| **Moodle · tareas y notas** | 5 tareas con fecha de entrega, entregas y notas (0–10) | [`src/moodle/datos-academicos.php`](../src/moodle/datos-academicos.php) |
| **Certificados de prueba** | PDF y foto de un certificado médico ficticio de Mateo | [`data/certificados/`](certificados) |

**Caso principal de la demo:** Mateo Ruiz (`est07`, representante `rep07`, Lucía Ruiz) tiene 2 faltas sin justificar;
en la demo la tutora lo marca ausente hoy → aviso a la familia → 3 faltas seguidas → alerta 🟠 al DECE.
Benjamín Jaramillo (`est15`) llega al límite de faltas → 🔴.

Para dejar todo en su estado inicial: `bash src/reset-demo.sh`.

## Qué se guarda y qué no

- Fotos de certificados y notas de voz **no se guardan**: se procesan y se descartan. Solo
  queda el `file_id` de Telegram.

## Archivos de esta carpeta

| Archivo | Estado |
|---|---|
| `estudiantes.csv`, `representantes.csv`, `tutores.csv`, `solicitudes.csv` | **Versión 1** (Google Sheets). Ya no se usan; se conservan como histórico. |

Esquema de las tablas: [`docs/arquitectura.md`](../docs/arquitectura.md#modelo-de-datos-base-pulse) y [`db/init/`](../db/init).
