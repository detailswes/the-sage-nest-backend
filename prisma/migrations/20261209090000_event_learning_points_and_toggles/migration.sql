-- Events: "what you will learn" points (up to 6 heading/description pairs, stored as a JSON
-- array) and the Baby welcome / Stroller access switches (off by default). Mirrored on the
-- edit-draft table so an approved event's edits stay in review until an admin approves them.
ALTER TABLE "Service"
  ADD COLUMN "learning_points" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "baby_welcome" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "stroller_access" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "service_drafts"
  ADD COLUMN "learning_points" JSONB,
  ADD COLUMN "baby_welcome" BOOLEAN,
  ADD COLUMN "stroller_access" BOOLEAN;
