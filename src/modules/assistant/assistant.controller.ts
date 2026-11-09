import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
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
import {
  ApplyBatchDto,
  DecideProposalDto,
  ListBatchesQueryDto,
  SendMessageDto,
} from './dto/send-message.dto';
import { ApplyEngineService } from './proposals/apply-engine.service';
import {
  ProposalsService,
  type IBatchDetail,
  type IBatchSummary,
  type IProposalResponse,
} from './proposals/proposals.service';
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
    private readonly proposals: ProposalsService,
    private readonly engine: ApplyEngineService,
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

  // ─── Batches of proposals (phase 2a). Nothing is ever applied by itself. ───

  @Get('batches')
  listBatches(@Query() query: ListBatchesQueryDto): Promise<IBatchSummary[]> {
    return this.proposals.list(query.limit);
  }

  @Get('batches/:id')
  getBatch(@Param('id') id: string): Promise<IBatchDetail> {
    return this.proposals.get(id);
  }

  /** Derek approves or rejects one proposal. */
  @Patch('proposals/:id')
  decide(
    @Param('id') id: string,
    @Body() dto: DecideProposalDto,
  ): Promise<{ proposal: IProposalResponse; batch: IBatchSummary }> {
    return this.proposals.decide(id, dto.status);
  }

  /** Applies the approved proposals. Needs today's backup. */
  @Post('batches/:id/apply')
  @HttpCode(HttpStatus.OK)
  apply(
    @Param('id') id: string,
    @Body() dto: ApplyBatchDto,
  ): Promise<IBatchDetail> {
    if (dto.confirm !== true) {
      throw new BadRequestException('confirm must be true to apply a batch');
    }
    return this.engine.apply(id);
  }

  /** Undoes the batch, newest first. Needs no backup. */
  @Post('batches/:id/rollback')
  @HttpCode(HttpStatus.OK)
  rollback(@Param('id') id: string): Promise<IBatchDetail> {
    return this.engine.rollback(id);
  }
}
