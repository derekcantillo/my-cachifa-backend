import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AssistantMemoryKind } from '@prisma/client';
import { ToolInputError } from '../../tools/read-tools.service';
import { oneOf, str, strictTool, type ToolInput } from '../../tools/tool-input';
import { CreateMemoryDto } from '../../memory/memory.dto';
import { MemoryService } from '../../memory/memory.service';
import { validateBody } from '../lib/dto-validation';
import type {
  AppliedProposal,
  PreparedProposal,
  ProposalHandler,
  RevertResult,
  StoredProposal,
} from './handler.types';
import { PreviewService } from './preview.service';

const KINDS = Object.values(AssistantMemoryKind);

export const MEMORY_TOOLS = [
  strictTool(
    'propose_memory',
    'Propose saving something about Derek that will help in future conversations: PROFILE (who he is: job, family, city), FACT (a stable fact about his finances: "le pagan el penúltimo día hábil", "la TC Davivienda es para el celular") or PREFERENCE (how he wants to be helped). One short sentence in Spanish, no amounts that change every month, no secrets. Check get_memory first so you do not repeat one. Derek approves it like any other proposal.',
    {
      kind: { type: 'string', enum: KINDS },
      text: {
        type: 'string',
        description: 'One sentence, at most 500 characters',
      },
    },
  ),
];

/** Memory entries proposed by the assistant: applied as ACTIVE, undone by deleting them. */
@Injectable()
export class MemoryProposalsService implements ProposalHandler {
  readonly kinds = ['CREATE_MEMORY'] as const;

  constructor(
    private readonly memory: MemoryService,
    private readonly preview: PreviewService,
  ) {}

  async prepareFromTool(
    name: string,
    input: ToolInput,
  ): Promise<PreparedProposal> {
    if (name !== 'propose_memory')
      throw new ToolInputError(`Unknown tool ${name}`);
    const body = {
      kind: oneOf(input, 'kind', KINDS),
      text: (str(input, 'text') as string).trim(),
    };
    validateBody(CreateMemoryDto, body);
    const existing = await this.memory.list();
    const same = existing.find(
      (m) =>
        m.status !== 'ARCHIVED' &&
        m.text.toLowerCase() === body.text.toLowerCase(),
    );
    if (same) throw new ToolInputError('That is already in the memory');
    return {
      kind: 'CREATE_MEMORY',
      payload: body,
      preview: this.preview.plain({
        changes: [{ field: String(body.kind), before: null, after: body.text }],
        summary: 'Guardar en la memoria de CashifAI',
      }),
      before: null,
      targetId: null,
      targetUpdatedAt: null,
    };
  }

  async apply(proposal: StoredProposal): Promise<AppliedProposal> {
    if (proposal.kind !== 'CREATE_MEMORY') {
      throw new BadRequestException(`Unknown proposal kind ${proposal.kind}`);
    }
    const created = await this.memory.create(
      validateBody(CreateMemoryDto, proposal.payload),
      'ASSISTANT',
    );
    return {
      targetId: created.id,
      targetUpdatedAt: new Date(created.updatedAt),
      inverse: { op: 'DELETE_MEMORY', id: created.id },
      effects: {},
    };
  }

  async revert(proposal: StoredProposal): Promise<RevertResult> {
    const inverse = proposal.inverse as { id?: string } | null;
    if (!inverse?.id) return { ok: false, conflict: 'No stored inverse' };
    try {
      const current = await this.memory.findOne(inverse.id);
      if (
        proposal.targetUpdatedAt &&
        new Date(current.updatedAt).getTime() !==
          proposal.targetUpdatedAt.getTime()
      ) {
        return {
          ok: false,
          conflict:
            'Derek edited this memory entry after it was saved: delete it by hand',
        };
      }
      await this.memory.remove(inverse.id);
      return { ok: true, targetId: inverse.id, targetUpdatedAt: null };
    } catch (error) {
      if (error instanceof NotFoundException) {
        return { ok: true, targetId: inverse.id, targetUpdatedAt: null };
      }
      throw error;
    }
  }

  currentVersion(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
}
