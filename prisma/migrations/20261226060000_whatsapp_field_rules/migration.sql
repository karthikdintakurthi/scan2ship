ALTER TABLE "public"."whatsapp_settings"
    ADD COLUMN "fieldRules" JSONB NOT NULL DEFAULT '{}',
    ADD COLUMN "preventDuplicateReferences" BOOLEAN NOT NULL DEFAULT false;
