export type Customer = { id: string; name: string; canViewBookings: boolean };

// Synthetic accounts for local use.
const sessions = new Map<string, Customer>([
  ["demo-ana", { id: "cus_ana", name: "Ana Example", canViewBookings: true }],
  ["demo-ben", { id: "cus_ben", name: "Ben Example", canViewBookings: true }],
  ["demo-cleo", { id: "cus_cleo", name: "Cleo Example", canViewBookings: false }],
]);

/** Returns the signed-in customer, or the response to send instead. */
export function requireCustomer(request: Request): Customer | Response {
  const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const customer = token ? sessions.get(token) : undefined;
  if (!customer) {
    return Response.json(
      { error: "Sign in required" },
      { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
    );
  }
  if (!customer.canViewBookings) {
    return Response.json({ error: "No access to bookings" }, { status: 403 });
  }
  return customer;
}
