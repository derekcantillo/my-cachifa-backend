export interface WhatsAppConfig {
  phoneNumberId: string;
  accessToken: string;
  verifyToken: string;
  webhookSecret: string;
  myPhoneNumber: string;
  /** The bot only answers when this is on (off by default until phase 5). */
  repliesEnabled: boolean;
}

/** Which model each use of the assistant calls (J.1). */
export interface AssistantModels {
  /** Chat answers and wording (phase 1). */
  chat: string;
  /** Row classification, reconciliation and simulations (phases 3-4). */
  classify: string;
  /** Reading a statement PDF or photo (phase 3). */
  extract: string;
}

export interface AssistantConfig {
  /** Never logged, never sent to the web or the model. Empty = chat off (503). */
  anthropicApiKey: string;
  /** `fake` answers with a canned script and costs nothing (tests on the copy). */
  llm: 'anthropic' | 'fake';
  models: AssistantModels;
  monthlyBudgetUsd: number;
  dailyBudgetUsd: number;
  /** Owner names and their bank truncations ("DEREK ALEJAN") → `TITULAR`. */
  ownerNames: string[];
  /** Own phone numbers (Nequi…) → `TEL_PROPIO_n`. */
  ownPhones: string[];
  /** Other people's names to hide, besides the loan borrowers → `PERSONA_n`. */
  privateNames: string[];
  /** Where the container sees the marker `scripts/backup-now.sh` leaves (B.6). */
  backupMarkerDir: string;
  /** Where it sees the `backup` service status volume (`last_backup.json`). */
  backupStatusDir: string;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  apiKey: string;
  databaseUrl: string;
  whatsapp: WhatsAppConfig;
  assistant: AssistantConfig;
}

export const DEFAULT_ASSISTANT_MODEL = 'claude-opus-5-5';

/** `"a, b,,c"` → `['a', 'b', 'c']`. */
function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function number(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(parsed)
    ? parsed
    : fallback;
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
  assistant: {
    anthropicApiKey: process.env['ANTHROPIC_API_KEY'] ?? '',
    llm: process.env['ASSISTANT_LLM'] === 'fake' ? 'fake' : 'anthropic',
    models: {
      chat: process.env['ASSISTANT_MODEL_CHAT'] || DEFAULT_ASSISTANT_MODEL,
      classify:
        process.env['ASSISTANT_MODEL_CLASSIFY'] || DEFAULT_ASSISTANT_MODEL,
      extract:
        process.env['ASSISTANT_MODEL_EXTRACT'] || DEFAULT_ASSISTANT_MODEL,
    },
    monthlyBudgetUsd: number(process.env['ASSISTANT_MONTHLY_BUDGET_USD'], 20),
    dailyBudgetUsd: number(process.env['ASSISTANT_DAILY_BUDGET_USD'], 3),
    ownerNames: list(process.env['ASSISTANT_OWNER_NAMES']),
    ownPhones: list(process.env['ASSISTANT_OWN_PHONES']),
    privateNames: list(process.env['ASSISTANT_PRIVATE_NAMES']),
    backupMarkerDir:
      process.env['ASSISTANT_BACKUP_MARKER_DIR'] || '/backup-marker',
    backupStatusDir:
      process.env['ASSISTANT_BACKUP_STATUS_DIR'] || '/backup-status',
  },
});
