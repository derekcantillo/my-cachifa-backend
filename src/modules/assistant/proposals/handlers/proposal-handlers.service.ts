import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type { ProposalHandler } from './handler.types';

/** Every handler, injected as a list so a new family is one provider away. */
export const PROPOSAL_HANDLERS = Symbol('PROPOSAL_HANDLERS');

/** Finds the handler of a proposal kind. */
@Injectable()
export class ProposalHandlersService {
  private readonly byKind = new Map<string, ProposalHandler>();

  constructor(@Inject(PROPOSAL_HANDLERS) handlers: ProposalHandler[]) {
    for (const handler of handlers) {
      for (const kind of handler.kinds) {
        if (this.byKind.has(kind)) {
          throw new Error(`Two handlers for proposal kind ${kind}`);
        }
        this.byKind.set(kind, handler);
      }
    }
  }

  get kinds(): string[] {
    return [...this.byKind.keys()];
  }

  for(kind: string): ProposalHandler {
    const handler = this.byKind.get(kind);
    if (!handler)
      throw new BadRequestException(`Unknown proposal kind ${kind}`);
    return handler;
  }
}
