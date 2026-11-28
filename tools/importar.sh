#!/usr/bin/env bash
# Importa la credencial de Postgres y TODOS los flujos en n8n, los publica y reinicia n8n.
# Uso: bash tools/importar.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1

node tools/build-workflows.js

# El conector 01 se escribió a mano: le damos id fijo al importarlo
node -e "const f='workflows/01-conector-moodle-asistencia.json';const j=require('./'+f);j.id='pulse01wf0000000';require('fs').writeFileSync(f,JSON.stringify(j,null,2)+'\n')"

docker cp db/credenciales-n8n.json pulse-n8n:/tmp/cred.json
docker exec pulse-n8n n8n import:credentials --input=/tmp/cred.json

for f in workflows/*.json; do
  docker cp "$f" pulse-n8n:/tmp/wf.json
  docker exec pulse-n8n n8n import:workflow --input=/tmp/wf.json
  id=$(node -p "require('./$f').id")
  docker exec pulse-n8n n8n publish:workflow --id="$id"
done

docker restart pulse-n8n >/dev/null
echo "Esperando a n8n..."
until curl -s -f --max-time 3 -o /dev/null http://localhost:5679/healthz; do sleep 2; done
sleep 3
echo "Flujos publicados:"
docker exec pulse-n8n n8n list:workflow
