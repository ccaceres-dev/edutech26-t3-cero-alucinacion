# Pendientes · Ventanilla Única + alertas DECE + inglés (sábado 28/11)

**Track 3.** Centro: justificación de faltas por Telegram → aprobación de la tutora → Moodle.
Encima: alertas al DECE (ya estaban). Valor agregado: speaking en inglés.

## ✅ Lo que funciona (probado en local)

| Pieza | Estado |
|---|---|
| Moodle 5.3 + Attendance + API (`eight_pulse`) | ✅ http://localhost:8081 (admin / `Pulse-Demo-2026!`) |
| **08 Ventanilla**: solicitud → validación contra Moodle → tutora aprueba → **falta A→E en Moodle** | ✅ en modo simulado (sin IA). ⚠️ falta probar con Gemini + foto real |
| Si falta la fecha, el bot **pregunta y muestra las faltas reales** de Moodle (no inventa) | ✅ |
| Doble clic / alguien que no es tutor intenta aprobar → se rechaza | ✅ |
| Rechazo → Moodle no cambia, se avisa al representante | ✅ |
| **07 Bot de Telegram**: vincula representante (`rep07`), tutora (`tutor9a`), DECE (`dece`), alumno (`est01`) | ✅ simulado. ⚠️ falta probar con un bot real |
| **04 Paneles**: secretaría (solicitudes, tiempo de respuesta) · DECE (alertas + "justificada: gripe") · docente | ✅ |
| 03 Motor de riesgo + 05 barrido: Mateo 🟡 por 3 faltas sin justificar | ✅ |
| 02/06 Check-in de voz (inglés) | ✅ simulado. ⚠️ falta la clave de Gemini |

## 🌅 Para el checkpoint de las 12:30 (en este orden)

1. **`.env`** (en la raíz del repo; copiar de `.env.example`), agregar:
   ```
   GEMINI_API_KEY=...            # https://aistudio.google.com/apikey
   TELEGRAM_BOT_TOKEN=...        # @BotFather → /newbot
   ```
   y luego `docker compose up -d n8n`.
2. **Vincular los celulares** (cada uno le escribe al bot UNA vez):
   | Quién | Escribe | Rol |
   |---|---|---|
   | Integrante 1 | `rep07` | Lucía Ruiz, mamá de **Mateo** |
   | Integrante 2 | `tutor9a` | Andrea, tutora de 9no A |
   | Integrante 3 | `dece` | Paola, psicóloga del DECE |
   | Integrante 4 | `est01` | Sofía, alumna (inglés) |
   Un mismo celular puede cambiar de rol con `/soy rep07`, `/soy tutor9a`, etc.
3. **Probar con IA real**: como rep07, mandar *"Mateo faltó miércoles, jueves y viernes por gripe"* + una foto de un certificado **inventado**.
4. **Reiniciar la demo** antes de cada ensayo: `bash tools/reset-demo.sh`.
5. **Repo**: revisar y mezclar la rama `unificacion-ventanilla-moodle-dece` a `main`.

## 🎬 Demo (3 min)

| # | Qué se ve | Mensaje |
|---|---|---|
| 1 | Panel DECE: **Mateo 🟡**, 3 faltas sin justificar + ánimo bajando | "Hoy una falta es un papel que alguien transcribe… y una señal que nadie mira." |
| 2 | Lucía (rep07) escribe al bot + foto del certificado | "Un minuto, desde el celular." |
| 3 | El bot responde **SOL-0001** con los datos extraídos | "La IA prepara; si falta algo, pregunta." |
| 4 | La tutora recibe la foto + botones → **Aprobar** | "La persona decide." |
| 5 | **Moodle → Asistencia → Mateo: E (justificada)** | "Nadie digitó nada." |
| 6 | Panel secretaría: aprobada en N min · Panel DECE: "justificada: gripe" | "Las mismas faltas, vistas desde los dos lados." |
| 7 | (Valor agregado) Sofía manda una nota de voz en inglés → consejo | "Y de paso, 100 min/año de speaking por alumno." |

## 🔀 Repo

Ya está unido en la rama `unificacion-ventanilla-moodle-dece`. Qué hace cada flujo y qué le queda a cada uno: [`docs/FLUJOS.md`](docs/FLUJOS.md).

## 👤 Por persona

- **Anderson**: bot real + prueba de punta a punta; ajustar textos del bot si el jurado los ve.
- **Carlos**: ver la lista detallada en [`docs/FLUJOS.md`](docs/FLUJOS.md#-lo-que-le-queda-a-carlos).
- **Jordan**: probar el prompt de extracción con mensajes reales ("ayer", "el lunes", foto borrosa) y el de voz.
- **Felipe**: guion de 3 min con la tabla de arriba, video de respaldo, ensayo con reloj.

## ⚠️ Cosas a saber

- El micrófono de la app web necesita `N8N_INSECURE_DISABLE_WEBHOOK_IFRAME_SANDBOX=true` (ya está en `docker-compose.yml`).
- El curso de Moodle empieza el 1-sep: si empezara después de las sesiones, Attendance las oculta.
- Moodle responde `"OK"` a `update_user_status`: el nodo lo lee como texto (si no, n8n lo marca como error aunque funcionó).
- Hay una copia vieja del conector (`vUiUis4xSYWsPB5e`) inactiva en n8n: se puede borrar.
- Fotos y audios no se guardan: solo el `file_id` de Telegram.
- `seed-moodle.js` vuelve a marcar toda la asistencia: por eso `reset-demo.sh` deja a Mateo con sus 3 faltas otra vez.
