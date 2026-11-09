import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '@config/configuration';
import type { IWebhookPayload } from './interfaces/whatsapp-message.interface';
import { REPLIES_NOT_READY_MESSAGE, WhatsappService } from './whatsapp.service';

// Synthetic values only.
const MY_NUMBER = '570000000001';
const OTHER_NUMBER = '570000000999';
const SECRET_TEXT = 'almuerzo 38mil con PERSONA_DE_PRUEBA';

function payload(from: string, body: string): IWebhookPayload {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'entry_1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '1', phone_number_id: '1' },
              messages: [
                {
                  from,
                  id: 'wamid.TEST',
                  timestamp: '0',
                  type: 'text',
                  text: { body },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function setup(repliesEnabled: boolean) {
  const config = {
    get: jest.fn().mockReturnValue({
      phoneNumberId: 'phone_id',
      accessToken: 'token',
      verifyToken: 'verify',
      webhookSecret: 'secret',
      myPhoneNumber: MY_NUMBER,
      repliesEnabled,
    }),
  } as unknown as ConfigService<AppConfig, true>;
  const service = new WhatsappService(config);
  const fetchMock = jest.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ messages: [{ id: 'wamid.OUT' }] }),
  });
  global.fetch = fetchMock;
  const logged: string[] = [];
  for (const method of ['log', 'warn', 'error', 'debug'] as const) {
    jest
      .spyOn(Logger.prototype, method)
      .mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
  }
  return { service, fetchMock, logged };
}

describe('WhatsappService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does not reply while WHATSAPP_REPLIES_ENABLED is off', async () => {
    const { service, fetchMock } = setup(false);

    await service.processIncomingPayload(payload(MY_NUMBER, SECRET_TEXT));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('replies with the not-ready notice when replies are on', async () => {
    const { service, fetchMock } = setup(true);

    await service.processIncomingPayload(payload(MY_NUMBER, SECRET_TEXT));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { to: string; text: { body: string } };
    expect(body.to).toBe(MY_NUMBER);
    expect(body.text.body).toBe(REPLIES_NOT_READY_MESSAGE);
  });

  it('ignores other senders without replying', async () => {
    const { service, fetchMock } = setup(true);

    await service.processIncomingPayload(payload(OTHER_NUMBER, SECRET_TEXT));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'never logs message text or phone numbers (replies %s)',
    async (repliesEnabled) => {
      const { service, logged } = setup(repliesEnabled);

      await service.processIncomingPayload(payload(MY_NUMBER, SECRET_TEXT));
      await service.processIncomingPayload(payload(OTHER_NUMBER, SECRET_TEXT));

      expect(logged.length).toBeGreaterThan(0);
      const all = logged.join('\n');
      expect(all).not.toContain('almuerzo');
      expect(all).not.toContain('38mil');
      expect(all).not.toContain(MY_NUMBER);
      expect(all).not.toContain(OTHER_NUMBER);
    },
  );
});
