ALTER TYPE "CustomerVoucherSource" ADD VALUE 'DIRECT';

ALTER TABLE "CustomerVoucher"
  DROP CONSTRAINT "CustomerVoucher_source_check",
  ADD CONSTRAINT "CustomerVoucher_source_check" CHECK (
    ("source" = 'CLAIM' AND "sourceKey" = 'CLAIM:' || "customerId" AND "sourceOrderId" IS NULL AND "issuedById" IS NULL)
    OR ("source" = 'GIFT' AND "sourceKey" = 'GIFT:' || "sourceOrderId" AND "sourceOrderId" IS NOT NULL AND "issuedById" IS NOT NULL AND "reason" IS NOT NULL AND length(trim("reason")) >= 2)
    OR ("source"::text = 'DIRECT' AND "sourceKey" = 'DIRECT:' || "customerId" AND "sourceOrderId" IS NULL AND "issuedById" IS NOT NULL AND "reason" IS NOT NULL AND length(trim("reason")) >= 2)
  );
