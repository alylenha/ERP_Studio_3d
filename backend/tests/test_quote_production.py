"""Orçamento → produção: um job por item, com filamento, gramas, tempo e ficha × peças.

Também cobre o nome do cliente que a tela usa (`partner_id` / `partnerId`).
"""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from app import db as db_module


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app) as test_client:
        yield test_client
    db_module._initialized.clear()


def material(client, **payload):
    return client.post("/api/materials", json=payload).json()["material"]


def stock(client, material_id):
    rows = client.get("/api/materials").json()["materials"]
    return next(m for m in rows if m["id"] == material_id)["currentStock"]


def product(client, name, filament, weight, hours, aggregates):
    inputs = {
        "materialId": filament["id"],
        "weightG": weight,
        "printHours": hours,
        "aggregates": [
            {"id": str(i), "name": a["name"], "quantity": qty, "unitCost": 1, "materialId": a["id"]}
            for i, (a, qty) in enumerate(aggregates)
        ],
        "finishing": [{"id": "livre", "name": "Tinta", "quantity": 1, "unitCost": 5}],
    }
    return client.post(
        "/api/products",
        json={
            "name": name,
            "material_id": filament["id"],
            "weight_g": weight,
            "print_hours": hours,
            "cost_price": 10,
            "sell_price": 30,
            "inputs": json.dumps(inputs),
        },
    ).json()["product"]


@pytest.fixture()
def setup(client):
    pla = material(client, category="filament", name="PLA", spool_weight_g=1000)
    petg = material(client, category="filament", name="PETG", spool_weight_g=1000)
    ima = material(client, category="aggregate", name="Ímã", unit="un")
    caixa = material(client, category="aggregate", name="Caixa", unit="un")
    # Estoque entra por compra recebida (lote), como no uso real.
    for item, quantity in ((pla, 1000), (petg, 1000), (ima, 100), (caixa, 100)):
        response = client.post("/api/material-lots", json={
            "material_id": item["id"], "quantity": quantity, "total_cost": 100, "status": "received",
        })
        assert response.status_code == 201
    company = client.post("/api/companies", json={"name": "Cliente"}).json()["company"]
    suporte = product(client, "Suporte", pla, 50, 2, [(ima, 4), (caixa, 1)])
    vaso = product(client, "Vaso", petg, 120, 5, [(caixa, 1)])
    return {"pla": pla, "petg": petg, "ima": ima, "caixa": caixa, "company": company,
            "suporte": suporte, "vaso": vaso}


def quote_jobs(client, quote_id):
    jobs = client.get("/api/print-jobs").json()["print_jobs"]
    # A API não devolve quote_id; o nome do card começa pelo número do orçamento.
    return jobs


def open_quote(client, setup, items):
    quote = client.post(
        "/api/quotes", json={"partner_id": setup["company"]["id"], "items": items}
    ).json()["quote"]
    response = client.patch(f"/api/quotes/{quote['id']}", json={"crm_stage": "producing"})
    assert response.status_code == 200
    return quote


def test_job_do_orcamento_herda_filamento_gramas_tempo_e_ficha(client, setup):
    s = setup
    open_quote(client, s, [{"product_id": s["suporte"]["id"], "description": "Suporte",
                            "quantity": 3, "unit_price": 30}])
    (job,) = client.get("/api/print-jobs").json()["print_jobs"]
    assert job["materialId"] == s["pla"]["id"]
    assert job["filamentUsed"] == pytest.approx(150)  # 50 g × 3 peças
    assert job["printTime"] == pytest.approx(360)  # 2 h × 3 peças, em minutos
    assert job["costPrice"] == pytest.approx(30)
    assert job["partnerId"] == s["company"]["id"]
    components = client.get("/api/job-components").json()["job_components"]
    by_material = {c["materialId"]: c["quantity"] for c in components if c["printJobId"] == job["id"]}
    assert by_material == {s["ima"]["id"]: 12, s["caixa"]["id"]: 3}  # item livre fica de fora


def test_concluir_job_do_orcamento_baixa_filamento_e_agregados_por_peca(client, setup):
    s = setup
    open_quote(client, s, [{"product_id": s["suporte"]["id"], "description": "Suporte",
                            "quantity": 3, "unit_price": 30}])
    (job,) = client.get("/api/print-jobs").json()["print_jobs"]
    response = client.patch(f"/api/print-jobs/{job['id']}/stage", json={"stage": "done"})
    assert response.status_code == 200
    assert stock(client, s["pla"]["id"]) == pytest.approx(850)
    assert stock(client, s["ima"]["id"]) == pytest.approx(88)
    assert stock(client, s["caixa"]["id"]) == pytest.approx(97)


def test_orcamento_com_dois_produtos_abre_um_job_por_item(client, setup):
    s = setup
    quote = open_quote(client, s, [
        {"product_id": s["suporte"]["id"], "description": "Suporte", "quantity": 2, "unit_price": 30},
        {"product_id": s["vaso"]["id"], "description": "Vaso", "quantity": 1, "unit_price": 80},
    ])
    jobs = client.get("/api/print-jobs").json()["print_jobs"]
    assert len(jobs) == 2
    by_product = {j["productId"]: j for j in jobs}
    assert by_product[s["suporte"]["id"]]["materialId"] == s["pla"]["id"]
    assert by_product[s["suporte"]["id"]]["filamentUsed"] == pytest.approx(100)
    assert by_product[s["suporte"]["id"]]["sellPrice"] == pytest.approx(60)
    assert by_product[s["vaso"]["id"]]["materialId"] == s["petg"]["id"]
    assert by_product[s["vaso"]["id"]]["filamentUsed"] == pytest.approx(120)
    assert by_product[s["vaso"]["id"]]["sellPrice"] == pytest.approx(80)
    for job in jobs:
        client.patch(f"/api/print-jobs/{job['id']}/stage", json={"stage": "done"})
    assert stock(client, s["pla"]["id"]) == pytest.approx(900)
    assert stock(client, s["petg"]["id"]) == pytest.approx(880)
    assert stock(client, s["caixa"]["id"]) == pytest.approx(97)  # 1×2 + 1×1
    # Voltar o orçamento tira os dois jobs e devolve o estoque.
    response = client.patch(
        f"/api/quotes/{quote['id']}",
        json={"crm_stage": "negotiation", "remove_production_job": True},
    )
    assert response.status_code == 200
    assert len(response.json()["removedJobs"]) == 2
    assert client.get("/api/print-jobs").json()["print_jobs"] == []
    assert stock(client, s["pla"]["id"]) == pytest.approx(1000)
    assert stock(client, s["caixa"]["id"]) == pytest.approx(100)


def test_botao_concluir_da_tela_mantem_o_cliente(client, setup):
    s = setup
    open_quote(client, s, [{"product_id": s["suporte"]["id"], "description": "Suporte",
                            "quantity": 1, "unit_price": 30}])
    (job,) = client.get("/api/print-jobs").json()["print_jobs"]
    # Mesmo payload de completeJob() em main.tsx.
    response = client.patch(f"/api/print-jobs/{job['id']}", json={
        "name": job["name"], "description": job["description"], "status": "completed",
        "priority": job["priority"], "material": job["material"], "material_id": job["materialId"],
        "filament_used": job["filamentUsed"], "print_time": job["printTime"],
        "volume_used": job["volumeUsed"], "final_weight": job["finalWeight"],
        "sell_price": job["sellPrice"], "cost_price": job["costPrice"],
        "customer_name": job["customerName"], "partner_id": job["partnerId"],
        "started_at": job["startedAt"], "completed_at": 1,
    })
    assert response.status_code == 200
    (after,) = client.get("/api/print-jobs").json()["print_jobs"]
    assert after["partnerId"] == s["company"]["id"]
    assert stock(client, s["pla"]["id"]) == pytest.approx(950)


def test_editar_job_sem_cliente_no_payload_mantem_o_cliente(client, setup):
    s = setup
    open_quote(client, s, [{"product_id": s["suporte"]["id"], "description": "Suporte",
                            "quantity": 1, "unit_price": 30}])
    (job,) = client.get("/api/print-jobs").json()["print_jobs"]
    payload = {key: job[key] for key in ("name", "description", "priority", "material")}
    payload.update({"status": "pending", "material_id": job["materialId"],
                    "filament_used": job["filamentUsed"]})
    response = client.patch(f"/api/print-jobs/{job['id']}", json=payload)
    assert response.status_code == 200
    (after,) = client.get("/api/print-jobs").json()["print_jobs"]
    assert after["companyId"] == s["company"]["id"]


def test_nova_fatura_pela_tela_com_partner_id(client, setup):
    s = setup
    response = client.post("/api/invoices", json={
        "number": "FAT-1", "partner_id": s["company"]["id"], "total": 250, "subtotal": 250,
        "tax_rate": 0, "status": "draft", "issue_date": 1, "due_date": None,
    })
    assert response.status_code == 201
    (invoice,) = client.get("/api/invoices").json()["invoices"]
    assert invoice["partnerId"] == s["company"]["id"]
    assert invoice["companyId"] == s["company"]["id"]


def test_nova_fatura_sem_cliente_valido_e_recusada(client, setup):
    response = client.post("/api/invoices", json={"number": "FAT-2", "partner_id": "nao-existe"})
    assert response.status_code == 400
    response = client.post("/api/invoices", json={"number": "FAT-3"})
    assert response.status_code == 400


def test_fatura_do_orcamento_traz_partner_id_para_a_baixa(client, setup):
    s = setup
    quote = client.post("/api/quotes", json={"partner_id": s["company"]["id"], "items": [
        {"product_id": s["suporte"]["id"], "description": "Suporte", "quantity": 1, "unit_price": 30}
    ]}).json()["quote"]
    client.post(f"/api/quotes/{quote['id']}/convert")
    (invoice,) = client.get("/api/invoices").json()["invoices"]
    # A tela só deixa baixar quando invoice.partnerId é um cliente cadastrado.
    assert invoice["partnerId"] == s["company"]["id"]


def test_recorrencia_pela_tela_com_partner_id(client, setup):
    s = setup
    other = client.post("/api/companies", json={"name": "Outro"}).json()["company"]
    response = client.post("/api/recurring-invoices", json={
        "name": "Mensalidade", "partner_id": s["company"]["id"], "code": "REC",
        "amount": 120, "due_day": 10, "start_month": "2026-12",
    })
    assert response.status_code == 201
    model = response.json()["recurring_invoice"]
    assert model["partnerId"] == s["company"]["id"]
    response = client.patch(f"/api/recurring-invoices/{model['id']}", json={
        "name": "Mensalidade", "partner_id": other["id"], "code": "REC",
        "amount": 150, "due_day": 12, "start_month": "2026-12",
    })
    assert response.status_code == 200
    assert response.json()["recurring_invoice"]["partnerId"] == other["id"]
