export interface WhatsAppConfig {
  phoneNumberId: string;
  accessToken: string;
  verifyToken: string;
  webhookSecret: string;
  myPhoneNumber: string;
  /** The bot only answers when this is on (off by default until phase 5). */
  repliesEnabled: boolean;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  apiKey: string;
  databaseUrl: string;
  whatsapp: WhatsAppConfig;
}

export default (): AppConfig => ({
  port: parseInt(process.env['PORT'] ?? '3000', 10),
  nodeEnv: process.env['NODE_ENV'] ?? 'development',
  apiKey: process.env['API_KEY'] ?? '',
  databaseUrl: process.env['DATABASE_URL'] ?? '',
  whatsapp: {
    phoneNumberId: process.env['WA_PHONE_NUMBER_ID'] ?? '',
    accessToken: process.env['WA_ACCESS_TOKEN'] ?? '',
    verifyToken: process.env['WA_VERIFY_TOKEN'] ?? '',
    webhookSecret: process.env['WA_WEBHOOK_SECRET'] ?? '',
    myPhoneNumber: process.env['MY_WA_NUMBER'] ?? '',
    repliesEnabled:
      (process.env['WHATSAPP_REPLIES_ENABLED'] ?? '').toLowerCase() === 'true',
  },
});
