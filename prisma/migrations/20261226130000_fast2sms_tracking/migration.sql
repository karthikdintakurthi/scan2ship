BEGIN;
CREATE TABLE public.fast2sms_settings (
    id INTEGER NOT NULL DEFAULT 1 PRIMARY KEY CHECK (id = 1),
    credential TEXT,
    enabled BOOLEAN NOT NULL DEFAULT false,
    generation TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CHECK (NOT enabled OR credential IS NOT NULL)
);

CREATE TABLE public.fast2sms_notifications (
    "orderId" INTEGER PRIMARY KEY,
    "clientId" TEXT NOT NULL,
    generation TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    "requestId" TEXT,
    reason TEXT,
    "dueAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "fast2sms_notifications_state_dueAt_idx"
    ON public.fast2sms_notifications (state, "dueAt");
CREATE INDEX "fast2sms_notifications_createdAt_idx"
    ON public.fast2sms_notifications ("createdAt");

-- Record first assignment in the same transaction as the order. Never backfill
-- previously tracked orders on activation, status refresh or unrelated edits.
CREATE FUNCTION public.enqueue_fast2sms_tracking() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    placeholder CONSTANT text := '^(pending|none|n/?a|null|undefined|0+)$';
BEGIN
    IF coalesce(nullif(btrim(NEW.tracking_id), ''), btrim(NEW.delhivery_waybill_number)) ~* placeholder THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND coalesce(nullif(btrim(OLD.tracking_id), ''),
        nullif(btrim(OLD.delhivery_waybill_number), '')) !~* placeholder THEN
        RETURN NEW;
    END IF;
    INSERT INTO public.fast2sms_notifications ("orderId", "clientId", generation)
    SELECT NEW.id, NEW."clientId", generation FROM public.fast2sms_settings
    WHERE id = 1 AND enabled
    ON CONFLICT ("orderId") DO NOTHING;
    RETURN NEW;
EXCEPTION WHEN OTHERS THEN
    -- A notification storage fault must not invalidate an already booked shipment.
    RAISE WARNING 'Could not queue Fast2SMS notification (%)', SQLSTATE;
    RETURN NEW;
END;
$$;

CREATE TRIGGER fast2sms_first_tracking
AFTER INSERT OR UPDATE OF tracking_id, delhivery_waybill_number ON public.orders
FOR EACH ROW WHEN (nullif(btrim(NEW.tracking_id), '') IS NOT NULL OR
                   nullif(btrim(NEW.delhivery_waybill_number), '') IS NOT NULL)
EXECUTE FUNCTION public.enqueue_fast2sms_tracking();
COMMIT;
