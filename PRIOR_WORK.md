# Trabajo previo

Declaración de lo que existía **antes** del inicio de la hackatón.

## Código o workflows previos

**Ninguno.** Todo el código, los workflows de n8n, los documentos y los datos
sintéticos de este repositorio se crearon durante la hackatón. El historial de
commits de git lo respalda.

## Conocimiento y herramientas preexistentes

Usamos herramientas y servicios de terceros que no son obra del equipo:

| Recurso | Uso | Licencia / términos |
|---|---|---|
| [n8n](https://n8n.io) | Orquestación de workflows | Sustainable Use License |
| Telegram Bot API | Canal de conversación y botones de aprobación | Términos de Telegram |
| OpenAI API (`gpt-4o-mini`, respaldo `gpt-4o`) | Extracción de datos de justificaciones (texto, foto o PDF del certificado) y clasificación de consultas | Términos de OpenAI |
| [Moodle 5.3](https://moodle.org) (imagen Docker `erseco/alpine-moodle`) | Sistema académico: alumnos, cursos, asistencia | GPLv3 |
| [Plugin Attendance](https://github.com/danmarsden/moodle-mod_attendance) | Registro de asistencia y su API | GPLv3 (se aplica un parche de una línea, documentado en `setup.sh`) |
| PostgreSQL 17 | Base de datos de Moodle y tablas propias | PostgreSQL License |
| Google Sheets | Usado solo en la versión 1 (`n8n/`), reemplazado por Moodle + PostgreSQL | Términos de Google |

## Ideas previas

La idea general (centralizar trámites escolares en un canal de mensajería) se
conversó dentro del equipo antes del evento. No había diseño, código ni prototipo.

> Si algún miembro reutiliza un fragmento propio de proyectos anteriores, se
> agrega aquí con enlace al origen antes de usarlo.
