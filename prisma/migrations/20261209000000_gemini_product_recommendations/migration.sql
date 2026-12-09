CREATE TYPE "RecommendationGeminiStatus" AS ENUM ('NOT_ATTEMPTED', 'ATTEMPTED', 'USED');

ALTER TABLE "RecommendationExposure"
ADD COLUMN "geminiStatus" "RecommendationGeminiStatus" NOT NULL DEFAULT 'NOT_ATTEMPTED';

CREATE INDEX "RecommendationExposure_geminiStatus_createdAt_idx"
ON "RecommendationExposure"("geminiStatus", "createdAt");
