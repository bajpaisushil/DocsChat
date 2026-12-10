import { describe, expect, it } from 'vitest';
import { findMarkerGroups, normalizeMarkerBrackets, normalizeMarkers } from '../../../src/rag/citations.js';

describe('normalizeMarkerBrackets', () => {
  it('turns lenticular brackets into square ones, one character at a time', () => {
    expect(normalizeMarkerBrackets('Notice is 60 days【1】.')).toBe('Notice is 60 days[1].');
    // Works on stream deltas that split a marker.
    expect(['Notice 【', '1', '】.'].map(normalizeMarkerBrackets).join('')).toBe('Notice [1].');
  });

  it('returns ordinary text untouched', () => {
    const text = 'Rent is $1,200 [2].';
    expect(normalizeMarkerBrackets(text)).toBe(text);
  });
});

describe('normalizeMarkers', () => {
  it('drops the position suffix some models add inside a marker', () => {
    expect(normalizeMarkers('Rent is $1,200【2†L1-L3】 and due monthly【2†source】.')).toBe('Rent is $1,200[2] and due monthly[2].');
  });

  it('produces markers the parser understands', () => {
    const groups = findMarkerGroups(normalizeMarkers('Up to 18 days【1】【3†L4】.'));
    expect(groups.map((g) => g.numbers)).toEqual([[1], [3]]);
  });

  it('leaves daggers outside markers alone', () => {
    expect(normalizeMarkers('See note † below [1].')).toBe('See note † below [1].');
  });
});
