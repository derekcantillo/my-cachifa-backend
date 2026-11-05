import { createInterface, type Interface } from 'node:readline';

/**
 * One line reader over stdin for the whole run (two readline interfaces on a
 * piped stdin would fight over the buffered lines).
 */
let reader: Interface | null = null;
const lines: string[] = [];
const waiting: ((line: string | null) => void)[] = [];
let closed = false;

function ensureReader(): void {
  if (reader) return;
  reader = createInterface({ input: process.stdin, terminal: false });
  reader.on('line', (line) => {
    const next = waiting.shift();
    if (next) next(line);
    else lines.push(line);
  });
  reader.on('close', () => {
    closed = true;
    for (const next of waiting.splice(0)) next(null);
  });
}

function nextLine(): Promise<string | null> {
  ensureReader();
  if (lines.length > 0) return Promise.resolve(lines.shift()!);
  if (closed) return Promise.resolve(null);
  return new Promise((resolve) => waiting.push(resolve));
}

export async function ask(question: string): Promise<string | null> {
  process.stdout.write(question);
  return nextLine();
}

/** Asks for the API key without echoing it (needs a terminal). */
export function readSecret(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return Promise.reject(
      new Error(
        'No terminal to type the API key: set CATCHUP_API_KEY in the environment',
      ),
    );
  }
  process.stdout.write(question);
  return new Promise((resolve, reject) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u0003') {
          stdin.setRawMode(false);
          stdin.off('data', onData);
          reject(new Error('Cancelled'));
          return;
        }
        if (char === '\u007f') value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on('data', onData);
  });
}

export function closePrompt(): void {
  reader?.close();
}
