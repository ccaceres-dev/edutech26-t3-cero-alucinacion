#!/usr/bin/env bash
# Deja la demo en su estado inicial (correr antes de cada ensayo y antes del pitch):
#  - Moodle: vuelve a marcar la asistencia sintética
#      Mateo Ruiz (est07): 3 faltas seguidas SIN justificar      → aviso a la familia + 🟠 DECE
#      est15: llega al límite (3 justificadas + 2 sin justificar) → 🔴 DECE
#  - Borra avisos, solicitudes y alertas
# Los vínculos de Telegram (representante, tutora, DECE) se conservan.
# En la demo, el detector se corre EN VIVO: curl -X POST http://localhost:5679/webhook/barrido
# Uso: bash src/reset-demo.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1
set -a; . ./.env; set +a

node src/seed-moodle.js
node src/seed-familias.js | docker exec -i pulse-db psql -q -U pulse -d pulse
docker exec pulse-db psql -q -U pulse -d pulse -c "TRUNCATE solicitudes RESTART IDENTITY; TRUNCATE alertas RESTART IDENTITY; TRUNCATE consultas_log RESTART IDENTITY;"
node src/sesion-hoy.js | docker exec -i pulse-db psql -q -U pulse -d pulse   # sesión de HOY (todos presentes) + faltas anteriores ya avisadas
echo
echo "Demo lista. En Moodle → Asistencia diaria → sesión de HOY: marca a Mateo Ruiz como Ausente y guarda."
echo "En menos de 1 minuto: aviso a la familia por Telegram y alerta al DECE."
