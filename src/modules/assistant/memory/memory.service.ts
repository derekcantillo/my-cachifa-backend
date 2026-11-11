import { Injectable, NotFoundException } from '@nestjs/common';
import {
  AssistantMemoryStatus,
  type AssistantMemory,
  type AssistantMemoryKind,
} from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { PrismaService } from '@modules/prisma/prisma.service';
import type { CreateMemoryDto, UpdateMemoryDto } from './memory.dto';

export interface IMemoryResponse {
  id: string;
  kind: AssistantMemoryKind;
  text: string;
  status: AssistantMemoryStatus;
  origin: string;
  createdAt: string;
  updatedAt: string;
}

export function toMemoryResponse(memory: AssistantMemory): IMemoryResponse {
  return {
    id: memory.id,
    kind: memory.kind,
    text: memory.text,
    status: memory.status,
    origin: memory.origin,
    createdAt: memory.createdAt.toISOString(),
    updatedAt: memory.updatedAt.toISOString(),
  };
}

/** At most this many ACTIVE entries go to the model (newest first). */
export const MAX_ACTIVE_IN_PROMPT = 50;

/**
 * What CashifAI knows about Derek between conversations. Derek reads, creates,
 * edits and deletes entries; the assistant only proposes them (propose_memory).
 */
@Injectable()
export class MemoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
  ) {}

  async list(status?: AssistantMemoryStatus): Promise<IMemoryResponse[]> {
    const userId = await this.currentUser.getUserId();
    const rows = await this.prisma.assistantMemory.findMany({
      where: { userId, ...(status ? { status } : {}) },
      orderBy: [{ kind: 'asc' }, { updatedAt: 'desc' }],
    });
    return rows.map(toMemoryResponse);
  }

  /** The entries the model gets in every conversation. */
  async active(): Promise<IMemoryResponse[]> {
    const userId = await this.currentUser.getUserId();
    const rows = await this.prisma.assistantMemory.findMany({
      where: { userId, status: AssistantMemoryStatus.ACTIVE },
      orderBy: { updatedAt: 'desc' },
      take: MAX_ACTIVE_IN_PROMPT,
    });
    return rows.map(toMemoryResponse);
  }

  async findOne(id: string): Promise<IMemoryResponse> {
    const userId = await this.currentUser.getUserId();
    return toMemoryResponse(await this.findOwned(id, userId));
  }

  async create(
    dto: CreateMemoryDto,
    origin: 'DEREK' | 'ASSISTANT' = 'DEREK',
  ): Promise<IMemoryResponse> {
    const userId = await this.currentUser.getUserId();
    const created = await this.prisma.assistantMemory.create({
      data: {
        userId,
        kind: dto.kind,
        text: dto.text.trim(),
        status: dto.status ?? AssistantMemoryStatus.ACTIVE,
        origin,
      },
    });
    return toMemoryResponse(created);
  }

  async update(id: string, dto: UpdateMemoryDto): Promise<IMemoryResponse> {
    const userId = await this.currentUser.getUserId();
    await this.findOwned(id, userId);
    const updated = await this.prisma.assistantMemory.update({
      where: { id },
      data: {
        ...(dto.kind !== undefined ? { kind: dto.kind } : {}),
        ...(dto.text !== undefined ? { text: dto.text.trim() } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
      },
    });
    return toMemoryResponse(updated);
  }

  async remove(id: string): Promise<void> {
    const userId = await this.currentUser.getUserId();
    await this.findOwned(id, userId);
    await this.prisma.assistantMemory.delete({ where: { id } });
  }

  private async findOwned(
    id: string,
    userId: string,
  ): Promise<AssistantMemory> {
    const memory = await this.prisma.assistantMemory.findFirst({
      where: { id, userId },
    });
    if (!memory) throw new NotFoundException(`Memory entry ${id} not found`);
    return memory;
  }
}
