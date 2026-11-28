# Cómo funciona: los flujos de n8n

> Equipo Cero Alucinación · Track 3. Un solo bot de Telegram para familias, tutora y DECE.

## La idea en una imagen

```
 Tutora marca la falta en MOODLE (como siempre)
        │  (cada minuto)
        ▼
 05 Detector de faltas ──► aviso a la FAMILIA por Telegram: "¿nos cuenta el motivo?"
        │                         │
        │                         ▼ responde con texto, foto o PDF del certificado
        │                 07 Bot ──► 08 Ventanilla: la IA extrae alumno, fechas y motivo
        │                         y lo valida contra Moodle (si falta un dato, pregunta)
        │                                   │
        │                                   ▼
        │                 TUTORA recibe la solicitud + certificado → ✅ Aprobar
        │                                   │
        │                                   ▼
        │                 MOODLE: falta A → E (justificada), sin que nadie digite
        ▼
 03 Motor de riesgo ──► DECE: 🔴 llegó al límite de faltas · 🟠 3+ faltas seguidas sin justificar

 La familia también PREGUNTA en el mismo chat: notas, tareas con fechas, asistencia, justificaciones.
```

**La IA propone, la persona decide:** la tutora aprueba cada justificación; el DECE decide qué hacer con cada alerta.

## Los flujos

| Flujo | Qué hace |
|---|---|
| **01 · Conector Moodle** | Lee la asistencia del curso (`mod_attendance_get_sessions`) y la entrega en un formato común: faltas, justificadas, faltas seguidas y el detalle de cada falta. Es el único que conoce Moodle: cambiar de sistema = cambiar este flujo. |
| **03 · Motor de riesgo (faltas)** | 🔴 **límite de faltas** del periodo (`LIMITE_FALTAS`, 5 por defecto) · 🟠 **3 o más faltas seguidas sin justificar**. Dice si la familia ya fue avisada y si respondió. No repite la misma alerta el mismo día. |
| **04 · Paneles** | **Secretaría:** solicitudes, tiempo de aprobación, faltas avisadas y **fichas de familias** (agregar representante, elegir sus hijos de la lista de Moodle, enlace personal). **DECE:** alertas con contexto y justificaciones de la familia. |
| **05 · Detector de faltas** | Cada minuto revisa Moodle: cada falta nueva se **avisa una sola vez** a la familia y se evalúa el riesgo (03). |
| **07 · Bot de Telegram** | Un solo bot. La familia se registra con su **enlace personal secreto**; la tutora con `tutor9a`; el DECE con `/dece`. Foto o PDF → 08; texto → 10; botón de la tutora → 08. Cada mensaje se procesa una sola vez. |
| **08 · Ventanilla Única** | La IA (OpenAI) extrae alumno, fechas y motivo del texto y del certificado (foto o PDF). Valida contra Moodle: ¿es su hijo? ¿hay faltas esos días? Si falta algo, **pregunta**. Crea la solicitud, la tutora aprueba o rechaza, y al aprobar marca la falta como **E** en Moodle (`mod_attendance_update_user_status`). |
| **10 · Consultas de la familia** | La IA **solo clasifica** la pregunta (notas, tareas, asistencia, %, justificaciones, bienestar o justificación). Las respuestas son plantillas con datos reales. Solo sobre sus hijos; por materia ("notas en lenguaje"); tareas atrasadas o pendientes; memoria corta para "¿por qué?". |
| **11 · Asistencia por día** | Copia del conector 01 con el detalle día por día y el porcentaje (para las consultas). |
| **12 · Notas y tareas** | Notas por tarea (sobre 10), promedio y tareas con fecha de entrega y estado (entregada, pendiente, vencida). |
| **09 · Bot de consultas separado** | Opcional y **apagado**: el mismo servicio de consultas en un bot aparte (`TELEGRAM_CONSULTAS_TOKEN`). |

## Datos (todos sintéticos)

| Dónde | Qué |
|---|---|
| **Moodle** | Curso 9A-2026: 30 alumnos, tutora `tutor9a`, DECE `dece`, asistencia de 10 días + sesión de hoy, 5 tareas con notas |
| **Postgres `pulse`** | `representantes` (con su enlace personal), `solicitudes`, `avisos`, `alertas`, `telegram_vinculos`, `telegram_dece`, `consultas_log` |
| **Caso demo** | **Mateo Ruiz** (`est07`, mamá `rep07`): 2 faltas; la tutora lo marca ausente hoy → aviso → 🟠 DECE. **Benjamín** (`est15`): límite de faltas → 🔴 |

## Cómo levantarlo

```bash
bash setup.sh                                    # Moodle + Attendance + API + token en .env
set -a; . ./.env; set +a; node src/seed-moodle.js
docker cp src/moodle/datos-academicos.php pulse-moodle:/tmp/ && docker exec pulse-moodle php /tmp/datos-academicos.php
bash src/importar.sh                             # importa y publica los flujos
bash src/reset-demo.sh                           # estado inicial de la demo
```

En `.env`: `OPENAI_API_KEY`, `TELEGRAM_BOT_TOKEN` y `TELEGRAM_BOT_USERNAME`. Los JSON de `workflows/` (copiados en `n8n/`) se generan con `src/build-workflows.js`.
