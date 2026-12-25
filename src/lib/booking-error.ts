// A carrier adapter may throw this only when it knows no shipment was created.
// Timeouts, ambiguous responses and storage failures must keep the booking claim.
export class BookingError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}
