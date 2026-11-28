import { createReadStream, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export interface GoalVerdict {
  met: boolean | null;
  reason: string | null;
}

/** Read only the benchmark session's evaluator attachments. A worker's prose cannot supply a verdict. */
export async function goalVerdict(repo: string, sessionId: string, goal: string): Promise<GoalVerdict> {
  const project = realpathSync(repo).replace(/[^a-zA-Z0-9]/g, '-');
  const file = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects', project, sessionId + '.jsonl');
  let verdict: GoalVerdict = { met: null, reason: null };
  const stream = createReadStream(file, 'utf8');
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const a = row?.attachment;
      if (row?.type !== 'attachment' || a?.type !== 'goal_status' || a.sentinel || a.condition !== goal) continue;
      if (a.met === true || a.failed === true) {
        verdict = { met: a.met === true, reason: typeof a.reason === 'string' ? a.reason.slice(0, 500) : null };
      }
    }
  } catch {
    // Transcript retention and location are configurable. Missing evidence leaves the verdict unknown.
  } finally {
    stream.destroy();
  }
  return verdict;
}
