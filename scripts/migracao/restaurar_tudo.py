#!/usr/bin/env python3
"""Restaura (instala) o ERP PatoBoia a partir de um pacote de migração.

Faz, nesta ordem:
1. confere o SHA-256 de cada arquivo do pacote contra o manifesto.json;
2. confere se o destino já tem um ERP: se tiver, só continua com
   --sobrescrever, e antes guarda uma cópia de tudo o que seria substituído em
   backend/data/backups/pre-restauracao-<data>/ (nada é apagado);
3. copia os arquivos para o destino e confere os hashes de novo;
4. abre o banco restaurado, roda integrity_check e compara tabelas e
   contagens com o manifesto;
5. (opcional, --instalar-deps) cria backend/.venv e instala as dependências.

Só usa a biblioteca padrão do Python (3.10+).

Uso:
    python restaurar_tudo.py --destino C:\\ERP_patoboiaFinan --instalar-deps
    python restaurar_tudo.py --pacote D:\\ERP-PatoBoia-migracao-20261211-200000.zip --destino C:\\ERP
    python restaurar_tudo.py --apenas-verificar          # só confere o pacote
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import zipfile
from datetime import datetime
from pathlib import Path

FORMAT_VERSION = 1


def fail(message: str) -> None:
    print(f"erro: {message}", file=sys.stderr)
    raise SystemExit(1)


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def default_destination() -> Path:
    if os.name == "nt":
        return Path("C:/ERP_patoboiaFinan")
    return Path.home() / "ERP_patoboiaFinan"


def find_package(arg: str | None, temp_holder: list) -> Path:
    """Devolve a pasta do pacote (que contém manifesto.json)."""
    if arg is None:
        here = Path(__file__).resolve().parent
        if (here / "manifesto.json").is_file():
            return here
        fail("informe --pacote (pasta ou .zip do pacote de migração).")
    path = Path(arg).expanduser().resolve()
    if path.is_file() and path.suffix.lower() == ".zip":
        temp = tempfile.TemporaryDirectory(prefix="erp-restaurar-")
        temp_holder.append(temp)
        print(f"Extraindo {path.name}...")
        with zipfile.ZipFile(path) as archive:
            for member in archive.namelist():
                target = (Path(temp.name) / member).resolve()
                if not str(target).startswith(str(Path(temp.name).resolve())):
                    fail(f"zip com caminho suspeito: {member}")
            archive.extractall(temp.name)
        found = list(Path(temp.name).glob("*/manifesto.json")) + list(Path(temp.name).glob("manifesto.json"))
        if not found:
            fail("manifesto.json não encontrado dentro do zip.")
        return found[0].parent
    if path.is_dir() and (path / "manifesto.json").is_file():
        return path
    fail(f"{path} não é um pacote de migração (falta manifesto.json).")
    raise AssertionError


def safe_rel(rel: str) -> Path:
    p = Path(rel)
    if p.is_absolute() or ".." in p.parts:
        fail(f"caminho inválido no manifesto: {rel}")
    return p


def verify_files(base: Path, entries: list[dict], label: str) -> list[str]:
    problems = []
    for entry in entries:
        path = base / safe_rel(entry["path"])
        if not path.is_file():
            problems.append(f"faltando: {entry['path']}")
        elif sha256_of(path) != entry["sha256"]:
            problems.append(f"hash diferente: {entry['path']}")
    status = "ok" if not problems else f"{len(problems)} problema(s)"
    print(f"  {label}: {len(entries)} arquivo(s) conferido(s), {status}")
    return problems


def inspect_db(path: Path) -> dict:
    with sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True) as conn:
        status = conn.execute("PRAGMA integrity_check").fetchone()[0]
        tables = [r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        counts = {t: conn.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0] for t in tables}
    return {"integrity_check": status, "tables": tables, "row_counts": counts}


def find_python() -> list[str]:
    for candidate in (["py", "-3"], ["python"], ["python3"], [sys.executable]):
        try:
            result = subprocess.run(
                candidate + ["-c", "import sys; print(sys.version_info >= (3, 10))"],
                capture_output=True, text=True, timeout=30,
            )
        except (OSError, subprocess.SubprocessError):
            continue
        if result.returncode == 0 and result.stdout.strip() == "True":
            return candidate
    fail("Python 3.10+ não encontrado para criar o venv.")
    raise AssertionError


def install_dependencies(destination: Path) -> None:
    venv = destination / "backend" / ".venv"
    venv_python = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not venv_python.is_file():
        print(f"  criando {venv} ...")
        subprocess.run(find_python() + ["-m", "venv", str(venv)], check=True)
    requirements = destination / "backend" / "requirements.txt"
    print("  instalando dependências Python (precisa de internet)...")
    subprocess.run([str(venv_python), "-m", "pip", "install", "--disable-pip-version-check",
                    "--quiet", "--upgrade", "pip"], check=True)
    subprocess.run([str(venv_python), "-m", "pip", "install", "--disable-pip-version-check",
                    "--quiet", "-r", str(requirements)], check=True)
    print(f"  ok: {venv_python}")


def main() -> None:
    # Mensagens e erros na ordem certa mesmo com a saída redirecionada.
    sys.stdout.reconfigure(line_buffering=True)
    parser = argparse.ArgumentParser(description="Restaura o ERP PatoBoia a partir de um pacote de migração.")
    parser.add_argument("--pacote", default=None, help="pasta ou .zip do pacote (padrão: a pasta deste script)")
    parser.add_argument("--destino", default=str(default_destination()), help="pasta de instalação")
    parser.add_argument("--sobrescrever", action="store_true",
                        help="permite restaurar sobre um ERP existente (guarda cópia do que for substituído)")
    parser.add_argument("--sem-segredos", action="store_true", help="não copia .env, secret.key e dados do OpenWA")
    parser.add_argument("--instalar-deps", action="store_true", help="cria backend/.venv e instala requirements.txt")
    parser.add_argument("--apenas-verificar", action="store_true", help="só confere os hashes do pacote")
    args = parser.parse_args()

    temps: list = []
    package = find_package(args.pacote, temps)
    manifest = json.loads((package / "manifesto.json").read_text(encoding="utf-8"))
    if manifest.get("formato") != FORMAT_VERSION:
        fail(f"formato de pacote {manifest.get('formato')} não suportado (esperado {FORMAT_VERSION}).")
    files_dir = package / "arquivos"
    entries = manifest["arquivos"]
    print(f"Pacote de {manifest['criado_em']} (máquina {manifest['origem']['maquina']}), "
          f"{len(entries)} arquivos.")

    print("1/5 Conferindo o pacote...")
    problems = verify_files(files_dir, entries, "pacote")
    if problems:
        for line in problems[:20]:
            print(f"    {line}")
        fail("o pacote está incompleto ou foi alterado. Gere outro ou copie de novo.")
    if args.apenas_verificar:
        print("Pacote íntegro. Nada foi copiado (--apenas-verificar).")
        return

    if args.sem_segredos:
        entries = [e for e in entries if not e.get("secret")]

    destination = Path(args.destino).expanduser().resolve()
    print(f"2/5 Destino: {destination}")
    db_rel = manifest["banco"]["caminho"]
    existing_install = (destination / "run.py").is_file() or (destination / db_rel).is_file()
    to_replace = [
        e for e in entries
        if (destination / e["path"]).is_file() and sha256_of(destination / e["path"]) != e["sha256"]
    ]
    if existing_install and not args.sobrescrever:
        fail(f"já existe um ERP em {destination} ({len(to_replace)} arquivo(s) seriam substituídos). "
             "Use --sobrescrever (guarda cópia antes) ou escolha outra pasta.")
    if to_replace:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        safety = destination / "backend" / "data" / "backups" / f"pre-restauracao-{stamp}"
        print(f"  guardando {len(to_replace)} arquivo(s) que serão substituídos em {safety}")
        for entry in to_replace:
            source = destination / entry["path"]
            target = safety / entry["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            if entry["path"] == db_rel:
                # Banco em uso: copia pela API de backup, que inclui o WAL.
                with sqlite3.connect(source, timeout=30) as origin, sqlite3.connect(target) as copy:
                    origin.backup(copy)
            else:
                shutil.copy2(source, target)
        # WAL/SHM antigos do banco não podem ficar ao lado do banco novo.
        for suffix in ("-wal", "-shm", "-journal"):
            side = destination / (db_rel + suffix)
            if side.is_file():
                shutil.move(str(side), str(safety / (db_rel + suffix)))

    print("3/5 Copiando arquivos...")
    for entry in entries:
        source = files_dir / safe_rel(entry["path"])
        target = destination / entry["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
    for folder in ("logs", "backend/data/backups"):
        (destination / folder).mkdir(parents=True, exist_ok=True)
    problems = verify_files(destination, entries, "destino")
    if problems:
        for line in problems[:20]:
            print(f"    {line}")
        fail("a cópia para o destino não confere. Verifique espaço em disco e permissões.")

    print("4/5 Conferindo o banco restaurado...")
    db_info = inspect_db(destination / db_rel)
    expected = manifest["banco"]
    if db_info["integrity_check"] != "ok":
        fail(f"integrity_check do banco: {db_info['integrity_check']}")
    if db_info["tables"] != expected["tables"] or db_info["row_counts"] != expected["row_counts"]:
        fail("tabelas ou contagens do banco diferem do manifesto.")
    total_rows = sum(db_info["row_counts"].values())
    print(f"  ok: {len(db_info['tables'])} tabelas, {total_rows} linhas, integrity_check=ok")

    print("5/5 Dependências...")
    if args.instalar_deps:
        install_dependencies(destination)
    else:
        print("  pulado (use --instalar-deps ou rode scripts\\install-windows.ps1 -SkipBuild).")

    has_dist = (destination / "dist" / "client" / "index.html").is_file()
    print()
    print("Restauração concluída.")
    print("Próximos passos:")
    print(f"  cd /d \"{destination}\"")
    if not has_dist:
        print("  npm install && npm run build      (o pacote veio sem dist/client)")
    print("  start.bat                          (sobe o servidor nesta janela)")
    print("  ou, como serviço (PowerShell Administrador):")
    print("  powershell -ExecutionPolicy Bypass -File scripts\\install-windows.ps1 -SkipBuild")
    print("  Conferir: http://localhost:<porta>/api/health deve responder {\"ok\":true}")
    if any(e["path"].startswith("openwa/") for e in entries):
        print("  OpenWA: rode scripts\\openwa\\instalar-openwa.ps1 (reinstala o código; os dados já foram restaurados).")


if __name__ == "__main__":
    main()
