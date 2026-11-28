\c pulse
-- Ventanilla Única: representantes, roles de Telegram y solicitudes de justificación
ALTER TABLE telegram_vinculos ADD COLUMN IF NOT EXISTS rol TEXT NOT NULL DEFAULT 'alumno'; -- alumno | representante | tutor
ALTER TABLE telegram_vinculos ADD COLUMN IF NOT EXISTS usuario TEXT;
ALTER TABLE telegram_vinculos ALTER COLUMN moodle_userid DROP NOT NULL;

DROP TABLE IF EXISTS representantes;
CREATE TABLE representantes (            -- un representante puede tener varios hijos (una fila por hijo)
  usuario       TEXT NOT NULL,           -- rep07
  nombre        TEXT NOT NULL,
  telefono      TEXT,                    -- ficticio
  moodle_userid INT  NOT NULL,           -- hijo/a en Moodle
  PRIMARY KEY (usuario, moodle_userid)
);

CREATE TABLE IF NOT EXISTS solicitudes (
  id               SERIAL PRIMARY KEY,
  tipo             TEXT NOT NULL DEFAULT 'justificacion',
  rep_usuario      TEXT,
  rep_nombre       TEXT,
  rep_chat_id      BIGINT,
  moodle_userid    INT,
  alumno           TEXT,
  fecha_inicio     DATE,
  fecha_fin        DATE,
  motivo           TEXT,
  tiene_certificado BOOLEAN DEFAULT false,
  certificado_file_id TEXT,              -- id de la foto en Telegram (no se descarga ni se guarda aquí)
  sesiones         JSONB,                -- [{fecha, sessionid, statusset, statusid}] faltas a justificar
  mensaje_original TEXT,
  estado           TEXT NOT NULL DEFAULT 'pendiente', -- pendiente | aprobada | rechazada
  decidido_por     TEXT,
  fecha_decision   TIMESTAMPTZ,
  moodle_ok        BOOLEAN,              -- ¿se escribió en Moodle?
  creado           TIMESTAMPTZ NOT NULL DEFAULT now()
);
