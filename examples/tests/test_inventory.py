"""Run with the fixture's requirements plus pytest and httpx installed."""

import json
import sys
from pathlib import Path

import pytest

EXAMPLES = Path(__file__).parents[1]
sys.path.insert(0, str(EXAMPLES / "benchmark" / "fastapi-inventory"))

from fastapi.testclient import TestClient  # noqa: E402
from main import app  # noqa: E402

client = TestClient(app)


def auth(token):
    return {"Authorization": f"Bearer {token}"}


def skus(token, **query):
    response = client.get("/products", headers=auth(token), params=query)
    assert response.status_code == 200
    return [product["sku"] for product in response.json()["products"]]


def test_catalogues_are_separate():
    assert skus("demo-north") == ["LAMP-01", "DESK-02"]
    assert skus("demo-south") == ["CHAIR-03"]
    assert client.get("/products/LAMP-01", headers=auth("demo-south")).status_code == 404


def test_filters_and_empty_result():
    assert skus("demo-north", in_stock=True) == ["LAMP-01"]
    assert skus("demo-north", search="DESK") == ["LAMP-01", "DESK-02"]
    assert skus("demo-north", search="sofa") == []


@pytest.mark.parametrize(("headers", "status"), [({}, 401), (auth("unknown"), 401), (auth("demo-guest"), 403)])
def test_access_denied(headers, status):
    assert client.get("/products", headers=headers).status_code == status


def test_reservation_changes_stock_and_rejects_bad_quantities():
    def reserve(quantity):
        body = {"sku": "CHAIR-03", "quantity": quantity}
        return client.post("/reservations", headers=auth("demo-south"), json=body)

    assert reserve(2).json() == {"sku": "CHAIR-03", "quantity": 2, "remaining": 5}
    assert reserve(6).status_code == 409
    assert reserve(0).status_code == 422


def test_config_matches_the_generated_openapi():
    spec = app.openapi()
    config = json.loads((EXAMPLES / "vayro" / "inventory" / "vayro.json").read_text())
    for tool in config["tools"]:
        operation = spec["paths"][tool["path"]][tool["method"].lower()]
        expected = {(p["name"], p["in"], p["required"]) for p in operation.get("parameters", [])}
        if "requestBody" in operation:
            ref = operation["requestBody"]["content"]["application/json"]["schema"]["$ref"]
            schema = spec["components"]["schemas"][ref.rsplit("/", 1)[1]]
            expected |= {(name, "body", name in schema["required"]) for name in schema["properties"]}
        assert {(p["name"], p["in"], p["required"]) for p in tool["parameters"]} == expected
