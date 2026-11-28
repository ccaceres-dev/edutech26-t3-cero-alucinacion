# Guion de demo (Checkpoint 2 y pitch)

**Duración:** 3 minutos · **Datos:** sintéticos (Moodle 9A-2026 + base `pulse`) · **Caso:** Mateo Ruiz (`est07`)

## Antes de empezar

1. Todo levantado (`docker compose up -d`) con `OPENAI_API_KEY` y `TELEGRAM_BOT_TOKEN` en `.env`.
2. Celulares vinculados al bot. Somos 2, así que cada celular cambia de rol con `/soy ...`:

   | Celular | Rol principal (pasos 2–4) | Después |
   |---|---|---|
   | Carlos | `rep07`: Lucía Ruiz, mamá de Mateo | `/soy est01`: Sofía, alumna (paso 7) |
   | Anderson | `tutor9a`: Andrea, tutora de 9no A | `/soy dece`: Paola, DECE (si se muestra la alerta en Telegram) |

   La alerta del DECE también se ve en el panel, así que no hace falta un tercer celular.
3. Reiniciar el estado: `bash tools/reset-demo.sh` (Mateo vuelve a tener 3 faltas sin justificar).
4. Pestañas abiertas:
   - Panel DECE: http://localhost:5679/webhook/panel/dece
   - Panel secretaría: http://localhost:5679/webhook/panel/secretaria
   - Moodle → curso 9A-2026 → Asistencia: http://localhost:8081
5. Foto de un **certificado médico ficticio** en el celular de `rep07`
   (que diga claramente que es ficticio).

## Guion

| # | Qué se ve | Quién | Mensaje |
|---|---|---|---|
| 1 | Panel DECE: **Mateo 🟡**, 3 faltas sin justificar + ánimo bajando | Presentador | "Hoy una falta es un papel que alguien transcribe… y una señal que nadie mira." |
| 2 | Lucía escribe *"Mateo faltó miércoles, jueves y viernes por gripe"* + foto | `rep07` | "Un minuto, desde el celular." |
| 3 | El bot responde **SOL-0001** con estudiante, fechas y motivo | `rep07` | "La IA prepara; si falta algo, pregunta." |
| 4 | La tutora recibe la foto + **✅ Aprobar / ❌ Rechazar** → Aprobar | `tutor9a` | "La persona decide." |
| 5 | **Moodle → Asistencia → Mateo: E (justificada)** | Presentador | "Nadie digitó nada." |
| 6 | Panel secretaría: aprobada en N min · Panel DECE: "justificada: gripe" | Presentador | "Las mismas faltas, vistas desde los dos lados." |
| 7 | *(valor agregado)* Sofía manda una nota de voz en inglés → consejo | `est01` | "Y de paso, speaking en inglés todos los días." |

## Plan B (si algo falla en vivo)

- **El bot no responde:** revisar que n8n esté arriba (`docker ps`) y que el flujo 07 esté activo.
- **OpenAI falla o tarda:** el flujo reintenta con el modelo de respaldo (`gpt-4o`). Si no, mostrar el
  **video de respaldo**.
- **Mostrar que no inventa:** como `rep07`, escribir solo *"Mateo faltó"*. El bot pide la
  fecha y lista las faltas reales registradas en Moodle.
- **Mostrar el control:** pulsar Aprobar dos veces, o desde un celular que no es tutor: se rechaza.
