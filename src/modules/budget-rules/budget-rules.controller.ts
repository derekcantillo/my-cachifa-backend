import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseEnumPipe,
  Put,
  UseGuards,
} from '@nestjs/common';
import { Category } from '@prisma/client';
import { ApiKeyGuard } from '@common/guards/api-key.guard';
import { BudgetRulesService } from './budget-rules.service';
import { UpsertBudgetRulesDto } from './dto/upsert-budget-rules.dto';
import type {
  IBudgetRuleResponse,
  IUpsertBudgetRulesResponse,
} from './interfaces/budget-rule-response.interface';

@UseGuards(ApiKeyGuard)
@Controller('budget-rules')
export class BudgetRulesController {
  constructor(private readonly budgetRulesService: BudgetRulesService) {}

  @Get()
  findAll(): Promise<IBudgetRuleResponse[]> {
    return this.budgetRulesService.findAll();
  }

  @Put()
  upsertMany(
    @Body() dto: UpsertBudgetRulesDto,
  ): Promise<IUpsertBudgetRulesResponse> {
    return this.budgetRulesService.upsertMany(dto);
  }

  /** Deletes the rule of a category (404 if it has none). Budgets are not recalculated. */
  @Delete(':category')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('category', new ParseEnumPipe(Category)) category: Category,
  ): Promise<void> {
    return this.budgetRulesService.remove(category);
  }
}
