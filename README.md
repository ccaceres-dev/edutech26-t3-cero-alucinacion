# Ventanilla Única · Las faltas se justifican por Telegram y llegan solas a Moodle

**EduTech Hackathon 2026 · Track 3: Soluciones comerciales y administrativas para instituciones**
**Equipo:** Cero Alucinación · Anderson · Carlos

📖 **Cómo funciona cada flujo y qué falta:** [`docs/FLUJOS.md`](docs/FLUJOS.md) · 🏗️ [Arquitectura](docs/arquitectura.md) · 🎬 [Guion de la demo](docs/demo.md) · 🗂️ [Datos](data/README.md)

> La tutora marca la falta en Moodle y, en menos de un minuto, la familia recibe el aviso por Telegram.
> El representante responde con el motivo y la foto o el PDF del certificado; la IA prepara la solicitud,
> la tutora la aprueba con un botón y **Moodle se actualiza solo**. Con esas mismas faltas, el DECE
> recibe alertas a tiempo.

---

## 🧭 Para el jurado: dónde está cada cosa

| Qué se evalúa | Dónde verlo |
|---|---|
| Problema, usuarios y evidencia | [Problema](#-problema) · [Evidencia](#-evidencia) · [Usuarios](#-usuarios) · [`docs/evidencia.md`](docs/evidencia.md) |
| Solución funcionando (demo de punta a punta) | [Solución](#-solución) · [`docs/FLUJOS.md`](docs/FLUJOS.md) · guion en [`PENDIENTES.md`](PENDIENTES.md) |
| Flujos de n8n exportados | [`n8n/`](n8n) (6 flujos) · fuente: [`src/build-workflows.js`](src/build-workflows.js) |
| Arquitectura e integración con Moodle | [Arquitectura](#️-arquitectura) · [`docs/arquitectura.md`](docs/arquitectura.md) |
| Impacto y ahorro (estimación transparente) | [Impacto](#-impacto-estimación) |
| Uso de IA declarado | [`AI_USAGE.md`](AI_USAGE.md) |
| Trabajo previo y terceros | [`PRIOR_WORK.md`](PRIOR_WORK.md) |
| Datos sintéticos | [`data/README.md`](data/README.md) · certificados de prueba en [`data/certificados/`](data/certificados) |
| Privacidad e IA responsable | [Privacidad y cero alucinación](#-privacidad-y-cero-alucinación) |
| Cómo correrlo | [Cómo correrlo](#-cómo-correrlo) |
| Pitch | [`docs/pitch/pitch-ventanilla-unica.pdf`](docs/pitch/pitch-ventanilla-unica.pdf) |

## 🎯 Problema

| Dolor | Quién lo sufre | Consecuencia |
|---|---|---|
| Justificar una falta obliga a ir al colegio, mandar un papel o escribir a varias personas | Representante | Pierde tiempo de trabajo por un trámite |
| La familia se entera tarde de que su hijo faltó | Representante | No puede reaccionar el mismo día |
| La justificación llega por canales sueltos (papel, correo, chat) y alguien la transcribe a mano | Secretaría / Inspección | Doble digitación, errores, nada centralizado |
| La tutora se entera tarde y no distingue una falta justificada de una que preocupa | Tutor/a | Sin seguimiento a tiempo |
| Las faltas reiteradas sin explicación son una señal de alerta, pero nadie las vigila | DECE | Se entera cuando el problema ya creció |

## 📊 Evidencia

> Política del equipo **"Cero Alucinación"**: no publicamos cifras que no hayamos medido o citado. Lo que no está validado se marca como **hipótesis**.

- Hoy las justificaciones llegan en papel, por correo o por mensajes sueltos al tutor, sin un registro centralizado (experiencia directa del equipo).
- Validación durante la hackatón (mini-encuesta y medición del tiempo de un trámite con el bot): ver [`docs/evidencia.md`](docs/evidencia.md).

**Hipótesis a validar:**
1. La justificación de faltas es el trámite más frecuente y el que más molesta.
2. Una tutora aprueba más rápido con un botón en el celular que revisando papeles.
3. La IA extrae fecha, estudiante y motivo de un certificado con suficiente precisión para que una persona solo confirme.

## 💰 Impacto (estimación)

> **Estimación, no medición.** Supuestos explícitos para que el jurado pueda cambiarlos; se validan con la encuesta de [`docs/evidencia.md`](docs/evidencia.md).

**Supuestos (colegio de ~600 estudiantes):**

| Supuesto | Valor |
|---|---|
| Faltas por estudiante al mes | ~1 → **~600 faltas/mes** |
| Faltas que la familia justifica | 50 % → **~300 justificaciones/mes** |
| Tiempo hoy por justificación (secretaría recibe + tutora revisa + alguien la digita en el sistema) | **~10 min** |
| Tiempo con la Ventanilla (la tutora revisa los datos ya preparados y pulsa Aprobar) | **~1 min** |
| Tiempo hoy para avisar a la familia de una falta (llamada o mensaje manual) | **~3 min** |

**Cálculo:**

- Justificaciones: 300 × (10 − 1) min = **2 700 min ≈ 45 horas/mes** de personal administrativo y docente.
- Avisos de falta: 600 × 3 min = **1 800 min ≈ 30 horas/mes** que hoy se hacen a mano (o no se hacen).
- **Total ≈ 75 horas/mes** liberadas (≈ media jornada laboral diaria), sin digitar nada dos veces.
- Para la familia: no va al colegio ni pierde horas de trabajo por un papel; el aviso le llega el mismo día.
- Medido en la demo: de la falta marcada en Moodle al aviso en Telegram, **menos de 1 minuto**; de la solicitud a la aprobación de la tutora, **1–4 minutos**.

## 👥 Usuarios

| Usuario | Qué hace |
|---|---|
| **Representante** | Recibe el aviso de la falta y la justifica desde Telegram en un minuto; sabe en qué estado está |
| **Tutor/a** | Marca la asistencia en Moodle como siempre; aprueba o rechaza con un botón, con los datos ya preparados |
| **Secretaría** | Registra a las familias, les entrega su enlace personal y ve todas las solicitudes en un panel; no transcribe nada |
| **DECE** | Recibe alertas cuando un alumno llega al límite de faltas o acumula faltas seguidas sin justificar |

## 💡 Solución

**1. Aviso automático a la familia**

1. La tutora marca a un alumno como **Ausente** en Moodle (plugin Attendance), como hace siempre.
2. n8n revisa Moodle **cada minuto** y detecta la falta nueva.
3. La familia recibe el aviso por Telegram y se le pide la justificación. Cada falta se avisa **una sola vez**.

**2. Ventanilla Única (el centro)**

1. El representante responde: *"Mateo faltó por gripe"* + foto o PDF del certificado.
2. **La IA extrae** estudiante, fechas y motivo, y **n8n lo valida contra Moodle**: ¿es su hijo? ¿hay faltas esos días?
   Si falta un dato, **pregunta; no inventa** (y le muestra las faltas reales registradas).
3. La tutora recibe la solicitud en Telegram, con el certificado adjunto, y los botones **✅ Aprobar / ❌ Rechazar**.
4. Al aprobar, n8n marca esas faltas como **Justificadas (E)** en Moodle (`mod_attendance_update_user_status`).
5. El representante recibe la confirmación. Secretaría lo ve en su panel.

**La IA propone, la persona decide.** Ninguna falta se justifica sin el clic de la tutora.

**3. Alertas al DECE (sobre las mismas faltas)**

| Nivel | Regla |
|---|---|
| 🔴 Rojo | El alumno llegó al **límite de faltas** del periodo (`LIMITE_FALTAS`, por defecto 5), justificadas o no |
| 🟠 Naranja | **3 o más faltas seguidas sin justificar** |

Cuando la familia justifica, el riesgo se vuelve a evaluar y el DECE ve el contexto. Las alertas no se repiten el mismo día.

**4. Registro de familias**

Secretaría crea la ficha de cada familia en su panel (uno o varios hijos, elegidos de la lista de Moodle). Cada familia recibe un **enlace personal** (`t.me/<bot>?start=<código>`) o un QR: un toque en **Iniciar** y queda vinculada a sus hijos.

## 🏗️ Arquitectura

```
                Moodle (la tutora marca la falta)
                          │  cada minuto
                          ▼
Representante ─┐                          ┌─► OpenAI: extrae los datos (texto + foto o PDF del certificado)
Tutor/a ───────┼─► Bot de Telegram ─► n8n ┤
DECE ◄─────────┘   (un solo bot)          ├─► Moodle (API REST oficial)
                                          │     · lee faltas (mod_attendance_get_sessions)
                                          │     · escribe la justificación (update_user_status → E)
                                          ├─► Motor de riesgo → alertas al DECE
                                          └─► PostgreSQL → paneles: secretaría · DECE
```

| Componente | Tecnología |
|---|---|
| Sistema del colegio | **Moodle 5.3** + plugin **Attendance** (software libre, GPLv3) |
| Orquestación | **n8n** self-hosted (6 flujos) |
| Canal | **Telegram Bot API** (sin túnel: n8n consulta a Telegram cada 3 s) |
| IA | **OpenAI `gpt-4o-mini`** con salida JSON por esquema (extracción de solicitudes) · respaldo `gpt-4o` |
| Datos propios | PostgreSQL 17: representantes, solicitudes, avisos, alertas, vínculos de Telegram. **Moodle sigue siendo la fuente oficial** |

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
3. Fotos y PDFs **no se guardan**: se procesan y se descartan (solo queda el id de Telegram del adjunto).
4. Solo la tutora registrada puede aprobar; una solicitud no se puede decidir dos veces.
5. Los enlaces de registro usan un código aleatorio por familia que no se puede adivinar; secretaría puede generar uno nuevo.
6. **Solo datos sintéticos** en este repositorio (incluidos los certificados de `data/certificados/`, marcados como ficticios).

## 🚀 Cómo correrlo

Requisitos: Docker Desktop, Node.js 24+, una API key de OpenAI y un bot de Telegram (creado con @BotFather).

```bash
bash setup.sh            # levanta todo, instala Attendance, activa web services, crea el token en .env
bash src/importar.sh     # genera, importa y publica los 6 flujos de n8n + credencial
bash src/reset-demo.sh   # curso 9A-2026 con 30 alumnos sintéticos, familias, sesión de HOY y estado inicial de la demo
```

Agregar a `.env` `OPENAI_API_KEY=...`, `TELEGRAM_BOT_TOKEN=...` y `TELEGRAM_BOT_USERNAME=...` (usuario del bot, sin @) y ejecutar `docker compose up -d n8n`.

**Demo en vivo:** en Moodle → Asistencia → sesión de **hoy**, marca a **Mateo Ruiz** como **Ausente** y guarda. En menos de un minuto la familia recibe el aviso por Telegram y el DECE la alerta 🟠. Para responder con un certificado, usa los de [`data/certificados/`](data/certificados).

| Flujo de n8n | Disparador / URL |
|---|---|
| 01 Conector Moodle | `GET /webhook/asistencia?curso=9A-2026` |
| 04 Paneles | `GET /webhook/panel/secretaria` · `/panel/dece` · `POST /panel/secretaria/familia` |
| 05 Detector de faltas + alertas al DECE | cada minuto · a mano: `POST /webhook/barrido` · motor de riesgo: `POST /webhook/riesgo` |
| 07 Bot de Telegram (representante, tutora, DECE) | `TELEGRAM_BOT_TOKEN` en `.env` (consulta cada 3 s) |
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
| **05 Detector:** la tutora marca la falta en Moodle → aviso a la familia por Telegram (una vez por falta) | ✅ |
| **08 Ventanilla:** solicitud (texto + foto o PDF) → validación contra Moodle → tutora aprueba → falta **A → E** en Moodle | ✅ |
| Si falta un dato, el bot pregunta y muestra las faltas reales | ✅ |
| Doble clic o alguien que no es tutor intenta aprobar → se rechaza · Rechazo → Moodle no cambia | ✅ |
| **05 · Alertas al DECE:** 🔴 límite de faltas · 🟠 3 seguidas sin justificar → alerta al DECE | ✅ |
| **04 Paneles:** secretaría (fichas de familias, enlaces personales, solicitudes) · DECE (alertas) | ✅ |
| Aviso a secretaría por Telegram al aprobar | ⏳ pendiente (hoy queda en el panel) |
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
├── workflows/               ← los 6 flujos de n8n (generados por src/build-workflows.js)
├── src/                     ← código: generador de flujos, cliente de Moodle, datos sintéticos, reset de la demo
│   ├── sesion-hoy.js        ← crea la sesión de asistencia de hoy para marcar la falta en vivo
│   └── moodle/bootstrap.php ← servicio web eight_pulse (mínimo privilegio)
├── db/init/                 ← tablas propias (representantes, solicitudes, avisos, alertas, Telegram)
├── docs/                    ← arquitectura, guion de la demo, evidencia
├── n8n/                     ← flujos de n8n exportados (copia de workflows/); n8n/v1/ = versión 1 (Google Sheets)
└── data/                    ← declaración de datos sintéticos y certificados ficticios para la demo
```

## 🤖 Uso de IA (declaración)

- **En el producto:** OpenAI (`gpt-4o-mini`, respaldo `gpt-4o`) para extraer estudiante, fechas y motivo de las justificaciones (texto y foto o PDF del certificado). Salida siempre en JSON con esquema, validada contra Moodle; la decisión final es de la tutora.
- **Para construir:** usamos Claude (Anthropic) como asistente de código y de investigación. Detalle en [`AI_USAGE.md`](AI_USAGE.md).

## 📅 Checkpoints

- [x] Checkpoint 1 (vie 19:00): problema, usuario y arquitectura
- [x] Checkpoint 2 (sáb 12:30): demo mínima de punta a punta
- [ ] Entrega (sáb 14:00)
