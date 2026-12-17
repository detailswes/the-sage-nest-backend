-- Bookings are payment records: deleting a service, expert or user must not delete them.
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_expert_id_fkey";
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_expert_id_fkey" FOREIGN KEY ("expert_id") REFERENCES "Expert"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_parent_id_fkey";
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_service_id_fkey";
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "Service"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
