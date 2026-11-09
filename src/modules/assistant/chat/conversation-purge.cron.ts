import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ChatService } from './chat.service';

/** Deletes expired conversations every night (J.5). */
@Injectable()
export class ConversationPurgeCron {
  constructor(private readonly chat: ChatService) {}

  // The container runs in UTC: without `timeZone` this would be 23:30 in Bogotá.
  @Cron('30 4 * * *', { timeZone: 'America/Bogota' })
  async run(): Promise<void> {
    await this.chat.purgeExpired();
  }
}
