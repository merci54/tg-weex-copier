-- CreateEnum
CREATE TYPE "Side" AS ENUM ('LONG', 'SHORT');

-- CreateEnum
CREATE TYPE "SignalStatus" AS ENUM ('NEW', 'SKIPPED', 'OPENED', 'FAILED');

-- CreateEnum
CREATE TYPE "PositionStatus" AS ENUM ('PENDING', 'OPEN', 'TP1_HIT', 'CLOSED', 'CANCELLED', 'FAILED');

-- CreateEnum
CREATE TYPE "OrderKind" AS ENUM ('ENTRY', 'STOP_LOSS', 'TAKE_PROFIT', 'CLOSE');

-- CreateTable
CREATE TABLE "channels" (
    "id" SERIAL NOT NULL,
    "tg_id" BIGINT NOT NULL,
    "username" TEXT,
    "title" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "take_split" JSONB,
    "breakeven_after_tp1" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "raw_messages" (
    "id" SERIAL NOT NULL,
    "channel_id" INTEGER NOT NULL,
    "message_id" BIGINT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "text" TEXT NOT NULL,
    "posted_at" TIMESTAMPTZ NOT NULL,
    "edited_at" TIMESTAMPTZ,
    "received_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "raw_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signals" (
    "id" SERIAL NOT NULL,
    "channel_id" INTEGER NOT NULL,
    "message_id" BIGINT NOT NULL,
    "symbol" TEXT NOT NULL,
    "side" "Side" NOT NULL,
    "entry" DECIMAL(20,8),
    "stop" DECIMAL(20,8) NOT NULL,
    "targets" JSONB NOT NULL,
    "status" "SignalStatus" NOT NULL DEFAULT 'NEW',
    "skip_reason" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "positions" (
    "id" SERIAL NOT NULL,
    "signal_id" INTEGER NOT NULL,
    "symbol" TEXT NOT NULL,
    "side" "Side" NOT NULL,
    "qty" DECIMAL(28,10) NOT NULL,
    "remaining_qty" DECIMAL(28,10) NOT NULL,
    "entry_price" DECIMAL(20,8),
    "stop_price" DECIMAL(20,8) NOT NULL,
    "leverage" INTEGER NOT NULL,
    "risk_usd" DECIMAL(20,8) NOT NULL,
    "status" "PositionStatus" NOT NULL DEFAULT 'PENDING',
    "dry_run" BOOLEAN NOT NULL,
    "entry_order_id" TEXT,
    "sl_order_id" TEXT,
    "pnl_usd" DECIMAL(20,8),
    "result_r" DECIMAL(10,4),
    "opened_at" TIMESTAMPTZ,
    "closed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "positions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" SERIAL NOT NULL,
    "position_id" INTEGER NOT NULL,
    "kind" "OrderKind" NOT NULL,
    "exchange_order_id" TEXT,
    "client_order_id" TEXT NOT NULL,
    "price" DECIMAL(20,8),
    "qty" DECIMAL(28,10) NOT NULL,
    "status" TEXT NOT NULL,
    "raw" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settings" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "settings_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "channels_tg_id_key" ON "channels"("tg_id");

-- CreateIndex
CREATE UNIQUE INDEX "raw_messages_channel_id_message_id_version_key" ON "raw_messages"("channel_id", "message_id", "version");

-- CreateIndex
CREATE INDEX "signals_channel_id_created_at_idx" ON "signals"("channel_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "signals_channel_id_message_id_key" ON "signals"("channel_id", "message_id");

-- CreateIndex
CREATE UNIQUE INDEX "positions_signal_id_key" ON "positions"("signal_id");

-- CreateIndex
CREATE INDEX "positions_status_idx" ON "positions"("status");

-- CreateIndex
CREATE UNIQUE INDEX "orders_client_order_id_key" ON "orders"("client_order_id");

-- AddForeignKey
ALTER TABLE "raw_messages" ADD CONSTRAINT "raw_messages_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "signals" ADD CONSTRAINT "signals_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "positions" ADD CONSTRAINT "positions_signal_id_fkey" FOREIGN KEY ("signal_id") REFERENCES "signals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_position_id_fkey" FOREIGN KEY ("position_id") REFERENCES "positions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
