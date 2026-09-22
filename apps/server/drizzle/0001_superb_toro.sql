ALTER TABLE "doc_replicas" ADD COLUMN "version_vector" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "doc_replicas" ADD COLUMN "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- Backfilled from creation rather than left at the default.
--
-- The column default is `now()`, so without this every replica that ever existed looks
-- as though it was heard from at the moment of the migration. Replica ids are minted per
-- browser tab and never return, so that would hold the collection frontier at zero for a
-- full staleness window after deploying — the feature would be inert for a week and
-- nothing would say why. A replica was certainly alive when it was created, and that is
-- the honest lower bound.
UPDATE "doc_replicas" SET "last_seen_at" = "created_at";--> statement-breakpoint
CREATE INDEX "doc_replicas_last_seen_idx" ON "doc_replicas" USING btree ("document_id","last_seen_at");