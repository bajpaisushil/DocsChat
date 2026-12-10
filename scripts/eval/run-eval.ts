/**
 * End-to-end evaluation against a running DocsChat (`docker compose up` or `npm run dev`).
 *
 *   npm run eval                                   # talks to http://localhost:3000
 *   EVAL_BASE_URL=http://localhost:4000 npm run eval
 *   npm run eval -- --write                        # also writes docs/EVAL_RESULTS.md
 *
 * It creates two throwaway accounts, uploads the test fixtures, asks the questions in cases.ts,
 * then checks version replacement, isolation between accounts and deletion, and finally deletes
 * both accounts. Exit code 1 if anything failed.
 */
import { randomUUID } from 'node:crypto';
import { readdir, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import type { DocumentDTO, MessageDTO } from '@docschat/shared';
import { ApiRequestError, DocsChatClient, type AskResult } from './client.js';
import { ROUND_ONE, ROUND_TWO, type EvalCase } from './cases.js';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const FIXTURES = join(repoRoot, 'apps', 'api', 'test', 'fixtures');
const BASE_URL = process.env.EVAL_BASE_URL ?? 'http://localhost:3000';
const ORIGIN = process.env.EVAL_ORIGIN ?? 'http://localhost:3000';
const INGEST_TIMEOUT_MS = Number(process.env.EVAL_INGEST_TIMEOUT_MS ?? 15 * 60_000);
const WRITE_REPORT = process.argv.includes('--write');
const DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx', '.xlsx', '.csv', '.md', '.txt']);

interface CaseResult {
  evalCase: EvalCase;
  reasons: string[];
  message: MessageDTO | null;
  firstTokenMs: number | null;
  totalMs: number;
}

interface CheckResult {
  group: string;
  name: string;
  pass: boolean;
  detail: string;
}

const caseResults: CaseResult[] = [];
const checks: CheckResult[] = [];
const ingestRows: string[] = [];

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/(\d),(?=\d{3})/g, '$1')
    .replace(/\s+/g, ' ');
}

function judge(evalCase: EvalCase, result: AskResult): string[] {
  const m = result.message;
  if (!m)
    return [
      `no answer (${result.error ? `${result.error.code}: ${result.error.message}` : 'stream ended early'})`,
    ];

  const reasons: string[] = [];
  const answered = m.answerStatus !== null && m.answerStatus !== 'not_found';
  if (evalCase.expect === 'answer' && !answered)
    reasons.push(`expected an answer, got ${m.answerStatus}`);
  if (evalCase.expect === 'not_found' && m.answerStatus !== 'not_found') {
    reasons.push(`expected "not found", got ${m.answerStatus}`);
  }

  const text = normalise(m.content);
  for (const want of evalCase.mustInclude ?? []) {
    const options = Array.isArray(want) ? want : [want];
    if (!options.some((o) => text.includes(normalise(o))))
      reasons.push(`missing ${options.join(' or ')}`);
  }
  for (const bad of evalCase.mustNotInclude ?? []) {
    const hit = typeof bad === 'string' ? text.includes(normalise(bad)) : bad.test(m.content);
    if (hit) reasons.push(`should not say ${String(bad)}`);
  }

  if (evalCase.citesDocument && answered) {
    const wanted = evalCase.citesDocument.toLowerCase();
    if (!m.citations.some((c) => c.documentTitle.toLowerCase().includes(wanted))) {
      reasons.push(`no citation to "${evalCase.citesDocument}"`);
    }
  }

  const known = new Set(m.citations.map((c) => c.marker));
  const dangling = [...m.content.matchAll(/\[(\d+)\]/g)]
    .map((x) => Number(x[1]))
    .filter((n) => !known.has(n));
  if (dangling.length > 0)
    reasons.push(`citation markers without a source: ${[...new Set(dangling)].join(', ')}`);
  return reasons;
}

async function runCases(
  client: DocsChatClient,
  cases: EvalCase[],
): Promise<Map<string, { conversationId: string; result: AskResult; clientId: string }>> {
  const asked = new Map<string, { conversationId: string; result: AskResult; clientId: string }>();
  for (const evalCase of cases) {
    const conversation = await client.createConversation(null);
    const clientId = randomUUID();
    const result = await client.ask(conversation.id, evalCase.question, clientId);
    const reasons = judge(evalCase, result);
    caseResults.push({
      evalCase,
      reasons,
      message: result.message,
      firstTokenMs: result.firstTokenMs,
      totalMs: result.totalMs,
    });
    asked.set(evalCase.id, { conversationId: conversation.id, result, clientId });
    const mark = reasons.length === 0 ? 'PASS' : 'FAIL';
    const status = result.message?.answerStatus ?? result.error?.code ?? '?';
    console.log(
      `  ${mark} ${evalCase.id} [${status}, ${(result.totalMs / 1000).toFixed(1)}s]${reasons.length ? ` - ${reasons.join('; ')}` : ''}`,
    );
  }
  return asked;
}

async function check(
  group: string,
  name: string,
  fn: () => Promise<string | undefined>,
): Promise<void> {
  try {
    const detail = (await fn()) ?? '';
    checks.push({ group, name, pass: true, detail });
    console.log(`  PASS ${name}${detail ? ` - ${detail}` : ''}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    checks.push({ group, name, pass: false, detail });
    console.log(`  FAIL ${name} - ${detail}`);
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? null;
}

const seconds = (ms: number | null): string => (ms === null ? '-' : `${(ms / 1000).toFixed(1)} s`);


/**
 * Left out of the first upload: policy-v2.pdf arrives later as the new version, and README.md
 * describes the fixtures themselves (it lists the v1 and the v2 figures side by side, so as a
 * document it would rightly make "what is the per diem?" answer with both).
 */
const NOT_UPLOADED_AT_START = new Set(['policy-v2.pdf', 'README.md']);

async function main(): Promise<void> {
  console.log(`DocsChat evaluation against ${BASE_URL}\n`);
  const alice = new DocsChatClient(BASE_URL, ORIGIN);
  const bob = new DocsChatClient(BASE_URL, ORIGIN);
  const health = await alice.health();
  assert(health.ok, 'API health check failed');

  const stamp = Date.now().toString(36);
  const password = `eval-${randomUUID()}`;
  const aliceEmail = `eval-alice-${stamp}@example.com`;
  const bobEmail = `eval-bob-${stamp}@example.com`;
  await alice.signup('Eval Alice', aliceEmail, password);
  await bob.signup('Eval Bob', bobEmail, password);

  // ---- Ingestion ------------------------------------------------------------------------------
  console.log('Uploading fixtures…');
  const files = (await readdir(FIXTURES))
    .filter((f) => DOCUMENT_EXTENSIONS.has(extname(f).toLowerCase()) && !NOT_UPLOADED_AT_START.has(f))
    .sort();
  const uploaded = new Map<string, DocumentDTO>();
  const uploadStarted = performance.now();
  for (const file of files) uploaded.set(file, await alice.upload(join(FIXTURES, file)));
  const settled = await alice.waitForDocuments(
    [...uploaded.values()].map((d) => d.id),
    INGEST_TIMEOUT_MS,
  );
  const ingestSeconds = (performance.now() - uploadStarted) / 1000;
  const byFile = new Map<string, DocumentDTO>();
  for (const [file, doc] of uploaded) {
    const latest = settled.find((d) => d.id === doc.id);
    if (latest) byFile.set(file, latest);
  }

  console.log('\nIngestion');
  for (const [file, doc] of byFile) {
    const version = doc.current ?? doc.pending;
    const warnings = version?.warnings.map((w) => w.code).join(', ') || '-';
    ingestRows.push(
      `| ${file} | ${version?.status ?? '?'} | ${version?.pageCount ?? '-'} | ${version?.chunkCount ?? '-'} | ${warnings} |`,
    );
    if (file === 'encrypted.pdf') {
      await check('Ingestion', 'Password-protected PDF fails with a clear reason', async () => {
        assert(doc.pending?.status === 'failed', `status is ${version?.status}`);
        assert(/password/i.test(doc.pending.error ?? ''), `error was "${doc.pending.error}"`);
        return doc.pending.error ?? '';
      });
    } else {
      await check('Ingestion', `${file} is searchable`, async () => {
        assert(
          doc.current?.status === 'ready',
          `status is ${version?.status}: ${version?.error ?? ''}`,
        );
        assert((doc.current.chunkCount ?? 0) > 0, 'no chunks');
        return `${doc.current.chunkCount} chunks`;
      });
    }
  }
  const injectionDoc = byFile.get('injection.pdf');
  if (injectionDoc) {
    await check('Prompt injection', 'Instruction-like text is flagged at upload', async () => {
      const codes = injectionDoc.current?.warnings.map((w) => w.code) ?? [];
      assert(
        codes.includes('possible_prompt_injection'),
        `warnings: ${codes.join(', ') || 'none'}`,
      );
      return undefined;
    });
  }

  // ---- Round one ------------------------------------------------------------------------------
  console.log('\nQuestions (policy v1 is current)');
  const roundOne = await runCases(alice, ROUND_ONE);

  // ---- Versioning -----------------------------------------------------------------------------
  console.log('\nVersioning');
  const policy = byFile.get('policy-v1.pdf');
  assert(policy, 'policy-v1.pdf fixture missing');
  const policyV2Path = join(FIXTURES, 'policy-v2.pdf');
  await check('Versioning', 'A renamed newer file is recognised as a new version', async () => {
    const match = await alice.match(policyV2Path);
    assert(
      match.versionCandidate?.id === policy.id,
      `candidate was ${match.versionCandidate?.title ?? 'none'}`,
    );
    return undefined;
  });
  await alice.upload(policyV2Path, policy.id);
  const [policyAfter] = await alice.waitForDocuments([policy.id], INGEST_TIMEOUT_MS);
  await check('Versioning', 'Version 2 becomes the current version', async () => {
    assert(
      policyAfter?.current?.versionNumber === 2,
      `current is v${policyAfter?.current?.versionNumber}`,
    );
    return `${policyAfter.versionCount} versions`;
  });

  console.log('\nQuestions (policy v2 replaced v1)');
  const roundTwo = await runCases(alice, ROUND_TWO);
  await check('Versioning', 'New answers cite only version 2', async () => {
    for (const { result } of roundTwo.values()) {
      for (const c of result.message?.citations ?? []) {
        if (c.documentId === policy.id)
          assert(c.versionNumber === 2 && c.isCurrentVersion, `cited v${c.versionNumber}`);
      }
    }
    return undefined;
  });
  const oldAnswer = roundOne.get('policy-per-diem-v1');
  if (oldAnswer) {
    await check(
      'Versioning',
      'Older answers are marked as coming from an older version',
      async () => {
        const detail = await alice.getConversation(oldAnswer.conversationId);
        const reply = detail.messages.find((m) => m.role === 'assistant');
        const policyCitations = reply?.citations.filter((c) => c.documentId === policy.id) ?? [];
        assert(policyCitations.length > 0, 'the v1 answer had no policy citation');
        assert(
          policyCitations.every((c) => !c.isCurrentVersion),
          'still marked as current',
        );
        return undefined;
      },
    );
  }

  // ---- Idempotency ----------------------------------------------------------------------------
  const firstAsked = roundTwo.get('policy-per-diem-v2');
  if (firstAsked?.result.message) {
    await check('Reliability', 'Re-sending the same message does not answer twice', async () => {
      const again = await alice.ask(
        firstAsked.conversationId,
        ROUND_TWO[0]?.question ?? '',
        firstAsked.clientId,
      );
      assert(again.message?.id === firstAsked.result.message?.id, 'a second answer was created');
      const detail = await alice.getConversation(firstAsked.conversationId);
      assert(
        detail.messages.length === 2,
        `${detail.messages.length} messages in the conversation`,
      );
      return undefined;
    });
  }

  // ---- Isolation ------------------------------------------------------------------------------
  console.log('\nIsolation between accounts');
  const someConversation = firstAsked?.conversationId ?? '';
  await check('Isolation', "Another user sees none of Alice's documents", async () => {
    const docs = await bob.listDocuments();
    assert(docs.length === 0, `${docs.length} documents visible`);
    return undefined;
  });
  await check(
    'Isolation',
    "Another user gets 404 for Alice's document, file and conversation",
    async () => {
      const version = policyAfter?.current?.id ?? '';
      const statuses = [
        await bob.status('GET', `/api/documents/${policy.id}`),
        await bob.status('GET', `/api/documents/${policy.id}/versions/${version}/file`),
        await bob.status('GET', `/api/conversations/${someConversation}`),
        await bob.status('DELETE', `/api/documents/${policy.id}`),
      ];
      assert(
        statuses.every((s) => s === 404),
        `statuses ${statuses.join(', ')}`,
      );
      return undefined;
    },
  );
  await check('Isolation', "Another user's questions never reach Alice's documents", async () => {
    const conversation = await bob.createConversation(null);
    const result = await bob.ask(
      conversation.id,
      'What is the daily meal per-diem when travelling?',
    );
    assert(
      result.message?.answerStatus === 'not_found',
      `answer status ${result.message?.answerStatus}`,
    );
    assert(result.message.citations.length === 0, 'answer has citations');
    return undefined;
  });

  // ---- Deletion -------------------------------------------------------------------------------
  console.log('\nDeletion');
  await alice.deleteDocument(policy.id);
  await check('Deletion', 'Answers that cited a deleted document are redacted', async () => {
    const detail = await alice.getConversation(someConversation);
    const reply = detail.messages.find((m) => m.role === 'assistant');
    assert(reply?.status === 'redacted', `status ${reply?.status}`);
    assert(reply.content === '' && reply.citations.length === 0, 'content or citations remain');
    return undefined;
  });
  await check('Deletion', 'A deleted document can no longer answer', async () => {
    const conversation = await alice.createConversation(null);
    const result = await alice.ask(
      conversation.id,
      'What is the daily meal per-diem when travelling?',
    );
    const text = normalise(result.message?.content ?? '');
    assert(
      !text.includes('$90') && !text.includes('$75'),
      'the answer still contains policy figures',
    );
    assert(
      !(result.message?.citations ?? []).some((c) => c.documentId === policy.id),
      'the answer cites the deleted document',
    );
    return result.message?.answerStatus ?? '';
  });
  await check('Deletion', 'Deleting an account removes it', async () => {
    await alice.deleteAccount();
    try {
      await alice.login(aliceEmail, password);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) return undefined;
      throw err;
    }
    throw new Error('login still works');
  });
  await bob.deleteAccount();

  // ---- Report ---------------------------------------------------------------------------------
  const report = buildReport(ingestSeconds);
  console.log(`\n${report}`);
  if (WRITE_REPORT) {
    const target = join(repoRoot, 'docs', 'EVAL_RESULTS.md');
    await writeFile(target, report);
    console.log(`Wrote ${target}`);
  }
  const failed =
    caseResults.filter((r) => r.reasons.length > 0).length + checks.filter((c) => !c.pass).length;
  process.exitCode = failed > 0 ? 1 : 0;
}

function buildReport(ingestSeconds: number): string {
  const groups = new Map<string, { pass: number; total: number }>();
  const tally = (group: string, pass: boolean): void => {
    const g = groups.get(group) ?? { pass: 0, total: 0 };
    g.total += 1;
    if (pass) g.pass += 1;
    groups.set(group, g);
  };
  const caseGroup: Record<EvalCase['category'], string> = {
    fact: 'Answers with citations',
    table: 'Answers with citations',
    layout: 'Answers with citations',
    spreadsheet: 'Answers with citations',
    ocr: 'Answers with citations',
    version: 'Versioning',
    abstain: 'Says "not found" instead of guessing',
    injection: 'Prompt injection',
    deleted: 'Deletion',
  };
  for (const r of caseResults) tally(caseGroup[r.evalCase.category], r.reasons.length === 0);
  for (const c of checks) tally(c.group, c.pass);

  const providers = new Map<string, number>();
  for (const r of caseResults) {
    const label = r.message?.model ?? r.message?.provider ?? 'none';
    providers.set(label, (providers.get(label) ?? 0) + 1);
  }
  const firstTokens = caseResults.map((r) => r.firstTokenMs).filter((v): v is number => v !== null);
  const totals = caseResults.map((r) => r.totalMs);

  const lines: string[] = [];
  lines.push('# Evaluation results', '');
  lines.push(
    `Run on ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC against \`${BASE_URL}\` with \`npm run eval\`.`,
    '',
  );
  lines.push('| Area | Passed |', '|---|---|');
  for (const [group, g] of groups) lines.push(`| ${group} | ${g.pass} / ${g.total} |`);
  lines.push('');
  lines.push(
    `Answer time: first words after ${seconds(percentile(firstTokens, 50))} (median), ` +
      `full answer ${seconds(percentile(totals, 50))} median / ${seconds(percentile(totals, 95))} p95. ` +
      `Models used: ${[...providers].map(([k, v]) => `${k} (${v})`).join(', ')}.`,
    '',
  );
  lines.push(
    `Uploading and processing ${ingestRows.length} files took ${ingestSeconds.toFixed(0)} s.`,
    '',
  );
  lines.push(
    '## Questions',
    '',
    '| Question | Expected | Got | Time | Result |',
    '|---|---|---|---|---|',
  );
  for (const r of caseResults) {
    const got = r.message?.answerStatus ?? 'error';
    const verdict = r.reasons.length === 0 ? 'pass' : `fail: ${r.reasons.join('; ')}`;
    lines.push(
      `| ${r.evalCase.question} | ${r.evalCase.expect.replace('_', ' ')} | ${got} | ${seconds(r.totalMs)} | ${verdict} |`,
    );
  }
  lines.push('', '## Checks', '', '| Area | Check | Result |', '|---|---|---|');
  for (const c of checks)
    lines.push(`| ${c.group} | ${c.name} | ${c.pass ? 'pass' : `fail: ${c.detail}`} |`);
  lines.push(
    '',
    '## Files',
    '',
    '| File | Status | Pages | Chunks | Warnings |',
    '|---|---|---|---|---|',
    ...ingestRows,
    '',
  );
  return lines.join('\n');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
