-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "paymentMethodSavedAt" TIMESTAMP(3),
ADD COLUMN     "stripeTestClockId" TEXT;

-- AlterTable
ALTER TABLE "Shipment" ADD COLUMN     "billingPeriodEnd" TIMESTAMP(3),
ADD COLUMN     "billingPeriodStart" TIMESTAMP(3),
ADD COLUMN     "stripeSubscriptionId" TEXT;

-- AlterTable
ALTER TABLE "Outbox" ADD COLUMN     "firstAttemptAt" TIMESTAMP(3),
ADD COLUMN     "meterTimestamp" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "amountPaidCents" INTEGER,
ADD COLUMN     "amountRemainingCents" INTEGER,
ADD COLUMN     "reconciledAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "Customer_stripeTestClockId_key" ON "Customer"("stripeTestClockId");

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_stripeSubscriptionId_key" ON "Shipment"("stripeSubscriptionId");
