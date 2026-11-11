import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';

/** Topics of the knowledge pack (one `<topic>.md` each, in this folder). */
export const KNOWLEDGE_TOPICS = [
  'anclas',
  'cuotas',
  'ledger',
  'metas',
  'periodos',
  'presupuesto',
  'tarjetas',
  'transferencias',
] as const;
export type KnowledgeTopic = (typeof KNOWLEDGE_TOPICS)[number];

export interface KnowledgeDoc {
  topic: string;
  title: string;
  /** Short rules that always go in the system prompt; the rest via read_app_docs. */
  always: boolean;
  body: string;
}

/** `---\nkey: value\n---\nbody` → doc. */
export function parseKnowledgeDoc(file: string, raw: string): KnowledgeDoc {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
  if (!match) throw new Error(`${file}: missing front matter`);
  const meta = Object.fromEntries(
    (match[1] ?? '').split('\n').map((line) => {
      const [key, ...rest] = line.split(':');
      return [key?.trim() ?? '', rest.join(':').trim()];
    }),
  );
  if (!meta['topic'] || !meta['title']) {
    throw new Error(`${file}: topic and title are required`);
  }
  return {
    topic: meta['topic'],
    title: meta['title'],
    always: meta['always'] === 'true',
    body: (match[2] ?? '').trim(),
  };
}

/**
 * The app's rules for CashifAI (src/modules/assistant/knowledge/*.md, copied
 * to dist by nest-cli assets). No personal data: rules only, derived from
 * CLAUDE.md and the designs. Read once at startup, so the system prompt stays
 * byte-identical between requests and keeps its cache.
 */
@Injectable()
export class KnowledgeService {
  private readonly docs: KnowledgeDoc[];

  constructor() {
    this.docs = KnowledgeService.load(__dirname);
  }

  /** Reads and checks every doc of `dir` (also used by tests). */
  static load(dir: string): KnowledgeDoc[] {
    const docs = readdirSync(dir)
      .filter((file) => file.endsWith('.md'))
      .sort()
      .map((file) =>
        parseKnowledgeDoc(file, readFileSync(join(dir, file), 'utf8')),
      );
    const missing = KNOWLEDGE_TOPICS.filter(
      (topic) => !docs.some((doc) => doc.topic === topic),
    );
    if (missing.length > 0) {
      throw new Error(`Knowledge pack incomplete: ${missing.join(', ')}`);
    }
    return docs;
  }

  /** The short docs, appended to the system prompt. */
  alwaysBlock(): string {
    const always = this.docs.filter((doc) => doc.always);
    return [
      'App rules (more topics with read_app_docs):',
      ...always.map((doc) => `## ${doc.title}\n${doc.body}`),
    ].join('\n\n');
  }

  /** Topics that are only sent on demand. */
  onDemandTopics(): string[] {
    return this.docs.filter((doc) => !doc.always).map((doc) => doc.topic);
  }

  read(topic: string): KnowledgeDoc | null {
    return this.docs.find((doc) => doc.topic === topic) ?? null;
  }
}
