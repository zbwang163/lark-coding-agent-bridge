import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { CodexRunSummary } from '../types';

type TurnMetadata = Pick<CodexRunSummary, 'model' | 'reasoningEffort'>;
type TurnWindow = { startedAt: number; completedAt: number; finalText?: string };

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOKUP_TIMEOUT_MS = 600;
const DAY_MS = 24 * 60 * 60 * 1000;

export async function readCodexTurnMetadata(
  codexHome: string,
  threadId: string | undefined,
  window: TurnWindow,
): Promise<TurnMetadata | undefined> {
  if (!threadId || !THREAD_ID.test(threadId) || !window.finalText?.trim()) return undefined;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, LOOKUP_TIMEOUT_MS);
  });
  try {
    const lookup = readRolloutMetadata(codexHome, threadId.toLowerCase(), window, controller.signal);
    return await Promise.race([lookup, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function readRolloutMetadata(
  codexHome: string,
  threadId: string,
  { startedAt, completedAt, finalText }: TurnWindow,
  signal: AbortSignal,
): Promise<TurnMetadata | undefined> {
  try {
    const path = await findRollout(codexHome, threadId, signal);
    if (!path || signal.aborted) return undefined;
    const input = createReadStream(path, { encoding: 'utf8', signal });
    const lines = createInterface({ input, crlfDelay: Infinity });
    input.on('error', () => lines.close());
    const expectedAnswer = finalText?.trim();
    let turnId: string | undefined;
    let matchedAnswer = false;
    let metadata: TurnMetadata | undefined;
    try {
      for await (const line of lines) {
        if (!line.includes('"turn_context"') && !line.includes('"task_complete"')) continue;
        let record: { type?: string; timestamp?: string; payload?: Record<string, unknown> } | null;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        const context = record?.payload;
        if (typeof record?.timestamp !== 'string' || typeof context?.turn_id !== 'string') continue;
        const recordedAt = Date.parse(record.timestamp);
        if (!(recordedAt >= startedAt && recordedAt <= completedAt + LOOKUP_TIMEOUT_MS)) continue;
        if (record.type === 'event_msg' && context.type === 'task_complete') {
          if (context.turn_id === turnId && typeof context.last_agent_message === 'string'
            && context.last_agent_message.trim() === expectedAnswer) matchedAnswer = true;
          continue;
        }
        if (record.type !== 'turn_context' || recordedAt > completedAt) continue;
        // Exec's output lacks a turn ID. Require one context in this run's window
        // and corroborate it with the corresponding completed answer.
        if (turnId && turnId !== context.turn_id) return undefined;
        turnId = context.turn_id;
        metadata = {
          model: typeof context.model === 'string' && /^[a-z0-9][a-z0-9._:/@+-]{0,127}$/i.test(context.model)
            ? context.model
            : undefined,
          reasoningEffort: typeof context.effort === 'string' && /^[a-z][a-z0-9_-]{0,23}$/i.test(context.effort)
            ? context.effort
            : undefined,
        };
      }
      return signal.aborted || input.errored || !matchedAnswer ? undefined : metadata;
    } finally {
      lines.close();
      input.destroy();
    }
  } catch {
    // A missing or unreadable local session must never prevent the reply.
    return undefined;
  }
}

async function findRollout(codexHome: string, threadId: string, signal: AbortSignal): Promise<string | undefined> {
  const sessions = join(codexHome, 'sessions');
  const rolloutName = new RegExp(`^rollout-.*-${threadId}(?:_[a-f0-9-]+)?\\.jsonl$`, 'i');
  const matches: string[] = [];
  const lookup = async (dir: string, depth = 0): Promise<void> => {
    if (signal.aborted || matches.length > 1) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (signal.aborted || matches.length > 1) return;
      if (entry.isFile() && rolloutName.test(entry.name)) matches.push(join(dir, entry.name));
      if (depth > 0 && entry.isDirectory()) await lookup(join(dir, entry.name), depth - 1);
    }
  };

  if (threadId[14] === '7') {
    // UUIDv7 encodes creation time. Codex uses the local date in the rollout path.
    const createdAt = Number.parseInt(threadId.slice(0, 13).replace('-', ''), 16);
    for (const offset of [0, -DAY_MS, DAY_MS]) {
      const day = new Date(createdAt + offset).toISOString().slice(0, 10);
      await lookup(join(sessions, ...day.split('-')));
    }
  }
  if (matches.length === 0) await lookup(sessions, 3);
  if (matches.length === 0) await lookup(join(codexHome, 'archived_sessions'));
  return matches.length === 1 ? matches[0] : undefined;
}
