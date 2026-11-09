import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '@config/configuration';
import type { IWebhookPayload } from './interfaces/whatsapp-message.interface';
import type {
  ISendMessagePayload,
  ISendMessageResponse,
} from './interfaces/whatsapp-api.interface';

const GRAPH_API_URL = 'https://graph.facebook.com/v19.0';

/**
 * Sent while the bot has no assistant behind it (until phase 5 of
 * docs/design-ai-assistant.md), and only when WHATSAPP_REPLIES_ENABLED=true.
 */
export const REPLIES_NOT_READY_MESSAGE =
  'Recibí tu mensaje, pero el asistente por WhatsApp todavía no está activo. Por ahora registra y consulta desde la web.';

/**
 * WhatsApp channel. The webhook, its HMAC signature and the sender filter stay
 * on; the bot only answers when WHATSAPP_REPLIES_ENABLED=true. Logs never carry
 * message content or phone numbers: only message ids and types (design H.4).
 */
@Injectable()
export class WhatsappService {
  private readonly logger = new Logger(WhatsappService.name);

  constructor(private readonly config: ConfigService<AppConfig, true>) {}

  async processIncomingPayload(payload: IWebhookPayload): Promise<void> {
    const message = payload.entry[0]?.changes[0]?.value.messages?.[0];
    if (!message || message.type !== 'text' || !message.text?.body) return;

    const { myPhoneNumber, repliesEnabled } = this.config.get('whatsapp', {
      infer: true,
    });
    if (message.from !== myPhoneNumber) {
      this.logger.warn(`Ignored message ${message.id} from an unknown sender`);
      return;
    }

    this.logger.log(`Received text message ${message.id}`);
    if (!repliesEnabled) {
      this.logger.log(
        `Reply to ${message.id} skipped: WHATSAPP_REPLIES_ENABLED is off`,
      );
      return;
    }

    await this.sendMessage(message.from, REPLIES_NOT_READY_MESSAGE);
  }

  async sendMessage(to: string, body: string): Promise<void> {
    const { phoneNumberId, accessToken } = this.config.get('whatsapp', {
      infer: true,
    });

    const payload: ISendMessagePayload = {
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body },
    };

    const response = await fetch(`${GRAPH_API_URL}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      // The error body can echo the request (recipient, text): log the status only.
      this.logger.error(`Failed to send message: HTTP ${response.status}`);
      return;
    }

    const result = (await response.json()) as ISendMessageResponse;
    this.logger.log(`Message sent, id: ${result.messages[0]?.id}`);
  }

  /** Marks an incoming message as read (blue ticks). */
  async markAsRead(messageId: string): Promise<void> {
    const { phoneNumberId, accessToken } = this.config.get('whatsapp', {
      infer: true,
    });

    const response = await fetch(`${GRAPH_API_URL}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: messageId,
      }),
    });

    if (!response.ok) {
      this.logger.error(
        `Failed to mark ${messageId} as read: HTTP ${response.status}`,
      );
    }
  }
}
