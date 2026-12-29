import { findBooking } from "../../../../lib/bookings";
import { requireCustomer } from "../../../../lib/session";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const customer = requireCustomer(request);
  if (customer instanceof Response) return customer;
  const booking = findBooking(customer.id, (await params).id);
  return booking
    ? Response.json({ booking })
    : Response.json({ error: "Booking not found" }, { status: 404 });
}
