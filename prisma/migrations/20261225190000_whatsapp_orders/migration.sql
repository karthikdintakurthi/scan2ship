-- CreateTable
CREATE TABLE "public"."whatsapp_settings" (
    "clientId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "automatic" BOOLEAN NOT NULL DEFAULT false,
    "allowCod" BOOLEAN NOT NULL DEFAULT false,
    "pickup" TEXT,
    "courier" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_settings_pkey" PRIMARY KEY ("clientId")
);

-- CreateTable
CREATE TABLE "public"."whatsapp_senders" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "identity" TEXT,
    "verifiedPhone" TEXT,
    "challenge" TEXT,
    "expires" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "automatic" BOOLEAN NOT NULL DEFAULT false,
    "pickup" TEXT,
    "courier" TEXT,
    "lastInbound" TIMESTAMP(3),

    CONSTRAINT "whatsapp_senders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."whatsapp_order_requests" (
    "id" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "details" TEXT NOT NULL,
    "missing" TEXT[],
    "version" INTEGER NOT NULL DEFAULT 1,
    "orderId" INTEGER,
    "charged" BOOLEAN NOT NULL DEFAULT false,
    "expires" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_order_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."whatsapp_messages" (
    "id" SERIAL NOT NULL,
    "key" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "requestId" TEXT,
    "direction" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "metaId" TEXT,
    "contextId" TEXT,
    "state" TEXT NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_senders_identity_key" ON "public"."whatsapp_senders"("identity");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_senders_verifiedPhone_key" ON "public"."whatsapp_senders"("verifiedPhone");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_senders_challenge_key" ON "public"."whatsapp_senders"("challenge");

-- CreateIndex
CREATE INDEX "whatsapp_senders_clientId_userId_idx" ON "public"."whatsapp_senders"("clientId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_order_requests_orderId_key" ON "public"."whatsapp_order_requests"("orderId");

-- CreateIndex
CREATE INDEX "whatsapp_order_requests_senderId_status_idx" ON "public"."whatsapp_order_requests"("senderId", "status");

-- CreateIndex
CREATE INDEX "whatsapp_order_requests_clientId_updatedAt_idx" ON "public"."whatsapp_order_requests"("clientId", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_messages_key_key" ON "public"."whatsapp_messages"("key");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_messages_metaId_key" ON "public"."whatsapp_messages"("metaId");

-- CreateIndex
CREATE INDEX "whatsapp_messages_state_availableAt_idx" ON "public"."whatsapp_messages"("state", "availableAt");

-- CreateIndex
CREATE INDEX "whatsapp_messages_senderId_id_idx" ON "public"."whatsapp_messages"("senderId", "id");

-- CreateIndex
CREATE INDEX "whatsapp_messages_requestId_idx" ON "public"."whatsapp_messages"("requestId");

-- AddForeignKey
ALTER TABLE "public"."whatsapp_senders" ADD CONSTRAINT "whatsapp_senders_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "public"."whatsapp_settings"("clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."whatsapp_order_requests" ADD CONSTRAINT "whatsapp_order_requests_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "public"."whatsapp_senders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "public"."whatsapp_senders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "public"."whatsapp_order_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;
