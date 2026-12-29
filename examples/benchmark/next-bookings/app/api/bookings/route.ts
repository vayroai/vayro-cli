import { upcomingBookings } from "../../../lib/bookings";
import { requireCustomer } from "../../../lib/session";

export async function GET(request: Request) {
  const customer = requireCustomer(request);
  if (customer instanceof Response) return customer;
  return Response.json({ bookings: upcomingBookings(customer.id) });
}
