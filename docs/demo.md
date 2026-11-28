# Guion de demo (Checkpoint 2)

**Duración objetivo:** 3 minutos. **Datos:** sintéticos de `data/`.

## Preparación

1. Workflow `n8n/justificacion_faltas.json` importado y activo.
2. Hoja de Google Sheets con las pestañas de `data/*.csv`.
3. Dos cuentas de Telegram: una como **representante** y otra como **tutora**; sus
   `chat_id` cargados en `representantes.csv` y `tutores.csv`.

## Pasos

| # | Actor | Acción | Resultado esperado |
|---|---|---|---|
| 1 | Representante | Escribe: *"Buenas, mi hija Valentina Ruiz faltó el lunes 23 y martes 24 por gripe"* + foto de certificado sintético | El bot responde con ID `SOL-xxxx` y resumen |
| 2 | — | Mostrar hoja `solicitudes` | Nueva fila con `estado = pendiente` |
| 3 | Tutora | Recibe mensaje con botones y pulsa **Aprobar** | El botón confirma la acción |
| 4 | — | Mostrar hoja `solicitudes` | `estado = aprobada`, `fecha_decision` llena |
| 5 | Representante | Recibe notificación | *"Tu justificación SOL-xxxx fue aprobada"* |
| 6 | Representante | Escribe algo incompleto: *"mi hijo faltó"* | El bot pide estudiante y fecha (no inventa) |

## Mensaje clave

"La IA prepara, la persona decide: del mensaje del representante a la aprobación del
tutor en menos de un minuto, sin papel ni transcripción."
