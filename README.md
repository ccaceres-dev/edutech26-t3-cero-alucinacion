# Ventanilla Única · Las faltas se justifican por Telegram y llegan solas a Moodle

**EduTech Hackathon 2026 · Track 3: Soluciones comerciales y administrativas para instituciones**
**Equipo:** Cero Alucinación · Anderson · Carlos

📖 **Cómo funciona cada flujo y qué falta:** [`docs/FLUJOS.md`](docs/FLUJOS.md) · 🏗️ [Arquitectura](docs/arquitectura.md) · 🎬 [Guion de la demo](docs/demo.md) · 🗂️ [Datos](data/README.md)

> El representante justifica la falta desde Telegram (texto + foto del certificado). La IA prepara la
> solicitud, la tutora la aprueba con un botón y **Moodle se actualiza solo**. Con las mismas faltas,
> el DECE recibe alertas de bienestar a tiempo. Y como valor agregado, los alumnos practican inglés.

---

## 🎯 Problema

| Dolor | Quién lo sufre | Consecuencia |
|---|---|---|
| Justificar una falta obliga a ir al colegio, mandar un papel o escribir a varias personas | Representante | Pierde tiempo de trabajo por un trámite |
| La justificación llega por canales sueltos (papel, correo, chat) y alguien la transcribe a mano | Secretaría / Inspección | Doble digitación, errores, nada centralizado |
| La tutora se entera tarde y no distingue una falta justificada de una que preocupa | Tutor/a | Sin seguimiento a tiempo |
| Las faltas sin explicación son una señal de alerta, pero nadie las cruza con cómo está el alumno | DECE | Se entera cuando el problema ya creció |

## 📊 Evidencia

> Política del equipo **"Cero Alucinación"**: no publicamos cifras que no hayamos medido o citado. Lo que no está validado se marca como **hipótesis**.

- Hoy las justificaciones llegan en papel, por correo o por mensajes sueltos al tutor, sin un registro centralizado (experiencia directa del equipo).
- Validación durante la hackatón (mini-encuesta y medición del tiempo de un trámite con el bot): ver [`docs/evidencia.md`](docs/evidencia.md).

**Hipótesis a validar:**
1. La justificación de faltas es el trámite más frecuente y el que más molesta.
2. Una tutora aprueba más rápido con un botón en el celular que revisando papeles.
3. La IA extrae fecha, estudiante y motivo de un certificado con suficiente precisión para que una persona solo confirme.

## 👥 Usuarios

| Usuario | Qué hace |
|---|---|
| **Representante** | Justifica la falta desde Telegram en un minuto y sabe en qué estado está |
| **Tutor/a** | Aprueba o rechaza con un botón, con los datos ya preparados |
| **Secretaría** | Ve todas las solicitudes en un panel; no transcribe nada |
| **DECE** | Recibe alertas cuando hay faltas sin justificar + señales de bienestar |
| **Alumno** *(valor agregado)* | Nota de voz de 30 s en inglés cada mañana → consejo de speaking a su nivel |

## 💡 Solución

**1. Ventanilla Única (el centro)**

1. El representante escribe al bot: *"Mateo faltó el miércoles, jueves y viernes por gripe"* + foto del certificado.
2. **La IA extrae** estudiante, fechas y motivo, y **n8n lo valida contra Moodle**: ¿es su hijo? ¿hay faltas esos días?
   Si falta un dato, **pregunta; no inventa** (y le muestra las faltas reales registradas).
3. La tutora recibe la solicitud en Telegram con **✅ Aprobar / ❌ Rechazar**.
4. Al aprobar, n8n marca esas faltas como **Justificadas (E)** en Moodle (`mod_attendance_update_user_status`).
5. El representante recibe la confirmación. Secretaría lo ve en su panel, con el tiempo de respuesta.

**La IA propone, la persona decide.** Ninguna falta se justifica sin el clic de la tutora.

**2. Alertas al DECE (sobre las mismas faltas)**

Las faltas que **nadie justificó** son la señal. El motor de riesgo las cruza con el ánimo del alumno:

| Nivel | Regla |
|---|---|
| 🔴 Rojo (inmediata) | El alumno menciona autolesión, acoso o violencia (IA + red de seguridad de palabras clave) |
| 🟠 Naranja | 3 días seguidos con ánimo bajo, o caída brusca frente a su propio promedio |
| 🟡 Amarillo | Faltas seguidas **sin justificar** en Moodle (y ánimo a la baja) |

Cuando la familia justifica, la falta deja de contar y el DECE ve el contexto ("justificada: gripe").

**3. Valor agregado: speaking en inglés**

En el ritual matutino, el alumno manda una nota de voz de 30 s (*"How are you feeling today, and why?"*).
Recibe un consejo de inglés a su nivel (A1–C1) y esa misma nota alimenta las alertas de bienestar.
El docente ve solo datos agregados del grupo.

## 🏗️ Arquitectura

```
Representante ─┐                        ┌─► OpenAI: extrae datos (texto + foto) / transcribe y analiza la voz
Tutor/a ───────┼─► Bot de Telegram ─► n8n ┤
Alumno ────────┤   (un solo bot)          ├─► Moodle (API REST oficial)
DECE ◄─────────┘                          │     · lee faltas (mod_attendance_get_sessions)
                                          │     · escribe la justificación (update_user_status → E)
                                          ├─► Motor de riesgo → alertas al DECE
                                          └─► PostgreSQL → paneles: secretaría · DECE · docente
```

| Componente | Tecnología |
|---|---|
| Sistema del colegio | **Moodle 5.3** + plugin **Attendance** (software libre, GPLv3) |
| Orquestación | **n8n** self-hosted (8 flujos) |
| Canal | **Telegram Bot API** (sin túnel: n8n consulta cada 3 s) · web de respaldo para el check-in |
| IA | **OpenAI `gpt-4o-mini`** con salida JSON por esquema (extracción de solicitudes y análisis de voz) · `gpt-4o-mini-transcribe` para la voz · respaldo `gpt-4o` |
| Datos propios | PostgreSQL 17: solicitudes, check-ins, alertas, vínculos de Telegram. **Moodle sigue siendo la fuente oficial** |

### Integración con Moodle

n8n usa la **API REST estándar de Moodle** con un token de un servicio externo propio (`eight_pulse`) que solo tiene las funciones necesarias:

| Para qué | Función de Moodle |
|---|---|
| Identificar usuarios y roles (alumno, tutor/a, DECE) | `core_enrol_get_enrolled_users`, `core_user_get_users_by_field` |
| Leer la asistencia del curso | `mod_attendance_get_sessions` |
| **Escribir la justificación** (falta A → E) | `mod_attendance_update_user_status` |

## 🔓 Abierto por diseño

- **Moodle y el plugin Attendance son software libre (GPLv3).** Nada de lo que integramos es cerrado.
- **Solo APIs públicas y documentadas.** No tocamos la base de datos de Moodle: el colegio puede auditar qué funciones usamos (servicio `eight_pulse`, mínimo privilegio).
- **Conector intercambiable.** El resto del sistema solo conoce un formato común (`alumno`, `fecha`, `estado`). Cambiar Moodle por otro sistema es cambiar solo el conector.
- Nota honesta: n8n es *fair-code* (Sustainable Use License), no open source OSI. Se puede self-hostear gratis.

## 🔒 Privacidad y "cero alucinación"

1. **La IA propone, la persona decide**: la tutora aprueba cada justificación; el DECE decide qué hacer con cada alerta.
2. **No se inventan datos**: si falta estudiante, fecha o motivo, el bot pregunta. Todo se valida contra Moodle.
3. Fotos y audios **no se guardan**: se procesan y se descartan (solo queda el id de Telegram del adjunto).
4. Solo la tutora registrada puede aprobar; una solicitud no se puede decidir dos veces.
5. El docente ve **solo datos agregados** del grupo; el detalle de bienestar lo ve el DECE.
6. **Solo datos sintéticos** en este repositorio.

## 🚀 Cómo correrlo

Requisitos: Docker Desktop, Node.js 24+, una API key de OpenAI.

```bash
bash setup.sh                                   # levanta todo, instala Attendance, activa web services, crea el token en .env
set -a; . ./.env; set +a; node src/seed-moodle.js  # curso 9A-2026: 30 alumnos sintéticos y 10 días de asistencia
bash src/importar.sh                          # genera, importa y publica los 8 flujos de n8n + credencial
bash src/reset-demo.sh                        # representantes, check-ins sintéticos y estado inicial de la demo
```

Agregar a `.env` `OPENAI_API_KEY=...` y `TELEGRAM_BOT_TOKEN=...` (de @BotFather) y ejecutar `docker compose up -d n8n`.

| Flujo de n8n | URL |
|---|---|
| 01 Conector Moodle | `GET /webhook/asistencia?curso=9A-2026` |
| 02 Check-in de voz | `POST /webhook/checkin` |
| 03 Motor de riesgo | `POST /webhook/riesgo` |
| 04 Paneles | `GET /webhook/panel/secretaria` · `/panel/dece` · `/panel/docente` |
| 05 Barrido diario | lunes a viernes 10:00 · `POST /webhook/barrido` |
| 06 App de check-in | `GET /webhook/app` |
| 07 Bot de Telegram (representante, tutor, alumno, DECE) | `TELEGRAM_BOT_TOKEN` en `.env` |
| 08 Ventanilla Única (justificación → Moodle) | `POST /webhook/ventanilla` · `/ventanilla/decision` |

Los JSON de `workflows/` se generan con `src/build-workflows.js`: **no editarlos a mano**.

En Git Bash (Windows) exporta antes `MSYS_NO_PATHCONV=1` para los comandos `docker cp/exec`.

> **Nota:** `setup.sh` corrige una línea del plugin Attendance (`update_user_status` no declaraba `global $CFG` y fallaba al llamarse por web service).

| Servicio | URL |
|---|---|
| Moodle | http://localhost:8081 (admin / `Pulse-Demo-2026!`) |
| n8n | http://localhost:5679 |

## ✅ Estado (sábado 28/11)

| Pieza | Estado |
|---|---|
| Moodle 5.3 + Attendance + API (`eight_pulse`) | ✅ funcionando en local |
| **08 Ventanilla:** solicitud → validación contra Moodle → tutora aprueba → falta **A → E** en Moodle | ✅ probado en modo simulado · ⚠️ falta probar con OpenAI y una foto real |
| Si falta un dato, el bot pregunta y muestra las faltas reales | ✅ |
| Doble clic o alguien que no es tutor intenta aprobar → se rechaza · Rechazo → Moodle no cambia | ✅ |
| **07 Bot de Telegram** (representante, tutora, DECE, alumno) | ✅ simulado · ⚠️ falta probar con el bot real |
| 03 Motor de riesgo + 05 Barrido (Mateo 🟡) · 04 Paneles | ✅ |
| 02/06 Check-in de voz en inglés | ✅ simulado · ⚠️ falta la clave de OpenAI |
| Aviso a secretaría por Telegram al aprobar | ⏳ pendiente (hoy queda en el panel) |
| Conversación con memoria (completar un borrador) | ⏳ pendiente |
| Certificado de matrícula | ⏳ fuera del MVP |

Checklist del día: [`PENDIENTES.md`](PENDIENTES.md).

## 📁 Estructura del repositorio

```
.
├── README.md                ← este archivo
├── docs/FLUJOS.md           ← qué hace cada workflow + pendientes del equipo
├── PENDIENTES.md            ← checklist del día y guion de la demo
├── AI_USAGE.md · PRIOR_WORK.md · LICENSE
├── docker-compose.yml       ← Moodle 5.3 + PostgreSQL 17 + n8n
├── setup.sh                 ← instala Attendance, activa la API de Moodle, crea el token
├── workflows/               ← los 8 flujos de n8n (generados por src/build-workflows.js)
├── src/                     ← código: generador de flujos, cliente de Moodle, datos sintéticos, reset de la demo
│   └── moodle/bootstrap.php ← servicio web eight_pulse (mínimo privilegio)
├── db/init/                 ← tablas propias (solicitudes, alertas, check-ins, Telegram)
├── docs/                    ← arquitectura, guion de la demo, evidencia
├── n8n/                     ← versión 1 (Google Sheets + OpenAI), reemplazada por workflows/07 y 08
└── data/                    ← declaración de datos sintéticos (los de la demo se generan en Moodle y Postgres)
```

## 🤖 Uso de IA (declaración)

- **En el producto:** OpenAI (`gpt-4o-mini`) para extraer los datos de las justificaciones (texto y foto del certificado); `gpt-4o-mini-transcribe` para transcribir la voz, y `gpt-4o-mini` para evaluar el nivel de inglés y estimar ánimo y riesgo. Salida siempre en JSON con esquema.
- **Para construir:** usamos Claude (Anthropic) como asistente de código y de investigación. Detalle en [`AI_USAGE.md`](AI_USAGE.md).

## 📅 Checkpoints

- [x] Checkpoint 1 (vie 19:00): problema, usuario y arquitectura
- [ ] Checkpoint 2 (sáb 12:30): demo mínima de punta a punta
- [ ] Entrega (sáb 14:00)
