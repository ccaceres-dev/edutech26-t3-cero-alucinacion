\c pulse
-- Consultas de la familia (flujo 10, en el mismo bot de avisos).
-- La identidad es el vínculo del bot 07 (enlace personal secreto): aquí solo trazabilidad y memoria corta.

-- Trazabilidad: cada consulta y cada intento de verificación
CREATE TABLE IF NOT EXISTS consultas_log (
  id            SERIAL PRIMARY KEY,
  chat_id       BIGINT,
  usuario       TEXT,
  moodle_userid INT,
  tipo          TEXT,
  periodo       TEXT,
  resultado     TEXT,
  creado        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS consultas_log_chat_creado ON consultas_log (chat_id, creado);

-- Memoria corta de la conversación (para repreguntas como "¿por qué?"); se usa por 20 minutos
CREATE TABLE IF NOT EXISTS consulta_contexto (
  chat_id     BIGINT PRIMARY KEY,
  pregunta    TEXT,
  respuesta   TEXT,
  actualizado TIMESTAMPTZ NOT NULL DEFAULT now()
);
