import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Delete,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

/** Endpoints that may call the model: 10 requests per minute (B.4). */
const CHAT_LIMIT = { default: { ttl: 60_000, limit: 10 } };
/** Reviewing a batch is clicks, not model calls: same as the rest of the API. */
const REVIEW_LIMIT = { default: { ttl: 60_000, limit: 60 } };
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
import {
  CreateMemoryDto,
  MemoryQueryDto,
  UpdateMemoryDto,
} from './memory/memory.dto';
import { MemoryService, type IMemoryResponse } from './memory/memory.service';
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
@Throttle(CHAT_LIMIT)
@Controller('assistant')
export class AssistantController {
  constructor(
    private readonly healthScore: HealthScoreService,
    private readonly chat: ChatService,
    private readonly usage: UsageService,
    private readonly proposals: ProposalsService,
    private readonly engine: ApplyEngineService,
    private readonly memory: MemoryService,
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

  @Throttle(REVIEW_LIMIT)
  @Get('batches')
  listBatches(@Query() query: ListBatchesQueryDto): Promise<IBatchSummary[]> {
    return this.proposals.list(query.limit);
  }

  @Throttle(REVIEW_LIMIT)
  @Get('batches/:id')
  getBatch(@Param('id') id: string): Promise<IBatchDetail> {
    return this.proposals.get(id);
  }

  /** Derek approves or rejects one proposal. */
  @Throttle(REVIEW_LIMIT)
  @Patch('proposals/:id')
  decide(
    @Param('id') id: string,
    @Body() dto: DecideProposalDto,
  ): Promise<{ proposal: IProposalResponse; batch: IBatchSummary }> {
    return this.proposals.decide(id, dto.status);
  }

  /** Approves every pending proposal of the batch (not the stale ones). */
  @Throttle(REVIEW_LIMIT)
  @Post('batches/:id/approve-all')
  @HttpCode(HttpStatus.OK)
  approveAll(
    @Param('id') id: string,
  ): Promise<{ approved: number; skipped: number; batch: IBatchSummary }> {
    return this.proposals.approveAll(id);
  }

  /** Applies the approved proposals. Needs today's backup. */
  @Throttle(REVIEW_LIMIT)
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
  @Throttle(REVIEW_LIMIT)
  @Post('batches/:id/rollback')
  @HttpCode(HttpStatus.OK)
  rollback(@Param('id') id: string): Promise<IBatchDetail> {
    return this.engine.rollback(id);
  }

  // ─── CashifAI's memory: Derek manages it; the assistant only proposes. ───

  @Throttle(REVIEW_LIMIT)
  @Get('memory')
  listMemory(@Query() query: MemoryQueryDto): Promise<IMemoryResponse[]> {
    return this.memory.list(query.status);
  }

  @Throttle(REVIEW_LIMIT)
  @Post('memory')
  @HttpCode(HttpStatus.CREATED)
  createMemory(@Body() dto: CreateMemoryDto): Promise<IMemoryResponse> {
    return this.memory.create(dto, 'DEREK');
  }

  @Throttle(REVIEW_LIMIT)
  @Patch('memory/:id')
  updateMemory(
    @Param('id') id: string,
    @Body() dto: UpdateMemoryDto,
  ): Promise<IMemoryResponse> {
    return this.memory.update(id, dto);
  }

  @Throttle(REVIEW_LIMIT)
  @Delete('memory/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteMemory(@Param('id') id: string): Promise<void> {
    return this.memory.remove(id);
  }
}
