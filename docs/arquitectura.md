# Arquitectura (v2: Moodle + OpenAI + Telegram)

> Qué hace cada flujo, paso a paso: [`FLUJOS.md`](FLUJOS.md). Este documento explica las
> piezas, cómo se conectan y por qué las elegimos.

## Vista general

```mermaid
flowchart LR
    R[Representante] & T[Tutor/a] & D[DECE] <-->|un solo bot| TG[Telegram Bot API]
    TG <-->|getUpdates cada 3 s, sin túnel| N07[07 Bot Telegram]
    M[(Moodle 5.3 + Attendance)] -->|cada minuto| N05[05 Detector de faltas]
    N05 -->|aviso a la familia| TG
    N05 --> N03[03 Motor de riesgo: límite / faltas reiteradas]
    N03 -->|alerta| D
    N07 -->|foto o PDF| N08[08 Ventanilla Única]
    N07 -->|texto| N10[10 Consultas de la familia]
    N10 -->|si es justificación| N08
    N10 --> N12[12 Notas y tareas] & N11[11 Asistencia por día]
    N08 <-->|texto + foto/PDF → JSON| G[OpenAI gpt-4o-mini]
    N10 <-->|clasificar pregunta| G
    N08 --> N01[01 Conector Moodle]
    N01 & N11 & N12 <-->|API REST, servicio eight_pulse| M
    N08 -->|falta A → E| M
    N08 & N03 & N05 --> PG[(PostgreSQL 17, base pulse)]
    PG --> N04[04 Paneles: secretaría · DECE]
```

**Regla de oro:** Moodle es la **fuente oficial** de alumnos, cursos y asistencia. La base
`pulse` solo guarda lo que Moodle no tiene: solicitudes, avisos, alertas, vínculos de
Telegram y representantes.

## Flujo principal: justificación de una falta

```mermaid
sequenceDiagram
    actor R as Representante (rep07)
    participant B as 07 Bot Telegram
    participant V as 08 Ventanilla
    participant C as 01 Conector Moodle
    participant G as OpenAI (gpt-4o-mini)
    participant DB as Postgres (pulse)
    actor T as Tutora (tutor9a)
    participant M as Moodle

    R->>B: "Mateo faltó miércoles, jueves y viernes por gripe" + foto
    B->>V: POST /webhook/ventanilla
    V->>DB: hijos del representante
    V->>C: faltas sin justificar de esos hijos
    V->>G: texto + foto + fecha de hoy + faltas reales
    G-->>V: JSON por esquema
    alt falta un dato o no cuadra con Moodle
        V->>R: pregunta + lista de faltas registradas (no inventa)
    else completa
        V->>DB: solicitud SOL-0001 (pendiente) + sesiones a justificar
        V->>R: confirmación con los datos extraídos
        V->>T: foto + resumen + [✅ Aprobar] [❌ Rechazar]
    end
    T->>B: pulsa Aprobar
    B->>V: POST /webhook/ventanilla/decision
    V->>DB: ¿tutora registrada? ¿sigue pendiente?
    V->>M: mod_attendance_update_user_status (A → E) por cada falta
    V->>DB: estado = aprobada, moodle_ok
    V->>T: edita el mensaje: "✅ APROBADA"
    V->>R: notificación
    V->>V: re-evalúa el riesgo del alumno (03)
```

## Componentes

| Pieza | Tecnología | Contenedor / URL | Rol |
|---|---|---|---|
| Sistema del colegio | Moodle 5.3 (`erseco/alpine-moodle`) + plugin Attendance | `pulse-moodle` · http://localhost:8081 | Alumnos, roles, asistencia oficial |
| Orquestación | n8n self-hosted | `pulse-n8n` · http://localhost:5679 | 8 flujos, paneles HTML, webhooks |
| Base de datos | PostgreSQL 17 | `pulse-db` | Base `moodle` (de Moodle) y base `pulse` (nuestra) |
| Canal | Telegram Bot API | — | Un solo bot para los 4 roles, por *polling* (`getUpdates`) |
| IA | OpenAI `gpt-4o-mini` (respaldo `gpt-4o`) + `gpt-4o-mini-transcribe` | — | Extracción de solicitudes (texto + imagen/PDF), transcripción y análisis de voz |
| Alerta opcional | Evolution API (WhatsApp) | externo | Copia de la alerta al teléfono del DECE |

Todo se levanta con `docker-compose.yml` y `setup.sh`.

## Integración con Moodle

n8n llama a la **API REST oficial** con el token del servicio externo `eight_pulse`
(creado por `src/moodle/bootstrap.php`), que solo habilita las funciones necesarias:

| Para qué | Función |
|---|---|
| Buscar el curso | `core_course_get_courses_by_field` |
| Usuarios y roles (alumno, tutor/a, DECE) | `core_enrol_get_enrolled_users`, `core_user_get_users_by_field` |
| Leer la asistencia | `mod_attendance_get_sessions` |
| Justificar (A → E) | `mod_attendance_update_user_status` |

El flujo **01** es el único que conoce Moodle. Devuelve un formato común por alumno:
`faltas`, `atrasos`, `faltasSeguidas` y `faltasDetalle` (con el `sessionid`). Cambiar Moodle
por otro sistema académico es cambiar solo ese flujo.

> `setup.sh` aplica un parche de una línea a Attendance: `update_user_status` no declaraba
> `global $CFG` y fallaba al llamarse por web service.

## Contrato de la IA (flujo 08)

`gpt-4o-mini` responde con Structured Outputs (`response_format` tipo `json_schema`, `strict: true`) y `temperature: 0`. La foto va como imagen en base64 y un PDF como archivo:

```json
{
  "tipo": "justificacion | certificado | pension | otro",
  "estudiante_nombre": "string | null",
  "fecha_inicio": "YYYY-MM-DD | null",
  "fecha_fin": "YYYY-MM-DD | null",
  "motivo": "string | null",
  "tiene_certificado_medico": true,
  "datos_faltantes": ["fecha_inicio"],
  "respuesta_sugerida": "texto corto para el representante"
}
```

- El prompt recibe la **fecha de hoy** y las **faltas reales** del alumno para resolver
  "ayer" o "el lunes".
- Si un dato no aparece, la IA debe devolver `null`, y entonces n8n **pregunta**.
- n8n valida contra Moodle: ¿el estudiante es hijo de quien escribe? ¿hay faltas en esas
  fechas? Solo entonces crea la solicitud.
- Si el modelo principal falla, se reintenta con `gpt-4o`. Si el modelo rechaza la solicitud o la respuesta llega cortada, no se registra nada y se pide reintentar.

## Modelo de datos (base `pulse`)

| Tabla | Para qué | Columnas clave |
|---|---|---|
| `representantes` | Quién representa a qué alumno (una fila por hijo) | `usuario` (rep07), `nombre`, `telefono`, `moodle_userid` |
| `solicitudes` | Ventanilla Única | `id` (→ `SOL-0001`), `rep_chat_id`, `moodle_userid`, `fecha_inicio`, `fecha_fin`, `motivo`, `tiene_certificado`, `certificado_file_id`, `sesiones` (JSONB), `estado`, `decidido_por`, `fecha_decision`, `moodle_ok` |
| `checkins` | Nota de voz diaria del alumno | `moodle_userid`, `fecha`, `transcripcion`, `nivel_cefr`, `consejo`, `animo`, `energia`, `riesgo` |
| `alertas` | Alertas al DECE | `moodle_userid`, `nivel` (rojo/naranja/amarillo), `motivo`, `pregunta`, `estado` |
| `telegram_vinculos` | Chat de Telegram ↔ persona y rol | `chat_id`, `rol` (alumno/representante/tutor), `usuario`, `moodle_userid` |
| `telegram_dece` | Chats que reciben las alertas | `chat_id`, `nombre` |

Esquema completo en [`db/init/`](../db/init). Datos sintéticos: [`data/README.md`](../data/README.md).

## Decisiones

- **Moodle como fuente oficial**, no una hoja de cálculo: lo usan muchos colegios, es
  software libre y tiene API pública. La justificación queda donde la institución ya la consulta.
- **Telegram por *polling* (`getUpdates` cada 3 s):** no hace falta https, dominio ni túnel
  para la demo. En producción se cambiaría a webhook.
- **Un solo bot para todos los roles:** el rol se detecta al vincularse (tabla
  `representantes` o rol en Moodle).
- **OpenAI con esquema JSON estricto y modelo de respaldo:** salida predecible y tolerante a fallos.
- **Voz en dos pasos (transcripción → análisis):** `gpt-4o-mini` no recibe audio, y las notas de
  voz de Telegram (ogg/opus) sí las acepta el servicio de transcripción. El análisis de inglés se
  hace sobre el texto, así que no evalúa la pronunciación.
- **Flujos generados por código** (`src/build-workflows.js`): los JSON se regeneran
  igual siempre. Se editan en el generador, no a mano en n8n.

## Seguridad y privacidad

- Token de Moodle con **mínimo privilegio** (solo las funciones de la tabla de arriba).
- Solo la **tutora registrada** puede decidir, y una solicitud **no se decide dos veces**.
- Fotos y audios **no se guardan**: se procesan y se descartan (queda el `file_id` de Telegram).
- El panel docente muestra **solo agregados**; el detalle de bienestar lo ve el DECE.
- Secretos en `.env` (excluido por `.gitignore`). Las contraseñas de `docker-compose.yml`,
  `db/credenciales-n8n.json` y los usuarios de Moodle son **solo para la demo local**.
- **Solo datos sintéticos.**

## Versión 1 (histórico)

La primera versión (`n8n/justificacion_faltas.json`) usaba Google Sheets + OpenAI y
necesitaba un túnel para el webhook de Telegram. La reemplazan los flujos **07** y **08**.
