# Cómo funciona: los 8 flujos de n8n (y lo que falta)

> Para el equipo. Explica qué hace cada workflow, cómo se conectan y qué le queda a cada uno.
> Rama: `unificacion-ventanilla-moodle-dece` · Autor: Anderson · 28/11

## La idea en una imagen

Las dos propuestas del equipo trabajan sobre **lo mismo: las faltas en Moodle**.

```
                    ┌──────────────── FALTAS EN MOODLE ────────────────┐
                    │                                                  │
   VENTANILLA ÚNICA (Carlos)                       ALERTAS DECE (Anderson)
   La familia justifica por Telegram               Las faltas que NADIE justificó
   → la tutora aprueba con un botón                + ánimo del alumno a la baja
   → Moodle: falta A → E (justificada)             → alerta 🔴🟠🟡 a la psicóloga
                                                   (+ inglés como valor agregado)
```

- Una falta **justificada** deja de contar como señal de riesgo.
- El DECE ve el contexto ("justificada: gripe") en la misma alerta.
- **La IA propone, la persona decide**: la tutora aprueba cada justificación; el DECE decide qué hacer con cada alerta.

## Mapa de los flujos

```
            Telegram (un solo bot)                    Navegador
   representante · tutora · alumno · DECE          (iPad / laptop)
                    │                                    │
                    ▼                                    ▼
          ┌───────────────────┐                ┌──────────────────┐
          │ 07 Bot Telegram   │                │ 06 App check-in  │
          │ (quién es y a     │                │ (micrófono web)  │
          │  dónde va)        │                └────────┬─────────┘
          └─┬──────┬───────┬──┘                         │
  representante   tutora  alumno ───────────────────────┤
            │      │                                    ▼
            ▼      ▼                          ┌──────────────────┐
   ┌───────────────────────┐                  │ 02 Check-in voz  │──► OpenAI
   │ 08 Ventanilla Única   │──► OpenAI        └────────┬─────────┘
   │ solicitud → aprobación│                           │
   │ → Moodle (A → E)      │                           ▼
   └─────────┬─────────────┘                  ┌──────────────────┐   ┌────────────────┐
             │ re-evalúa                      │ 03 Motor riesgo  │◄──│ 05 Barrido     │
             └───────────────────────────────►│ 🔴 🟠 🟡          │   │ L-V 10:00      │
                                              └──┬────────────┬──┘   └────────────────┘
          ┌──────────────────┐                   │            │
          │ 01 Conector      │◄── todos leen     │ alerta     ▼
          │ Moodle (faltas)  │    faltas aquí    │      Telegram del DECE (07)
          └──────────────────┘                   ▼
                                     ┌──────────────────────────────┐
                                     │ 04 Paneles: secretaría · DECE │
                                     │ · docente (solo agregado)     │
                                     └──────────────────────────────┘
```

## Los 8 flujos, uno por uno

### 01 · Conector Moodle → asistencia normalizada
- **Se activa:** `GET /webhook/asistencia?curso=9A-2026` (lo llaman los demás flujos).
- **Hace:** busca el curso en Moodle, encuentra la actividad de Asistencia y trae **todas las sesiones con sus marcas en una sola llamada** (`mod_attendance_get_sessions`).
- **Devuelve un formato común:** por alumno, `faltas`, `atrasos`, `faltasSeguidas` y `faltasDetalle` (fecha + `sessionid`, lo que hace falta para justificarla después).
- **Por qué importa:** es el único flujo que sabe que existe Moodle. Para cambiar a otro sistema, se cambia solo este.

### 02 · Check-in de voz (OpenAI) · *valor agregado*
- **Se activa:** `POST /webhook/checkin` (desde la app 06 o el bot 07).
- **Hace:** transcribe la nota de voz con `gpt-4o-mini-transcribe` y le pasa el texto a `gpt-4o-mini`, que devuelve en JSON el nivel de inglés (A1–C1), un consejo, el ánimo (1–5) y si hay frases de riesgo. Tiene **modelo de respaldo** (`gpt-4o`) si el principal falla. Como se analiza el texto, no evalúa la pronunciación.
- **Red de seguridad:** una lista de palabras ("they hit me", "me quiero morir"…) escala **siempre**, aunque la IA no lo marque.
- **Guarda** el check-in en Postgres (**el audio NO se guarda**), llama al motor de riesgo (03) y le devuelve al alumno solo el consejo de inglés.

### 03 · Motor de riesgo → alerta al DECE
- **Se activa:** `POST /webhook/riesgo {moodle_userid}` (lo llaman 02, 05 y 08).
- **Hace:** junta los últimos 21 días de check-ins + las faltas del conector (01) y aplica las reglas:

  | Nivel | Regla |
  |---|---|
  | 🔴 Rojo | El alumno dijo algo de riesgo (IA o red de seguridad) |
  | 🟠 Naranja | 3 check-ins seguidos con ánimo ≤ 2, o hoy muy por debajo de su propio promedio |
  | 🟡 Amarillo | ≥ 2 faltas seguidas **sin justificar** + ánimo a la baja, o ≥ 3 faltas seguidas sin justificar |
- **No repite** la misma alerta el mismo día. Guarda la alerta, arma el mensaje con una **pregunta sugerida** para la psicóloga y lo manda por Telegram (07) y, si está configurado, por WhatsApp.

### 04 · Paneles (HTML servido por n8n)
- `GET /webhook/panel/secretaria`: **solicitudes de la Ventanilla** (pendientes, aprobadas y rechazadas), quién decidió, **tiempo de respuesta** y si quedó escrito en Moodle.
- `GET /webhook/panel/dece`: alertas de los últimos 7 días con motivo, barras de ánimo, la pregunta sugerida y las **justificaciones de la familia**.
- `GET /webhook/panel/docente`: **solo datos agregados** del grupo (ánimo promedio, niveles de inglés, errores frecuentes). No muestra a nadie en particular.

### 05 · Barrido diario de riesgo
- **Se activa:** de lunes a viernes a las 10:00, o a mano con `POST /webhook/barrido`.
- **Hace:** pasa a los 30 alumnos por el motor de riesgo (03). Así detecta al alumno que **falta y no hace check-in**, que es justamente el que más preocupa.

### 06 · App de check-in (web, respaldo de Telegram)
- `GET /webhook/app`: página con la lista de alumnos y un botón **🎙️ Hablar** (máximo 30 s). Envía el audio al 02 y muestra el consejo.
- El micrófono solo funciona en `localhost` o con https.

### 07 · Bot de Telegram (un solo bot para todos)
- **Sin https ni túnel:** n8n le pregunta a Telegram cada 3 segundos si hay mensajes (`getUpdates`).
- **Vincular (una sola vez):** cada persona escribe su usuario y el bot detecta el rol:

  | Escribe | Rol | Cómo lo sabe |
  |---|---|---|
  | `rep07` | Representante (Lucía Ruiz, mamá de Mateo) | tabla `representantes` |
  | `tutor9a` | Tutora | rol *editingteacher* en Moodle |
  | `dece` | DECE | rol *teacher* en Moodle |
  | `est01` | Alumna (Sofía) | rol *student* en Moodle |

  Para cambiar de rol en el mismo celular: `/soy rep07`.
- **Después, según el rol:** representante → 08 · botón de la tutora → 08 · nota de voz del alumno → 02 · el DECE recibe las alertas del 03.

### 08 · Ventanilla Única: justificación de faltas → Moodle ⭐
**A. Nueva solicitud** (`POST /webhook/ventanilla`, la llama el 07)
1. Busca los hijos del representante y sus **faltas sin justificar en Moodle** (conector 01).
2. Si hay foto (certificado), la descarga de Telegram y se la pasa a OpenAI **sin guardarla** (imagen o PDF).
3. **`gpt-4o-mini` extrae** tipo, estudiante, fecha de inicio y fin, motivo y si hay certificado (JSON con esquema). El prompt incluye la fecha de hoy y las faltas reales, para resolver "ayer" o "el lunes".
4. **Validación "cero alucinación"**: ¿es su hijo? ¿hay faltas esos días? ¿hay motivo? Si falta algo, **pregunta** y muestra las faltas registradas. No inventa.
5. Crea la solicitud `SOL-0001` (pendiente). El representante recibe la confirmación y la tutora recibe la foto con los botones **✅ Aprobar / ❌ Rechazar**.

**B. Decisión de la tutora** (`POST /webhook/ventanilla/decision`, al pulsar el botón)
1. Valida: solo una **tutora registrada**, y solo si la solicitud sigue **pendiente** (no se decide dos veces).
2. **Aprobar** → por cada falta llama a `mod_attendance_update_user_status`, y la falta pasa a **E (justificada)** en Moodle.
3. Actualiza la solicitud, edita el mensaje de la tutora ("✅ APROBADA"), avisa al representante y vuelve a evaluar el riesgo del alumno (03).
4. **Rechazar** → Moodle no cambia y se avisa al representante.

**Probado (modo simulado, sin IA):** sin fecha → pregunta · completa → SOL-0001 · aprobar → Moodle A→E ✅ · doble clic y alguien que no es tutor → rechazados · rechazar → Moodle sin cambios.

## Datos (todos sintéticos)

| Dónde | Qué |
|---|---|
| **Moodle** | Curso 9A-2026, 30 alumnos (`est01`–`est30`), tutora (`tutor9a`), DECE (`dece`), 10 días de asistencia |
| **Postgres `pulse`** | `representantes` (`rep01`–`rep30`; `rep01` tiene 2 hijos), `solicitudes`, `checkins`, `alertas`, `telegram_vinculos`, `telegram_dece` |
| Caso demo | **Mateo Ruiz** (`est07`, mamá `rep07`): 3 faltas sin justificar (25–27/11) + ánimo bajando → 🟡 |

`bash src/reset-demo.sh` deja todo como al inicio. Los vínculos de Telegram se conservan.

## Cómo levantarlo

```bash
bash setup.sh                                    # Moodle + Attendance + API + token en .env
set -a; . ./.env; set +a; node src/seed-moodle.js  # curso, alumnos y asistencia
bash src/importar.sh                           # importa y publica los 8 flujos
bash src/reset-demo.sh                         # representantes, check-ins y estado inicial
```

En `.env` agregar `OPENAI_API_KEY` y `TELEGRAM_BOT_TOKEN`, y luego `docker compose up -d n8n`.
Los JSON de `workflows/` se generan con `src/build-workflows.js`: **se editan ahí, no a mano**.

---

## ✅ Lo que le queda a Carlos

**Antes del checkpoint (12:30)**
- [ ] **Revisar esta rama y mezclarla a `main`** (Pull Request desde `unificacion-ventanilla-moodle-dece`).
- [ ] **Decidir qué hacer con la versión 1:** `n8n/justificacion_faltas.json` (Google Sheets + OpenAI + ngrok) y los CSV de `data/` ya **no se usan**; los reemplazan los flujos 07 y 08 con Moodle. Propuesta: moverlos a `legacy/` o borrarlos para no confundir al jurado.
- [x] **Actualizar `docs/demo.md`** con el guion nuevo (está en `PENDIENTES.md` → "Demo").
- [ ] **Crear 1 o 2 certificados médicos sintéticos** (imagen) en `data/certificados/` para la demo. Que digan claramente que son ficticios.

**Documentos que pide el jurado**
- [ ] `docs/evidencia.md`: completar la mini-encuesta o entrevistas (representantes, docentes, secretaría) con el número de respuestas real. Política "cero alucinación": nada de cifras sin fuente.
- [ ] Revisar `AI_USAGE.md` y `PRIOR_WORK.md`: Gemini → OpenAI (`gpt-4o-mini`) actualizado; Moodle/Attendance agregados. Confirmar que todo está bien declarado.

**Si da el tiempo (en orden de impacto)**
- [ ] **Aviso a secretaría por Telegram** cuando se aprueba una justificación. Hoy solo queda en el panel. Se agrega en el flujo 08, nodo "Notificar a todos".
- [ ] **Conversación con memoria:** hoy, si el bot pregunta la fecha, el representante tiene que reenviar todo el mensaje. Mejora: guardar el borrador y completarlo con la respuesta.
- [ ] Certificado de matrícula (estaba en su alcance original como "si da el tiempo").

## Lo que le queda a Anderson (y tareas compartidas)

- **Anderson:** crear el bot real, probar la Ventanilla con OpenAI y una foto real, vincular los celulares para la demo y probar el prompt de extracción ("ayer", "el lunes", foto borrosa) y el de voz.
- **Carlos (además de su lista):** guion de 3 minutos ([`docs/demo.md`](demo.md)), video de respaldo y ensayo con reloj.

---

## Bot de consultas (Carlos) · flujos 09, 10 y 11 · bot aparte

Segundo bot de Telegram, **independiente del bot de avisos**: la familia **pregunta** y el sistema responde con datos de Moodle.

| Flujo | Qué hace |
|---|---|
| **09 · Bot de consultas** | Recibe los mensajes de su propio bot (`TELEGRAM_CONSULTAS_TOKEN`). Registro con el enlace personal de la familia o con `rep07`. |
| **10 · Consulta de padres** | Verificación de identidad (su propio número de Telegram + código de 6 dígitos del colegio, hash, vence, 3 intentos). Luego responde: asistencia de la semana, porcentaje, justificaciones y bienestar. La IA **solo clasifica** la pregunta; las respuestas son plantillas con datos reales. Solo sus hijos; log y máximo 20 consultas por hora. |
| **11 · Conector con detalle por día** | Copia del conector 01 con más campos (sesiones, presentes, %, detalle). El 01 del flujo de justificación no se toca. |

- Tablas propias: `consulta_vinculos`, `consulta_updates`, `verificaciones`, `codigos_vinculacion`, `consultas_log`.
- Código de verificación: `bash src/emitir-codigo.sh rep07 [celular_de_demo]` (el celular debe coincidir con el que comparta en Telegram).
- Si la familia escribe una justificación en este bot, se le indica usar el bot de avisos.
- Detalle: [`casos-de-uso/consulta-padres.md`](casos-de-uso/consulta-padres.md).

### Notas, tareas y código de demo (bot de consultas)

- **12 · Notas y tareas desde Moodle**: notas de cada tarea (sobre 10) y promedio; tareas con fecha de entrega y estado (✅ entregada · ⏳ pendiente · ❌ vencida sin entregar). Solo lectura, por alumno autorizado.
- Datos sintéticos en Moodle: `src/moodle/datos-academicos.php` crea 5 tareas en 9A-2026 (con fechas relativas a hoy), entregas y notas, y habilita en `eight_pulse` las funciones de lectura (`gradereport_user_get_grade_items`, `mod_assign_get_assignments`, `mod_assign_get_submissions`).
  ```bash
  docker cp src/moodle/datos-academicos.php pulse-moodle:/tmp/ && docker exec pulse-moodle php /tmp/datos-academicos.php
  ```
- **Código de demo**: con `DEMO_CODIGO=301069` en `.env`, la familia escribe `rep07` (o abre su enlace) y luego **301069**; se salta el paso del teléfono. Vacío = verificación real (teléfono + código de un solo uso con `src/emitir-codigo.sh`).
- Ejemplos: *"¿Cómo va Mateo en sus notas?"* · *"¿Qué tareas tiene pendientes y para cuándo?"* · *"¿Cómo le fue esta semana?"*

### Un solo bot (attendance) para todo

Desde esta rama, **las consultas viven en el mismo bot de avisos** (@attendance_eight_academy_bot):

- El representante se identifica con su **enlace personal secreto** (ficha de secretaría): eso es su verificación.
- **Foto o PDF** → Ventanilla (08), como siempre.
- **Texto** → el flujo 10 lo clasifica: si es una **pregunta** (notas, tareas, asistencia, %, justificaciones, bienestar) responde con datos de Moodle; si es una **justificación** ("faltó por gripe"), la pasa a la Ventanilla (08).
- El bot de consultas aparte (09) queda **apagado** (sin `TELEGRAM_CONSULTAS_TOKEN`); el código queda por si se quiere separar en el futuro.
