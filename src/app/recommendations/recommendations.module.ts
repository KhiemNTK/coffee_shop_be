import { Module } from '@nestjs/common';
import { RecommendationsController } from './recommendations.controller';
import { GeminiProductRecommendationsService } from './gemini-product-recommendations.service';
import { RecommendationsService } from './recommendations.service';

@Module({
  controllers: [RecommendationsController],
  providers: [RecommendationsService, GeminiProductRecommendationsService],
})
export class RecommendationsModule {}
