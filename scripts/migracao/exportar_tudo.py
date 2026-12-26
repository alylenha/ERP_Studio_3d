#!/usr/bin/env python3
"""Gera um pacote de migração completo do ERP PatoBoia.

O pacote leva tudo o que é preciso para subir o sistema em outra máquina:

* código da aplicação (sem .git, node_modules, venv, caches e logs);
* interface já compilada (dist/client), para não exigir Node na máquina nova;
* banco SQLite consistente, copiado pela API de backup do SQLite;
* secret.key (chave que decifra segredos guardados no banco);
* fotos e anexos dos produtos (backend/data/product-photos e product-files), se existirem;
* .env e app.config.json;
* executável do painel (ERP PatoBoia.exe) e start.bat;
* dados do OpenWA (sessão do WhatsApp, chave da API e .env), se existirem;
* manifesto.json com versões, tabelas, contagem de linhas e SHA-256 de
  cada arquivo, usado pelo restaurar_tudo.py para conferir a cópia.

ATENÇÃO: o pacote contém SEGREDOS (.env, secret.key, sessão do WhatsApp).
Guarde-o em local seguro e nunca o coloque no Git. Por padrão ele é gerado em
backend/data/backups/migracao/, que o .gitignore já cobre.

Só usa a biblioteca padrão do Python (3.10+). Não altera nada no projeto:
apenas lê os arquivos e escreve no destino.

Uso (na raiz do projeto):
    python scripts\\migracao\\exportar_tudo.py
    python scripts\\migracao\\exportar_tudo.py --out D:\\pendrive
    python scripts\\migracao\\exportar_tudo.py --sem-segredos   # sem .env/secret.key/OpenWA
    python scripts\\migracao\\exportar_tudo.py --sem-zip        # só a pasta
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import platform
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import zipfile
from datetime import datetime
from pathlib import Path

ROOT_DEFAULT = Path(__file__).resolve().parents[2]
FORMAT_VERSION = 1

# Diretórios nunca copiados como "código" (em qualquer nível).
SKIP_DIR_NAMES = {
    ".git", "node_modules", "__pycache__", ".pytest_cache", ".venv", "venv",
    ".wrangler", ".mypy_cache", ".ruff_cache", "htmlcov",
}
# Diretórios (relativos à raiz) fora do código. Os dados vão por rotas próprias.
SKIP_DIR_PATHS = {
    "backend/data", "dist", "logs", "openwa", "graphify-out",
    ".cloud-attachments", ".freebuff", "threads",
}
# Arquivos fora do código (padrões sobre o caminho relativo).
SKIP_FILE_PATTERNS = [
    "*.pyc", "*.pyo", "*.log", "*.db", "*.db-shm", "*.db-wal", "*.db-journal",
    "*.sqlite", "*.sqlite3", "*.sqlite-shm", "*.sqlite-wal", "*.bak",
    "errors.txt", "tmp_err.txt", "screen", ".env", ".env.local",
    "Thumbs.db", "desktop.ini", ".DS_Store",
]
# Prints de tela soltos na raiz (o .gitignore também ignora /*.png).
SKIP_ROOT_PATTERNS = ["*.png"]

DB_SIDE_SUFFIXES = ("-wal", "-shm", "-journal")

# Caches do navegador da sessão do WhatsApp (OpenWA): o Chromium recria
# sozinho, então ficam fora para o pacote não inchar. Login e mensagens ficam
# em IndexedDB / Local Storage, que continuam no pacote.
OPENWA_SKIP_DIRS = {
    "Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache",
    "GrShaderCache", "ShaderCache", "GraphiteDawnCache", "component_crx_cache",
    "CacheStorage", "Crashpad", "CertificateRevocation",
}
OPENWA_SKIP_FILES = ["BrowserMetrics*", "*.pma", "LOCK", "SingletonLock", "SingletonSocket", "SingletonCookie"]


def fail(message: str) -> None:
    print(f"erro: {message}", file=sys.stderr)
    raise SystemExit(1)


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_dotenv(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for line in path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        values[key.strip()] = value.strip().strip('"').strip("'")
    return values


def resolve_db_path(root: Path) -> Path:
    """Mesma regra de backend/app/db.py: APP_DB (ambiente ou .env) ou o padrão."""
    raw = os.environ.get("APP_DB") or read_dotenv(root / ".env").get("APP_DB")
    path = Path(raw).expanduser() if raw else root / "backend" / "data" / "app.db"
    return path if path.is_absolute() else root / path


def is_skipped(rel: str, is_dir: bool) -> bool:
    parts = rel.split("/")
    if is_dir:
        return parts[-1] in SKIP_DIR_NAMES or rel in SKIP_DIR_PATHS
    name = parts[-1]
    if any(fnmatch.fnmatch(name, pattern) for pattern in SKIP_FILE_PATTERNS):
        return True
    if len(parts) == 1 and any(fnmatch.fnmatch(name, p) for p in SKIP_ROOT_PATTERNS):
        return True
    return False


def iter_code_files(root: Path):
    for current, dirs, files in os.walk(root):
        current_path = Path(current)
        rel_dir = current_path.relative_to(root).as_posix()
        rel_dir = "" if rel_dir == "." else rel_dir
        kept = []
        for name in sorted(dirs):
            rel = f"{rel_dir}/{name}" if rel_dir else name
            if not is_skipped(rel, True):
                kept.append(name)
        dirs[:] = kept
        for name in sorted(files):
            rel = f"{rel_dir}/{name}" if rel_dir else name
            if not is_skipped(rel, False):
                yield rel


def sqlite_backup(source: Path, destination: Path) -> str:
    """Copia o banco pela API de backup do SQLite.

    Tenta direto no arquivo. Se falhar (ex.: "disk I/O error" em pastas de rede
    ou montadas), copia app.db + -wal/-shm para uma pasta temporária e faz o
    backup a partir de lá. Devolve qual método funcionou.
    """
    destination.parent.mkdir(parents=True, exist_ok=True)

    def run_backup(src: Path) -> None:
        if destination.exists():
            destination.unlink()
        uri = f"file:{src.as_posix()}?mode=ro"
        with sqlite3.connect(uri, uri=True, timeout=30) as origin:
            with sqlite3.connect(destination) as copy:
                origin.backup(copy)
        # Garante um arquivo único, sem WAL pendente ao lado.
        with sqlite3.connect(destination) as copy:
            copy.execute("PRAGMA journal_mode=DELETE")

    try:
        run_backup(source)
        return "backup-direto"
    except sqlite3.Error as error:
        print(f"  aviso: backup direto falhou ({error}); tentando via pasta temporária.")

    with tempfile.TemporaryDirectory(prefix="erp-migracao-") as temp:
        temp_db = Path(temp) / source.name
        shutil.copy2(source, temp_db)
        for suffix in DB_SIDE_SUFFIXES:
            side = source.with_name(source.name + suffix)
            if side.is_file():
                shutil.copy2(side, Path(temp) / side.name)
        # Na cópia temporária não usamos modo somente leitura: o SQLite pode
        # precisar aplicar o WAL copiado.
        if destination.exists():
            destination.unlink()
        with sqlite3.connect(temp_db, timeout=30) as origin:
            with sqlite3.connect(destination) as copy:
                origin.backup(copy)
        with sqlite3.connect(destination) as copy:
            copy.execute("PRAGMA journal_mode=DELETE")
    return "backup-via-temp"


def inspect_db(path: Path) -> dict:
    with sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True) as conn:
        status = conn.execute("PRAGMA integrity_check").fetchone()[0]
        tables = [
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' "
                "AND name NOT LIKE 'sqlite_%' ORDER BY name"
            )
        ]
        counts = {}
        for table in tables:
            counts[table] = conn.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
        user_version = conn.execute("PRAGMA user_version").fetchone()[0]
    return {
        "integrity_check": status,
        "user_version": user_version,
        "tables": tables,
        "row_counts": counts,
    }


def command_version(command: list[str]) -> str | None:
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return None
    output = (result.stdout or result.stderr).strip()
    return output.splitlines()[0] if output else None


def git_commit(root: Path) -> dict:
    """Lê o commit atual direto de .git (não exige git instalado)."""
    git_dir = root / ".git"
    info: dict = {"commit": None, "branch": None}
    head = git_dir / "HEAD"
    if not head.is_file():
        return info
    content = head.read_text(encoding="utf-8").strip()
    if content.startswith("ref: "):
        ref = content[5:]
        info["branch"] = ref.rsplit("/", 1)[-1]
        ref_file = git_dir / ref
        if ref_file.is_file():
            info["commit"] = ref_file.read_text(encoding="utf-8").strip()
        else:
            packed = git_dir / "packed-refs"
            if packed.is_file():
                for line in packed.read_text(encoding="utf-8").splitlines():
                    if line.endswith(" " + ref):
                        info["commit"] = line.split(" ", 1)[0]
    else:
        info["commit"] = content
    status = command_version(["git", "-C", str(root), "status", "--porcelain"])
    info["alteracoes_nao_commitadas"] = None if status is None else bool(status)
    return info


def main() -> None:
    # Mensagens e erros na ordem certa mesmo com a saída redirecionada.
    sys.stdout.reconfigure(line_buffering=True)
    parser = argparse.ArgumentParser(description="Pacote de migração completo do ERP PatoBoia.")
    parser.add_argument("--raiz", default=str(ROOT_DEFAULT), help="raiz do projeto (padrão: a deste script)")
    parser.add_argument("--out", default=None, help="pasta onde criar o pacote (padrão backend/data/backups/migracao)")
    parser.add_argument("--sem-zip", action="store_true", help="não gera o .zip, só a pasta")
    parser.add_argument("--sem-segredos", action="store_true", help="não inclui .env, secret.key nem dados do OpenWA")
    parser.add_argument("--sem-dist", action="store_true", help="não inclui dist/client (a máquina nova precisará de Node para buildar)")
    parser.add_argument("--sem-openwa", action="store_true", help="não inclui os dados do OpenWA")
    args = parser.parse_args()

    root = Path(args.raiz).expanduser().resolve()
    if not (root / "run.py").is_file() or not (root / "backend" / "app").is_dir():
        fail(f"{root} não parece a raiz do ERP (faltam run.py ou backend/app).")

    db_source = resolve_db_path(root)
    if not db_source.is_file():
        fail(f"banco não encontrado em {db_source}.")

    out_dir = Path(args.out).expanduser() if args.out else root / "backend" / "data" / "backups" / "migracao"
    out_dir = out_dir.resolve()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    package = out_dir / f"ERP-PatoBoia-migracao-{stamp}"
    files_dir = package / "arquivos"
    files_dir.mkdir(parents=True, exist_ok=False)
    print(f"Gerando pacote em {package}")

    entries: list[dict] = []

    def add_file(source: Path, rel: str, category: str, secret: bool = False) -> None:
        target = files_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        entries.append({
            "path": rel,
            "category": category,
            "secret": secret,
            "size": target.stat().st_size,
            "sha256": sha256_of(target),
        })

    # 1. Código da aplicação (inclui app.config.json, run.py, start.bat, exe e scripts).
    print("1/6 Código da aplicação...")
    code_count = 0
    for rel in iter_code_files(root):
        category = "launcher" if rel.lower().endswith(".exe") or rel in {"start.bat", "run.py"} else "codigo"
        if rel == "app.config.json":
            category = "config"
        add_file(root / rel, rel, category)
        code_count += 1
    print(f"    {code_count} arquivo(s)")

    # 2. Interface compilada.
    dist_count = 0
    if not args.sem_dist:
        print("2/6 Interface compilada (dist/client)...")
        dist_root = root / "dist" / "client"
        if dist_root.is_dir():
            for path in sorted(dist_root.rglob("*")):
                if path.is_file():
                    add_file(path, path.relative_to(root).as_posix(), "dist")
                    dist_count += 1
            print(f"    {dist_count} arquivo(s)")
        else:
            print("    aviso: dist/client não existe; a máquina nova precisará de Node para buildar.")
    else:
        print("2/6 dist/client ignorado (--sem-dist).")

    # 3. Banco de dados.
    print("3/6 Banco de dados (API de backup do SQLite)...")
    try:
        db_rel = db_source.resolve().relative_to(root).as_posix()
    except ValueError:
        db_rel = "backend/data/app.db"
        print(f"    aviso: APP_DB aponta para fora do projeto ({db_source}); no pacote ele vai para {db_rel}.")
    db_target = files_dir / db_rel
    method = sqlite_backup(db_source, db_target)
    db_info = inspect_db(db_target)
    if db_info["integrity_check"] != "ok":
        fail(f"cópia do banco com problema (integrity_check: {db_info['integrity_check']}). Pacote incompleto em {package}.")
    entries.append({
        "path": db_rel, "category": "banco", "secret": False,
        "size": db_target.stat().st_size, "sha256": sha256_of(db_target),
    })
    print(f"    ok ({method}): {len(db_info['tables'])} tabelas, {db_target.stat().st_size} bytes")

    # 4. Outros dados: secret.key, fotos e arquivos soltos de backend/data.
    print("4/6 Dados (secret.key, fotos dos produtos)...")
    data_dir = db_source.parent
    data_rel = Path(db_rel).parent.as_posix()
    photos_count = 0
    attachments_count = 0
    for item in sorted(data_dir.iterdir()) if data_dir.is_dir() else []:
        name = item.name
        if item.is_dir():
            if name not in ("product-photos", "product-files"):
                continue  # backups/, tmp-* etc. não entram
            for photo in sorted(item.rglob("*")):
                if photo.is_file():
                    add_file(photo, f"{data_rel}/{photo.relative_to(data_dir).as_posix()}", "fotos" if name == "product-photos" else "anexos")
                    if name == "product-photos":
                        photos_count += 1
                    else:
                        attachments_count += 1
            continue
        if name.startswith(db_source.name) or name.endswith(".bak"):
            continue  # o banco já foi; WAL/SHM e .bak antigos ficam de fora
        if name == "secret.key":
            if args.sem_segredos:
                print("    secret.key ignorada (--sem-segredos): segredos cifrados no banco ficarão ilegíveis.")
                continue
            add_file(item, f"{data_rel}/{name}", "segredo", secret=True)
        else:
            add_file(item, f"{data_rel}/{name}", "dados")
    print(f"    fotos: {photos_count} · anexos: {attachments_count}")

    # 5. .env e OpenWA.
    print("5/6 Configuração e segredos...")
    if args.sem_segredos:
        print("    .env e OpenWA ignorados (--sem-segredos).")
    else:
        if (root / ".env").is_file():
            add_file(root / ".env", ".env", "segredo", secret=True)
            print("    .env incluído (CONTÉM SENHAS)")
        openwa = root / "openwa"
        if not args.sem_openwa and openwa.is_dir():
            count = 0
            if (openwa / ".env").is_file():
                add_file(openwa / ".env", "openwa/.env", "openwa", secret=True)
                count += 1
            data = openwa / "data"
            if data.is_dir():
                for path in sorted(data.rglob("*")):
                    if not path.is_file():
                        continue
                    inner = path.relative_to(data)
                    if any(part in OPENWA_SKIP_DIRS for part in inner.parts[:-1]):
                        continue
                    if any(fnmatch.fnmatch(path.name, p) for p in OPENWA_SKIP_FILES):
                        continue
                    rel = f"openwa/{path.relative_to(openwa).as_posix()}"
                    if path.name.endswith(DB_SIDE_SUFFIXES):
                        continue
                    if path.suffix in {".sqlite", ".db", ".sqlite3"}:
                        target = files_dir / rel
                        sqlite_backup(path, target)
                        entries.append({"path": rel, "category": "openwa", "secret": True,
                                        "size": target.stat().st_size, "sha256": sha256_of(target)})
                    else:
                        add_file(path, rel, "openwa", secret=True)
                    count += 1
            print(f"    OpenWA: {count} arquivo(s) de dados/sessão (o código do OpenWA é reinstalado na máquina nova)")

    # 6. Manifesto, cópia do restaurador e zip.
    print("6/6 Manifesto...")
    manifest = {
        "formato": FORMAT_VERSION,
        "sistema": "ERP PatoBoia",
        "criado_em": datetime.now().astimezone().isoformat(timespec="seconds"),
        "origem": {
            "maquina": socket.gethostname(),
            "raiz": str(root),
            "sistema_operacional": platform.platform(),
            "python": platform.python_version(),
            "sqlite": sqlite3.sqlite_version,
            "node": command_version(["node", "--version"]),
            "git": git_commit(root),
        },
        "banco": {"caminho": db_rel, "metodo": method, **db_info},
        "contem_segredos": any(entry["secret"] for entry in entries),
        "totais": {
            "arquivos": len(entries),
            "bytes": sum(entry["size"] for entry in entries),
            "codigo": code_count,
            "dist": dist_count,
            "fotos": photos_count,
            "anexos": attachments_count,
        },
        "arquivos": entries,
    }
    (package / "manifesto.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    here = Path(__file__).resolve().parent
    for helper in ("restaurar_tudo.py", "INSTALAR.bat", "README.md"):
        if (here / helper).is_file():
            shutil.copy2(here / helper, package / helper)
    (package / "LEIA-ME.txt").write_text(
        "Pacote de migração do ERP PatoBoia\r\n"
        f"Gerado em {manifest['criado_em']} na máquina {manifest['origem']['maquina']}.\r\n\r\n"
        "ATENÇÃO: contém SEGREDOS (.env com senha, secret.key, sessão do WhatsApp).\r\n"
        "Guarde em local seguro e NUNCA coloque no Git ou em pasta pública.\r\n\r\n"
        "Para instalar em outra máquina Windows: dê dois cliques em INSTALAR.bat\r\n"
        "(ou leia README.md para o passo a passo).\r\n",
        encoding="utf-8",
    )

    zip_path = None
    if not args.sem_zip:
        zip_path = package.with_name(package.name + ".zip")
        # strict_timestamps=False: alguns arquivos (ex.: bun.lock) têm data de
        # 1970, que o formato zip não aceita; eles entram com data de 1980.
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, strict_timestamps=False) as archive:
            for path in sorted(package.rglob("*")):
                if path.is_file():
                    archive.write(path, path.relative_to(package.parent).as_posix())
        print(f"    zip: {zip_path} ({zip_path.stat().st_size} bytes)")
        (Path(str(zip_path) + ".sha256")).write_text(
            f"{sha256_of(zip_path)}  {zip_path.name}\n", encoding="utf-8"
        )

    print()
    print("Pacote pronto:")
    print(f"  pasta: {package}")
    if zip_path:
        print(f"  zip:   {zip_path}")
    print(f"  arquivos: {len(entries)}  |  banco: {len(db_info['tables'])} tabelas, integrity_check=ok")
    if manifest["contem_segredos"]:
        print("  ATENÇÃO: o pacote contém senhas e chaves. Não envie por canais públicos nem coloque no Git.")


if __name__ == "__main__":
    main()
