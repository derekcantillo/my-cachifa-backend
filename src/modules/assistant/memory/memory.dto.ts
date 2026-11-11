import { AssistantMemoryKind, AssistantMemoryStatus } from '@prisma/client';
import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export const MEMORY_TEXT_MAX = 500;

export class CreateMemoryDto {
  @IsEnum(AssistantMemoryKind)
  kind!: AssistantMemoryKind;

  @IsString()
  @IsNotEmpty()
  @MaxLength(MEMORY_TEXT_MAX)
  text!: string;

  /** Default ACTIVE (Derek wrote it himself). */
  @IsOptional()
  @IsEnum(AssistantMemoryStatus)
  status?: AssistantMemoryStatus;
}

export class UpdateMemoryDto {
  @IsOptional()
  @IsEnum(AssistantMemoryKind)
  kind?: AssistantMemoryKind;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(MEMORY_TEXT_MAX)
  text?: string;

  @IsOptional()
  @IsEnum(AssistantMemoryStatus)
  status?: AssistantMemoryStatus;
}

export class MemoryQueryDto {
  @IsOptional()
  @IsEnum(AssistantMemoryStatus)
  status?: AssistantMemoryStatus;
}
