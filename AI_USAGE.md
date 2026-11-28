# Uso de IA declarado

Distinguimos dos usos: la **IA dentro del producto** (lo que el usuario final ve) y la
**IA como herramienta de desarrollo** (lo que usó el equipo para construirlo).

## 1. IA dentro del producto

| Dónde | Modelo | Para qué | Salvaguardas |
|---|---|---|---|
| Nodo "Clasificar y extraer" (n8n) | OpenAI GPT-4o mini (`gpt-4o-mini`) vía Chat Completions API | Clasificar la intención del mensaje (justificación, certificado, pensión, otro) | Salida JSON con esquema estricto (`response_format: json_schema`, `strict: true`) y `temperature: 0`; si falla la validación, se pide aclarar al usuario |
| Mismo nodo, con foto adjunta | GPT-4o mini (visión) | Extraer estudiante, fechas y motivo de un certificado médico | El tutor ve los datos extraídos y **aprueba o rechaza manualmente** |

**Principios:**
- **Humano en el circuito:** la IA nunca aprueba una justificación; solo la prepara.
- **Cero alucinación:** el prompt obliga a devolver `null` si un dato no aparece en
  el texto o la imagen; no se inventan fechas ni nombres. Los datos se cruzan con la
  base (el estudiante debe existir y pertenecer al representante).
- **Datos mínimos:** solo se envía al modelo el mensaje y la imagen del trámite, con
  **datos sintéticos** durante la hackatón.

## 2. IA como herramienta de desarrollo

| Herramienta | Uso | Revisión humana |
|---|---|---|
| Claude Code (Anthropic) | Borrador de la documentación del repositorio (README, docs, este archivo), workflow n8n inicial y datos sintéticos | El equipo revisó y ajustó todo el contenido |
| _[completar: otras herramientas, p. ej. ChatGPT, Copilot, generadores de imágenes]_ | _[para qué]_ | _[cómo se revisó]_ |

## 3. Limitaciones conocidas

- La extracción desde fotos borrosas o manuscritas puede fallar; en ese caso el
  bot pide los datos por texto.
- La clasificación puede confundir consultas ambiguas; la categoría `otro` deriva a
  secretaría.
