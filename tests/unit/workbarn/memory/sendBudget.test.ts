import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKBARN_CONTEXT_START } from '@/common/platformTypes';
import { KnowledgeService } from '@/process/services/workbarn/memory/KnowledgeService';

type Body = { content: string };
type Deferred = { promise: Promise<'hybrid' | 'full-text'>; resolve: () => void; reject: (error: Error) => void };

const deferred = (): Deferred => {
  let resolve: () => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<'hybrid' | 'full-text'>((ok, fail) => {
    resolve = () => ok('full-text');
    reject = fail;
  });
  return { promise, resolve, reject };
};

const roots: string[] = [];
const services: KnowledgeService[] = [];
const backendPort = globalThis as typeof globalThis & { __backendPort?: number };

async function fixture(): Promise<{ knowledge: KnowledgeService }> {
  const base = path.join(process.cwd(), 'reports');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'send-budget-'));
  roots.push(root);
  const workspace = path.join(root, 'project');
  fs.mkdirSync(workspace);
  const knowledge = new KnowledgeService(root, path.join(root, 'desktop'));
  services.push(knowledge);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ data: { extra: { workspace } } }), { status: 200 }))
  );
  const project = await knowledge.store.register(workspace);
  await knowledge.store.remember(project.id, { title: 'Kiwi orchard', text: 'ALPHA_FACT_1111 kiwi orchard' });
  await knowledge.store.remember(project.id, { title: 'Granite quarry', text: 'BETA_FACT_2222 granite quarry' });
  return { knowledge };
}

const send = async (knowledge: KnowledgeService, conversation: string, content: string): Promise<string> =>
  ((await knowledge.prepare('POST', `/api/conversations/${conversation}/messages`, { content })) as Body).content;

beforeEach(() => {
  backendPort.__backendPort = 1;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete backendPort.__backendPort;
  for (const knowledge of services.splice(0)) knowledge.store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('memory on the send path', () => {
  it('sends without waiting for an archive snapshot', async () => {
    const { knowledge } = await fixture();
    const capture = vi.spyOn(knowledge, 'capture').mockImplementation(() => new Promise<number>(() => undefined));
    const content = await send(knowledge, 'chat-1', 'kiwi orchard');
    expect(content).toContain('ALPHA_FACT_1111');
    expect(capture).not.toHaveBeenCalled();
  });

  it('does not wait for warming other categories, and a warm failure does not fail the send', async () => {
    const { knowledge } = await fixture();
    const warm = vi
      .spyOn(knowledge.intelligence, 'warm')
      .mockImplementation(() => new Promise<number>(() => undefined));
    expect(await send(knowledge, 'chat-1', 'kiwi orchard')).toContain(WORKBARN_CONTEXT_START);
    warm.mockRejectedValue(new Error('embedding worker crashed'));
    expect(await send(knowledge, 'chat-1', 'granite quarry')).toContain(WORKBARN_CONTEXT_START);
    await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(2));
  });

  it('still fails the memory step when retrieval fails within the budget', async () => {
    const { knowledge } = await fixture();
    vi.spyOn(knowledge.intelligence, 'prepareQuery').mockRejectedValue(new Error('index unavailable'));
    await expect(send(knowledge, 'chat-1', 'kiwi orchard')).rejects.toThrow('index unavailable');
  });
});

describe('memory time budget', () => {
  it('a late embedding does not hold the send: the block is built from keyword search for this message', async () => {
    const { knowledge } = await fixture();
    knowledge.memoryBudgetMs = 30;
    const late = deferred();
    vi.spyOn(knowledge.intelligence, 'prepareQuery').mockReturnValue(late.promise);
    const started = Date.now();
    const content = await send(knowledge, 'chat-new', 'kiwi orchard');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(content.startsWith('kiwi orchard')).toBe(true);
    expect(content).toContain('ALPHA_FACT_1111');
    late.resolve();
  });

  it('each late message gets memories for its own text, not the previous block', async () => {
    const { knowledge } = await fixture();
    knowledge.memoryBudgetMs = 30;
    const prepareQuery = vi.spyOn(knowledge.intelligence, 'prepareQuery');
    expect(await send(knowledge, 'chat-1', 'kiwi orchard')).toContain('ALPHA_FACT_1111');
    const late = deferred();
    prepareQuery.mockReturnValueOnce(late.promise);
    const started = Date.now();
    const second = await send(knowledge, 'chat-1', 'granite quarry');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(second).toContain('BETA_FACT_2222');
    late.resolve();
  });

  it('counts a late block toward the full-block schedule, since it was really sent', async () => {
    const { knowledge } = await fixture();
    knowledge.memoryBudgetMs = 30;
    const late = deferred();
    vi.spyOn(knowledge.intelligence, 'prepareQuery').mockReturnValueOnce(late.promise);
    const counted = (): number =>
      Number(
        knowledge.store.database.prepare('SELECT messages FROM memory_conversations WHERE conversation=?').get('chat-2')
          ?.messages || 0
      );
    // The first message gets the full block (preferences, notes) even when its embedding is late.
    expect(await send(knowledge, 'chat-2', 'kiwi orchard')).toContain('Persistent user preferences');
    expect(counted()).toBe(1);
    late.resolve();
    await late.promise;
    expect(await send(knowledge, 'chat-2', 'kiwi orchard')).not.toContain('Persistent user preferences');
    expect(counted()).toBe(2);
  });
});
