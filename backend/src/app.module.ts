import { Module } from '@nestjs/common';
import { DatabaseModule } from './database/database.module';
import { HealthController } from './health/health.controller';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [DatabaseModule, WebhooksModule],
  controllers: [HealthController],
})
export class AppModule {}
