from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field

app = FastAPI(title="Inventory", version="1.0.0")


class Product(BaseModel):
    sku: str
    name: str
    available: int


class ProductList(BaseModel):
    products: list[Product]


class ReservationRequest(BaseModel):
    sku: str
    quantity: int = Field(ge=1, le=100)


class Reservation(BaseModel):
    sku: str
    quantity: int
    remaining: int


# Synthetic accounts and stock, reset whenever the server restarts.
ACCOUNTS = {"demo-north": "north", "demo-south": "south", "demo-guest": None}
CATALOGUES = {
    "north": {
        "LAMP-01": Product(sku="LAMP-01", name="Desk lamp", available=12),
        "DESK-02": Product(sku="DESK-02", name="Standing desk", available=0),
    },
    "south": {
        "CHAIR-03": Product(sku="CHAIR-03", name="Office chair", available=7),
    },
}

bearer = HTTPBearer(auto_error=False)


def current_catalogue(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
) -> dict[str, Product]:
    if credentials is None or credentials.credentials not in ACCOUNTS:
        raise HTTPException(401, "Sign in required", headers={"WWW-Authenticate": "Bearer"})
    account = ACCOUNTS[credentials.credentials]
    if account is None:
        raise HTTPException(403, "No access to inventory")
    return CATALOGUES[account]


Catalogue = Annotated[dict[str, Product], Depends(current_catalogue)]


@app.get("/products", operation_id="list_products")
def list_products(
    catalogue: Catalogue,
    search: Annotated[str | None, Query(max_length=100)] = None,
    in_stock: bool = False,
) -> ProductList:
    """List products available to the signed-in customer."""
    return ProductList(
        products=[
            product
            for product in catalogue.values()
            if (not search or search.lower() in product.name.lower())
            and (not in_stock or product.available > 0)
        ]
    )


@app.get("/products/{sku}", operation_id="get_product")
def get_product(sku: str, catalogue: Catalogue) -> Product:
    """Get current availability for one product."""
    if sku not in catalogue:
        raise HTTPException(404, "Product not found")
    return catalogue[sku]


@app.post("/reservations", operation_id="create_reservation", status_code=201)
def create_reservation(request: ReservationRequest, catalogue: Catalogue) -> Reservation:
    """Reserve stock for the signed-in customer."""
    product = catalogue.get(request.sku)
    if product is None:
        raise HTTPException(404, "Product not found")
    if product.available < request.quantity:
        raise HTTPException(409, "Not enough stock")
    product.available -= request.quantity
    return Reservation(sku=product.sku, quantity=request.quantity, remaining=product.available)
