import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiKeyGuard } from '@common/guards/api-key.guard';
import { PeriodQueryDto } from '@modules/financial-periods/dto/period-query.dto';
import {
  ChatService,
  type IChatReply,
  type IConversationResponse,
} from './chat/chat.service';
import { SendMessageDto } from './dto/send-message.dto';
import {
  HealthScoreService,
  type IHealthScoreResponse,
} from './health-score/health-score.service';
import { UsageService, type IUsageResponse } from './usage.service';

/**
 * Assistant, phase 1 (docs/design-ai-assistant.md): thermometer, usage and a
 * read-only chat. Behind the API key like the rest of `api/v1`, with its own
 * limit of 10 requests per minute (B.4).
 */
@UseGuards(ApiKeyGuard)
@Throttle({ default: { ttl: 60_000, limit: 10 } })
@Controller('assistant')
export class AssistantController {
  constructor(
    private readonly healthScore: HealthScoreService,
    private readonly chat: ChatService,
    private readonly usage: UsageService,
  ) {}

  /** D: computed by code, no model. */
  @Get('health-score')
  getHealthScore(
    @Query() query: PeriodQueryDto,
  ): Promise<IHealthScoreResponse> {
    return this.healthScore.getHealthScore(query.periodId);
  }

  @Get('usage')
  getUsage(): Promise<IUsageResponse> {
    return this.usage.getUsage();
  }

  @Post('conversations')
  @HttpCode(HttpStatus.CREATED)
  createConversation(): Promise<IConversationResponse> {
    return this.chat.createConversation();
  }

  @Get('conversations/:id')
  getConversation(@Param('id') id: string): Promise<IConversationResponse> {
    return this.chat.getConversation(id);
  }

  @Post('conversations/:id/messages')
  @HttpCode(HttpStatus.OK)
  sendMessage(
    @Param('id') id: string,
    @Body() dto: SendMessageDto,
  ): Promise<IChatReply> {
    return this.chat.sendMessage(id, dto.text, dto.context ?? {});
  }
}
