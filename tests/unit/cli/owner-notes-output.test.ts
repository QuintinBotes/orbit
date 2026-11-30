/** Owner notes (issue #310) in `orbit status`, `orbit timeline` and the final report: under decisions, oldest first, redacted. */
import { afterEach, describe, expect, it } from 'vitest';
import { systemClock } from '../../../src/core/clock.ts';
import { getRun } from '../../../src/controller/run-store.ts';
import { buildFinalReport, renderMarkdown } from '../../../src/controller/report.ts';
import { listDecisions } from '../../../src/storage/decisions.ts';
import { makeLab, type Lab } from './lab.ts';

const labs: Lab[] = [];
afterEach(() => labs.splice(0).forEach((l) => l.close()));

// Assembled at runtime so no secret scanner flags this file.
const TOKEN = `ghp_${'a1B2'.repeat(9)}`;

async function toldRun(): Promise<{ l: Lab; id: string }> {
  const l = makeLab();
  labs.push(l);
  const run = l.newRun();
  l.moveTo(run.id, ['PREFLIGHT']);
  for (const text of ['use the existing date helper', `push with ${TOKEN} if you must`]) {
    const r = await l.cli(['tell', run.id, text]);
    expect(r.code, r.err).toBe(0);
  }
  return { l, id: run.id };
}

describe('owner notes in the outputs', () => {
  it('stores the note text redacted', async () => {
    const { l, id } = await toldRun();
    const texts = listDecisions(l.db(), id, { kind: 'owner.note' }).map((d) => (d.data as { text: string }).text);
    expect(texts).toEqual(['use the existing date helper', 'push with [REDACTED:github-token] if you must']);
  });

  it('orbit status lists them in order, in text and JSON', async () => {
    const { l, id } = await toldRun();
    const text = await l.cli(['status', id]);
    expect(text.code, text.err).toBe(0);
    expect(text.out).toContain('owner notes: 2 (every later worker session reads them)');
    expect(text.out.indexOf('alice: use the existing date helper')).toBeLessThan(text.out.indexOf('alice: push with [REDACTED:github-token] if you must'));
    expect(text.out).not.toContain(TOKEN);
    const json = JSON.parse((await l.cli(['status', id, '--json'])).out) as { owner_notes: { by: string; text: string; criterion_id: string | null }[] };
    expect(json.owner_notes.map((n) => [n.by, n.text, n.criterion_id])).toEqual([
      ['alice', 'use the existing date helper', null],
      ['alice', 'push with [REDACTED:github-token] if you must', null],
    ]);
  });

  it('orbit timeline shows each note as a decision', async () => {
    const { l, id } = await toldRun();
    const r = await l.cli(['timeline', id]);
    expect(r.code, r.err).toBe(0);
    const lines = r.out.split('\n').filter((x) => x.includes('owner.note'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/ decision +owner\.note: note from alice: use the existing date helper/);
    expect(lines[1]).toContain('[REDACTED:github-token]');
    expect(r.out).not.toContain(TOKEN);
  });

  it('the final report lists them under decisions', async () => {
    const { l, id } = await toldRun();
    const report = buildFinalReport(l.db(), getRun(l.db(), id), { runDir: l.base, clock: systemClock, snapshot: null });
    expect(report.decisions.filter((d) => d.kind === 'owner.note').map((d) => d.summary)).toEqual(['note from alice: use the existing date helper', 'note from alice: push with [REDACTED:github-token] if you must']);
    const md = renderMarkdown(report);
    expect(md.slice(md.indexOf('## Decisions'))).toContain('owner.note: note from alice: use the existing date helper');
    expect(md).not.toContain(TOKEN);
  });

  it('refuses an empty or overlong note, and says how to continue a paused run', async () => {
    const l = makeLab();
    labs.push(l);
    const run = l.newRun();
    l.moveTo(run.id, ['PREFLIGHT']);
    expect((await l.cli(['tell', run.id])).code).toBe(2);
    expect((await l.cli(['tell', run.id, '--criterion', ' '])).err).toMatch(/--criterion needs a statement/);
    expect((await l.cli(['tell', run.id, 'x'.repeat(4_001)])).err).toMatch(/at most 4000 characters/);
    expect(listDecisions(l.db(), run.id, { kind: 'owner.note' })).toEqual([]);
    expect((await l.cli(['pause', run.id])).code).toBe(0);
    const told = await l.cli(['tell', run.id, 'use the date helper']);
    expect(told.code, told.err).toBe(0);
    expect(told.out).toContain(`The run is paused. Continue it with: orbit resume ${run.id}`);
  });
});
