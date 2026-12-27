CREATE TABLE "backup_files" (
	"organisation_id" uuid NOT NULL,
	"location" text NOT NULL,
	"name" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	CONSTRAINT "backup_files_organisation_id_location_name_pk" PRIMARY KEY("organisation_id","location","name")
);
--> statement-breakpoint
CREATE TABLE "backup_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"state" text DEFAULT 'requested' NOT NULL,
	"step" text DEFAULT '' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"file_name" text,
	"location" text,
	"size_bytes" bigint,
	"copy_state" text DEFAULT 'none' NOT NULL,
	"copy_message" text DEFAULT '' NOT NULL,
	"passphrase_enc" text,
	"requested_by" uuid,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"notified_at" timestamp with time zone,
	"mail_off" boolean DEFAULT false NOT NULL,
	CONSTRAINT "backup_runs_kind" CHECK ("backup_runs"."kind" IN ('backup', 'restore', 'test')),
	CONSTRAINT "backup_runs_state" CHECK ("backup_runs"."state" IN ('requested', 'running', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "backup_settings" (
	"organisation_id" uuid PRIMARY KEY NOT NULL,
	"passphrase_enc" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"run_at" time DEFAULT '01:00' NOT NULL,
	"keep_daily" integer DEFAULT 7 NOT NULL,
	"keep_weekly" integer DEFAULT 4 NOT NULL,
	"target_type" text DEFAULT 'none' NOT NULL,
	"target_path" text,
	"smb_host" text,
	"smb_share" text,
	"smb_folder" text,
	"smb_user" text,
	"smb_password_enc" text,
	"last_scheduled_on" date,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "backup_settings_target" CHECK ("backup_settings"."target_type" IN ('none', 'path', 'smb'))
);
--> statement-breakpoint
ALTER TABLE "backup_files" ADD CONSTRAINT "backup_files_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_runs" ADD CONSTRAINT "backup_runs_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_settings" ADD CONSTRAINT "backup_settings_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backup_runs_recent_idx" ON "backup_runs" USING btree ("organisation_id","requested_at");--> statement-breakpoint
ALTER TABLE backup_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE backup_settings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON backup_settings
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE backup_runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE backup_runs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON backup_runs
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
ALTER TABLE backup_files ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE backup_files FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON backup_files
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
