import { redact } from '../core/redact.ts';
import type { GoalContract } from '../contract/types.ts';
import type { FinalReport } from '../controller/report.ts';
import { git } from '../evidence/git.ts';

export interface PrEvidence {
  contract: GoalContract;
  report: Pick<FinalReport, 'criteria' | 'ui' | 'checks' | 'proof' | 'reviewer' | 'reviews' | 'review_findings' | 'assumptions' | 'unverified' | 'residual_risks'>;
  reviewId: string;
  template: string;
}

/** Read headings from the base revision used for the run, including repositories with no template. */
export async function templateHeadings(repo: string, base: string): Promise<string> {
  const name = 'pull_request_template.md';
  const entries = async (tree: string) => (await git(repo, ['ls-tree', '-z', tree])).split('\0').filter(Boolean).map((entry) => {
    const tab = entry.indexOf('\t');
    return { type: entry.slice(0, tab).split(' ')[1], path: entry.slice(tab + 1) };
  });
  const root = await entries(base);
  let path: string | undefined;
  for (const dir of ['.github', '', 'docs']) {
    if (dir && !root.some((item) => item.type === 'tree' && item.path === dir)) continue;
    const files = dir ? await entries(`${base}:${dir}`) : root;
    const file = files.find((item) => item.type === 'blob' && item.path.toLowerCase() === name);
    if (file) { path = dir ? dir + '/' + file.path : file.path; break; }
  }
  if (!path) return '';
  const content = await git(repo, ['cat-file', 'blob', `${base}:${path}`]);
  let fence = '';
  return content.split(/\r?\n/).filter((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1]!;
      else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = '';
      return false;
    }
    return !fence && /^ {0,3}#{1,6}\s+\S/.test(line);
  }).join('\n\n');
}

function cell(text: string): string {
  return redact(text).replace(/\s+/g, ' ').replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/>/g, '&gt;').trim();
}

function list(name: string, values: string[]): string {
  return `## ${name}\n\n${values.length ? values.map((v) => '- ' + cell(v)).join('\n') : 'None recorded.'}`;
}

export function evidenceSections(input: PrEvidence): string[] {
  const { contract, report } = input;
  const rows = contract.acceptance_criteria.map((criterion) => {
    const proof = report.proof?.criteria.find((c) => c.criterion_id === criterion.id);
    const entry = report.criteria.find((c) => c.id === criterion.id);
    const kind = criterion.kind ?? 'change';
    const audit = kind === 'person' ? 'waiting on a person' : proof?.audit ? `${proof.status}: ${proof.audit.reason}` : 'not recorded';
    return '| ' + [criterion.id, criterion.statement, kind, (criterion.tests ?? []).join(', ') || 'none mapped', proof?.fail_before?.outcome ?? entry?.fail_before?.outcome ?? 'not recorded', audit, entry?.status ?? 'unverified', entry?.artifacts.map((path) => path.split('/.orbit/').at(-1)!).join(', ') || 'none'].map(cell).join(' | ') + ' |';
  });
  const review = report.reviews.find((r) => r.id === input.reviewId);
  const who = report.reviewer;
  const reviewLines = review ? [`${review.provider}/${review.model ?? 'default'}: ${review.verdict}. ${who ? who.independent ? 'Independent review.' : `Same-provider review: ${who.why_not_independent ?? 'independent reviewer unavailable'}.` : 'Independence not recorded.'}`] : [];
  for (const f of report.review_findings ?? []) if (['open', 'claim_pending', 'advisory'].includes(f.status)) reviewLines.push(`${f.severity}: ${f.claim}`);
  return [
    ['## Acceptance criteria', '', '| ID | Statement | Kind | Mapped tests | Fail-before | Audit | Status | Artifacts |', '| --- | --- | --- | --- | --- | --- | --- | --- |', ...rows].join('\n'),
    list('Checks', report.checks.map((c) => `${c.id}: ${c.status}${c.flaky ? ' (flaky)' : ''}`)),
    ...(report.ui?.length ? [list('Browser journeys', report.ui.map((j) => `${j.journey}: ${j.status}`))] : []),
    list('Review', reviewLines),
    list('Assumptions', report.assumptions.map((a) => `${a.id}: ${a.statement} (${a.status})`)),
    list('Residual risks', report.residual_risks),
    list('Unverified', report.unverified),
  ];
}

/** Retain section headings and the evidence binding even when the largest section needs to be cut. */
export function boundedBody(parts: string[], limit: number): string {
  const sections = parts.filter(Boolean).map((s) => redact(s));
  const marker = '\n[Section truncated to fit the pull request body.]';
  const body = sections.join('\n\n');
  if (body.length <= limit) return body;
  const markerText = marker.trimStart();
  // Find a common cap. Only sections longer than it are cut, leaving short sections and the binding intact.
  const separators = Math.max(0, sections.length - 1) * 2;
  let low = 0;
  let high = limit;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const length = sections.reduce((n, section) => n + Math.min(section.length, mid), separators);
    if (length <= limit) low = mid;
    else high = mid - 1;
  }
  return sections.map((section) => {
    if (section.length <= low) return section;
    if (low <= markerText.length) return markerText.slice(0, low);
    const prefix = section.slice(0, low - marker.length);
    const newline = prefix.lastIndexOf('\n');
    return (newline > 0 ? prefix.slice(0, newline) : prefix) + marker;
  }).join('\n\n').slice(0, limit);
}
