CREATE TYPE "public"."ticket_channel" AS ENUM('email', 'portal', 'agent');--> statement-breakpoint
CREATE TYPE "public"."work_item_kind" AS ENUM('ticket', 'task');--> statement-breakpoint
CREATE TYPE "public"."work_item_priority" AS ENUM('low', 'medium', 'high', 'urgent');--> statement-breakpoint
CREATE TYPE "public"."work_item_status" AS ENUM('new', 'open', 'pending', 'on_hold', 'resolved', 'closed_no_response');--> statement-breakpoint
CREATE TABLE "tags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"name" "citext" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tags_org_id_unique" UNIQUE("organisation_id","id"),
	CONSTRAINT "tags_org_name_unique" UNIQUE("organisation_id","name"),
	CONSTRAINT "tags_name_not_blank" CHECK (length(btrim("tags"."name"::text)) > 0)
);
--> statement-breakpoint
CREATE TABLE "ticket_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"name" "citext" NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_types_org_id_unique" UNIQUE("organisation_id","id"),
	CONSTRAINT "ticket_types_org_name_unique" UNIQUE("organisation_id","name")
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"work_item_id" uuid PRIMARY KEY NOT NULL,
	"organisation_id" uuid NOT NULL,
	"type_id" uuid,
	"channel" "ticket_channel" DEFAULT 'agent' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_item_tags" (
	"organisation_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"tag_id" uuid NOT NULL,
	CONSTRAINT "work_item_tags_work_item_id_tag_id_pk" PRIMARY KEY("work_item_id","tag_id")
);
--> statement-breakpoint
CREATE TABLE "work_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"kind" "work_item_kind" NOT NULL,
	"subject" text NOT NULL,
	"status" "work_item_status" DEFAULT 'new' NOT NULL,
	"priority" "work_item_priority" DEFAULT 'medium' NOT NULL,
	"requester_id" uuid,
	"assignee_user_id" uuid,
	"team_node_id" uuid,
	"due_at" timestamp with time zone,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "work_items_org_id_unique" UNIQUE("organisation_id","id"),
	CONSTRAINT "work_items_subject_not_blank" CHECK (length(btrim("work_items"."subject")) > 0),
	CONSTRAINT "work_items_closed_at_matches_status" CHECK (("work_items"."status" IN ('resolved', 'closed_no_response')) = ("work_items"."closed_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "tags" ADD CONSTRAINT "tags_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_types" ADD CONSTRAINT "ticket_types_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_work_item_fk" FOREIGN KEY ("organisation_id","work_item_id") REFERENCES "public"."work_items"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_type_fk" FOREIGN KEY ("organisation_id","type_id") REFERENCES "public"."ticket_types"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_tags" ADD CONSTRAINT "work_item_tags_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_tags" ADD CONSTRAINT "work_item_tags_work_item_fk" FOREIGN KEY ("organisation_id","work_item_id") REFERENCES "public"."work_items"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_tags" ADD CONSTRAINT "work_item_tags_tag_fk" FOREIGN KEY ("organisation_id","tag_id") REFERENCES "public"."tags"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_assignee_fk" FOREIGN KEY ("organisation_id","assignee_user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_team_fk" FOREIGN KEY ("organisation_id","team_node_id") REFERENCES "public"."tree_nodes"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_created_by_fk" FOREIGN KEY ("organisation_id","created_by_user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_item_tags_tag_idx" ON "work_item_tags" USING btree ("organisation_id","tag_id");--> statement-breakpoint
CREATE INDEX "work_items_status_idx" ON "work_items" USING btree ("organisation_id","kind","status");--> statement-breakpoint
CREATE INDEX "work_items_assignee_idx" ON "work_items" USING btree ("organisation_id","assignee_user_id");--> statement-breakpoint
CREATE INDEX "work_items_team_idx" ON "work_items" USING btree ("organisation_id","team_node_id");--> statement-breakpoint
CREATE INDEX "work_items_requester_idx" ON "work_items" USING btree ("organisation_id","requester_id");