#!/usr/bin/env python3
"""Sobe o sistema inteiro: backend FastAPI + interface já buildada.

Uso:
    python run.py                  # host e porta de app.config.json / .env
    python run.py --port 3010      # outra porta
    python run.py --build          # força o rebuild do frontend
    python run.py --reload         # recarrega ao editar o backend (desenvolvimento)
    python run.py --no-build       # não tenta buildar o frontend
    python run.py --stop           # só encerra o servidor que estiver na porta
    python run.py --force          # encerra também um processo que não seja do ERP
    python run.py --no-stop        # não encerra o servidor já rodando na porta

Antes de subir, o script encerra o servidor antigo que estiver escutando na
mesma porta (processos Python), para reiniciar sem precisar fechar a janela.

Se existir `backend/.venv`, o script se reexecuta com o Python do venv — dá
para chamar `python run.py` com qualquer Python do sistema.

Variáveis de ambiente reconhecidas (também aceitas em `.env` na raiz):
APP_HOST, APP_PORT, APP_DB, APP_AUTH_PASSWORD, APP_LOG_LEVEL.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import NoReturn

# Logs consistentes: UTF-8 e sem buffer quando a saída é redirecionada
# (tarefa agendada/serviço). No console o Python já usa UTF-8 no Windows.
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    sys.stderr.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
except (AttributeError, ValueError):
    pass

ROOT = Path(__file__).resolve().parent
BACKEND = ROOT / "backend"
CLIENT = ROOT / "dist" / "client"
VENV_PYTHON = BACKEND / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")

# Carrega o .env antes de ler host/porta. O pacote `app` também faz isso quando
# o uvicorn importa a aplicação; aqui garantimos o mesmo na inicialização.
sys.path.insert(0, str(BACKEND))
from app.config import load_env  # noqa: E402

load_env()


def fail(message: str) -> NoReturn:
    print(f"erro: {message}", file=sys.stderr)
    raise SystemExit(1)


CONFIG_FILE = ROOT / "app.config.json"


def load_config() -> dict:
    """Host e porta vêm de app.config.json, a única fonte de verdade."""
    try:
        with CONFIG_FILE.open(encoding="utf-8") as file:
            return json.load(file)
    except FileNotFoundError:
        fail(f"{CONFIG_FILE.name} não encontrado em {CONFIG_FILE}.")
    except ValueError as error:
        fail(f"{CONFIG_FILE.name} inválido: {error}")


CONFIG = load_config()
DEFAULT_HOST = os.environ.get("APP_HOST") or CONFIG["host"]
# PORT é a porta que a nuvem (Railway) escolhe para o contêiner.
DEFAULT_PORT = int(os.environ.get("APP_PORT") or os.environ.get("PORT") or CONFIG["port"])


def relaunch_with_venv() -> None:
    """Usa o Python do venv, que é onde as dependências estão instaladas."""
    if not VENV_PYTHON.is_file():
        return
    if Path(sys.executable).resolve() == VENV_PYTHON.resolve():
        return
    os.execv(str(VENV_PYTHON), [str(VENV_PYTHON), str(Path(__file__).resolve()), *sys.argv[1:]])


def check_dependencies() -> None:
    missing = []
    for module, package in (("fastapi", "fastapi"), ("uvicorn", "uvicorn[standard]"), ("httpx", "httpx")):
        try:
            __import__(module)
        except ImportError:
            missing.append(package)
    if not missing:
        return
    dica = (
        f"  {VENV_PYTHON} -m pip install -r backend/requirements.txt"
        if VENV_PYTHON.is_file()
        else "  python -m pip install -r backend/requirements.txt"
    )
    fail(
        "faltam dependências Python ("
        + ", ".join(missing)
        + "). Instale com:\n"
        + dica
    )


def ensure_frontend(build_missing: bool, force: bool = False) -> None:
    if (CLIENT / "index.html").is_file() and not force:
        return
    if not build_missing:
        print("aviso: build do frontend ausente em dist/client; a API sobe, mas a interface não.")
        return
    npm = shutil.which("npm") or shutil.which("npm.cmd")
    if not npm:
        fail("build do frontend ausente em dist/client e o npm não foi encontrado. Rode `npm run build`.")
    if force:
        print("rebuild do frontend solicitado; rodando `npm run build`...")
    else:
        print("build do frontend ausente; rodando `npm run build`...")
    result = subprocess.run([npm, "run", "build"], cwd=ROOT)
    if result.returncode != 0:
        fail(f"`npm run build` falhou (código {result.returncode}).")
    if not (CLIENT / "index.html").is_file():
        fail("o build terminou mas dist/client/index.html não existe.")
    print("frontend buildado.")


def check_port(host: str, port: int) -> None:
    """Detecta porta ocupada testando uma conexão real.

    Bind com SO_REUSEADDR não é confiável no Windows (deixa reutilizar portas em
    uso), então conectamos em 127.0.0.1 e no host configurado.
    """
    targets = {"127.0.0.1"}
    if host not in {"0.0.0.0", "::", ""}:
        targets.add(host)
    for target in sorted(targets):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(0.4)
            if sock.connect_ex((target, port)) == 0:
                fail(
                    f"a porta {port} já está em uso em {target}. "
                    "Feche o outro processo ou use `--port <outra>`."
                )


def _run_text(command: list[str], timeout: float = 20) -> str:
    """Executa um comando e devolve stdout+stderr como texto.

    `netstat` e `tasklist` no Windows escrevem na codificação do console
    (cp850/cp437), que não é UTF-8 — com PYTHONUTF8=1 a decodificação estrita
    quebraria. Lemos os bytes e substituímos o que não decodificar: só os
    campos ASCII (PID, estado, endereço) são usados.
    """
    try:
        result = subprocess.run(command, capture_output=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        return ""
    raw = (result.stdout or b"") + b"\n" + (result.stderr or b"")
    return raw.decode("utf-8", errors="replace")


def _pids_listening(port: int) -> list[int]:
    """PIDs com socket TCP escutando em `port` (sem dependências externas)."""
    if os.name == "nt":
        output = _run_text(["netstat", "-ano", "-p", "tcp"])
        pids: set[int] = set()
        for line in output.splitlines():
            parts = line.split()
            if len(parts) < 5 or parts[0].upper() != "TCP":
                continue
            local, foreign, state = parts[1], parts[2], parts[3].upper()
            # Um socket que escuta tem endereço externo zerado; o nome do
            # estado pode estar traduzido em alguns Windows.
            if not state.startswith("LISTEN") and foreign not in {
                "0.0.0.0:0",
                "[::]:0",
                "*:*",
            }:
                continue
            if local.rsplit(":", 1)[-1] != str(port):
                continue
            if parts[4].isdigit():
                pids.add(int(parts[4]))
        return sorted(pids)

    ss = shutil.which("ss")
    if ss:
        output = _run_text([ss, "-ltnpH"])
        pids = set()
        for line in output.splitlines():
            if not re.search(rf":{port}\s", line):
                continue
            pids.update(int(value) for value in re.findall(r"pid=(\d+)", line))
        if pids:
            return sorted(pids)

    lsof = shutil.which("lsof")
    if lsof:
        output = _run_text([lsof, "-t", f"-iTCP:{port}", "-sTCP:LISTEN"])
        return sorted({int(value) for value in output.split() if value.isdigit()})

    fuser = shutil.which("fuser")
    if fuser:
        output = _run_text([fuser, "-n", "tcp", str(port)])
        return sorted({int(value) for value in output.split() if value.isdigit()})
    return []


def _process_name(pid: int) -> str:
    if os.name == "nt":
        output = _run_text(
            ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"]
        ).strip()
        first = output.splitlines()[0] if output else ""
        return first.split(",")[0].strip('"') if first else ""
    return _run_text(["ps", "-p", str(pid), "-o", "comm="]).strip()


def _terminate(pid: int) -> bool:
    if os.name == "nt":
        try:
            result = subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                timeout=30,
            )
        except (OSError, subprocess.SubprocessError):
            return False
        return result.returncode == 0

    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        return False
    for _ in range(30):
        time.sleep(0.1)
        try:
            os.kill(pid, 0)
        except OSError:
            return True
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        return False
    return True


def stop_previous_server(port: int, force: bool = False) -> int:
    """Encerra o servidor do ERP que já esteja escutando na porta.

    O servidor é sempre um processo Python, então só processos Python são
    encerrados por padrão. Um processo de outro tipo na porta é preservado e
    avisado; `--force` encerra qualquer um.

    Retorna quantos processos foram encerrados.
    """
    ours: list[tuple[int, str]] = []
    blocked: list[tuple[int, str]] = []

    for pid in _pids_listening(port):
        if pid == os.getpid():
            continue
        name = _process_name(pid) or "desconhecido"
        looks_python = name.lower().split(".")[0].startswith("python")
        if not looks_python and not force:
            blocked.append((pid, name))
        elif _terminate(pid):
            ours.append((pid, name))
        else:
            blocked.append((pid, name))

    for pid, name in ours:
        print(f"  servidor anterior encerrado (PID {pid}, {name}).")
    for pid, name in blocked:
        print(
            f"  aviso: a porta {port} está ocupada por {name} (PID {pid}) e não foi "
            "encerrado; feche-o ou use `--force`.",
            file=sys.stderr,
        )

    if ours:
        # Espera a porta ficar livre antes de deixar o uvicorn tentar o bind.
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and _pids_listening(port):
            time.sleep(0.2)

    return len(ours)


def lan_addresses() -> list[str]:
    """Endereços IPv4 desta máquina, para imprimir os links da rede local."""
    found: set[str] = set()
    try:
        _, _, ips = socket.gethostbyname_ex(socket.gethostname())
        found.update(ips)
    except OSError:
        pass
    try:
        # Conectar um socket UDP não envia pacotes; só descobre a interface
        # usada pela rota padrão.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("1.1.1.1", 80))
            found.add(probe.getsockname()[0])
    except OSError:
        pass
    return sorted(ip for ip in found if not ip.startswith("127.") and ip != "0.0.0.0")


def print_urls(host: str, port: int) -> None:
    local_host = "127.0.0.1" if host in {"0.0.0.0", "::", ""} else host
    print(f"\n  Sistema nesta máquina: http://{local_host}:{port}")
    if host in {"0.0.0.0", "::", ""}:
        addresses = lan_addresses()
        if addresses:
            for address in addresses:
                print(f"  Na rede local:          http://{address}:{port}")
        else:
            print("  Na rede local:          (nenhum endereço IPv4 detectado)")
        if not (os.environ.get("APP_AUTH_PASSWORD") or ""):
            print(
                "\n  aviso: o sistema está acessível na rede sem senha.\n"
                "         Defina APP_AUTH_PASSWORD no .env para exigir login."
            )

    from app.db import db_path

    print(f"\n  Banco de dados: {db_path()}")
    print("  Ctrl+C para encerrar.\n")


def prepare_cloud() -> None:
    """No Railway, recusa subir sem senha ou sem volume e importa dados enviados."""
    from app import cloud

    if not cloud.on_railway():
        return
    found = cloud.problems()
    if found:
        fail("o ERP não sobe na nuvem assim:\n  - " + "\n  - ".join(found))
    try:
        kept = cloud.import_pending()
    except (OSError, ValueError) as reason:
        fail(f"a importação dos dados falhou: {reason}")
    if kept:
        print(f"  dados importados; os anteriores ficaram em {kept}.")


def main() -> None:
    parser = argparse.ArgumentParser(description="Sobe o backend FastAPI e serve a interface.")
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"endereço de escuta (padrão {DEFAULT_HOST})")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"porta (padrão {DEFAULT_PORT})")
    parser.add_argument("--reload", action="store_true", help="recarrega ao editar o backend")
    parser.add_argument("--build", action="store_true", help="força o rebuild do frontend")
    parser.add_argument("--no-build", action="store_true", help="não builda o frontend se dist/client faltar")
    parser.add_argument(
        "--stop",
        action="store_true",
        help="apenas encerra o servidor que estiver na porta e sai",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="encerra também um processo que não seja o servidor do ERP",
    )
    parser.add_argument(
        "--no-stop",
        action="store_true",
        help="não encerra um servidor que já esteja rodando na porta",
    )
    parser.add_argument(
        "--log-level",
        default=os.environ.get("APP_LOG_LEVEL") or "info",
        help="nível de log do uvicorn (padrão: info)",
    )
    args = parser.parse_args()

    if args.build and args.no_build:
        fail("use apenas um de --build ou --no-build.")

    if args.stop:
        stopped = stop_previous_server(args.port, force=args.force)
        if stopped:
            print(f"  servidor encerrado; a porta {args.port} está livre.")
        else:
            print(f"  nenhum servidor do ERP encerrado na porta {args.port}.")
        return

    relaunch_with_venv()
    check_dependencies()
    ensure_frontend(build_missing=not args.no_build, force=args.build)
    if not args.no_stop:
        stop_previous_server(args.port, force=args.force)
    check_port(args.host, args.port)
    prepare_cloud()

    os.chdir(ROOT)
    import uvicorn

    print_urls(args.host, args.port)

    uvicorn.run(
        "app.main:app",
        app_dir=str(BACKEND),
        host=args.host,
        port=args.port,
        reload=args.reload,
        reload_dirs=[str(BACKEND)] if args.reload else None,
        log_level=args.log_level.lower(),
        server_header=False,
    )


if __name__ == "__main__":
    main()
