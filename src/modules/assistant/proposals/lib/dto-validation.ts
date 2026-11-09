import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

/** The body does not pass the same DTO the HTTP API uses. */
export class ProposalInvalidError extends Error {
  constructor(readonly messages: string[]) {
    super(messages.join('; '));
  }
}

/** Same options as `AppValidationPipe`: whitelist, no unknown fields, implicit conversion. */
export function validateBody<T extends object>(
  cls: new () => T,
  body: unknown,
): T {
  const instance = plainToInstance(cls, body, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (errors.length > 0) {
    throw new ProposalInvalidError(
      errors.flatMap((error) => Object.values(error.constraints ?? {})),
    );
  }
  return instance;
}
