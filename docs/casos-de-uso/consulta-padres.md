# Caso de uso: la familia consulta sobre su hijo/a

> Diseño original de Carlos (consulta de padres, flujo 10), integrado en el **mismo bot de avisos**
> (@attendance_eight_academy_bot). Flujos: **07** (bot) → **10** (consultas) → **11** (asistencia por día) y **12** (notas y tareas).

## Quién y para qué

| Actor | Qué hace |
|---|---|
| Representante | Pregunta por Telegram cómo va su hijo/a, en lenguaje natural |
| Secretaría | Registra a la familia en su ficha (panel de secretaría) y le entrega su **enlace personal** |
| Moodle | Fuente oficial de asistencia, notas y tareas (solo lectura) |

## Identidad: el enlace personal

- Cada familia tiene un **enlace personal secreto** (`https://t.me/<bot>?start=<código>`), generado en su ficha.
- Un toque en **Iniciar** y el chat queda vinculado a sus hijos. Ese enlace **es** la verificación: el código no se puede adivinar
  y la secretaría puede generar uno nuevo si se pierde.
- La identidad sale siempre de la base (por `chat_id`), nunca de lo que escribe el usuario.

## Qué puede preguntar

| Pregunta | Respuesta (datos reales de Moodle) |
|---|---|
| "¿Cuáles son sus notas en lenguaje?" | Notas de esa materia (sobre 10). Sin materia: todas y el promedio |
| "¿Tiene tareas atrasadas?" | Solo las vencidas sin entregar. También "pendientes" o "entregadas", con su fecha |
| "¿Y en inglés?" sin nota | Explica por qué: la tarea vence el … y aún no se califica |
| "¿Por qué?" | Usa la pregunta anterior (memoria corta de 20 minutos) |
| "¿Cómo le fue esta semana?" | Asistencia día por día (✅ ⏰ ❌ 📝) y porcentaje |
| "¿Cómo va su justificación?" | Estado de sus solicitudes (pendiente, aprobada, rechazada) |
| "¿Algo del DECE?" | Solo si hay una alerta por faltas, sin detalle |
| "Faltó el lunes por gripe" | Es una **justificación**: pasa a la Ventanilla (08) y la tutora la aprueba |

## Reglas de seguridad

1. **Solo sus hijos:** el alumno se elige únicamente entre los representados de esa familia. Si pregunta por otro: 🔒 respuesta genérica.
2. **La IA solo clasifica** (tipo de pregunta, materia, periodo, hijo). Las respuestas son **plantillas con datos de Moodle**: no inventa.
3. Si la materia no existe, lo dice y lista las que hay.
4. **Registro** de cada consulta (`consultas_log`) y **máximo 20 consultas por hora** por chat.
5. Sobre el DECE, la familia solo sabe que existe una alerta por faltas, nunca el detalle interno.

## Probado (28/11, con Moodle y OpenAI reales)

- [x] Notas por materia ("lenguaje" → Lengua: 8).
- [x] Tareas atrasadas → solo la vencida sin entregar.
- [x] Nota faltante explicada y repregunta "¿por qué?".
- [x] Asistencia de la semana con las justificaciones aprobadas.
- [x] Pregunta por otro alumno → 🔒.
- [x] Justificación escrita en el chat → solicitud en la Ventanilla.
