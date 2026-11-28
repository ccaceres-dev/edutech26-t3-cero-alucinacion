> **Integración (rama `fix/integracion`):** este caso de uso vive como un **bot aparte** (flujos 09, 10 y 11),
> con su propio token (`TELEGRAM_CONSULTAS_TOKEN`) y sus propias tablas (`consulta_vinculos`, `verificaciones`,
> `codigos_vinculacion`, `consultas_log`). No toca el bot de avisos ni el flujo de justificación (01, 03, 04, 05, 07, 08).
> Si una familia escribe una justificación en este bot, se le indica usar el bot de avisos.
> Código de verificación: `bash src/emitir-codigo.sh rep07 [celular_de_demo]`.

# Caso de uso: Consulta de padres sobre sus hijos

> **Estado:** implementado en el flujo **10** (`workflows/10-consulta-padres.json`) y en el bot 07 · probado (simulado y con OpenAI) · falta probar en Telegram real · Rama `ccaceres`

## Problema

El representante no sabe cómo va su hijo/a hasta que el colegio lo llama o llega la libreta.
Para saber cuántas faltas lleva o si su justificación fue aprobada tiene que escribir a la tutora
o ir al colegio. Al mismo tiempo, **la información de un menor no puede llegar a otra persona**:
el bot debe estar seguro de quién pregunta y de que solo ve a sus propios representados.

## Qué puede preguntar

> 👩 *"¿Cómo le fue a Mateo esta semana?"* · *"¿Qué porcentaje de asistencia tiene?"* · *"¿Aprobaron mi justificación?"*

| Consulta | Datos | Fuente |
|---|---|---|
| Asistencia de la semana | Día por día: presente, falta, atraso, justificada | Moodle (conector 01) |
| Porcentaje de asistencia | % de la semana y del periodo; faltas sin justificar | Moodle (conector 01) |
| Justificaciones | Estado de las solicitudes de la Ventanilla (pendiente, aprobada, rechazada) | Base `pulse` · `solicitudes` |
| Bienestar y DECE | Ánimo promedio y alerta 🟡 por faltas (ver la regla de protección) | Base `pulse` · `checkins`, `alertas` |

## Actores

| Actor | Rol |
|---|---|
| **Representante** (principal) | Consulta por Telegram |
| Colegio / secretaría | Registra el teléfono del representante y le entrega un **código de vinculación** |
| Moodle | Fuente oficial de la asistencia |

## 🔒 Filtros de seguridad

### 1. Verificación de identidad (una sola vez): teléfono + código

Hoy cualquiera puede escribir `rep07` y quedar como representante de Mateo. Eso se cierra:

1. El representante escribe su usuario (`rep07`).
2. El bot le pide **compartir su número** con el botón de Telegram *"📱 Compartir mi número"*.
   - Telegram entrega el número verificado. Se exige que el contacto sea **el suyo**
     (`contact.user_id == from.id`): reenviar el contacto de otra persona no sirve.
   - El número debe coincidir con el que el colegio tiene registrado para `rep07`.
3. El bot pide el **código de vinculación** de 6 dígitos que entregó el colegio.
   - Se guarda solo su *hash*, vence en 7 días, **máximo 3 intentos** y es de un solo uso.
4. Solo con los dos factores el vínculo queda `verificado`. Sin eso, el bot **no entrega ningún dato**
   de los estudiantes (ni consultas ni Ventanilla).
5. `/soy rep07` ya **no** sirve para convertirse en representante: también pide la verificación.

### 2. Autorización en cada consulta

- El alumno se resuelve **solo entre los hijos del representante verificado** (tabla `representantes`).
  La IA nunca elige un alumno fuera de esa lista.
- Si el mensaje nombra a alguien que no es su representado, la respuesta es genérica:
  *"Solo puedo darte información de tus representados: Mateo."* No se confirma ni se niega que exista
  otro alumno con ese nombre.
- Los datos se piden a Moodle y a la base **filtrados por el `moodle_userid` del hijo**, nunca del curso completo
  hacia el mensaje.
- Las respuestas se arman con **plantillas** a partir de los datos: la IA no escribe números ni fechas
  (cero alucinación). La IA solo clasifica *qué* pregunta y *de qué periodo*.

### 3. Trazabilidad y límites

- Cada consulta queda en `consultas_log` (quién, de qué alumno, qué tipo, cuándo, resultado).
- Máximo **20 consultas por hora** por chat; si se supera, el bot pide esperar.
- Los intentos fallidos de verificación también quedan registrados.

## Flujo principal

1. El representante verificado escribe: *"¿Cómo le fue a Mateo esta semana?"*
2. El bot (07) detecta que es una **consulta** y no una justificación, y la envía al flujo 10.
3. El flujo 10 comprueba: vínculo `verificado`, límite de consultas.
4. **La IA clasifica** (JSON con esquema): `tipo` (semana / porcentaje / justificaciones / bienestar / general),
   `periodo` (esta semana / semana pasada / todo el periodo) y qué hijo menciona (solo de su lista).
5. n8n valida el hijo contra sus representados. Si tiene varios y no dice cuál, pregunta.
6. Trae los datos solo de ese alumno: conector 01 (Moodle), `solicitudes` y, según la regla, `checkins` y `alertas`.
7. Arma la respuesta con plantilla y la registra en `consultas_log`.

Ejemplo de respuesta:

```
📊 Mateo · semana del 23 al 27/11
lun 23 ✅ · mar 24 ✅ · mié 25 ❌ · jue 26 ❌ · vie 27 ❌
Asistencia de la semana: 40 % · del periodo: 70 %
⚠️ 3 faltas sin justificar (25, 26 y 27/11)
📝 Justificaciones: ninguna enviada. Si hubo un motivo, cuéntamelo aquí.
```

## Flujos alternativos

| Caso | Qué pasa |
|---|---|
| No verificado | El bot explica cómo verificarse y no da datos |
| Número de otra persona o que no coincide | Rechazado, queda en el log |
| Código incorrecto 3 veces | Se bloquea; debe pedir un código nuevo al colegio |
| Pregunta por un alumno que no es su hijo | Respuesta genérica con la lista de sus representados |
| Varios hijos y no dice cuál | Pregunta "¿de Mateo o de Camila?" |
| El mensaje es una justificación ("faltó por gripe") | Sigue a la Ventanilla (08) como hoy |
| Supera 20 consultas/hora | Pide esperar |

## Cambios técnicos previstos

| Pieza | Cambio |
|---|---|
| **Flujo 10** (nuevo) | `POST /webhook/consulta`: valida, clasifica con IA, trae datos y responde |
| **Conector 01** | Se **agregan** campos por alumno (`sesiones`, `presentes`, `justificadas`, `porcentaje`, `detalle` por día) sin cambiar los actuales |
| **Bot 07** | Verificación teléfono + código; distinguir consulta vs justificación para el representante |
| **Base `pulse`** | `codigos_vinculacion` (hash, vence, intentos), `consultas_log`; columnas `telefono_verificado`, `verificado_en` en `telegram_vinculos` |
| **Datos de demo** | Códigos sintéticos generados por script; el teléfono real del celular de la demo se carga **solo en local** desde `.env` (no se sube al repo) |

> ⚠️ El bot 07 lo tocan varios flujos: coordinar con quien trabaja el registro de asistencia para evitar conflictos.

## Regla de protección para bienestar y DECE (aprobada)

Se muestra ánimo y la alerta por faltas a la familia, sin poner en riesgo al estudiante:

- **Nunca** se muestra lo que el alumno dijo (transcripciones) ni el motivo de una alerta 🔴
  (autolesión, acoso, **violencia o maltrato en casa**): si el riesgo viene del hogar, avisar
  automáticamente a la familia puede empeorarlo. Esas alertas las maneja solo el DECE.
- Sí se muestra: ánimo promedio de la semana (😊 / 😐 / 😟) y si hay una alerta 🟡 por **faltas**
  (que la familia ya conoce), con *"El DECE se comunicará contigo"*.

## Criterios de aceptación

Todos probados el 28/11 (simulado y con OpenAI real), salvo los marcados:

- [x] Sin verificar, el bot no entrega ningún dato (ni por el bot ni llamando al flujo 10 directo).
- [x] Compartir el contacto de otra persona → rechazado. Número que no coincide → rechazado.
- [x] Código incorrecto → quedan N intentos; al 3.º queda **bloqueado** aunque después pongan el correcto.
- [x] Un código ya usado no sirve en otro chat.
- [x] `rep07` pregunta por Camila o Lucas (no son sus hijos) → *"Solo puedo darte información de tus representados: Mateo."*
- [x] *"¿Cómo le fue a Mateo esta semana?"* → días, 40 % de la semana, 3 faltas sin justificar (coincide con Moodle).
- [x] *"¿Qué porcentaje tiene en total?"* → 70 % (7 de 10 días).
- [x] `rep01` (dos hijos) sin decir cuál → *"¿De quién quieres saber: Sofía o Lucas?"*
- [x] Alerta 🔴 de Mateo → **no** aparece; solo ánimo promedio y la alerta 🟡 por faltas.
- [x] 20 consultas en una hora → *"Hiciste muchas consultas…"*
- [x] *"Mateo faltó el miércoles por gripe"* → se deriva a la Ventanilla (08) y crea la solicitud.
- [x] `/soy tutor9a` y luego `/soy rep07` en el mismo chat → no repite la verificación; otro chat sí la exige.
- [x] Cada consulta e intento queda en `consultas_log`.
- [ ] Prueba desde Telegram real con el botón "Compartir mi número".

## Cómo prepararlo para la demo

1. En tu `.env` local: `DEMO_TELEFONOS=rep07=<tu número con código de país, sin +>` (no se sube al repo).
2. `bash tools/reset-demo.sh` (carga ese teléfono para `rep07`).
3. `bash tools/emitir-codigo.sh rep07` → muestra el código de 6 dígitos (como lo entregaría secretaría).
4. En Telegram: `rep07` → "📱 Compartir mi número" → el código → ya puedes preguntar.

## Limitaciones conocidas

- Los webhooks de n8n quedan en `localhost:5679`. El flujo 10 exige un token interno (`PULSE_INTERNAL_TOKEN`),
  pero la Ventanilla (08) todavía no; en producción todos los webhooks internos deberían exigirlo.
- Vincularse como **tutor/a** o DECE todavía solo pide el usuario de Moodle (fuera del alcance de este flujo).
