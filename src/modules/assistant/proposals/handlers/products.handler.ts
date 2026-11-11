import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AccountType, type Account } from '@prisma/client';
import { CurrentUserService } from '@common/services/current-user.service';
import { AccountsService } from '@modules/accounts/accounts.service';
import { CreateAccountDto } from '@modules/accounts/dto/create-account.dto';
import { UpdateAccountDto } from '@modules/accounts/dto/update-account.dto';
import { CreateInstitutionDto } from '@modules/institutions/dto/create-institution.dto';
import { UpdateInstitutionDto } from '@modules/institutions/dto/update-institution.dto';
import { InstitutionsService } from '@modules/institutions/institutions.service';
import { PrismaService } from '@modules/prisma/prisma.service';
import { ToolInputError } from '../../tools/read-tools.service';
import {
  bool,
  compact,
  nullable,
  num,
  oneOf,
  str,
  strictTool,
  type ToolInput,
} from '../../tools/tool-input';
import { validateBody } from '../lib/dto-validation';
import {
  EDITED_AFTER,
  ProposalRejectedError,
  type AppliedProposal,
  type PreparedProposal,
  type ProposalHandler,
  type RevertResult,
  type StoredProposal,
} from './handler.types';
import { PreviewService } from './preview.service';

/** Account types the API accepts (DEBIT_CARD is retired). */
const ACCOUNT_TYPES = [
  AccountType.SAVINGS_ACCOUNT,
  AccountType.CHECKING_ACCOUNT,
  AccountType.DIGITAL_WALLET,
  AccountType.CASH,
  AccountType.CREDIT_CARD,
];

const ACCOUNT_FIELDS = {
  institutionId: nullable('string', {
    description: 'From get_overview; null = none / no change',
  }),
  hasDebitCard: nullable('boolean'),
  cardLast4: nullable('string', { description: 'Last 4 digits of a card' }),
  creditLimit: nullable('number', { description: 'Credit cards only' }),
  statementDay: nullable('integer', { description: '1-31, credit cards only' }),
  paymentDueDay: nullable('integer', {
    description: '1-31, credit cards only',
  }),
  defaultMonthlyRate: nullable('number', {
    description: '% per month, credit cards only',
  }),
};

export const PRODUCT_TOOLS = [
  strictTool(
    'propose_create_institution',
    'Propose a new financial institution (bank) to group accounts under.',
    { name: { type: 'string' } },
  ),
  strictTool(
    'propose_rename_institution',
    'Propose renaming a financial institution.',
    { institutionId: { type: 'string' }, name: { type: 'string' } },
  ),
  strictTool(
    'propose_create_account',
    'Propose a new account or credit card. A debit card is not an account: it is hasDebitCard on a savings/checking account or wallet. To set the balance or the debt of a card from a statement use propose_anchor_account afterwards.',
    {
      name: { type: 'string' },
      type: { type: 'string', enum: ACCOUNT_TYPES },
      ...ACCOUNT_FIELDS,
    },
  ),
  strictTool(
    'propose_update_account',
    'Propose changing an account or card (name, type, institution, debit card, card digits, limit, statement and due days, monthly rate). null leaves a field as it is. The first credit limit of a card that already has a balance is set with propose_anchor_account, not here.',
    {
      accountId: { type: 'string' },
      name: nullable('string'),
      type: nullable('string', { enum: [...ACCOUNT_TYPES, null] }),
      ...ACCOUNT_FIELDS,
    },
  ),
];

interface AccountSnapshot {
  name: string;
  type: AccountType;
  institutionId: string | null;
  hasDebitCard: boolean;
  cardLast4: string | null;
  creditLimit: number | null;
  statementDay: number | null;
  paymentDueDay: number | null;
  defaultMonthlyRate: number | null;
  updatedAt: string;
}

function accountSnapshot(account: Account): AccountSnapshot {
  return {
    name: account.name,
    type: account.type,
    institutionId: account.institutionId,
    hasDebitCard: account.hasDebitCard,
    cardLast4: account.cardLast4,
    creditLimit: account.creditLimit?.toNumber() ?? null,
    statementDay: account.statementDay,
    paymentDueDay: account.paymentDueDay,
    defaultMonthlyRate: account.defaultMonthlyRate?.toNumber() ?? null,
    updatedAt: account.updatedAt.toISOString(),
  };
}

const sameTime = (a: Date | null, b: Date | null) =>
  !!a && !!b && a.getTime() === b.getTime();

/**
 * Institutions, accounts and cards (B.2): create and edit. Never delete an
 * account: an account the assistant created is removed only to undo it, and
 * only if nothing uses it yet (`AccountsService.removeUnused`).
 */
@Injectable()
export class ProductProposalsService implements ProposalHandler {
  readonly kinds = [
    'CREATE_INSTITUTION',
    'UPDATE_INSTITUTION',
    'CREATE_ACCOUNT',
    'UPDATE_ACCOUNT',
  ] as const;

  constructor(
    private readonly prisma: PrismaService,
    private readonly currentUser: CurrentUserService,
    private readonly accounts: AccountsService,
    private readonly institutions: InstitutionsService,
    private readonly preview: PreviewService,
  ) {}

  async prepareFromTool(
    name: string,
    input: ToolInput,
  ): Promise<PreparedProposal> {
    switch (name) {
      case 'propose_create_institution': {
        const body = { name: str(input, 'name') };
        validateBody(CreateInstitutionDto, body);
        await this.assertInstitutionNameFree(body.name as string);
        return {
          kind: 'CREATE_INSTITUTION',
          payload: body,
          preview: this.preview.plain({
            changes: this.preview.changes(null, body),
            summary: `Crear la entidad ${body.name}`,
          }),
          before: null,
          targetId: null,
          targetUpdatedAt: null,
        };
      }
      case 'propose_rename_institution': {
        const institution = await this.findInstitution(
          str(input, 'institutionId') as string,
        );
        const changes = { name: str(input, 'name') };
        validateBody(UpdateInstitutionDto, changes);
        await this.assertInstitutionNameFree(
          changes.name as string,
          institution.id,
        );
        return {
          kind: 'UPDATE_INSTITUTION',
          payload: { targetId: institution.id, changes },
          preview: this.preview.plain({
            changes: this.preview.changes({ name: institution.name }, changes),
            summary: `Renombrar la entidad ${institution.name}`,
          }),
          before: { name: institution.name },
          targetId: institution.id,
          targetUpdatedAt: institution.updatedAt,
        };
      }
      case 'propose_create_account': {
        const body = compact({
          name: str(input, 'name'),
          type: oneOf(input, 'type', ACCOUNT_TYPES),
          ...this.accountFields(input),
        });
        validateBody(CreateAccountDto, body);
        if (typeof body['institutionId'] === 'string') {
          await this.findInstitution(body['institutionId']);
        }
        return {
          kind: 'CREATE_ACCOUNT',
          payload: body,
          preview: this.preview.plain({
            changes: this.preview.changes(null, body),
            summary: `Crear la cuenta ${String(body['name'])} con saldo 0`,
          }),
          before: null,
          targetId: null,
          targetUpdatedAt: null,
        };
      }
      case 'propose_update_account': {
        const account = await this.findAccount(
          str(input, 'accountId') as string,
        );
        const changes = compact({
          name: str(input, 'name', false),
          type: oneOf(input, 'type', ACCOUNT_TYPES, false),
          ...this.accountFields(input),
        });
        if (Object.keys(changes).length === 0) {
          throw new ToolInputError('Nothing to change');
        }
        validateBody(UpdateAccountDto, changes);
        const before = accountSnapshot(account);
        return {
          kind: 'UPDATE_ACCOUNT',
          payload: { targetId: account.id, changes },
          preview: this.preview.plain({
            accountIds: [account.id],
            changes: this.preview.changes({ ...before }, changes),
            summary: `Cambiar la cuenta ${account.name}`,
          }),
          before,
          targetId: account.id,
          targetUpdatedAt: account.updatedAt,
        };
      }
      default:
        throw new ToolInputError(`Unknown tool ${name}`);
    }
  }

  async apply(proposal: StoredProposal): Promise<AppliedProposal> {
    const payload = proposal.payload as Record<string, unknown>;
    switch (proposal.kind) {
      case 'CREATE_INSTITUTION': {
        const created = await this.institutions.create(
          validateBody(CreateInstitutionDto, payload),
        );
        return {
          targetId: created.id,
          targetUpdatedAt: new Date(created.updatedAt),
          inverse: { op: 'DELETE_INSTITUTION', id: created.id },
          effects: {},
        };
      }
      case 'UPDATE_INSTITUTION': {
        const id = payload['targetId'] as string;
        const updated = await this.institutions.update(
          id,
          validateBody(UpdateInstitutionDto, payload['changes']),
        );
        return {
          targetId: id,
          targetUpdatedAt: new Date(updated.updatedAt),
          inverse: {
            op: 'RENAME_INSTITUTION',
            id,
            name: (proposal.before as { name: string }).name,
          },
          effects: {},
        };
      }
      case 'CREATE_ACCOUNT': {
        const created = await this.accounts.create(
          validateBody(CreateAccountDto, payload),
        );
        return {
          targetId: created.id,
          targetUpdatedAt: new Date(created.updatedAt),
          inverse: { op: 'REMOVE_UNUSED_ACCOUNT', id: created.id },
          effects: {},
        };
      }
      case 'UPDATE_ACCOUNT': {
        const id = payload['targetId'] as string;
        const changes = payload['changes'] as Record<string, unknown>;
        const before = proposal.before as AccountSnapshot;
        await this.accounts.update(id, validateBody(UpdateAccountDto, changes));
        const after = await this.findAccount(id);
        // Restore exactly the fields that changed, with their old values (null included).
        const restore = Object.fromEntries(
          Object.keys(changes).map((field) => [
            field,
            before[field as keyof AccountSnapshot],
          ]),
        );
        return {
          targetId: id,
          targetUpdatedAt: after.updatedAt,
          inverse: { op: 'RESTORE_ACCOUNT', id, fields: restore },
          effects: {},
        };
      }
      default:
        throw new BadRequestException(`Unknown proposal kind ${proposal.kind}`);
    }
  }

  async revert(proposal: StoredProposal): Promise<RevertResult> {
    const inverse = proposal.inverse as Record<string, unknown> | null;
    const id = inverse?.['id'] as string | undefined;
    if (!inverse || !id) return { ok: false, conflict: 'No stored inverse' };
    try {
      switch (inverse['op']) {
        case 'DELETE_INSTITUTION':
          await this.institutions.remove(id);
          return { ok: true, targetId: id, targetUpdatedAt: null };
        case 'RENAME_INSTITUTION': {
          const current = await this.findInstitution(id);
          if (!sameTime(current.updatedAt, proposal.targetUpdatedAt)) {
            return { ok: false, conflict: EDITED_AFTER };
          }
          const restored = await this.institutions.update(id, {
            name: inverse['name'] as string,
          });
          return {
            ok: true,
            targetId: id,
            targetUpdatedAt: new Date(restored.updatedAt),
          };
        }
        case 'REMOVE_UNUSED_ACCOUNT':
          await this.accounts.removeUnused(id);
          return { ok: true, targetId: id, targetUpdatedAt: null };
        case 'RESTORE_ACCOUNT': {
          const current = await this.findAccount(id);
          if (!sameTime(current.updatedAt, proposal.targetUpdatedAt)) {
            return { ok: false, conflict: EDITED_AFTER };
          }
          await this.accounts.update(id, inverse['fields'] as UpdateAccountDto);
          const restored = await this.findAccount(id);
          return {
            ok: true,
            targetId: id,
            targetUpdatedAt: restored.updatedAt,
          };
        }
        default:
          return { ok: false, conflict: 'Unknown inverse' };
      }
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ProposalRejectedError
      ) {
        // Already gone: nothing left to undo.
        return { ok: true, targetId: id, targetUpdatedAt: null };
      }
      return {
        ok: false,
        conflict: error instanceof Error ? error.message : 'Unexpected error',
      };
    }
  }

  async currentVersion(
    proposal: StoredProposal,
  ): Promise<Date | null | undefined> {
    try {
      if (proposal.kind === 'UPDATE_INSTITUTION') {
        return (await this.findInstitution(proposal.targetId as string))
          .updatedAt;
      }
      if (proposal.kind === 'UPDATE_ACCOUNT') {
        return (await this.findAccount(proposal.targetId as string)).updatedAt;
      }
    } catch (error) {
      if (error instanceof ProposalRejectedError) return null;
      throw error;
    }
    return undefined;
  }

  private accountFields(input: ToolInput): Record<string, unknown> {
    return {
      institutionId: str(input, 'institutionId', false),
      hasDebitCard: bool(input, 'hasDebitCard'),
      cardLast4: str(input, 'cardLast4', false),
      creditLimit: num(input, 'creditLimit', false),
      statementDay: num(input, 'statementDay', false),
      paymentDueDay: num(input, 'paymentDueDay', false),
      defaultMonthlyRate: num(input, 'defaultMonthlyRate', false),
    };
  }

  private async findAccount(id: string): Promise<Account> {
    const userId = await this.currentUser.getUserId();
    const account = await this.prisma.account.findFirst({
      where: { id, userId },
    });
    if (!account) throw new ProposalRejectedError(`Account ${id} not found`);
    return account;
  }

  private async findInstitution(id: string) {
    const userId = await this.currentUser.getUserId();
    const institution = await this.prisma.financialInstitution.findFirst({
      where: { id, userId },
    });
    if (!institution)
      throw new ProposalRejectedError(`Institution ${id} not found`);
    return institution;
  }

  /** Same rule as the service (case-insensitive, 409), checked before proposing. */
  private async assertInstitutionNameFree(
    name: string,
    exceptId?: string,
  ): Promise<void> {
    const userId = await this.currentUser.getUserId();
    const clash = await this.prisma.financialInstitution.findFirst({
      where: {
        userId,
        name: { equals: name.trim(), mode: 'insensitive' },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
    });
    if (clash) {
      throw new ProposalRejectedError(
        `There is already an institution called ${clash.name}: use it`,
      );
    }
  }
}
