CREATE TYPE "public"."reference_prefix" AS ENUM('T', 'K');--> statement-breakpoint
CREATE TABLE "reference_counters" (
	"organisation_id" uuid NOT NULL,
	"prefix" "reference_prefix" NOT NULL,
	"last_number" integer NOT NULL,
	CONSTRAINT "reference_counters_organisation_id_prefix_pk" PRIMARY KEY("organisation_id","prefix")
);
--> statement-breakpoint
CREATE TABLE "work_item_references" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"prefix" "reference_prefix" NOT NULL,
	"number" integer NOT NULL,
	"work_item_id" uuid NOT NULL,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_item_references_unique" UNIQUE("organisation_id","prefix","number"),
	CONSTRAINT "work_item_references_number_positive" CHECK ("work_item_references"."number" > 0)
);
--> statement-breakpoint
ALTER TABLE "reference_counters" ADD CONSTRAINT "reference_counters_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_references" ADD CONSTRAINT "work_item_references_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_references" ADD CONSTRAINT "work_item_references_work_item_fk" FOREIGN KEY ("organisation_id","work_item_id") REFERENCES "public"."work_items"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "work_item_references_one_current" ON "work_item_references" USING btree ("work_item_id") WHERE "work_item_references"."is_current";