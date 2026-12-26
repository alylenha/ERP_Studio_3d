"""Falhas achadas na revisão geral de 24/12/2026, uma por teste."""

from __future__ import annotations

import base64
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from app import db as db_module

DAY = 86_400_000


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("APP_DB", str(tmp_path / "test.db"))
    db_module._initialized.clear()
    from app.main import app

    with TestClient(app, raise_server_exceptions=False) as test_client:
        yield test_client
    db_module._initialized.clear()


def make(client, path, key, **payload):
    response = client.post(f"/api/{path}", json=payload)
    assert response.status_code == 201, response.text
    return response.json()[key]


def wipe(client, path):
    return client.request("DELETE", f"/api/{path}", json={"confirmation": "apagar"})


def rows(client, path, key):
    return client.get(f"/api/{path}").json()[key]


def find(client, path, key, item_id):
    return next(row for row in rows(client, path, key) if row["id"] == item_id)


def company(client, name="Ana"):
    return make(client, "companies", "company", name=name, phone="11999990000")


def quote(client, **extra):
    payload = {
        "partner_id": company(client)["id"],
        "status": "sent",
        "items": [{"description": "Peça", "quantity": 2, "unit_price": 50}],
        **extra,
    }
    return make(client, "quotes", "quote", **payload)


def invoice(client, total=100, **extra):
    return make(
        client, "invoices", "invoice",
        number="F-1", partner_id=company(client)["id"], total=total, status="unpaid", **extra,
    )


def account(client):
    return make(client, "cash-accounts", "cash_account", name="Caixa")


def settle(client, invoice_id, **extra):
    response = client.post(
        f"/api/invoices/{invoice_id}/settle", json={"cash_account_id": account(client)["id"], **extra}
    )
    assert response.status_code == 201, response.text
    return response.json()


def filament(client, stock=0):
    return make(
        client, "materials", "material", name="PLA", filament_type="PLA", current_stock=stock
    )


def buy(client, material_id, quantity, cost=100):
    return make(
        client, "material-lots", "material_lot",
        material_id=material_id, quantity=quantity, total_cost=cost,
    )


def job(client, **payload):
    return make(client, "print-jobs", "print_job", **{"name": "Suporte", **payload})


def move(client, job_id, stage):
    response = client.patch(
        f"/api/print-jobs/{job_id}/stage", json={"stage": stage, "confirmation": "quero"}
    )
    assert response.status_code == 200, response.text


def stock(client, material_id):
    return find(client, "materials", "materials", material_id)["currentStock"]


# ------------------------------------------------------------------- servidor


def test_dado_gravado_antes_da_resposta():
    """Todas as rotas fecham a transação antes de responder."""
    from app.db import db_dep
    from app.main import app

    def dependants(node):
        for child in node.dependencies:
            yield child
            yield from dependants(child)

    def routes(items):
        for route in items:
            original = getattr(route, "original_router", None)
            if original is not None:
                yield from routes(original.routes)
            yield route

    scopes = [
        dep.scope
        for route in routes(app.routes)
        if getattr(route, "dependant", None)
        for dep in dependants(route.dependant)
        if dep.call is db_dep
    ]
    assert len(scopes) > 150
    assert set(scopes) == {"function"}


def test_senha_errada_tem_limite(client, monkeypatch):
    from app import main

    monkeypatch.setenv("APP_AUTH_PASSWORD", "certa")
    main._auth_failures.clear()

    def login(password):
        token = base64.b64encode(f"filamenta:{password}".encode()).decode()
        return client.get("/api/companies", headers={"Authorization": f"Basic {token}"})

    assert login("certa").status_code == 200
    assert [login("errada").status_code for _ in range(main.AUTH_MAX_FAILURES)] == [401] * 10
    blocked = login("certa")
    assert blocked.status_code == 429
    assert int(blocked.headers["retry-after"]) > 0
    assert client.get("/api/health").status_code == 200
    main._auth_failures.clear()
    assert login("certa").status_code == 200


# ------------------------------------------------------------------- faturas


def test_excluir_fatura_libera_o_orcamento(client):
    q = quote(client)
    first = client.post(f"/api/quotes/{q['id']}/convert").json()["invoice_id"]
    assert wipe(client, f"invoices/{first}").status_code == 200
    current = find(client, "quotes", "quotes", q["id"])
    assert current["convertedInvoiceId"] is None
    assert current["crmStage"] == "closed"
    assert client.post(f"/api/quotes/{q['id']}/convert").status_code == 201


def test_banco_antigo_solta_orcamento_preso_a_fatura_apagada(client):
    q = quote(client)
    with db_module.get_db() as conn:
        conn.execute("UPDATE quotes SET converted_invoice_id = 'sumiu' WHERE id = ?", (q["id"],))
    db_module._initialized.clear()
    assert find(client, "quotes", "quotes", q["id"])["convertedInvoiceId"] is None


def test_patch_parcial_da_fatura_mantem_o_resto(client):
    inv = invoice(client, due_date=1_800_000_000_000)
    assert client.patch(f"/api/invoices/{inv['id']}", json={"number": "F-2"}).status_code == 200
    current = find(client, "invoices", "invoices", inv["id"])
    assert (current["number"], current["total"], current["status"]) == ("F-2", 100, "unpaid")
    assert current["dueDate"] == 1_800_000_000_000
    assert client.patch("/api/invoices/nada", json={"number": "x"}).status_code == 404


def test_fatura_nao_vira_paga_sem_recebimento(client):
    inv = invoice(client)
    assert client.patch(f"/api/invoices/{inv['id']}", json={"status": "paid"}).status_code == 409
    settle(client, inv["id"], amount=60)
    assert client.patch(f"/api/invoices/{inv['id']}", json={"total": 50}).status_code == 409
    assert client.patch(f"/api/invoices/{inv['id']}", json={"total": 60}).status_code == 200
    assert find(client, "invoices", "invoices", inv["id"])["status"] == "paid"


def test_total_da_fatura_acompanha_os_itens(client):
    inv = invoice(client, total=0, items=[{"description": "A", "quantity": 2, "unit_price": 10}, "lixo"])
    assert inv["total"] == 20
    item = make(
        client, "invoice-items", "invoice_item",
        invoice_id=inv["id"], description="B", quantity=1, unit_price=5,
    )

    def total():
        return find(client, "invoices", "invoices", inv["id"])["total"]

    assert total() == 25
    assert client.patch(f"/api/invoice-items/{item['id']}", json={"quantity": 3}).status_code == 200
    assert total() == 35
    assert client.delete(f"/api/invoice-items/{item['id']}").status_code == 200
    assert total() == 20
    assert client.delete(f"/api/invoice-items/{item['id']}").status_code == 404


def test_item_detalha_fatura_criada_so_com_o_total(client):
    inv = invoice(client, total=100)

    def add(value):
        make(client, "invoice-items", "invoice_item",
             invoice_id=inv["id"], description="x", quantity=1, unit_price=value)
        return find(client, "invoices", "invoices", inv["id"])["total"]

    assert add(60) == 100
    assert add(40) == 100
    assert add(10) == 110


def test_item_nao_muda_valor_de_fatura_paga(client):
    inv = invoice(client, total=0, items=[{"description": "A", "quantity": 1, "unit_price": 100}])
    settle(client, inv["id"])
    response = client.post(
        "/api/invoice-items", json={"invoice_id": inv["id"], "description": "B", "unit_price": 5}
    )
    assert response.status_code == 409
    assert len(rows(client, "invoice-items", "invoice_items")) == 1


# --------------------------------------------------------------------- caixa


def test_baixa_de_fatura_nao_muda_de_valor_pelo_caixa(client):
    settle(client, invoice(client)["id"])
    movement = rows(client, "cash-movements", "cash_movements")[0]
    payload = {
        "cash_account_id": movement["cashAccountId"], "type": "in", "amount": 100,
        "description": "Recebido na feira", "party_type": "customer",
        "party_id": movement["partyId"], "date": movement["date"],
    }
    url = f"/api/cash-movements/{movement['id']}"
    assert client.patch(url, json={**payload, "amount": 1}).status_code == 409
    assert client.patch(url, json={**payload, "type": "out"}).status_code == 409
    assert client.patch(url, json=payload).status_code == 200


@pytest.mark.parametrize("amount", [-5, 0, "abc", None])
def test_despesa_exige_valor_positivo(client, amount):
    payload = {"description": "Luz", "category": "Fixas", "date": 1, "amount": amount}
    assert client.post("/api/expenses", json=payload).status_code == 400


def test_patch_parcial_da_despesa(client):
    item = make(client, "expenses", "expense", description="Luz", category="Fixas", date=1, amount=10)
    assert client.patch(f"/api/expenses/{item['id']}", json={"amount": 12}).status_code == 200
    current = rows(client, "expenses", "expenses")[0]
    assert (current["description"], current["amount"]) == ("Luz", 12)
    assert client.patch("/api/expenses/nada", json={"amount": 1}).status_code == 404


def test_csv_do_excel_brasileiro(client):
    box = account(client)
    company(client)
    content = "Tipo;Valor;Descrição;Data\r\nsaida;1.500;Impressão;10/12/2026\r\nentrada;1.234,56;Venda;11/12/2026\r\n"
    response = client.post(
        f"/api/import/cash-movements?account_id={box['id']}", content=content.encode("cp1252")
    )
    assert response.status_code == 200, response.text
    found = {m["description"]: (m["type"], m["amount"]) for m in rows(client, "cash-movements", "cash_movements")}
    assert found == {"Impressão": ("out", 1500), "Venda": ("in", 1234.56)}


# --------------------------------------------------------------- CRM/orçamento


def test_cliente_e_fornecedor_com_historico_nao_saem(client):
    inv = invoice(client)
    used = client.delete(f"/api/companies/{inv['companyId']}")
    assert used.status_code == 409 and "faturas" in used.json()["error"]
    supplier = make(client, "suppliers", "supplier", name="Loja")
    make(client, "material-lots", "material_lot", material_id=filament(client)["id"],
         quantity=10, total_cost=1, supplier_id=supplier["id"])
    assert client.delete(f"/api/suppliers/{supplier['id']}").status_code == 409
    free = company(client, "Sem uso")
    assert client.delete(f"/api/companies/{free['id']}").status_code == 200
    assert client.delete(f"/api/companies/{free['id']}").status_code == 404


def test_patch_parcial_dos_cadastros(client):
    ana = company(client)
    assert client.patch(f"/api/companies/{ana['id']}", json={"name": "Ana B"}).status_code == 200
    assert rows(client, "companies", "companies")[0]["phone"] == "11999990000"

    supplier = make(client, "suppliers", "supplier", name="Loja", email="a@example.com")
    assert client.patch(f"/api/suppliers/{supplier['id']}", json={"phone": "1"}).status_code == 200
    current = rows(client, "suppliers", "suppliers")[0]
    assert (current["name"], current["email"], current["phone"]) == ("Loja", "a@example.com", "1")

    contact = make(client, "contacts", "contact", first_name="Bia", partner_id=ana["id"])
    assert contact["companyId"] == ana["id"]
    assert client.patch(f"/api/contacts/{contact['id']}", json={"role": "Compras"}).status_code == 200
    current = rows(client, "contacts", "contacts")[0]
    assert (current["firstName"], current["companyId"], current["role"]) == ("Bia", ana["id"], "Compras")

    deal = make(client, "deals", "deal", title="Troféus", value=10, stage="prospect")
    assert client.patch(f"/api/deals/{deal['id']}", json={"value": 20}).status_code == 200
    current = rows(client, "deals", "deals")[0]
    assert (current["title"], current["value"]) == ("Troféus", 20)
    assert client.post("/api/deals", json={"title": "x", "value": "abc", "stage": "a"}).status_code == 400


def test_orcamento_com_fatura_ou_job_nao_some(client):
    billed = quote(client)
    client.post(f"/api/quotes/{billed['id']}/convert")
    assert wipe(client, f"quotes/{billed['id']}").status_code == 409

    producing = quote(client)
    client.patch(f"/api/quotes/{producing['id']}", json={"crm_stage": "producing"})
    assert wipe(client, f"quotes/{producing['id']}").status_code == 409
    done = rows(client, "print-jobs", "print_jobs")[0]
    move(client, done["id"], "done")
    make(client, "quote-notes", "quote_note", quote_id=producing["id"], content="oi")
    assert wipe(client, f"quotes/{producing['id']}").status_code == 200
    assert rows(client, "print-jobs", "print_jobs")[0]["quoteId"] is None
    assert rows(client, "quote-notes", "quote_notes") == []


def test_itens_de_orcamento_faturado_ficam_travados(client):
    q = quote(client)
    client.post(f"/api/quotes/{q['id']}/convert")
    same = [{"description": "Peça", "quantity": 2, "unit_price": 50}]
    url = f"/api/quotes/{q['id']}"
    assert client.patch(url, json={"notes": "ok", "items": same}).status_code == 200
    assert client.patch(url, json={"items": [{**same[0], "quantity": 3}]}).status_code == 409


def test_numero_de_orcamento_nao_repete(client):
    first = quote(client, number="ORC-9")
    other = quote(client)
    assert client.patch(f"/api/quotes/{other['id']}", json={"number": "orc-9"}).status_code == 409
    assert client.patch(f"/api/quotes/{first['id']}", json={"number": "ORC-9"}).status_code == 200
    assert client.post("/api/quotes", json={"number": "ORC-9"}).status_code == 409


# ------------------------------------------------------------------- produção


def test_job_novo_multiplica_o_peso_do_produto(client):
    pla = filament(client)
    product = make(client, "products", "product", name="Vaso", material_id=pla["id"], weight_g=50)
    created = job(client, product_id=product["id"], quantity=3, status="completed")
    assert created["filamentUsed"] == 150
    assert created["completedAt"]
    assert client.post("/api/print-jobs", json={"name": "  "}).status_code == 400
    assert client.post("/api/print-jobs", json={"name": "x", "filament_used": -1}).status_code == 400


def test_patch_parcial_do_job(client):
    created = job(client, filament_used=30, sell_price=20, customer_name="Ana")
    url = f"/api/print-jobs/{created['id']}"
    assert client.patch(url, json={"priority": "high"}).status_code == 200
    current = rows(client, "print-jobs", "print_jobs")[0]
    assert (current["name"], current["filamentUsed"], current["sellPrice"]) == ("Suporte", 30, 20)
    assert (current["customerName"], current["priority"]) == ("Ana", "high")
    client.patch(url, json={"status": "completed"})
    assert rows(client, "print-jobs", "print_jobs")[0]["completedAt"]
    client.patch(url, json={"stage": "printing"})
    current = rows(client, "print-jobs", "print_jobs")[0]
    assert current["completedAt"] is None and current["status"] == "printing"
    assert client.patch(url, json={"name": ""}).status_code == 400
    assert client.patch("/api/print-jobs/nada", json={"name": "x"}).status_code == 404


def test_trocar_produto_do_job_respeita_a_quantidade(client):
    ring = make(client, "materials", "material", name="Argola", category="aggregate", current_stock=100)
    product = make(client, "products", "product", name="Chaveiro",
                   inputs={"aggregates": [{"materialId": ring["id"], "quantity": 2}]})
    created = job(client, quantity=5)
    client.patch(f"/api/print-jobs/{created['id']}", json={"product_id": product["id"]})
    assert rows(client, "job-components", "job_components")[0]["quantity"] == 10


def test_excluir_job_exige_confirmacao(client):
    created = job(client)
    assert client.delete(f"/api/print-jobs/{created['id']}").status_code == 400
    assert wipe(client, f"print-jobs/{created['id']}").status_code == 200
    assert wipe(client, f"print-jobs/{created['id']}").status_code == 404


def test_falha_nao_ressuscita_job_cancelado(client):
    created = job(client, stage="printing")
    response = client.post(f"/api/print-jobs/{created['id']}/cancel", json={"reason": "Cliente desistiu", "confirmation": "cancelar"})
    assert response.status_code == 200, response.text
    response = client.post("/api/nonconformances", json={
        "print_job_id": created["id"], "defect": "warping", "phase": "inspection",
        "disposition": "scrap", "details": "x", "hours_lost": 1, "grams_lost": 10,
        "material_id": filament(client)["id"], "requeue": True,
    })
    assert response.status_code in (200, 201), response.text
    assert response.json()["requeued"] is False
    assert rows(client, "print-jobs", "print_jobs")[0]["status"] == "cancelled"


def test_saida_de_job_nao_se_apaga_avulsa(client):
    pla = filament(client)
    buy(client, pla["id"], 100)
    job(client, material_id=pla["id"], filament_used=40, status="completed")
    log = rows(client, "production-logs", "production_logs")[0]
    assert client.delete(f"/api/production-logs/{log['id']}").status_code == 409
    assert stock(client, pla["id"]) == 60


# -------------------------------------------------------------------- estoque


def test_filamento_sem_lote_tambem_e_baixado(client):
    pla = filament(client, stock=300)
    buy(client, pla["id"], 100)
    created = job(client, material_id=pla["id"], filament_used=450, status="completed")
    assert stock(client, pla["id"]) == 0
    move(client, created["id"], "printing")
    # Só voltam os 400 g que existiam; os 50 g que faltaram não viram estoque.
    assert stock(client, pla["id"]) == 400


def test_devolucao_nao_cria_estoque_alem_do_lote(client):
    pla = filament(client)
    lot = buy(client, pla["id"], 1000)
    created = job(client, material_id=pla["id"], filament_used=200, status="completed")
    adjusted = client.post(
        f"/api/material-lots/{lot['id']}/adjust", json={"new_quantity": 1000, "reason": "count"}
    )
    assert adjusted.status_code in (200, 201), adjusted.text
    move(client, created["id"], "printing")
    assert stock(client, pla["id"]) == 1000


def test_material_com_historico_nao_e_excluido(client):
    bought = filament(client)
    buy(client, bought["id"], 100)
    assert client.delete(f"/api/materials/{bought['id']}").status_code == 409
    linked = filament(client)
    make(client, "products", "product", name="Vaso", material_id=linked["id"])
    assert client.delete(f"/api/materials/{linked['id']}").status_code == 409
    assert client.delete("/api/materials/nada").status_code == 404
    assert client.delete(f"/api/materials/{filament(client)['id']}").status_code == 200


def test_valores_negativos_recusados_no_cadastro(client):
    for field in ("current_stock", "minimum_stock", "cost_per_unit"):
        payload = {"name": "Cola", "category": "aggregate", field: -1}
        assert client.post("/api/materials", json=payload).status_code == 400
    assert client.post("/api/products", json={"name": "x", "sell_price": -1}).status_code == 400


def test_versao_antiga_volta_com_peso_e_filamento(client):
    pla, petg = filament(client), filament(client)
    first = {"weightG": 50, "printHours": 6, "pieces": 2, "materialId": pla["id"]}
    product = make(client, "products", "product", name="Vaso", weight_g=50, print_hours=3,
                   material_id=pla["id"], inputs=first)
    make(client, f"products/{product['id']}/versions", "product_version", weight_g=80, print_hours=5,
         material_id=petg["id"], inputs={"weightG": 80, "printHours": 5, "materialId": petg["id"]})
    versions = rows(client, f"product-versions?product_id={product['id']}", "product_versions")
    old = next(v for v in versions if v["version"] == 1)
    url = f"/api/products/{product['id']}/versions/{old['id']}/activate"
    assert client.post(url).status_code == 200
    current = rows(client, "products", "products")[0]
    assert (current["weightG"], current["printHours"], current["materialId"]) == (50, 3, pla["id"])


def test_produto_em_orcamento_aberto_nao_e_excluido(client):
    product = make(client, "products", "product", name="Vaso")
    q = quote(client, items=[{"description": "Vaso", "quantity": 1, "unit_price": 1, "product_id": product["id"]}])
    assert wipe(client, f"products/{product['id']}").status_code == 409
    client.patch(f"/api/quotes/{q['id']}", json={"crm_stage": "lost"})
    assert wipe(client, f"products/{product['id']}").status_code == 200


# ---------------------------------------------------------- integrações/avisos


def test_mercado_livre_sem_internet_vira_erro_tratado(monkeypatch):
    from app import mercadolivre as ml

    def offline(request):
        raise httpx.ConnectError("sem rede")

    monkeypatch.setattr(ml, "_client", lambda: httpx.Client(transport=httpx.MockTransport(offline)))
    with pytest.raises(ml.MLError):
        ml._token_request({})


def test_gmail_so_ignora_mensagem_apagada(monkeypatch):
    from app import gmail_alerts as gmail

    status = {"code": 404}
    transport = httpx.MockTransport(lambda request: httpx.Response(status["code"], json={}))
    monkeypatch.setattr(gmail, "_client", lambda: httpx.Client(transport=transport))
    assert gmail._metadata("t", "m1") is None
    for code in (401, 429, 500):
        status["code"] = code
        with pytest.raises(gmail.GmailError):
            gmail._metadata("t", "m1")


def test_gmail_com_muitas_mensagens_continua_de_onde_parou(monkeypatch):
    from app import gmail_alerts as gmail

    history = [{"id": str(100 + i), "messagesAdded": [{"message": {"id": f"m{i}"}}]} for i in range(6)]
    monkeypatch.setattr(gmail, "MAX_MESSAGES", 4)
    monkeypatch.setattr(gmail, "_get", lambda *a, **k: {"history": history, "historyId": "999"})
    assert gmail._ids_from_history("t", "1") == (["m0", "m1", "m2", "m3"], "103")


def test_conta_que_vence_hoje_nao_esta_vencida(client):
    from app.routers._common import start_of_today_br
    from app.routers.alerts import finance_alerts

    today = start_of_today_br(time.time() * 1000)
    supplier = make(client, "suppliers", "supplier", name="Loja")
    make(client, "payables", "payable", description="Luz", amount=10,
         supplier_id=supplier["id"], due_date=today)
    with db_module.get_db() as conn:
        owner = conn.execute("SELECT owner_sub FROM payables").fetchone()[0]
        ids = {alert["id"] for alert in finance_alerts(conn, owner, today + DAY - 1)}
        late = {alert["id"] for alert in finance_alerts(conn, owner, today + DAY)}
    assert "fin-payables-overdue" not in ids
    assert "fin-payables-overdue" in late
