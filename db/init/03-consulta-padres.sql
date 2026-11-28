\c pulse
-- Bot de consultas (Carlos): tablas PROPIAS. No comparte vínculos con el bot de avisos (07),
-- porque el chat_id de una persona es el mismo en todos los bots y los roles se mezclarían.
-- Ningún dato de un estudiante se entrega a un chat que no esté en `verificaciones`.

CREATE TABLE IF NOT EXISTS consulta_vinculos (
  chat_id             BIGINT PRIMARY KEY,
  usuario             TEXT NOT NULL,          -- rep07
  verif_paso          TEXT,                   -- esperando_contacto | esperando_codigo | NULL
  telefono_verificado TEXT,
  creado              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Updates de Telegram ya procesados por el bot de consultas (no responder dos veces)
CREATE TABLE IF NOT EXISTS consulta_updates (
  update_id BIGINT PRIMARY KEY,
  creado    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Códigos de vinculación que entrega el colegio (solo se guarda el hash)
CREATE TABLE IF NOT EXISTS codigos_vinculacion (
  usuario      TEXT PRIMARY KEY,
  codigo_hash  TEXT NOT NULL,                 -- sha256('rep07:123456')
  vence        TIMESTAMPTZ NOT NULL,
  intentos     INT NOT NULL DEFAULT 0,        -- máximo 3
  usado_en     TIMESTAMPTZ,
  creado       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Chats verificados como representante (teléfono + código)
CREATE TABLE IF NOT EXISTS verificaciones (
  chat_id       BIGINT NOT NULL,
  usuario       TEXT   NOT NULL,
  telefono      TEXT,
  verificado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chat_id, usuario)
);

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
