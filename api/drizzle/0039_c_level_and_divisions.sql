ALTER TYPE "public"."node_kind" ADD VALUE 'division' BEFORE 'department';--> statement-breakpoint
ALTER TYPE "public"."role_name" ADD VALUE 'c_level' BEFORE 'lead';--> statement-breakpoint
ALTER TYPE "public"."role_name" ADD VALUE 'executive' BEFORE 'lead';--> statement-breakpoint
ALTER TABLE "idle_timeouts" DROP CONSTRAINT "idle_timeouts_role";--> statement-breakpoint
ALTER TABLE "role_grants" DROP CONSTRAINT "role_grants_node_matches_role";--> statement-breakpoint
ALTER TABLE "idle_timeouts" ADD CONSTRAINT "idle_timeouts_role" CHECK ("idle_timeouts"."role" IN ('global_admin', 'c_level', 'executive', 'lead', 'team_lead', 'coordinator', 'member'));--> statement-breakpoint
ALTER TABLE "role_grants" ADD CONSTRAINT "role_grants_node_matches_role" CHECK (("role_grants"."role"::text IN ('global_admin', 'c_level')) = ("role_grants"."node_id" IS NULL));