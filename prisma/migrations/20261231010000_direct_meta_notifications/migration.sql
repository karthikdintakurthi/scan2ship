BEGIN;
-- Existing and in-flight alerts retain the current provider and generation.
ALTER TABLE public.fast2sms_settings
  ADD COLUMN provider TEXT NOT NULL DEFAULT 'fast2sms',
  DROP CONSTRAINT IF EXISTS fast2sms_settings_check,
  ADD CONSTRAINT shipment_provider_check CHECK (provider IN ('fast2sms', 'meta')),
  ADD CONSTRAINT shipment_credential_check CHECK (NOT enabled OR provider = 'meta' OR credential IS NOT NULL);

-- Correlate signed callbacks even if they arrive before the send response.
-- Store a digest of the WhatsApp ID, never the recipient, OTP or payload.
CREATE TABLE public.whatsapp_template_receipts (
  id TEXT PRIMARY KEY,
  kind TEXT,
  state TEXT NOT NULL,
  reason TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "whatsapp_template_receipts_createdAt_idx" ON public.whatsapp_template_receipts ("createdAt");
CREATE INDEX "fast2sms_notifications_requestId_idx" ON public.fast2sms_notifications ("requestId");
COMMIT;
