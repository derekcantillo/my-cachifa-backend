-- CreateEnum
CREATE TYPE "AssistantMemoryKind" AS ENUM ('PROFILE', 'FACT', 'PREFERENCE');
-- CreateEnum
CREATE TYPE "AssistantMemoryStatus" AS ENUM ('PROPOSED', 'ACTIVE', 'ARCHIVED');
-- CreateTable
CREATE TABLE "assistant_memory" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" "AssistantMemoryKind" NOT NULL,
    "text" TEXT NOT NULL,
    "status" "AssistantMemoryStatus" NOT NULL DEFAULT 'ACTIVE',
    "origin" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "assistant_memory_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "assistant_memory_user_id_status_idx" ON "assistant_memory"("user_id", "status");
-- AddForeignKey
ALTER TABLE "assistant_memory" ADD CONSTRAINT "assistant_memory_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
