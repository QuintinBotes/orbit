import { OrbitError } from '../core/errors.ts';

export const REVIEWER_STANDARDS = '.orbit/reviewer-standards.md';
// The complete standards must fit in the fixed part of the review packet.
export const MAX_STANDARDS_BYTES = 8192;

/** Read only a regular blob from the requested commit. A missing file is normal. */
export async function readStandards(git: (args: string[]) => Promise<string>, revision: string): Promise<string> {
  const entry = (await git(['ls-tree', '-l', revision, '--', REVIEWER_STANDARDS])).trim();
  if (!entry) return '';
  const match = /^(100644|100755) blob ([0-9a-f]+)\s+(\d+)\t/.exec(entry);
  if (!match || Number(match[3]) > MAX_STANDARDS_BYTES) {
    throw new OrbitError('CONFIG_INVALID', `${REVIEWER_STANDARDS} must be a regular file of at most ${MAX_STANDARDS_BYTES} bytes`);
  }
  return git(['cat-file', 'blob', match[2]!]);
}
