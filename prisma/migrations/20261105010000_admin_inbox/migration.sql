-- AlterTable
ALTER TABLE "AlertSettings" ADD COLUMN     "pendingReminderMinutes" INTEGER NOT NULL DEFAULT 15;

-- CreateTable
CREATE TABLE "AdminInboxState" (
    "userId" TEXT NOT NULL,
    "lastReadAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdminInboxState_pkey" PRIMARY KEY ("userId")
);
