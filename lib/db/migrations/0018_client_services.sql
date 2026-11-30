ALTER TABLE "client_authorizations" DROP CONSTRAINT "client_authorizations_service_check";--> statement-breakpoint
ALTER TABLE "billing_codes" DROP CONSTRAINT "billing_codes_service_check";--> statement-breakpoint
ALTER TABLE "client_authorizations" ADD COLUMN "scheduled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "client_authorizations" ADD COLUMN "scheduled_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "client_authorizations" ADD CONSTRAINT "client_authorizations_scheduled_by_user_id_users_id_fk" FOREIGN KEY ("scheduled_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_authorizations" ADD CONSTRAINT "client_authorizations_service_check" CHECK ("client_authorizations"."service" in ('SCC', 'Job_Coaching', 'Job_Development', 'Day_Habilitation', 'Early_Intervention', 'NMT', 'Other'));--> statement-breakpoint
ALTER TABLE "billing_codes" ADD CONSTRAINT "billing_codes_service_check" CHECK ("billing_codes"."service" in ('SCC', 'Job_Coaching', 'Job_Development', 'Day_Habilitation', 'Early_Intervention', 'NMT', 'Other'));