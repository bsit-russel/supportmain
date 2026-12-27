ALTER TABLE "mail_messages" DROP CONSTRAINT "mail_messages_kind";--> statement-breakpoint
ALTER TABLE "mail_outbox" DROP CONSTRAINT "mail_outbox_kind";--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "scan_status" text DEFAULT 'clean' NOT NULL;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "scan_tries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "resolved_note_body" text;--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "feedback_url" text;--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "no_response_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "no_response_subject" text;--> statement-breakpoint
ALTER TABLE "mail_settings" ADD COLUMN "no_response_body" text;--> statement-breakpoint
ALTER TABLE "tree_nodes" ADD COLUMN "signature" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "signature" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_scan_status" CHECK ("attachments"."scan_status" IN ('clean', 'pending', 'removed'));--> statement-breakpoint
ALTER TABLE "mail_messages" ADD CONSTRAINT "mail_messages_kind" CHECK ("mail_messages"."kind" IN ('message', 'auto_reply', 'closing', 'ignored'));--> statement-breakpoint
ALTER TABLE "mail_outbox" ADD CONSTRAINT "mail_outbox_kind" CHECK ("mail_outbox"."kind" IN ('reply', 'auto_reply', 'closing'));--> statement-breakpoint
-- Attachments stay append-only, except that the virus scan may settle a file's status.
GRANT UPDATE ("scan_status", "scan_tries") ON "attachments" TO supportmain_app;
