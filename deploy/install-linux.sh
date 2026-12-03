#!/usr/bin/env bash
# Instala o ERP Filamenta como serviço systemd em uma máquina Linux.
#
#   sudo ./deploy/install-linux.sh [porta]
#
# Requisitos: Python 3.10+, Node.js/npm, systemd. O serviço roda com o usuário
# que executa este script (não crie como root sem necessidade).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${1:-3000}"
SERVICE_USER="${SUDO_USER:-$USER}"
SERVICE_NAME="filamenta"

if [[ $EUID -ne 0 ]]; then
  echo "erro: rode com sudo para instalar o serviço systemd." >&2
  exit 1
fi

echo "==> Preparando venv Python"
if [[ ! -x "$ROOT/backend/.venv/bin/python" ]]; then
  python3 -m venv "$ROOT/backend/.venv"
fi
"$ROOT/backend/.venv/bin/python" -m pip install --disable-pip-version-check --quiet --upgrade pip
"$ROOT/backend/.venv/bin/python" -m pip install --disable-pip-version-check --quiet -r "$ROOT/backend/requirements.txt"

echo "==> Instalando dependências do frontend e gerando build"
if [[ ! -f "$ROOT/dist/client/index.html" ]]; then
  (cd "$ROOT" && npm install --no-audit --no-fund && npm run build)
fi

echo "==> Criando .env"
if [[ ! -f "$ROOT/.env" ]]; then
  PASSWORD="$(python3 - <<'PY'
import secrets
print(secrets.token_urlsafe(18))
PY
)"
  cat > "$ROOT/.env" <<EOF
APP_HOST=0.0.0.0
APP_PORT=$PORT
APP_AUTH_USER=filamenta
APP_AUTH_PASSWORD=$PASSWORD
APP_USER_ID=local
APP_USER_NAME=Dono local
APP_USER_EMAIL=
APP_LOG_LEVEL=info
EOF
  chmod 600 "$ROOT/.env"
  echo "Senha de acesso: $PASSWORD (também em .env)"
fi

echo "==> Ajustando permissões"
mkdir -p "$ROOT/backend/data" "$ROOT/logs"
chown -R "$SERVICE_USER":"$SERVICE_USER" "$ROOT/backend/data" "$ROOT/logs"

echo "==> Instalando unidade systemd"
sed \
  -e "s#/opt/filamenta#$ROOT#g" \
  -e "s/^User=.*/User=$SERVICE_USER/" \
  -e "s/^Group=.*/Group=$SERVICE_USER/" \
  "$ROOT/deploy/filamenta.service" > "/etc/systemd/system/$SERVICE_NAME.service"

systemctl daemon-reload
systemctl enable --now "$SERVICE_NAME"

echo "==> Liberando a porta no ufw (se estiver ativo)"
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow "$PORT"/tcp
fi

echo
echo "Serviço: systemctl status $SERVICE_NAME"
echo "Logs:    journalctl -u $SERVICE_NAME -f"
echo "Acesso:  http://$(hostname -I | awk '{print $1}'):$PORT"
