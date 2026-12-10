import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  ChatStreamEvent,
  ConversationDTO,
  ConversationDetailDTO,
  MessageDTO,
} from '@docschat/shared';
import { closeDatabase, countRows, resetDatabase, systemDb } from './helpers/db.js';
import { fakeAnswerer } from './helpers/fakes.js';
import {
  ORIGIN,
  PASSWORD,
  buildApp,
  drainJobs,
  parseSse,
  signup,
  textFile,
  uploadFile,
  type Agent,
} from './helpers/http.js';

const answerer = fakeAnswerer();
const { app, deps } = buildApp({ answerQuestion: answerer.answer });
let agent: Agent;
let email: string;
let documentId: string;
let versionId: string;

beforeAll(async () => {
  await resetDatabase();
  ({ agent, email } = await signup(app));
  const up = await uploadFile(
    agent,
    'leave-policy.txt',
    textFile('# Leave Policy\n\nEmployees receive 42 days of paid leave per year.\n\nCarry-over is capped at 5 days.\n'),
  );
  documentId = up.created.documentId;
  versionId = up.created.uploadId;
  await drainJobs(deps);
});
afterAll(closeDatabase);

async function newConversation(body: object = {}): Promise<ConversationDTO> {
  return (await agent.post('/api/conversations').send(body).expect(201)).body as ConversationDTO;
}

async function ask(conversationId: string, content: string, clientId: string = randomUUID()): Promise<ChatStreamEvent[]> {
  const res = await agent
    .post(`/api/conversations/${conversationId}/messages`)
    .send({ content, clientId })
    .expect(200)
    .expect('Content-Type', /text\/event-stream/);
  return parseSse<ChatStreamEvent>(res.text);
}

describe('chat over SSE', () => {
  it('streams events in order and persists both messages with citation snapshots', async () => {
    answerer.script = 'answer';
    const conv = await newConversation();
    expect(conv.title).toBe('New chat');
    const events = await ask(conv.id, '  How many days of paid leave do employees get per year?  ');

    expect(events.map((e) => e.type)).toEqual([
      'user_message',
      'status',
      'sources',
      'status',
      'status',
      'provider',
      'delta',
      'delta',
      'status',
      'final',
    ]);
    const first = events[0];
    expect(first?.type === 'user_message' && first.message).toMatchObject({
      role: 'user',
      content: 'How many days of paid leave do employees get per year?',
      status: 'complete',
      citations: [],
      answerStatus: null,
    });
    const sources = events.find((e) => e.type === 'sources');
    expect(sources?.type === 'sources' && sources.sources[0]).toMatchObject({
      marker: 1,
      documentId,
      versionId,
      documentTitle: 'Leave Policy',
      versionNumber: 1,
      isCurrentVersion: true,
      kind: 'text',
    });
    const final = events.at(-1);
    if (final?.type !== 'final') throw new Error('expected a final event');
    expect(final.message).toMatchObject({
      role: 'assistant',
      status: 'complete',
      content: 'The answer is 42 [1]. That is all.',
      answerStatus: 'verified',
      provider: 'anthropic',
      model: 'Fake Claude',
      verification: { status: 'verified' },
    });
    expect(final.message.citations).toHaveLength(1);
    expect(final.message.citations[0]).toMatchObject({ marker: 1, documentId, versionId, isCurrentVersion: true });
    expect(final.message.citations[0]?.score).toBeGreaterThan(0.5);

    const detail = (await agent.get(`/api/conversations/${conv.id}`).expect(200)).body as ConversationDetailDTO;
    expect(detail.conversation.title).toBe('How many days of paid leave do employees get per year?');
    expect(detail.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(detail.messages[1]).toEqual(final.message);
  });

  it('titles a conversation from the first question, trimmed to 60 characters', async () => {
    const conv = await newConversation();
    const long = 'Explain in great detail every single rule about carrying over unused leave days between years';
    await ask(conv.id, long);
    const detail = (await agent.get(`/api/conversations/${conv.id}`).expect(200)).body as ConversationDetailDTO;
    expect(detail.conversation.title.length).toBeLessThanOrEqual(60);
    expect(detail.conversation.title.endsWith('…')).toBe(true);
    // A second question does not retitle it.
    await ask(conv.id, 'And what about sick leave?');
    const again = (await agent.get(`/api/conversations/${conv.id}`).expect(200)).body as ConversationDetailDTO;
    expect(again.conversation.title).toBe(detail.conversation.title);
  });

  it('is idempotent on clientId: a replay emits user_message + final only and stores nothing new', async () => {
    const conv = await newConversation();
    const clientId = randomUUID();
    const firstRun = await ask(conv.id, 'How long is the carry-over cap?', clientId);
    const firstFinal = firstRun.at(-1);
    const countBefore = await countRows('messages', 'conversation_id = $1', [conv.id]);
    const calls = answerer.inputs.length;

    const replay = await ask(conv.id, 'How long is the carry-over cap?', clientId);
    expect(replay.map((e) => e.type)).toEqual(['user_message', 'final']);
    expect(replay[1]).toEqual(firstFinal);
    expect(answerer.inputs.length).toBe(calls);
    expect(await countRows('messages', 'conversation_id = $1', [conv.id])).toBe(countBefore);
  });

  it('passes the last 3 exchanges as history and the user LLM options to the answerer', async () => {
    const conv = await newConversation({ documentIds: [documentId] });
    for (const q of ['Q1 about leave?', 'Q2 about leave?', 'Q3 about leave?', 'Q4 about leave?']) await ask(conv.id, q);
    const input = answerer.inputs.at(-1);
    expect(input?.question).toBe('Q4 about leave?');
    expect(input?.documentIds).toEqual([documentId]);
    expect(input?.history.map((h) => h.question)).toEqual(['Q1 about leave?', 'Q2 about leave?', 'Q3 about leave?']);
    expect(input?.history.every((h) => h.answer === 'The answer is 42 [1]. That is all.')).toBe(true);
    expect(input?.llm).toEqual({ privacyMode: 'standard' });
  });

  it('persists an error status and emits an error event when answering blows up', async () => {
    answerer.script = 'throw';
    const conv = await newConversation();
    const events = await ask(conv.id, 'Will this fail?');
    answerer.script = 'answer';
    const last = events.at(-1);
    expect(last).toEqual({
      type: 'error',
      code: 'internal',
      message: 'Something went wrong while answering. Please try again.',
    });
    const detail = (await agent.get(`/api/conversations/${conv.id}`).expect(200)).body as ConversationDetailDTO;
    expect(detail.messages.map((m) => [m.role, m.status])).toEqual([
      ['user', 'complete'],
      ['assistant', 'error'],
    ]);

    // Retrying with the same clientId answers again and replaces the failed reply.
    const clientId = (await systemDb.query<{ client_id: string }>(
      `SELECT client_id FROM messages WHERE conversation_id = $1 AND role = 'user'`,
      [conv.id],
    )).rows[0]?.client_id;
    const retry = await ask(conv.id, 'Will this fail?', clientId);
    expect(retry.at(-1)?.type).toBe('final');
    const after = (await agent.get(`/api/conversations/${conv.id}`).expect(200)).body as ConversationDetailDTO;
    expect(after.messages.map((m) => [m.role, m.status])).toEqual([
      ['user', 'complete'],
      ['assistant', 'complete'],
    ]);
  });

  it('validates the message body and 404s for unknown conversations', async () => {
    const conv = await newConversation();
    await agent.post(`/api/conversations/${conv.id}/messages`).send({ content: '   ', clientId: 'x' }).expect(400);
    await agent.post(`/api/conversations/${conv.id}/messages`).send({ content: 'Hi' }).expect(400);
    await agent
      .post(`/api/conversations/${randomUUID()}/messages`)
      .send({ content: 'Hi', clientId: randomUUID() })
      .expect(404);
    await agent
      .post(`/api/conversations/${conv.id}/messages`)
      .send({ content: 'Hi', clientId: randomUUID(), documentIds: [randomUUID()] })
      .expect(400);
  });

  it('marks citations to a superseded version as not current, and withholds that answer from history', async () => {
    const conv = await newConversation();
    const events = await ask(conv.id, 'How many leave days?');
    const final = events.at(-1);
    if (final?.type !== 'final') throw new Error('expected final');
    // Upload and process v2 of the cited document.
    await uploadFile(agent, 'leave-policy-v2.txt', textFile('# Leave Policy\n\nEmployees now receive 45 days.\n'), {
      documentId,
    });
    await drainJobs(deps);

    const detail = (await agent.get(`/api/conversations/${conv.id}`).expect(200)).body as ConversationDetailDTO;
    const answer = detail.messages.find((m) => m.id === final.message.id) as MessageDTO;
    expect(answer.citations[0]).toMatchObject({ versionId, isCurrentVersion: false });
    expect(answer.citations[0]?.snippet).toContain('42 days'); // snapshot stays readable
    expect(answer.content).toBe('The answer is 42 [1]. That is all.');

    await ask(conv.id, 'And now?');
    expect(answerer.inputs.at(-1)?.history).toEqual([{ question: 'How many leave days?', answer: null }]);
  });

  it('rate-limits messages per user', async () => {
    const limited = buildApp({ answerQuestion: answerer.answer }, { rateLimits: { messages: 1 } }).app;
    const s = await signup(limited);
    const conv = (await s.agent.post('/api/conversations').send({}).expect(201)).body as ConversationDTO;
    await s.agent.post(`/api/conversations/${conv.id}/messages`).send({ content: 'one', clientId: randomUUID() }).expect(200);
    await s.agent.post(`/api/conversations/${conv.id}/messages`).send({ content: 'two', clientId: randomUUID() }).expect(429);
  });
});

describe('client abort', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('persists the partial answer as stopped when the client disconnects', async () => {
    answerer.script = 'hang-after-delta';
    // Sign in with a raw HTTP client so the request can really be cut mid-stream.
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const sessionCookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const created = await fetch(`${base}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, Cookie: sessionCookie },
      body: '{}',
    });
    const myConv = (await created.json()) as ConversationDTO;

    const controller = new AbortController();
    const res = await fetch(`${base}/api/conversations/${myConv.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN, Cookie: sessionCookie },
      body: JSON.stringify({ content: 'Tell me everything', clientId: randomUUID() }),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    if (!reader) throw new Error('no body');
    let received = '';
    while (!received.includes('"type":"delta"')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += Buffer.from(chunk.value).toString('utf8');
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);

    await vi.waitFor(
      async () => {
        const { rows } = await systemDb.query<{ status: string; content: string }>(
          `SELECT status, content FROM messages WHERE conversation_id = $1 AND role = 'assistant'`,
          [myConv.id],
        );
        expect(rows[0]).toEqual({ status: 'stopped', content: 'The answer is 42 [1].' });
      },
      { timeout: 5000, interval: 50 },
    );
    answerer.script = 'answer';
    // The partial answer keeps the citation its text refers to.
    expect(await countRows('message_citations', `message_id IN (SELECT id FROM messages WHERE conversation_id = $1)`, [myConv.id])).toBe(1);
  });
});
