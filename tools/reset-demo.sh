#!/usr/bin/env bash
# Deja la demo en su estado inicial (correr antes de cada ensayo y antes del pitch):
#  - Moodle: vuelve a marcar la asistencia sintética (Mateo: 3 faltas SIN justificar)
#  - Check-ins de los últimos 7 días, sin alertas
#  - Solicitudes de la Ventanilla borradas
#  - Barrido: deja lista la alerta amarilla de Mateo
# Los vínculos de Telegram (quién es representante, tutor, DECE) se conservan.
# Uso: bash tools/reset-demo.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1
export $(grep -v '^#' .env | xargs)

node tools/seed-moodle.js
node tools/seed-familias.js | docker exec -i pulse-db psql -q -U pulse -d pulse
node tools/seed-checkins.js | docker exec -i pulse-db psql -q -U pulse -d pulse
docker exec pulse-db psql -q -U pulse -d pulse -c "TRUNCATE solicitudes RESTART IDENTITY;"
curl -s -X POST http://localhost:5679/webhook/barrido
echo
echo "Demo lista: Mateo 🟡 en http://localhost:5679/webhook/panel/dece"
