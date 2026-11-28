# Ventanilla Única – Trámites estudiantiles automatizados

**Equipo:** Cero Alucinación · **Hackatón:** EduTech 26 · **Track 3:** Soluciones comerciales y administrativas para instituciones

> Bot de Telegram donde el representante hace sus trámites escolares sin ir al colegio.
> n8n + IA clasifican la solicitud, leen el documento adjunto, piden aprobación al
> responsable con un clic, actualizan el registro y avisan a todos.

---

## 1. Problema

Justificar faltas, pedir certificados o consultar pensiones obliga a los
representantes a **ir al colegio o escribir a varias personas** (tutor, secretaría,
inspección). Esto genera tres dolores concretos:

| Dolor | Quién lo sufre | Consecuencia |
|---|---|---|
| Trámites presenciales u horario de oficina | Representante | Pierde horas de trabajo por un papel |
| Mismas consultas respondidas a mano, una por una | Secretaría / Inspección | Tiempo administrativo sin valor, errores de transcripción |
| La justificación llega tarde o por un canal informal | Tutor/a de curso | Se entera tarde de las inasistencias, no hay seguimiento |

## 2. Usuarios

- **Representante (usuario principal):** padre/madre que trabaja y no puede ir al
  colegio. Usa el celular y Telegram/WhatsApp a diario. Necesita resolver el trámite
  en minutos y saber en qué estado está.
- **Tutor/a de curso:** aprueba o rechaza justificaciones y da seguimiento a la
  asistencia de su curso. Necesita decidir rápido, con la información completa.
- **Secretaría / Inspección:** gestiona trámites y registros oficiales. Necesita un
  registro único, ordenado y sin digitar dos veces.

## 3. Evidencia

> Política del equipo **"Cero Alucinación"**: no publicamos cifras que no hayamos
> medido o citado. Lo que todavía no está validado se marca como **hipótesis**.

**Lo que observamos (experiencia directa del equipo):**
- Las justificaciones de faltas se entregan hoy en papel, por correo o por mensajes
  sueltos al tutor, sin un registro centralizado.
- Las preguntas a secretaría (certificados, valores de pensión, fechas) se repiten y
  se responden manualmente.

**Validación durante la hackatón** (se completa en [`docs/evidencia.md`](docs/evidencia.md)):
- Mini-encuesta / entrevistas rápidas a representantes, docentes y personal
  administrativo → resultados y número de respuestas en `docs/evidencia.md`.
- Medición en la demo: tiempo de un trámite de justificación con el bot vs. el
  proceso actual descrito por los entrevistados.

**Hipótesis a validar:**
1. La justificación de faltas es el trámite más frecuente y el que más molesta.
2. Un tutor aprueba más rápido con un botón en el celular que revisando papeles.
3. La IA puede extraer fecha, estudiante y motivo de un certificado médico con
   suficiente precisión para que una persona solo confirme.

## 4. Solución

Un **bot conversacional** (Telegram) que funciona como ventanilla única:

1. El representante escribe en lenguaje natural ("mi hijo faltó ayer porque estaba
   enfermo") y opcionalmente adjunta una foto del certificado médico.
2. **n8n + LLM** clasifica la solicitud (justificación, certificado, consulta de
   pensión, otro) y extrae los datos (estudiante, fechas, motivo) del texto y de la
   imagen.
3. Se registra la solicitud en la base de datos con estado `pendiente`.
4. El **tutor** recibe la solicitud en Telegram con botones **Aprobar / Rechazar**.
5. Al decidir, n8n actualiza el registro y **notifica** al representante y a
   secretaría/inspección.
6. Secretaría ve todo en un **panel web** con filtros por estado y curso.

**Principio de diseño:** la IA propone, la persona decide. Ninguna justificación se
aprueba sin un clic humano.

## 5. Arquitectura

```mermaid
flowchart LR
    R[Representante<br/>Telegram] -->|mensaje / foto| T[Telegram Bot API]
    T -->|webhook| N[n8n]
    N -->|texto + imagen| L[LLM<br/>clasificación + extracción]
    L -->|JSON validado| N
    N <-->|leer / escribir| DB[(Base de datos<br/>Google Sheets / Supabase<br/>datos sintéticos)]
    N -->|botones Aprobar / Rechazar| TU[Tutor/a<br/>Telegram]
    TU -->|callback| N
    N -->|notificación| R
    N -->|notificación| S[Secretaría / Inspección]
    DB --> P[Panel web<br/>secretaría]
```

Versión texto:

```
Telegram Bot → n8n (webhook) → LLM (clasificación + extracción de imagen)
            → Base de datos (Google Sheets/Supabase, datos sintéticos)
            → Aprobación del tutor (Telegram, botones) → Notificaciones
            → Panel web para secretaría
```

| Componente | Tecnología | Rol |
|---|---|---|
| Canal | Telegram Bot API | Entrada del representante y aprobación del tutor |
| Orquestación | n8n | Flujo, reglas, reintentos, notificaciones |
| IA | OpenAI GPT-4o mini (`gpt-4o-mini`) con salida JSON estructurada (Structured Outputs) | Clasificar intención y extraer datos de texto/imagen |
| Datos | Google Sheets (MVP) o Supabase | Estudiantes, representantes, tutores, solicitudes |
| Panel | Página web simple sobre la misma base | Vista de secretaría |

Detalle técnico en [`docs/arquitectura.md`](docs/arquitectura.md).

## 6. Alcance del MVP

1. **Justificación de faltas de punta a punta** (flujo principal) – *en construcción*
2. Certificado de matrícula en PDF – *si da el tiempo*

Fuera de alcance: pagos de pensiones, integración con sistemas académicos reales,
datos reales de estudiantes.

## 7. Cómo ejecutar la demo

**Requisitos:** n8n (cloud o `npx n8n` / Docker), un bot de Telegram creado con
[@BotFather](https://t.me/BotFather), una API key de OpenAI y una hoja de Google
Sheets (o proyecto Supabase).

```bash
cp .env.example .env        # completar las variables
```

```bash
docker run -it --rm -p 5678:5678 --env-file .env -v n8n_data:/home/node/.n8n docker.n8n.io/n8nio/n8n
```

1. Abrir n8n en `http://localhost:5678`.
2. Importar [`n8n/justificacion_faltas.json`](n8n/justificacion_faltas.json)
   (*Workflows → Import from file*).
3. Crear credenciales: **Telegram API** (token del bot), **Google Sheets** y una
   credencial **OpenAI** con tu API key.
4. Cargar los datos sintéticos de [`data/`](data/README.md) en la hoja de cálculo.
5. Activar el workflow y escribirle al bot.

## 8. Estructura del repositorio

```
.
├── README.md            ← este archivo
├── AI_USAGE.md          ← uso de IA declarado
├── PRIOR_WORK.md        ← trabajo previo a la hackatón
├── LICENSE              ← MIT
├── .env.example         ← variables de entorno (sin secretos)
├── docs/                ← arquitectura, evidencia, demo
├── n8n/                 ← workflows exportados (JSON)
└── data/                ← datos sintéticos + descripción
```

## 9. Datos y privacidad

**Solo datos sintéticos.** Ningún nombre, cédula o documento corresponde a
personas reales. Ver [`data/README.md`](data/README.md).

## 10. Uso de IA

Declarado en [`AI_USAGE.md`](AI_USAGE.md).

## 11. Licencia

[MIT](LICENSE).
