import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { authorize } from '../../../src/policy/authorize.ts';
import { effectiveProtectedPaths } from '../../../src/policy/builtin.ts';
import { loadConfig } from '../../../src/policy/config.ts';
import { storeDecision } from '../../../src/storage/decisions.ts';
import { systemClock } from '../../../src/core/clock.ts';
import type { Operation } from '../../../src/policy/types.ts';
import { makeLab, type Lab } from './lab.ts';

const labs: Lab[] = [];
function lab() {
  const l = makeLab();
  labs.push(l);
  mkdirSync(join(l.repo, '.orbit'), { recursive: true });
  writeFileSync(join(l.repo, '.orbit', 'config.yaml'), 'version: 1\nscope:\n  allowed_paths: ["src/**"]\n');
  return l;
}
afterEach(() => labs.splice(0).forEach(l => l.close()));

describe('policy check (#326)', () => {
  it('previews commands, paths and hosts through the guard without running a command or writing state', async () => {
    const l = lab();
    const dir = join(l.repo, '.orbit');
    const config = loadConfig(l.repo);
    const policy = { config, effective_protected_paths: effectiveProtectedPaths(config) };
    const cases: [string, string, Operation][] = [
      ['--command', 'printf ok > src/created', { kind: 'bash', command: 'printf ok > src/created' }],
      ['--command', 'git push', { kind: 'bash', command: 'git push' }],
      ['--write', 'src/file.ts', { kind: 'edit', path: 'src/file.ts' }],
      ['--read', '.env', { kind: 'read', path: '.env' }],
      ['--host', 'example.test', { kind: 'network', host: 'example.test' }],
    ];
    for (const [flag, value, op] of cases) {
      const expected = authorize(policy, op, { worktreeRoot: l.repo, cwd: l.repo, home: l.home });
      const result = await l.cli(['policy', 'check', flag, value, '--role', 'reviewer', '--json']);
      expect(JSON.parse(result.out)).toMatchObject({ ...expected, role: 'reviewer' });
      expect(result.code).toBe(expected.allowed ? 0 : 3);
    }
    expect(readdirSync(dir)).toEqual(['config.yaml']);
    expect(existsSync(join(l.repo, 'src', 'created'))).toBe(false);
    const invalid = await l.cli(['policy','check','--command','pwd','--host','example.test']);
    expect(invalid.code).toBe(2);
    expect((await l.cli(['policy','check','--command','pwd'], { env:{ORBIT_WORKER:'1'} })).err).toContain('refused inside a worker');
  });

  it('explains each pipeline and chain part with its actual directory and shell quoting', async () => {
    const l = lab();
    mkdirSync(join(l.repo,'src'));
    const cmd = "cd src && printf 'hello | world' | wc -c && touch ../.orbit/config.yaml";
    const result = await l.cli(['policy','check','--command',cmd,'--json']);
    expect(result.code).toBe(3);
    expect(JSON.parse(result.out)).toMatchObject({role:'implementer', allowed:false, parts:[
      {command:'cd src',allowed:true}, {command:"printf 'hello | world'",allowed:true},
      {command:'wc -c',allowed:true}, {command:'touch ../.orbit/config.yaml',allowed:false,rule:'bash.protected-write'},
    ]});
  });

  it('uses a hash-verified frozen policy independently of live changes and refuses a modified snapshot', async () => {
    const l = lab(), run = l.newRun();
    const original = readFileSync(run.policyPath, 'utf8');
    const before = statSync(run.policyPath).mtimeMs;
    writeFileSync(join(l.repo,'.orbit','config.yaml'),'version: 1\nnetwork: {allowed_hosts: [example.test]}\n');
    expect((await l.cli(['policy','check','--host','example.test'])).code).toBe(0);
    expect((await l.cli(['policy','check','--host','example.test','--run',run.id])).code).toBe(3);
    expect(statSync(run.policyPath).mtimeMs).toBe(before);
    chmodSync(run.policyPath, 0o600);
    writeFileSync(run.policyPath, original.replace('"mode": "autonomous"', '"mode": "supervised"'));
    chmodSync(run.policyPath, 0o400);
    const broken = await l.cli(['policy','check','--command','pwd','--run',run.id]);
    expect(broken.code).not.toBe(0);
    expect(broken.err).toMatch(/hash|snapshot/);
  });

  it('rejects a named failing example in doctor and at run intake before a run exists', async () => {
    const l = lab();
    const path = join(l.repo,'.orbit','config.yaml');
    const examples = 'version: 1\npolicy_examples:\n  - {name: expected-push-refusal, command: git push, expect: deny}\n';
    writeFileSync(path,examples);
    expect(() => loadConfig(l.repo)).not.toThrow();
    writeFileSync(path,examples.replace('expect: deny','expect: allow'));
    expect(() => loadConfig(l.repo)).toThrow(/expected-push-refusal.*expected allow.*deny/);
    const doctor = await l.cli(['doctor','--json']);
    expect(doctor.code).not.toBe(0);
    expect(doctor.out + doctor.err).toContain('expected-push-refusal');
    const start = await l.cli(['run','--goal','Check a policy example.']);
    expect(start.err).toContain('expected-push-refusal');
    expect(existsSync(join(l.repo,'.orbit','runs'))).toBe(false);
  });

  it('lists each distinct denial once and preserves shell quoting and SDK-only decisions', async () => {
    const l = lab(), run = l.newRun(), db = l.db();
    for (const id of ['d1','d2']) storeDecision(db, { id,runId:run.id,kind:'policy.deny',summary:'push refused',
      data:{role:'implementer',source:'guard-hook',tool:'Bash',rule:'bash.publish',target:"git push 'origin'"} },systemClock);
    storeDecision(db,{id:'sdk',runId:run.id,kind:'policy.deny',summary:'SDK permission denied',data:{rule:'permission',source:'permission-rules'}},systemClock);
    const report = await l.cli(['report',run.id,'--json']);
    expect(report.code,report.err).toBe(0);
    const checks = JSON.parse(report.out).policy_checks;
    expect(checks).toHaveLength(2);
    expect(checks[0]).toContain("--command='git push '\\''origin'\\'''");
    expect(checks[1]).toContain('--denial=sdk');
    const observed = await l.cli(['policy','check','--run',run.id,'--denial=sdk','--json']);
    expect(observed.code).toBe(3);
    expect(JSON.parse(observed.out)).toMatchObject({allowed:false,recorded:true,rule:'permission'});
  });
});
