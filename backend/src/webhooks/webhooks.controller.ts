import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { CreateWebhookDto } from './dto/create-webhook.dto';
import { WebhooksService } from './webhooks.service';

@Controller()
export class WebhooksController {
  constructor(private readonly webhooksService: WebhooksService) {}

  @Post('webhooks')
  @HttpCode(HttpStatus.ACCEPTED)
  async ingestWebhook(@Body() dto: CreateWebhookDto) {
    return this.webhooksService.ingestWebhook(dto);
  }

  @Get('webhooks')
  async listWebhooks(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.webhooksService.listWebhooks({
      status,
      search,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
      offset: offset ? Number.parseInt(offset, 10) : undefined,
    });
  }

  @Get('webhooks/:eventId')
  async getWebhook(@Param('eventId') eventId: string) {
    return this.webhooksService.getWebhookByEventId(eventId);
  }

  @Post('webhooks/:eventId/retry')
  @HttpCode(HttpStatus.OK)
  async manualRetry(@Param('eventId') eventId: string) {
    return this.webhooksService.manualRetry(eventId);
  }

  @Get('processed-orders')
  async listProcessedOrders(@Query('limit') limit?: string) {
    return this.webhooksService.listProcessedOrders(
      limit ? Number.parseInt(limit, 10) : undefined,
    );
  }
}
