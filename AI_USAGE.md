# Uso de IA declarado

Distinguimos dos usos: la **IA dentro del producto** (lo que el usuario final ve) y la
**IA como herramienta de desarrollo** (lo que usó el equipo para construirlo).

## 1. IA dentro del producto

| Dónde | Modelo | Para qué | Salvaguardas |
|---|---|---|---|
| Flujo 08 Ventanilla, nodo "OpenAI: extraer datos" | OpenAI `gpt-4o-mini` (respaldo `gpt-4o`) vía Chat Completions API | Clasificar el mensaje del representante (justificación, certificado, pensión, otro) y extraer estudiante, fechas y motivo del texto **y de la foto del certificado** | Salida JSON con esquema estricto (Structured Outputs: `response_format` `json_schema`, `strict: true`), `temperature: 0`; se valida contra Moodle (¿es su hijo? ¿hay faltas esos días?); si falta un dato, el bot pregunta; **la tutora aprueba o rechaza manualmente** |
| Flujo 02 Check-in de voz | OpenAI `gpt-4o-mini-transcribe` (transcripción) + `gpt-4o-mini` (análisis del texto) | Transcribir la nota de voz, estimar nivel de inglés (CEFR), dar un consejo, estimar ánimo y detectar frases de riesgo | JSON con esquema; **red de seguridad** de palabras clave que escala aunque la IA no lo marque; la IA **no diagnostica**: alerta a una persona del DECE; el audio no se guarda |

**Principios:**
- **Humano en el circuito:** la IA nunca aprueba una justificación; solo la prepara.
- **Cero alucinación:** el prompt obliga a devolver `null` si un dato no aparece en
  el texto o la imagen; no se inventan fechas ni nombres. Los datos se cruzan con
  Moodle: el estudiante debe ser hijo de quien escribe y debe tener faltas en esas fechas.
- **Datos mínimos:** solo se envía al modelo el mensaje y la imagen del trámite, con
  **datos sintéticos** durante la hackatón.

## 2. IA como herramienta de desarrollo

| Herramienta | Uso | Revisión humana |
|---|---|---|
| Claude Code (Anthropic) | Borrador de la documentación (README, docs, este archivo), workflow n8n inicial (v1), y en la v2: generador de los 8 flujos, scripts de instalación de Moodle y datos sintéticos | El equipo revisó, probó de punta a punta y ajustó todo el contenido |
| _[completar: otras herramientas, p. ej. ChatGPT, Copilot, generadores de imágenes]_ | _[para qué]_ | _[cómo se revisó]_ |

## 3. Limitaciones conocidas

- La extracción desde fotos borrosas o manuscritas puede fallar; en ese caso el
  bot pide los datos por texto.
- La clasificación puede confundir consultas ambiguas; las categorías `certificado`,
  `pension` y `otro` se derivan a secretaría.
- La transcripción de voz puede fallar con ruido o acentos fuertes. El nivel de inglés se
  estima desde el texto transcrito: no evalúa la pronunciación. El ánimo y el riesgo son
  **estimaciones**, no diagnósticos: siempre las revisa una persona del DECE, y la red de
  palabras clave escala aunque la IA no detecte el riesgo.
- Si OpenAI no responde, se reintenta con el modelo de respaldo; si también falla, el
  representante recibe un mensaje para intentarlo de nuevo.
