import { describe, expect, it } from 'vitest';
import { markersIn, passageToCitation, relevanceScore } from '../../../src/services/chat.js';
import { titleFromQuestion } from '../../../src/services/conversations.js';
import { toDocumentDTO, toMessageDTO, toWarnings, type VersionRow } from '../../../src/services/dto.js';
import type { SourcePassage } from '../../../src/rag/types.js';

const at = new Date('2026-01-01T00:00:00Z');

function version(n: number, status: VersionRow['status'], id = `v${n}`): VersionRow {
  return {
    id,
    document_id: 'd1',
    version_number: n,
    filename: `file-v${n}.pdf`,
    file_kind: 'pdf',
    mime_type: 'application/pdf',
    size_bytes: 1000,
    status,
    stage: status === 'processing' ? 'embedding' : null,
    progress: status === 'ready' ? 1 : 0.5,
    error: null,
    page_count: 3,
    chunk_count: 4,
    warnings: [{ code: 'tables_detected', message: 'Found 1 table.' }, { bogus: true }],
    chunk_tokens: null,
    chunk_overlap_tokens: null,
    created_at: at,
    processed_at: null,
    superseded_at: null,
  };
}

describe('toDocumentDTO', () => {
  const doc = { id: 'd1', title: 'Doc', current_version_id: 'v2', created_at: at, updated_at: at };

  it('picks current by pointer and pending = newest unfinished version newer than current', () => {
    const dto = toDocumentDTO(doc, [version(1, 'superseded'), version(2, 'ready'), version(3, 'processing')]);
    expect(dto.current?.id).toBe('v2');
    expect(dto.pending?.id).toBe('v3');
    expect(dto.versionCount).toBe(3);
    expect(dto.current?.warnings).toEqual([{ code: 'tables_detected', message: 'Found 1 table.' }]);
    expect(dto.pending?.stage).toBe('embedding');
  });

  it('does not report an older failed version as pending', () => {
    const dto = toDocumentDTO(doc, [version(1, 'failed', 'v1'), version(2, 'ready')]);
    expect(dto.pending).toBeNull();
  });

  it('has no current version until one is ready', () => {
    const dto = toDocumentDTO({ ...doc, current_version_id: null }, [version(1, 'queued', 'v1')]);
    expect(dto.current).toBeNull();
    expect(dto.pending?.status).toBe('queued');
  });

  it('reports the sizes a version was split with, and null when they were not recorded', () => {
    const split = { ...version(2, 'ready'), chunk_tokens: 260, chunk_overlap_tokens: 40 };
    const dto = toDocumentDTO(doc, [version(1, 'superseded'), split]);
    expect(dto.current?.chunking).toEqual({ chunkTokens: 260, chunkOverlapTokens: 40 });

    const older = toDocumentDTO({ ...doc, current_version_id: 'v1' }, [version(1, 'ready')]);
    expect(older.current?.chunking).toBeNull();
    // Half a record is treated as no record.
    const half = toDocumentDTO(doc, [{ ...version(2, 'ready'), chunk_tokens: 260 }]);
    expect(half.current?.chunking).toBeNull();
  });
});

describe('message mapping', () => {
  it('nulls assistant-only fields on user messages', () => {
    const dto = toMessageDTO(
      {
        id: 'm1',
        conversation_id: 'c1',
        role: 'user',
        content: 'Hi',
        status: 'complete',
        reply_to: null,
        client_id: 'x',
        answer_status: 'verified',
        provider: 'anthropic',
        model: 'm',
        fallback_reason: null,
        verification: { status: 'verified', checkedSentences: 1, flagged: [], notes: [] },
        created_at: at,
      },
      [],
    );
    expect(dto).toMatchObject({ answerStatus: null, provider: null, model: null, verification: null, citations: [] });
  });

  it('maps passages to citations with a 0..1 score', () => {
    const passage: SourcePassage = {
      marker: 2,
      chunkId: 'k',
      documentId: 'd',
      versionId: 'v',
      documentTitle: 'T',
      versionNumber: 3,
      kind: 'table',
      sectionPath: '',
      pageStart: 4,
      pageEnd: 5,
      content: '| a |',
      flags: {},
      scores: { vector: 0.7, keyword: null, rrf: 0.02, rerank: null },
    };
    expect(passageToCitation(passage)).toEqual({
      marker: 2,
      documentId: 'd',
      versionId: 'v',
      documentTitle: 'T',
      versionNumber: 3,
      isCurrentVersion: true,
      pageStart: 4,
      pageEnd: 5,
      sectionPath: null,
      snippet: '| a |',
      kind: 'table',
      score: 0.7,
    });
    expect(relevanceScore({ ...passage.scores, rerank: 0 })).toBeCloseTo(0.5);
    expect(relevanceScore({ vector: null, keyword: 1, rrf: 0.1, rerank: null })).toBeNull();
  });

  it('finds citation markers in partial answers', () => {
    expect([...markersIn('A [1]. B [2, 3][4]. C [x] [').values()]).toEqual([1, 2, 3, 4]);
  });

  it('titles conversations from the first question (≤ 60 chars)', () => {
    expect(titleFromQuestion('  What   is the notice period? ')).toBe('What is the notice period?');
    const long = titleFromQuestion('x'.repeat(100));
    expect(long).toHaveLength(60);
    expect(long.endsWith('…')).toBe(true);
  });

  it('drops malformed warnings', () => {
    expect(toWarnings('nope')).toEqual([]);
    expect(toWarnings([{ code: 'low_text', message: 'm', pages: [1, 'x', 2] }])).toEqual([
      { code: 'low_text', message: 'm', pages: [1, 2] },
    ]);
  });
});
