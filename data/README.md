# Datos

## Declaración

**Todos los datos de esta carpeta son sintéticos**, inventados por el equipo para la
demo. No corresponden a estudiantes, familias ni docentes reales. Cualquier
coincidencia con personas reales es casual. Los `telegram_chat_id` son de ejemplo y
se reemplazan por los de las cuentas de prueba del equipo.

No se usan ni se suben datos personales reales en ninguna etapa de la hackatón.

## Archivos

| Archivo | Descripción | Filas |
|---|---|---|
| `estudiantes.csv` | Estudiantes con curso, representante y tutor asignado | 8 |
| `representantes.csv` | Padres/madres con su chat de Telegram | 6 |
| `tutores.csv` | Tutores por curso con su chat de Telegram | 3 |
| `solicitudes.csv` | Historial de solicitudes de ejemplo (estructura de la hoja) | 3 |

## Uso

Crear una hoja de Google Sheets con una pestaña por archivo (mismo nombre, sin
`.csv`) e importar cada CSV (*Archivo → Importar → Insertar hojas nuevas*). Copiar el
ID de la hoja en `GOOGLE_SHEETS_DOCUMENT_ID` del `.env`.

## Esquema

Ver la sección *Modelo de datos* en [`docs/arquitectura.md`](../docs/arquitectura.md).
