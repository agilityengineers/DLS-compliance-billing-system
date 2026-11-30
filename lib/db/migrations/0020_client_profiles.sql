CREATE TABLE "client_profile_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"recipient_name" text NOT NULL,
	"recipient_email" text NOT NULL,
	"recipient_role" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"opened_at" timestamp with time zone,
	"failed_checks" integer DEFAULT 0 NOT NULL,
	"closed_at" timestamp with time zone,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_profile_reviews_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "client_profile_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"version_number" integer NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"content" jsonb NOT NULL,
	"snapshot" jsonb,
	"created_by_user_id" uuid,
	"sent_at" timestamp with time zone,
	"sent_by_user_id" uuid,
	"sent_to_name" text,
	"sent_to_role" text,
	"responded_at" timestamp with time zone,
	"change_request" text,
	"approval_method" text,
	"approved_by_name" text,
	"approved_by_role" text,
	"client_acknowledged" boolean,
	"witnessed_by_user_id" uuid,
	"signed_file_id" uuid,
	"approval_ip" text,
	"approval_user_agent" text,
	"approved_content_hash" text,
	"review_due_on" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_profile_versions_status_check" CHECK ("client_profile_versions"."status" in ('draft', 'sent', 'changes_requested', 'approved')),
	CONSTRAINT "client_profile_versions_method_check" CHECK ("client_profile_versions"."approval_method" is null or "client_profile_versions"."approval_method" in ('link', 'in_person', 'paper')),
	CONSTRAINT "client_profile_versions_approval_check" CHECK ("client_profile_versions"."status" <> 'approved' or ("client_profile_versions"."approved_by_name" is not null and "client_profile_versions"."approval_method" is not null and "client_profile_versions"."responded_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "client_profile_reviews" ADD CONSTRAINT "client_profile_reviews_version_id_client_profile_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."client_profile_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_profile_reviews" ADD CONSTRAINT "client_profile_reviews_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_profile_versions" ADD CONSTRAINT "client_profile_versions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_profile_versions" ADD CONSTRAINT "client_profile_versions_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_profile_versions" ADD CONSTRAINT "client_profile_versions_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_profile_versions" ADD CONSTRAINT "client_profile_versions_sent_by_user_id_users_id_fk" FOREIGN KEY ("sent_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_profile_versions" ADD CONSTRAINT "client_profile_versions_witnessed_by_user_id_users_id_fk" FOREIGN KEY ("witnessed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_profile_versions" ADD CONSTRAINT "client_profile_versions_signed_file_id_client_files_id_fk" FOREIGN KEY ("signed_file_id") REFERENCES "public"."client_files"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_client_profile_reviews_version" ON "client_profile_reviews" USING btree ("version_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_client_profile_versions_number" ON "client_profile_versions" USING btree ("client_id","version_number");--> statement-breakpoint
CREATE INDEX "idx_client_profile_versions_org_status" ON "client_profile_versions" USING btree ("org_id","status");