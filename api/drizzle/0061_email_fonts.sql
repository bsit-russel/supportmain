CREATE TABLE "mail_fonts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"name" text NOT NULL,
	"style" text DEFAULT 'sans' NOT NULL,
	"format" text NOT NULL,
	"file_key" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"licence_note" text,
	"uploaded_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mail_fonts_style_check" CHECK ("mail_fonts"."style" IN ('sans', 'serif', 'mono')),
	CONSTRAINT "mail_fonts_format_check" CHECK ("mail_fonts"."format" IN ('woff2', 'woff', 'ttf', 'otf'))
);
--> statement-breakpoint
ALTER TABLE "mail_outbox" ADD COLUMN "body_html" text;--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "reply_font_id" uuid;--> statement-breakpoint
ALTER TABLE "mail_fonts" ADD CONSTRAINT "mail_fonts_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_fonts" ADD CONSTRAINT "mail_fonts_user_fk" FOREIGN KEY ("organisation_id","uploaded_by_user_id") REFERENCES "public"."users"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mail_fonts_name_unique" ON "mail_fonts" USING btree ("organisation_id",lower("name"));--> statement-breakpoint
ALTER TABLE mail_fonts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE mail_fonts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organisation_isolation ON mail_fonts
  USING (organisation_id = app_organisation_id()) WITH CHECK (organisation_id = app_organisation_id());
--> statement-breakpoint
-- The signature and automatic reply are HTML from now on: turn the plain text saved before into HTML.
UPDATE mail_settings SET
  signature = replace(replace(replace(replace(replace(signature, '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), E'\r', ''), E'\n', '<br>')
  WHERE signature IS NOT NULL;
--> statement-breakpoint
UPDATE mail_settings SET
  auto_reply_body = replace(replace(replace(replace(replace(auto_reply_body, '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), E'\r', ''), E'\n', '<br>')
  WHERE auto_reply_body IS NOT NULL;
