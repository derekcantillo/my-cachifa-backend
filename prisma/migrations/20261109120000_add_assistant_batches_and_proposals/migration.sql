-- CreateEnum
CREATE TYPE "AssistantBatchSource" AS ENUM ('CHAT', 'EVALUATE', 'WHATSAPP');
-- CreateEnum
CREATE TYPE "AssistantBatchStatus" AS ENUM ('DRAFT', 'IN_REVIEW', 'APPLYING', 'APPLIED', 'PARTIALLY_APPLIED', 'FAILED', 'ROLLING_BACK', 'ROLLED_BACK', 'DISCARDED', 'EXPIRED');
-- CreateEnum
CREATE TYPE "AssistantProposalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'APPLIED', 'FAILED', 'REVERTED', 'REVERT_CONFLICT', 'SKIPPED');
-- CreateTable
CREATE TABLE "assistant_batches" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "source" "AssistantBatchSource" NOT NULL,
    "status" "AssistantBatchStatus" NOT NULL DEFAULT 'DRAFT',
    "title" TEXT NOT NULL,
    "scope" JSONB NOT NULL,
    "conversation_id" TEXT,
    "backup_ref" JSONB,
    "verification" JSONB,
    "applied_at" TIMESTAMP(3),
    "rolled_back_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "assistant_batches_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "assistant_proposals" (
    "id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "status" "AssistantProposalStatus" NOT NULL DEFAULT 'PENDING',
    "payload" JSONB NOT NULL,
    "preview" JSONB NOT NULL,
    "before" JSONB,
    "target_id" TEXT,
    "target_updated_at" TIMESTAMP(3),
    "inverse" JSONB,
    "apply_order" INTEGER,
    "reason" TEXT,
    "origin" TEXT NOT NULL,
    "error" JSONB,
    "applied_at" TIMESTAMP(3),
    "reverted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "assistant_proposals_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "assistant_batches_user_id_created_at_idx" ON "assistant_batches"("user_id", "created_at");
-- CreateIndex
CREATE INDEX "assistant_batches_conversation_id_idx" ON "assistant_batches"("conversation_id");
-- CreateIndex
CREATE INDEX "assistant_proposals_target_id_idx" ON "assistant_proposals"("target_id");
-- CreateIndex
CREATE UNIQUE INDEX "assistant_proposals_batch_id_seq_key" ON "assistant_proposals"("batch_id", "seq");
-- AddForeignKey
ALTER TABLE "assistant_batches" ADD CONSTRAINT "assistant_batches_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "assistant_proposals" ADD CONSTRAINT "assistant_proposals_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "assistant_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
