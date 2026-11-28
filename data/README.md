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
| **Moodle** | Curso `9A-2026`, 30 alumnos (`est01`–`est30`), tutora `tutor9a` (Andrea), DECE `dece` (Paola) y 10 días de asistencia | [`tools/seed-moodle.js`](../tools/seed-moodle.js) |
| **Postgres `pulse` · `representantes`** | `rep01`–`rep30`, uno por alumno; `rep01` tiene además un segundo hijo (para probar "¿de cuál de tus hijos?") | [`tools/seed-familias.js`](../tools/seed-familias.js) |
| **Postgres `pulse` · `checkins`** | Check-ins de voz de los últimos días (ánimo, nivel de inglés) | [`tools/seed-checkins.js`](../tools/seed-checkins.js) |
| **Casos de voz de prueba** | `sofia-triste.json` (ánimo bajo), `lucas-rojo.json` (frase de riesgo → 🔴) | [`tools/demo/`](../tools/demo) |

**Caso principal de la demo:** Mateo Ruiz (`est07`, representante `rep07`, Lucía Ruiz) tiene
3 faltas seguidas sin justificar y el ánimo a la baja, lo que dispara una alerta 🟡.

Para dejar todo en su estado inicial: `bash tools/reset-demo.sh`.

## Qué se guarda y qué no

- Fotos de certificados y notas de voz **no se guardan**: se procesan y se descartan. Solo
  queda el `file_id` de Telegram.
- Las transcripciones de voz sí se guardan en `checkins` (datos sintéticos).

## Archivos de esta carpeta

| Archivo | Estado |
|---|---|
| `estudiantes.csv`, `representantes.csv`, `tutores.csv`, `solicitudes.csv` | **Versión 1** (Google Sheets). Ya no se usan; se conservan como histórico. |

Esquema de las tablas: [`docs/arquitectura.md`](../docs/arquitectura.md#modelo-de-datos-base-pulse) y [`db/init/`](../db/init).
