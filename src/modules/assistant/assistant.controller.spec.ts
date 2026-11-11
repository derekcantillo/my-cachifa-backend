import 'reflect-metadata';
import { AssistantController } from './assistant.controller';

/** What @Throttle stored for a route, read the way ThrottlerGuard does. */
function limitOf(method: keyof AssistantController): number | undefined {
  const handler = AssistantController.prototype[method] as object;
  return (Reflect.getMetadata('THROTTLER:LIMITdefault', handler) ??
    Reflect.getMetadata('THROTTLER:LIMITdefault', AssistantController)) as
    | number
    | undefined;
}

describe('AssistantController — límites por minuto', () => {
  it.each([
    'listBatches',
    'getBatch',
    'decide',
    'approveAll',
    'apply',
    'rollback',
  ] as const)('%s: 60 (revisar un lote son clics)', (method) => {
    expect(limitOf(method)).toBe(60);
  });

  it.each(['sendMessage', 'createConversation', 'getConversation'] as const)(
    '%s: 10 (puede llamar al modelo)',
    (method) => {
      expect(limitOf(method)).toBe(10);
    },
  );
});
