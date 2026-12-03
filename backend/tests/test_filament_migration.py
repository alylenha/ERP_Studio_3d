"""Migração dos filamentos antigos: custo R$/kg -> R$/g e classificação.

A conversão de custo é uma instrução geral, sem filtro por nome, e roda apenas
quando a coluna `color_hex` é criada. Estes testes criam bancos no formato
antigo (inclusive um sem nenhuma coluna nova, como os backups) e conferem que a
conversão acontece uma única vez.
"""

from __future__ import annotations

import sqlite3

import pytest

from app import db as db_module

NOW = 1_700_000_000_000

# Formato de `materials` antes da classificação por cor existir.
LEGACY_MATERIALS = """
CREATE TABLE materials (
    id TEXT PRIMARY KEY,
    owner_sub TEXT NOT NULL,
    name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'kg',
    current_stock REAL NOT NULL DEFAULT 0,
    minimum_stock REAL NOT NULL DEFAULT 0,
    maximum_stock REAL,
    cost_per_unit REAL NOT NULL DEFAULT 0,
    supplier TEXT,
    reorder_point INTEGER NOT NULL DEFAULT 0,
    location TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
)
"""

# Colunas criadas pela migração, na ordem em que existem hoje.
MIGRATED_COLUMNS = (
    ("brand", "TEXT"),
    ("filament_type", "TEXT"),
    ("finish", "TEXT"),
    ("color_name", "TEXT"),
    ("color_hex", "TEXT"),
    ("spool_weight_g", "REAL"),
)


def legacy_material(**overrides):
    row = {
        "id": "material-1",
        "owner_sub": "dono",
        "name": "PETG - Branco",
        "unit": "kg",
        "current_stock": 300.0,
        "minimum_stock": 0.0,
        "maximum_stock": None,
        "cost_per_unit": 80.0,
        "supplier": None,
        "reorder_point": 0,
        "location": None,
        "created_at": NOW,
        "updated_at": NOW,
    }
    row.update(overrides)
    return row


def write_database(path, materials, *, migrated: bool = False):
    """Grava um banco no formato antigo, opcionalmente já com as colunas novas."""
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.executescript(LEGACY_MATERIALS)
    if migrated:
        for column, sql_type in MIGRATED_COLUMNS:
            conn.execute(f"ALTER TABLE materials ADD COLUMN {column} {sql_type}")
    for material in materials:
        columns = list(material)
        conn.execute(
            f"INSERT INTO materials ({', '.join(columns)}) "
            f"VALUES ({', '.join('?' for _ in columns)})",
            [material[column] for column in columns],
        )
    conn.commit()
    conn.close()


def read_materials(path):
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        "SELECT name, unit, cost_per_unit, brand, filament_type, finish, color_hex "
        "FROM materials"
    ).fetchall()
    conn.close()
    return {row["name"]: dict(row) for row in rows}


def open_database():
    db_module.connect().close()


@pytest.fixture()
def legacy_db(tmp_path, monkeypatch):
    path = tmp_path / "legacy.db"
    monkeypatch.setenv("APP_DB", str(path))
    db_module._initialized.clear()
    yield path
    db_module._initialized.clear()


def test_material_outside_the_known_names_is_converted(legacy_db):
    write_database(
        legacy_db,
        [
            legacy_material(id="fora", name="Filamento de Outra Marca"),
            legacy_material(id="conhecido"),
        ],
    )

    open_database()

    materials = read_materials(legacy_db)
    other = materials["Filamento de Outra Marca"]
    assert other["unit"] == "g"
    assert other["cost_per_unit"] == pytest.approx(0.08)

    known = materials["PETG - Branco"]
    assert known["unit"] == "g"
    assert known["cost_per_unit"] == pytest.approx(0.08)
    assert known["brand"] == "MasterPrint"
    assert known["filament_type"] == "PETG"
    assert known["finish"] == "comum"
    assert known["color_hex"] == "#F5F2EA"


def test_reopening_a_migrated_database_does_not_divide_again(legacy_db):
    write_database(legacy_db, [legacy_material()])
    open_database()
    db_module._initialized.clear()
    open_database()

    assert read_materials(legacy_db)["PETG - Branco"]["cost_per_unit"] == pytest.approx(0.08)


def test_database_already_migrated_by_an_older_version_is_untouched(legacy_db):
    write_database(
        legacy_db,
        [legacy_material(cost_per_unit=0.08, brand="MasterPrint", color_hex="#F5F2EA")],
        migrated=True,
    )

    open_database()

    material = read_materials(legacy_db)["PETG - Branco"]
    assert material["cost_per_unit"] == pytest.approx(0.08)
    assert material["brand"] == "MasterPrint"
    assert material["color_hex"] == "#F5F2EA"


def test_existing_materials_are_marked_as_filament(legacy_db):
    write_database(legacy_db, [legacy_material()])

    open_database()

    conn = sqlite3.connect(legacy_db)
    row = conn.execute("SELECT category FROM materials").fetchone()
    conn.close()
    assert row[0] == "filament"
