// A full event is closed automatically (is_active=false) when its last seat is
// booked. A cancellation may reopen it — but only then. An event the expert
// switched off by hand must stay off when someone cancels.
//
// `stillBookedCount` is the live booking count AFTER the cancelling booking was
// removed from it. The event was full before that cancellation exactly when
// that count is now capacity - 1.
function shouldReopenAfterCancellation({ isActive, capacity, stillBookedCount }) {
  if (isActive || !capacity) return false;
  return stillBookedCount < capacity && stillBookedCount + 1 >= capacity;
}

module.exports = { shouldReopenAfterCancellation };
