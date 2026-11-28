# Arquitectura

## Vista general

```mermaid
sequenceDiagram
    actor R as Representante
    participant TG as Telegram
    participant N as n8n
    participant L as GPT-4o mini (LLM)
    participant DB as Google Sheets / Supabase
    actor T as Tutor/a
    actor S as Secretaría

    R->>TG: "Mi hijo Mateo faltó el lunes, estaba enfermo" + foto
    TG->>N: webhook (message)
    N->>DB: buscar representante por chat_id
    N->>L: texto + imagen → JSON {tipo, estudiante, fechas, motivo}
    L-->>N: JSON validado por esquema
    N->>DB: crear solicitud (estado = pendiente)
    N->>R: "Recibido. Solicitud SOL-0001 enviada al tutor."
    N->>T: resumen + botones [Aprobar] [Rechazar]
    T->>TG: clic en botón
    TG->>N: webhook (callback_query)
    N->>DB: actualizar estado (aprobada / rechazada)
    N->>R: notificación de resultado
    N->>S: notificación para registro
```

## Flujo n8n: `n8n/justificacion_faltas.json`

| # | Nodo | Tipo | Qué hace |
|---|---|---|---|
| 1 | Telegram Trigger | `telegramTrigger` | Recibe `message` y `callback_query` |
| 2 | ¿Es botón? | `if` | Separa respuestas del tutor de mensajes nuevos |
| 3 | Preparar mensaje | `code` | Normaliza texto, chat_id y foto (si hay) |
| 4 | ¿Tiene foto? / Descargar foto | `if` + `telegram` | Descarga la imagen en la mayor resolución |
| 5 | Construir petición LLM | `code` | Arma el cuerpo para la API de OpenAI (texto + imagen en data URL + esquema JSON) |
| 6 | Clasificar y extraer (GPT-4o mini) | `httpRequest` | `POST /v1/chat/completions` con credencial OpenAI; si falla, el flujo sigue y pide reintentar |
| 7 | Parsear respuesta | `code` | Lee el JSON; ante error o rechazo usa una respuesta segura |
| 8 | Leer representantes / estudiantes / tutores | `googleSheets` | Carga la base sintética |
| 9 | Validar contra la base | `code` | El representante debe estar registrado y el estudiante debe ser suyo; asigna tutor y genera `SOL-yyMMddHHmmss` |
| 10 | ¿Justificación completa? | `if` | Si falta algo → **Pedir aclaración** (no se inventa nada) |
| 11 | Registrar solicitud | `googleSheets` | Agrega fila en `solicitudes` con `estado = pendiente` |
| 12 | Confirmar al representante | `telegram` | Mensaje de recibido con resumen |
| 13 | Pedir aprobación al tutor | `telegram` | Mensaje con botones inline `aprobar:SOL-…` / `rechazar:SOL-…` |
| 14 | Procesar decisión | `code` | Lee `callback_data` y quién pulsó |
| 15 | Buscar solicitud + Validar decisión | `googleSheets` + `code` | Solo el tutor asignado y solo si sigue `pendiente` |
| 16 | Actualizar estado | `googleSheets` | Cambia `estado`, `decidido_por`, `fecha_decision` |
| 17 | Responder botón / Notificar representante / Notificar secretaría | `telegram` | Cierra el callback y avisa a todos |

## Contrato de la IA

El LLM devuelve exactamente este JSON (forzado con Structured Outputs:
`response_format` tipo `json_schema` con `strict: true`):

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

Reglas del prompt: no inventar datos (usar `null`), fechas relativas ("ayer") se
resuelven contra la fecha actual que n8n inyecta en el prompt.

## Modelo de datos (Google Sheets)

| Hoja | Columnas |
|---|---|
| `estudiantes` | `estudiante_id`, `nombre`, `curso`, `representante_id`, `tutor_id` |
| `representantes` | `representante_id`, `nombre`, `telegram_chat_id`, `telefono` |
| `tutores` | `tutor_id`, `nombre`, `curso`, `telegram_chat_id` |
| `solicitudes` | `solicitud_id`, `fecha_registro`, `tipo`, `chat_id_representante`, `estudiante_id`, `estudiante_nombre`, `fecha_inicio`, `fecha_fin`, `motivo`, `tiene_certificado`, `tutor_chat_id`, `estado`, `decidido_por`, `fecha_decision` |

Los CSV sintéticos están en [`data/`](../data/README.md).

## Decisiones

- **Telegram antes que WhatsApp:** API gratuita, botones inline y webhook sin
  aprobación de Meta; ideal para 48 h. WhatsApp queda como evolución.
- **Google Sheets antes que Supabase:** cero configuración y la secretaría ya la
  entiende; el panel puede ser la misma hoja filtrada o una página simple.
- **Salida estructurada en lugar de parsear texto libre:** evita errores de formato
  y reduce alucinaciones al limitar los campos posibles.

## Seguridad

- Secretos solo en `.env` / credenciales de n8n; `.env` está en `.gitignore`.
- Solo el `chat_id` del tutor asignado puede aprobar (validar en "Procesar decisión").
- Datos 100 % sintéticos durante la hackatón.
