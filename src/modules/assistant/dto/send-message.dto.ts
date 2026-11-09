import { Type } from 'class-transformer';
import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class ChatContextDto {
  /** Screen of the web the panel was opened from, e.g. `gastos`. */
  @IsOptional()
  @Matches(/^[\p{L}\p{N} _/-]{1,60}$/u, {
    message: 'screen must be 1-60 letters, digits, spaces, _ / or -',
  })
  screen?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  periodId?: string;
}

export class SendMessageDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  text!: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ChatContextDto)
  context?: ChatContextDto;
}
