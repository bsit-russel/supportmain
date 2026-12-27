ALTER TABLE "theme_settings" ALTER COLUMN "accent" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "theme_settings" ADD COLUMN "light_page" text;--> statement-breakpoint
ALTER TABLE "theme_settings" ADD COLUMN "light_card" text;--> statement-breakpoint
ALTER TABLE "theme_settings" ADD COLUMN "dark_page" text;--> statement-breakpoint
ALTER TABLE "theme_settings" ADD COLUMN "dark_card" text;--> statement-breakpoint
ALTER TABLE "theme_settings" ADD CONSTRAINT "theme_settings_light_page_check" CHECK ("theme_settings"."light_page" ~ '^#[0-9a-fA-F]{6}$');--> statement-breakpoint
ALTER TABLE "theme_settings" ADD CONSTRAINT "theme_settings_light_card_check" CHECK ("theme_settings"."light_card" ~ '^#[0-9a-fA-F]{6}$');--> statement-breakpoint
ALTER TABLE "theme_settings" ADD CONSTRAINT "theme_settings_dark_page_check" CHECK ("theme_settings"."dark_page" ~ '^#[0-9a-fA-F]{6}$');--> statement-breakpoint
ALTER TABLE "theme_settings" ADD CONSTRAINT "theme_settings_dark_card_check" CHECK ("theme_settings"."dark_card" ~ '^#[0-9a-fA-F]{6}$');