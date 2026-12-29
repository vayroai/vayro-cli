export type Booking = {
  id: string;
  customerId: string;
  service: string;
  startsAt: string;
  status: "confirmed" | "cancelled";
};

const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

// Synthetic records, reset whenever the server restarts.
const bookings: Booking[] = [
  { id: "bk_101", customerId: "cus_ana", service: "Haircut", startsAt: inDays(2), status: "confirmed" },
  { id: "bk_102", customerId: "cus_ana", service: "Colour consultation", startsAt: inDays(9), status: "confirmed" },
  { id: "bk_103", customerId: "cus_ana", service: "Haircut", startsAt: inDays(-30), status: "confirmed" },
  { id: "bk_201", customerId: "cus_ben", service: "Beard trim", startsAt: inDays(4), status: "confirmed" },
];

export function upcomingBookings(customerId: string): Booking[] {
  const now = new Date().toISOString();
  return bookings
    .filter((b) => b.customerId === customerId && b.status === "confirmed" && b.startsAt > now)
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

export function findBooking(customerId: string, id: string): Booking | undefined {
  return bookings.find((b) => b.customerId === customerId && b.id === id);
}

export function cancelBooking(customerId: string, id: string): Booking | undefined {
  const booking = findBooking(customerId, id);
  if (booking) booking.status = "cancelled";
  return booking;
}
