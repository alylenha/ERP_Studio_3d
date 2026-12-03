"""Backend Python (FastAPI + SQLite) do web-app."""

from .config import load_env

# O .env da raiz vale para qualquer forma de inicialização (run.py, uvicorn
# direto, systemd, tarefa agendada). Variáveis já definidas têm prioridade.
load_env()
