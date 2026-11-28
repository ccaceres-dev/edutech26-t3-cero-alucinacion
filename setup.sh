#!/usr/bin/env bash
# Levanta Eight Pulse en local y deja Moodle listo para n8n.
# 1) contenedores  2) plugin Attendance  3) web services + token
set -euo pipefail
cd "$(dirname "$0")"
export MSYS_NO_PATHCONV=1   # Git Bash en Windows: no convertir /var/www/... en rutas de Windows

ATT_BRANCH="MOODLE_503_STABLE"   # rama del plugin compatible con Moodle 5.3

echo "==> Levantando contenedores"
docker compose up -d postgres moodle

echo "==> Esperando a que Moodle termine de instalarse (puede tardar 2-5 min la primera vez)"
while true; do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:8081/login/index.php || true)
  if [ "$CODE" = "200" ] || [ "$CODE" = "303" ]; then break; fi
  echo "    Moodle aún no responde (HTTP $CODE)..."
  sleep 5
done

# En Moodle 5.1+ los plugins viven en public/, pero la CLI sigue en admin/cli
if docker exec pulse-moodle test -d /var/www/html/public/mod; then
  MODDIR=/var/www/html/public/mod
else
  MODDIR=/var/www/html/mod
fi
CLIDIR=/var/www/html/admin/cli

if ! docker exec pulse-moodle test -f "$MODDIR/attendance/version.php"; then
  echo "==> Instalando plugin Attendance ($ATT_BRANCH)"
  TMP=$(mktemp -d)
  git clone --depth 1 -q -b "$ATT_BRANCH" https://github.com/danmarsden/moodle-mod_attendance.git "$TMP/attendance"
  rm -rf "$TMP/attendance/.git"
  # Corrección de un error del plugin: update_user_status incluye lib.php desde una función
  # sin declarar global $CFG, y falla al cargar /calendar/lib.php cuando se llama por web service.
  sed -i 's/global \$DB, \$USER;/global $DB, $USER, $CFG;/' "$TMP/attendance/classes/external/update_user_status.php"
  docker cp "$TMP/attendance" "pulse-moodle:$MODDIR/attendance"
  rm -rf "$TMP"
  docker exec -u root pulse-moodle chown -R nobody:nobody "$MODDIR/attendance" 2>/dev/null || true
  docker exec pulse-moodle php "$CLIDIR/upgrade.php" --non-interactive
fi

echo "==> Activando web services y generando token"
docker cp src/moodle/bootstrap.php pulse-moodle:/tmp/bootstrap.php
TOKEN_LINE=$(docker exec pulse-moodle php /tmp/bootstrap.php | grep '^MOODLE_TOKEN=')
# No pisar las claves que ya estén en .env (OPENAI_API_KEY, TELEGRAM_BOT_TOKEN...)
[ -f .env ] || cp .env.example .env
if grep -q '^MOODLE_TOKEN=' .env; then
  sed -i "s|^MOODLE_TOKEN=.*|$TOKEN_LINE|" .env
else
  echo "$TOKEN_LINE" >> .env
fi
echo "    Token guardado en .env"

echo "==> Levantando n8n con el token"
docker compose up -d n8n

echo
echo "Listo:"
echo "  Moodle  http://localhost:8081   (admin / Pulse-Demo-2026!)"
echo "  n8n     http://localhost:5679"
echo
echo "Siguiente paso (datos sintéticos):"
echo "  set -a; . ./.env; set +a; node src/seed-moodle.js"
