"""Testes do launcher (`run.py`): rotina que encerra o servidor antigo."""

from __future__ import annotations

import os
import socket
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import run  # noqa: E402


def listening_socket() -> socket.socket:
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen()
    return server


def test_sem_servidor_na_porta_nao_encerra_nada():
    with listening_socket() as server:
        port = server.getsockname()[1]
    # A porta foi liberada junto com o socket; nada deve ser encerrado.
    assert run.stop_previous_server(port) == 0


def test_pids_listening_encontra_o_proprio_processo():
    with listening_socket() as server:
        port = server.getsockname()[1]
        assert os.getpid() in run._pids_listening(port)


def test_nunca_encerra_o_proprio_processo():
    with listening_socket() as server:
        port = server.getsockname()[1]
        # Mesmo com um processo Python escutando, o próprio processo é ignorado.
        assert run.stop_previous_server(port) == 0


def test_force_nao_mata_o_proprio_processo_tambem():
    with listening_socket() as server:
        port = server.getsockname()[1]
        assert run.stop_previous_server(port, force=True) == 0


def test_run_text_nao_quebra_com_saida_fora_do_utf8():
    # netstat/tasklist escrevem na codificação do console (ex.: cp850), que não
    # é UTF-8; com PYTHONUTF8=1 a decodificação estrita derrubava o launcher.
    code = (
        "import sys; sys.stdout.buffer.write("
        "b'Conex\\xf5es ativas\\r\\n"
        "  TCP    0.0.0.0:3000    0.0.0.0:0    LISTENING    4242\\r\\n')"
    )
    output = run._run_text([sys.executable, "-c", code])
    assert "LISTENING    4242" in output
