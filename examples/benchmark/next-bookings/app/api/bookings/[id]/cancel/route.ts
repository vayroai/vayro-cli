import { cancelBooking } from "../../../../../lib/bookings";
import { requireCustomer } from "../../../../../lib/session";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const customer = requireCustomer(request);
  if (customer instanceof Response) return customer;
  const booking = cancelBooking(customer.id, (await params).id);
  return booking
    ? Response.json({ booking })
    : Response.json({ error: "Booking not found" }, { status: 404 });
}
