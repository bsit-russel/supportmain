CREATE TABLE "canned_responses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"owner_user_id" uuid,
	"title" "citext" NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "canned_responses_title_not_blank" CHECK (length(btrim("canned_responses"."title"::text)) > 0),
	CONSTRAINT "canned_responses_body_not_blank" CHECK (length(btrim("canned_responses"."body")) > 0)
);
--> statement-breakpoint
ALTER TABLE "canned_responses" ADD CONSTRAINT "canned_responses_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "canned_responses" ADD CONSTRAINT "canned_responses_owner_fk" FOREIGN KEY ("organisation_id","owner_user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "canned_responses_shared_title_unique" ON "canned_responses" USING btree ("organisation_id","title") WHERE "canned_responses"."owner_user_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "canned_responses_own_title_unique" ON "canned_responses" USING btree ("organisation_id","owner_user_id","title") WHERE "canned_responses"."owner_user_id" IS NOT NULL;