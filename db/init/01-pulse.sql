-- Base propia de Eight Pulse (separada de la base de Moodle).
-- Moodle guarda alumnos, cursos y asistencia. Aquí solo lo que Moodle no tiene:
-- check-ins diarios, alertas y la relación con el representante.
-- SOLO DATOS SINTÉTICOS.

CREATE DATABASE pulse;
\connect pulse

CREATE TABLE checkins (
  id            SERIAL PRIMARY KEY,
  moodle_userid INT          NOT NULL,          -- id del alumno en Moodle
  nombre        TEXT,
  fecha         DATE         NOT NULL DEFAULT CURRENT_DATE,
  idioma        TEXT         NOT NULL DEFAULT 'en',  -- 'en' o 'es' (el alumno puede elegir)
  transcripcion TEXT,                           -- el audio se borra después de procesarlo
  nivel_cefr    TEXT,                           -- A1..C1
  consejo       TEXT,                           -- feedback de inglés para el alumno
  error_comun   TEXT,                           -- para el panel del docente
  animo         SMALLINT CHECK (animo BETWEEN 1 AND 5),
  energia       SMALLINT CHECK (energia BETWEEN 1 AND 5),
  riesgo        TEXT         NOT NULL DEFAULT 'ninguno', -- ninguno | palabra_riesgo
  creado        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (moodle_userid, fecha)
);

CREATE TABLE alertas (
  id            SERIAL PRIMARY KEY,
  moodle_userid INT          NOT NULL,
  nombre        TEXT,
  nivel         TEXT         NOT NULL,          -- rojo | naranja | amarillo
  motivo        TEXT         NOT NULL,          -- texto legible para el DECE
  pregunta      TEXT,                           -- pregunta sugerida para abrir la conversación
  estado        TEXT         NOT NULL DEFAULT 'nueva', -- nueva | vista | atendida
  atendida_por  TEXT,
  creado        TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE TABLE representantes (
  moodle_userid INT PRIMARY KEY,               -- alumno
  nombre        TEXT NOT NULL,
  telefono      TEXT NOT NULL                   -- ficticio: 5939990000XX
);

-- Telegram: quién es quién (el alumno se vincula una vez con su usuario de Moodle)
CREATE TABLE telegram_vinculos (
  chat_id       BIGINT PRIMARY KEY,
  moodle_userid INT    NOT NULL,
  nombre        TEXT,
  creado        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Telegram: chats que reciben las alertas del DECE (la psicóloga escribe /dece al bot)
CREATE TABLE telegram_dece (
  chat_id BIGINT PRIMARY KEY,
  nombre  TEXT,
  creado  TIMESTAMPTZ NOT NULL DEFAULT now()
);
