#!/usr/bin/env bash
# Secretaría (bot de consultas): emite un código de verificación de 6 dígitos para un representante
# (vence en 7 días, 3 intentos). En la base solo se guarda el hash; el código se muestra UNA vez aquí.
# Opcional, para la demo: el celular real que se va a verificar (debe coincidir con el que comparta en Telegram).
# Uso: bash src/emitir-codigo.sh rep07 [5939XXXXXXXX]
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1
USUARIO="${1:?Uso: bash src/emitir-codigo.sh repNN [telefono]}"
TELDEMO="${2:-}"
[[ "$USUARIO" =~ ^rep[0-9]+$ ]] || { echo "Usuario no válido: $USUARIO" >&2; exit 1; }
EXISTE=$(docker exec pulse-db psql -U pulse -d pulse -Atc "SELECT count(*) FROM representantes WHERE usuario = '$USUARIO'")
[ "$EXISTE" != "0" ] || { echo "No existe el representante $USUARIO" >&2; exit 1; }
if [ -n "$TELDEMO" ]; then
  [[ "$TELDEMO" =~ ^[0-9]{9,15}$ ]] || { echo "Teléfono no válido (solo dígitos, con código de país)" >&2; exit 1; }
  docker exec pulse-db psql -q -U pulse -d pulse -c "UPDATE representantes SET telefono = '$TELDEMO' WHERE usuario = '$USUARIO';"
fi
CODIGO=$(node -e "process.stdout.write(String(require('node:crypto').randomInt(0, 1e6)).padStart(6, '0'))")
docker exec -i pulse-db psql -q -U pulse -d pulse -v usuario="$USUARIO" -v codigo="$CODIGO" <<'SQL'
INSERT INTO codigos_vinculacion (usuario, codigo_hash, vence, intentos, usado_en)
VALUES (:'usuario', encode(sha256(convert_to(:'usuario' || ':' || :'codigo', 'UTF8')), 'hex'), now() + interval '7 days', 0, NULL)
ON CONFLICT (usuario) DO UPDATE SET codigo_hash = EXCLUDED.codigo_hash, vence = EXCLUDED.vence,
  intentos = 0, usado_en = NULL, creado = now();
SQL
TEL=$(docker exec pulse-db psql -U pulse -d pulse -Atc "SELECT string_agg(DISTINCT telefono, ', ') FROM representantes WHERE usuario = '$USUARIO'")
echo "Código para $USUARIO: $CODIGO  (vence en 7 días, 3 intentos)"
echo "Teléfono registrado: …${TEL: -4}  (el celular que se verifique debe tener este número)"
