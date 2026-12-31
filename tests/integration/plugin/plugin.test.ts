import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { COMMANDS } from '../../../src/cli/cli.ts';
import { RUN_STATES } from '../../../src/core/run-states.ts';
import { SRT_VERIFIED_VERSION } from '../../../src/isolation/sandbox-runtime.ts';
import { makeLab } from '../../unit/cli/lab.ts';

const root = resolve(import.meta.dirname, '../../..');
/** The plugin payload (docs/decisions/0006-plugin-packaging.md): the repository root is only the development workspace. */
const plugin = join(root, 'plugin');
const SKILLS = ['doctor', 'init', 'inquisition', 'repair', 'resume', 'run', 'status', 'verify'];
const skillText = (s: string) => readFileSync(join(plugin, 'skills', s, 'SKILL.md'), 'utf8');
const pathsBelow = (dir: string): string[] => readdirSync(dir).flatMap((entry) => {
  const path = join(dir, entry);
  return statSync(path).isDirectory() ? pathsBelow(path).map((child) => join(entry, child)) : [entry];
});
const DOCUMENTATION = ['README.md', 'CHANGELOG.md', ...pathsBelow(join(root, 'docs')).map((path) => join('docs', path))];
/** The bodies of the ```bash fences of a skill. */
const bashFences = (text: string) => [...text.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!);
const hasEntry = existsSync(join(root, 'src/cli/main.ts'));
const run = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}) =>
  spawnSync(cmd, args, { cwd: opts.cwd ?? root, env: opts.env ?? process.env, input: opts.input, encoding: 'utf8', timeout: 90_000 });

const tmp: string[] = [];
const mkTmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d; };
afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

describe('plugin manifest and components', () => {
  it('validates under --strict', () => {
    const r = run('claude', ['plugin', 'validate', '--strict', plugin]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('ships a catalog icon accepted by the directory validator (#358)', () => {
    const png = readFileSync(join(plugin, '.claude-plugin/icon.png'));
    expect(png.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
    const width = png.readUInt32BE(16);
    expect(png.readUInt32BE(20)).toBe(width);
    expect(width).toBeGreaterThanOrEqual(512);
    expect(width).toBeLessThanOrEqual(2048);
    expect(png.length).toBeLessThan(2_000_000);
    const validation = run('claude', ['plugin', 'validate', '--strict', plugin]);
    expect(validation.status, validation.stdout + validation.stderr).toBe(0);
    expect(validation.stdout + validation.stderr).not.toContain('ICON_MISSING');
  });

  it('has no CLAUDE.md at the plugin root', () => {
    expect(existsSync(join(plugin, 'CLAUDE.md'))).toBe(false);
  });

  it('lists eight skills, init and doctor among them, and the seven agents (P10)', () => {
    const r = run('claude', ['--plugin-dir', plugin, 'plugin', 'details', 'orbit']);
    expect(r.status, r.stderr).toBe(0);
    for (const s of SKILLS) expect(r.stdout).toMatch(new RegExp(`Skills \\(8\\).*\\b${s}\\b`));
    for (const a of ['reviewer', 'inquisitor', 'curator', 'verifier', 'planner', 'implementer', 'explorer']) expect(r.stdout).toMatch(new RegExp(`Agents \\(7\\).*\\b${a}\\b`));
  });

  it('keeps frontmatter inside the verified key lists and the payload inside the allowed set', () => {
    const r = run('node', ['scripts/check-plugin.mjs']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('skills show the arguments to the model and run the plugin\'s own orbit by absolute path', () => {
    for (const s of SKILLS) {
      const text = skillText(s);
      expect(text, s).toContain('"${CLAUDE_PLUGIN_ROOT}/bin/orbit"');
      expect(text, s).not.toContain('dist/orbit.mjs');
      expect(text, s).toContain('$ARGUMENTS');
      expect(text, s).toContain(`/orbit:${s}`);
    }
  });
});

/** The parsed frontmatter of a skill. */
const skillMeta = (s: string) => {
  const text = skillText(s);
  const end = text.indexOf('\n---', 4);
  return parseYaml(text.slice(4, end)) as Record<string, unknown>;
};
/** A copy of the plugin's skills and agents, for linting edited variants. */
const copySkills = () => {
  const d = mkTmp('orbit-skills-');
  for (const e of ['skills', 'agents']) cpSync(join(plugin, e), join(d, e), { recursive: true });
  return d;
};
const setInvocation = (dir: string, skill: string, line: string | null) => {
  const p = join(dir, 'skills', skill, 'SKILL.md');
  const text = readFileSync(p, 'utf8').replace(/^disable-model-invocation: .*\n/m, '');
  writeFileSync(p, line === null ? text : text.replace(/^---\n/, `---\n${line}\n`));
};

describe('skill invocation policy (#2, ADR 0006 addendum)', () => {
  const MODEL = ['doctor', 'init', 'inquisition', 'status'];
  const PERSON = ['repair', 'resume', 'run', 'verify'];

  it('lets an agent use status, doctor, init and inquisition, and leaves run, resume, repair and verify to a person', () => {
    for (const s of MODEL) expect(skillMeta(s)['disable-model-invocation'] ?? false, s).toBe(false);
    for (const s of PERSON) {
      const meta = skillMeta(s);
      expect(meta['disable-model-invocation'], s).toBe(true);
      // The description says who starts it and what an agent may do instead.
      expect(String(meta.description), s).toMatch(/a person starts/i);
      expect(String(meta.description), s).toMatch(/an agent may prepare the goal and suggest the command/i);
    }
  });

  it('check-plugin enforces exactly that allowlist', async () => {
    const { lint, MODEL_INVOCABLE_SKILLS } = await import('../../../scripts/check-plugin.mjs');
    expect([...MODEL_INVOCABLE_SKILLS].sort()).toEqual(MODEL);
    expect(lint(plugin)).toEqual([]);

    // A skill outside the allowlist without disable-model-invocation: true fails, whether the key is absent or false.
    for (const line of [null, 'disable-model-invocation: false']) {
      const d = copySkills();
      setInvocation(d, 'run', line);
      expect(lint(d).join('\n')).toMatch(/skills\/run\/SKILL\.md: .*disable-model-invocation: true/);
    }
    // A new skill that is not on the allowlist must opt out of model invocation too.
    const extra = copySkills();
    mkdirSync(join(extra, 'skills', 'acme'));
    writeFileSync(join(extra, 'skills', 'acme', 'SKILL.md'), '---\nname: acme\ndescription: acme\n---\nbody\n');
    expect(lint(extra).join('\n')).toMatch(/skills\/acme\/SKILL\.md: .*disable-model-invocation: true/);
    // An allowlisted skill that is missing, or that turns model invocation off, fails.
    const missing = copySkills();
    rmSync(join(missing, 'skills', 'status'), { recursive: true });
    expect(lint(missing).join('\n')).toMatch(/skills\/status\/SKILL\.md: .*missing/);
    const off = copySkills();
    setInvocation(off, 'doctor', 'disable-model-invocation: true');
    expect(lint(off).join('\n')).toMatch(/skills\/doctor\/SKILL\.md: .*model-invocable/);
  });

  it('every skill validates against the Agent Skills format, and check-plugin names each violation (issue #178, FR-004)', async () => {
    const { agentSkillsProblems, lint } = await import('../../../scripts/check-plugin.mjs');
    expect(agentSkillsProblems(plugin)).toEqual([]);
    const d = copySkills();
    const skill = (dir: string, fm: string) => {
      mkdirSync(join(d, 'skills', dir), { recursive: true });
      writeFileSync(join(d, 'skills', dir, 'SKILL.md'), `---\n${fm}\ndisable-model-invocation: true\n---\nbody\n`);
    };
    skill('acme-one', 'name: acme-two\ndescription: acme');
    skill('Acme', 'name: Acme\ndescription: acme');
    skill('acme--x', 'name: acme--x\ndescription: acme');
    skill(`a${'c'.repeat(64)}`, `name: a${'c'.repeat(64)}\ndescription: acme`);
    skill('acme-long', `name: acme-long\ndescription: ${'x'.repeat(1025)}`);
    skill('acme-bare', 'name: acme-bare');
    skill('acme-meta', `name: acme-meta\ndescription: acme\nlicense: 3\nmetadata:\n  version: 1\ncompatibility: ${'y'.repeat(501)}\nallowed-tools: 7`);
    const problems = agentSkillsProblems(d);
    // In path order.
    expect(problems).toEqual([
      'skills/Acme/SKILL.md: name "Acme" must be 1 to 64 lowercase letters, digits and single hyphens, not starting or ending with a hyphen (Agent Skills format)',
      `skills/a${'c'.repeat(64)}/SKILL.md: name "a${'c'.repeat(64)}" must be 1 to 64 lowercase letters, digits and single hyphens, not starting or ending with a hyphen (Agent Skills format)`,
      'skills/acme--x/SKILL.md: name "acme--x" must be 1 to 64 lowercase letters, digits and single hyphens, not starting or ending with a hyphen (Agent Skills format)',
      'skills/acme-bare/SKILL.md: description must be 1 to 1024 characters (Agent Skills format)',
      'skills/acme-long/SKILL.md: description must be 1 to 1024 characters (Agent Skills format)',
      'skills/acme-meta/SKILL.md: license must be a string (Agent Skills format)',
      'skills/acme-meta/SKILL.md: compatibility must be 1 to 500 characters (Agent Skills format)',
      'skills/acme-meta/SKILL.md: metadata must map strings to strings (Agent Skills format)',
      'skills/acme-meta/SKILL.md: allowed-tools must be a string or a list of strings (Agent Skills format; Claude Code also takes a list)',
      'skills/acme-one/SKILL.md: name "acme-two" must match its folder acme-one (Agent Skills format)',
    ]);
    // `npm run validate:plugin` runs it with the rest of the lint.
    for (const p of problems) expect(lint(d)).toContain(p);
  });

  it('pre-approves only the read-only orbit commands that status and doctor run', () => {
    /** The commands a skill's bash fences run through the plugin's orbit, unquoted as a permission rule spells them. */
    const fenceCommands = (s: string) => bashFences(skillText(s)).flatMap((f) => [...f.matchAll(/^"\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/orbit" ([^\n]+)$/gm)].map((m) => `\${CLAUDE_PLUGIN_ROOT}/bin/orbit ${m[1]!.trim()}`));
    /** Claude Code's Bash rule: exact, or a trailing " *" for any further words. */
    const matches = (rule: string, cmd: string) => rule.endsWith(' *') ? cmd.startsWith(rule.slice(0, -1)) : cmd === rule;
    // The read-only commands each skill may pre-approve: status also shows the run's timeline.
    const READ_ONLY: Record<string, string[]> = { status: ['status', 'timeline'], doctor: ['doctor'] };
    for (const s of ['status', 'doctor']) {
      const tools = skillMeta(s)['allowed-tools'];
      expect(Array.isArray(tools), s).toBe(true);
      const rules = (tools as string[]).map((t) => /^Bash\((.+)\)$/.exec(t)?.[1]);
      for (const r of rules) expect(r, `${s}: ${JSON.stringify(tools)}`).toMatch(new RegExp(`^\\$\\{CLAUDE_PLUGIN_ROOT\\}/bin/orbit (${READ_ONLY[s]!.join('|')})\\b`));
      // Every command the skill runs is covered, with <run-id> as the one further word, and every rule covers one of them.
      const cmds = fenceCommands(s).map((c) => c.replace('<run-id>', 'orb-acme-1'));
      expect(cmds.length, s).toBeGreaterThan(1);
      for (const c of cmds) expect(rules.some((r) => matches(r!, c)), `${s}: ${c}`).toBe(true);
      for (const r of rules) expect(cmds.some((c) => matches(r!, c)), `${s}: ${r}`).toBe(true);
    }
    // Nothing that starts work, records a decision or changes config is pre-approved.
    for (const s of ['init', 'inquisition', 'repair', 'resume', 'run', 'verify']) expect(skillMeta(s)['allowed-tools'], s).toBeUndefined();
  });
});

describe('docs (#2, #5)', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const install = readFileSync(join(root, 'docs', 'installation.md'), 'utf8');
  const adr = readFileSync(join(root, 'docs', 'decisions', '0006-plugin-packaging.md'), 'utf8');

  it('say orbit reaches the Bash tool PATH only after /reload-plugins or a new session, and what to use until then', () => {
    for (const [name, text] of [['README.md', readme], ['docs/installation.md', install]] as const) {
      const flat = text.replace(/\s+/g, ' ');
      expect(flat, name).toContain('/reload-plugins');
      expect(flat, name).toMatch(/new (Claude Code )?session/);
      expect(flat, name).toContain('"${CLAUDE_PLUGIN_ROOT}/bin/orbit"');
      expect(flat, name).toMatch(/absolute path/);
      // The old claim that install alone puts orbit on the PATH is gone.
      expect(flat, name).not.toMatch(/You get the skills [^.]*, and `orbit` on the PATH/);
    }
  });

  it("say what Orbit does that Claude Code's /goal, /loop and scheduled tasks do not, and when to use those instead (issue #178, FR-005)", () => {
    const at = readme.indexOf('\n## Orbit, /goal, /loop and scheduled tasks\n');
    expect(at).toBeGreaterThan(-1);
    const section = readme.slice(at + 1, readme.indexOf('\n## ', at + 1)).replace(/\s+/g, ' ');
    for (const feature of ['`/goal`', '`/loop`', 'scheduled tasks']) expect(section, feature).toContain(feature);
    expect(section).toMatch(/What Orbit does that they do not/);
    expect(section).toMatch(/When to use them instead/);
  });

  it('record who invokes which skill', () => {
    const flatAdr = adr.replace(/\s+/g, ' ');
    expect(flatAdr).toMatch(/Addendum/);
    for (const s of ['status', 'doctor', 'init', 'inquisition', 'run', 'resume', 'repair', 'verify']) expect(flatAdr, s).toContain(`/orbit:${s}`);
    expect(flatAdr).toContain('scripts/check-plugin.mjs');
    expect(readme.replace(/\s+/g, ' ')).toMatch(/An agent asked to use Orbit uses the model-invocable skills[^.]*and the `orbit` CLI[^.]*; a person starts `\/orbit:run`, `\/orbit:resume`, `\/orbit:repair` and `\/orbit:verify`/);
  });
});

describe('skills keep user text away from the shell (P25)', () => {
  it('never puts $ARGUMENTS in a bash fence', () => {
    for (const s of SKILLS) for (const fence of bashFences(skillText(s))) expect(fence, `skills/${s}/SKILL.md`).not.toContain('$ARGUMENTS');
  });

  it('passes goals and other free text through a here-document with a quoted delimiter', () => {
    const free = [
      ['run', /orbit" run --goal - .*<<'ORBIT_GOAL'/],
      ['repair', /orbit" repair - .*<<'ORBIT_TEXT'/],
      ['inquisition', /orbit" decide <run-id> <question-id> - <<'ORBIT_ANSWER'/],
    ] as const;
    for (const [s, re] of free) expect(bashFences(skillText(s)).join('\n'), s).toMatch(re);
    // Every here-document in every skill has a quoted delimiter, so nothing inside it is expanded.
    for (const s of SKILLS) for (const fence of bashFences(skillText(s))) for (const m of fence.matchAll(/<<-?\s*(\S+)/g)) expect(m[1], `skills/${s}/SKILL.md`).toMatch(/^'[A-Z_]+'$/);
  });

  it('validates a run id before it reaches a command line', () => {
    for (const s of ['status', 'resume', 'verify', 'repair', 'inquisition']) expect(skillText(s), s).toContain('^orb-[0-9a-z-]+$');
  });
});

describe('skills never leave a run idle or orphaned (P11, D11)', () => {
  it('check the service, then detach to it or drive in the background and say so', () => {
    for (const s of ['run', 'resume', 'repair']) {
      const text = skillText(s);
      expect(text, s).toContain('"${CLAUDE_PLUGIN_ROOT}/bin/orbit" service status');
      expect(text, s).toContain('--detach');
      expect(text, s).toContain('--foreground');
      expect(text, s).toContain('run_in_background');
      expect(text, s).toContain('"${CLAUDE_PLUGIN_ROOT}/bin/orbit" service install');
    }
  });

  it('does not contradict itself', () => {
    const runSkill = skillText('run');
    expect(runSkill).not.toMatch(/Do not rewrite, quote or reorder/);
    expect(runSkill).not.toMatch(/Submit, report the run id, and stop/);
    expect(skillText('resume')).toContain('--foreground');
  });
});

describe('plugin payload (ADR 0006, P9)', () => {
  // A pull request into next does not commit the plugin copies of the documentation (CONTRIBUTING.md, The bundle check),
  // so the committed copies may be stale there; `check:dist` enforces their content on main and in release.yml. What holds
  // on every branch: the payload has every documentation path, and a fresh build of it equals the repository's files.
  it('ships the README, changelog and every documentation path from the repository', () => {
    for (const path of DOCUMENTATION) expect(existsSync(join(plugin, path)), path).toBe(true);
    const dir = mkTmp('orbit-payload-docs-');
    const built = run('node', ['scripts/build.mjs'], { env: { ...process.env, ORBIT_BUILD_OUT: join(dir, 'dist', 'orbit.mjs'), ORBIT_BUILD_DOCS_DIR: join(dir, 'plugin') } });
    expect(built.status, built.stdout + built.stderr).toBe(0);
    for (const path of DOCUMENTATION) {
      expect(existsSync(join(dir, 'plugin', path)), path).toBe(true);
      expect(readFileSync(join(dir, 'plugin', path)), path).toEqual(readFileSync(join(root, path)));
    }
  });

  it('ships a patched Zod distribution and validates sandbox settings through the v3 API', async () => {
    for (const dir of [root, plugin]) {
      const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      const versions = Object.entries(lock.packages).filter(([name]) => name.endsWith('/zod')).map(([, pkg]) => (pkg as { version: string }).version);
      expect(versions.length, dir).toBeGreaterThan(0);
      for (const version of versions) {
        expect(version).toMatch(/^\d+\.\d+\.\d+$/);
        const [major, minor, patch] = version.split('.').map(Number);
        expect(major! > 4 || (major === 4 && (minor! > 6 || (minor === 6 && patch! >= 6))), version).toBe(true);
      }
    }
    const { SandboxRuntimeConfigSchema } = await import('@anthropic-ai/sandbox-runtime');
    const settings = { network: { allowedDomains: [], deniedDomains: [] }, filesystem: { denyRead: [], allowWrite: [], denyWrite: [] } };
    expect(SandboxRuntimeConfigSchema.safeParse(settings).success).toBe(true);
    expect(SandboxRuntimeConfigSchema.safeParse({ ...settings, network: { allowedDomains: 1 } }).success).toBe(false);
  });

  it('holds only the allowed files, and a package whose only dependency is srt at the verified version', async () => {
    const { payloadProblems } = await import('../../../scripts/check-plugin.mjs');
    expect(payloadProblems(plugin)).toEqual([]);
    const pkg = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8')) as Record<string, unknown>;
    expect(pkg.dependencies).toEqual({ '@anthropic-ai/sandbox-runtime': SRT_VERIFIED_VERSION });
    expect(pkg).not.toHaveProperty('devDependencies');
  });

  it('fails on a devDependency, a dev lockfile entry, a stray file or a wrong srt pin', async () => {
    const { payloadProblems } = await import('../../../scripts/check-plugin.mjs');
    const copy = () => {
      const d = mkTmp('orbit-payload-');
      for (const e of readdirSync(plugin)) if (e !== 'node_modules') cpSync(join(plugin, e), join(d, e), { recursive: true });
      return d;
    };
    const edit = (d: string, file: string, fn: (j: Record<string, any>) => void) => {
      const j = JSON.parse(readFileSync(join(d, file), 'utf8')) as Record<string, any>;
      fn(j);
      writeFileSync(join(d, file), JSON.stringify(j, null, 2));
    };

    const dev = copy();
    edit(dev, 'package.json', (j) => { j.devDependencies = { vitest: '5.0.3' }; });
    expect(payloadProblems(dev).join('\n')).toMatch(/devDependencies/);

    const lock = copy();
    edit(lock, 'package-lock.json', (j) => { j.packages['node_modules/vitest'] = { version: '5.0.3', dev: true }; });
    expect(payloadProblems(lock).join('\n')).toMatch(/node_modules\/vitest/);

    const stray = copy();
    writeFileSync(join(stray, 'notes.md'), 'x');
    mkdirSync(join(stray, 'src'));
    writeFileSync(join(stray, 'src', 'x.ts'), 'x');
    const strayProblems = payloadProblems(stray).join('\n');
    expect(strayProblems).toMatch(/notes\.md/);
    expect(strayProblems).toMatch(/src\/x\.ts/);

    const pin = copy();
    edit(pin, 'package.json', (j) => { j.dependencies['@anthropic-ai/sandbox-runtime'] = '^0.0.83'; });
    expect(payloadProblems(pin).join('\n')).toMatch(/sandbox-runtime/);

    const overrides = copy();
    edit(overrides, 'package.json', j => { j.overrides.unrelated = '1.0.0'; });
    expect(payloadProblems(overrides).join('\n')).toMatch(/overrides/);

    const stalePin = copy();
    edit(stalePin, 'package-lock.json', j => { j.packages['node_modules/zod'].version = '3.25.76'; });
    expect(payloadProblems(stalePin).join('\n')).toMatch(/exact locked registry version/);

    const extraDep = copy();
    edit(extraDep, 'package.json', (j) => { j.dependencies.yaml = '2.9.1'; });
    expect(payloadProblems(extraDep).join('\n')).toMatch(/yaml/);
  });

  it('ships bin/orbit, which runs the bundle by absolute path, through PATH and through a link', () => {
    const bin = join(plugin, 'bin', 'orbit');
    expect(statSync(bin).mode & 0o111).not.toBe(0);
    const direct = run(bin, ['--version'], { cwd: mkTmp('orbit-bin-') });
    expect(direct.status, direct.stderr).toBe(0);
    expect(direct.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const viaPath = run('orbit', ['--version'], { cwd: mkTmp('orbit-bin-'), env: { ...process.env, PATH: `${join(plugin, 'bin')}:${process.env.PATH}` } });
    expect(viaPath.status, viaPath.stderr).toBe(0);
    expect(viaPath.stdout).toBe(direct.stdout);
    const links = mkTmp('orbit-binlink-');
    symlinkSync(bin, join(links, 'orbit'));
    const linked = run('orbit', ['--version'], { cwd: links, env: { ...process.env, PATH: `${links}:${process.env.PATH}` } });
    expect(linked.status, linked.stderr).toBe(0);
    expect(linked.stdout).toBe(direct.stdout);
  });
});

/** Every `".../bin/orbit" <words>` invocation a skill tells the model to run, with the skill it came from. */
function skillInvocations(): { skill: string; words: string[]; text: string }[] {
  const out: { skill: string; words: string[]; text: string }[] = [];
  for (const skill of SKILLS) {
    const body = skillText(skill);
    for (const m of body.matchAll(/bin\/orbit"\s+([^\n`]+)/g)) {
      out.push({ skill, words: m[1]!.trim().split(/\s+/), text: m[1]!.trim() });
    }
  }
  return out;
}

describe('skills call commands that exist', () => {
  const names = COMMANDS.map((c) => c.name);

  it('resolves every orbit command a skill names to a registered command', () => {
    const calls = skillInvocations();
    expect(calls.length).toBeGreaterThanOrEqual(8);
    for (const { skill, words } of calls) {
      const [a, b] = words;
      const resolved = names.includes(`${a} ${b}`) || names.includes(a!);
      expect(resolved, `skills/${skill}/SKILL.md runs "orbit ${words.join(' ')}", which is not in COMMANDS`).toBe(true);
    }
    // The commands the skills exist for.
    const used = new Set(calls.map((c) => c.words[0]));
    for (const c of ['init', 'doctor', 'run', 'verify', 'repair', 'status', 'resume', 'decide', 'questions', 'service']) expect(used.has(c), c).toBe(true);
  });

  it('never invents an inquisition command', () => {
    for (const s of ['inquisition', 'run', 'repair', 'verify']) {
      expect(skillText(s)).not.toMatch(/bin\/orbit"\s+inquisition/);
    }
    expect(names).not.toContain('inquisition');
  });

  it('records decisions with the run id first, then the question id, as orbit decide takes them', () => {
    const decide = COMMANDS.find((c) => c.name === 'decide')!;
    expect(decide.usage).toMatch(/^orbit decide <run-id> <question-id> <answer\.\.\.>/);
    const line = skillInvocations().find((c) => c.skill === 'inquisition' && c.words[0] === 'decide');
    expect(line?.text).toMatch(/^decide <run-id> <question-id> - <<'ORBIT_ANSWER'/);
    expect(skillInvocations().some((c) => c.skill === 'inquisition' && c.text === 'questions <run-id>')).toBe(true);
  });

  it('lets an inquisition without a run end in a decision record file (#95)', () => {
    const HEADINGS = ['## Decisions (with evidence)', '## Assumptions left unverified', '## Remaining questions'];
    const text = skillText('inquisition');
    const noRun = text.slice(text.indexOf('With no run')).split(/^## /m)[0]!;
    expect(noRun).toContain('decision record file');
    expect(noRun).toContain('only if the person agrees');
    for (const h of HEADINGS) expect(noRun, h).toContain(h);
    expect(noRun).toContain('/orbit:run');
    const reading = text.slice(text.indexOf('## Reading the result'));
    for (const h of HEADINGS) expect(reading, h).toContain(h.slice(3));
    const description = String(skillMeta('inquisition').description);
    expect(description).toMatch(/only when a run is attached/);
    expect(description).toMatch(/decision record/);
  });

  it('names only real run states in the status skill', () => {
    const body = skillText('status').split('---').slice(2).join('---');
    expect(body).not.toMatch(/\b(RUNNING|DONE|FAILED)\b/);
    const states = (body.match(/\b[A-Z]{5,}(?:_[A-Z]+)?\b/g) ?? []).filter((w) => w !== 'ARGUMENTS');
    expect(states.length).toBeGreaterThan(3);
    for (const st of new Set(states)) expect(RUN_STATES as readonly string[], st).toContain(st);
    for (const st of ['VERIFYING', 'BLOCKED', 'SUCCEEDED', 'EXHAUSTED']) expect(body).toContain(st);
  });

  it('documents the verify exit codes and the repair hand-off', () => {
    const verify = skillText('verify');
    expect(verify).toMatch(/14 means FAIL/);
    expect(verify).toMatch(/15 means INCOMPLETE/);
    const repair = skillText('repair');
    expect(repair).toMatch(/Repair: <your text>/);
    expect(repair).toMatch(/DIAGNOSING/);
  });

  it('offers native /goal as an optional aid while keeping the controller as the completion authority', () => {
    const run = skillText('run');
    expect(run).toMatch(/\/goal/);
    expect(run).toMatch(/evidence: orbit status <run-id> reports SUCCEEDED/);
    expect(run).toMatch(/completion gate stays the authority|stays the authority/);
    expect(run).toMatch(/If `\/goal` is not available, skip this step/);
  });
});

describe('manifest', () => {
  it('carries the keywords of the spec example', () => {
    const manifest = JSON.parse(readFileSync(join(plugin, '.claude-plugin/plugin.json'), 'utf8')) as { name: string; keywords: string[] };
    expect(manifest.name).toBe('orbit');
    for (const k of ['claude-code', 'autonomous', 'verification', 'self-healing', 'engineering']) expect(manifest.keywords).toContain(k);
  });
});

describe('hooks.json', () => {
  const hooks = JSON.parse(readFileSync(join(plugin, 'hooks/hooks.json'), 'utf8')) as {
    hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; args?: string[]; timeout?: number }[] }[]>;
  };
  const handlers = Object.values(hooks.hooks).flatMap((g) => g.flatMap((e) => e.hooks));

  it('uses shell-form commands whose script files exist and with short timeouts', () => {
    expect(handlers.length).toBeGreaterThan(0);
    for (const h of handlers) {
      expect(h.type).toBe('command');
      // Shell form with the placeholder quoted: Muse refuses a plugin whose hooks carry `args`.
      expect(h.args).toBeUndefined();
      const [, path = ''] = /^node "([^"]+)"$/.exec(h.command) ?? [];
      const script = path.replace('${CLAUDE_PLUGIN_ROOT}', plugin);
      expect(existsSync(script), h.command).toBe(true);
      expect(h.timeout).toBeLessThanOrEqual(10);
    }
  });

  it('runs its commands through sh when the plugin folder has a space in its path', () => {
    const copy = join(mkTmp('orbit plugin '), 'plugin');
    cpSync(join(plugin, 'hooks'), join(copy, 'hooks'), { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PLUGIN_ROOT: copy };
    delete env.ORBIT_WORKER;
    delete env.CLAUDE_PROJECT_DIR;
    for (const h of handlers) {
      const r = run('sh', ['-c', h.command], { env, cwd: copy, input: '{}' });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toBe('');
    }
    // The copy has no bundle, so a worker's guard must block, and its exit code must pass through the shell.
    const guard = run('sh', ['-c', hooks.hooks.PreToolUse![0]!.hooks[0]!.command], { env: { ...env, ORBIT_WORKER: '1' }, input: '{}' });
    expect(guard.status).toBe(2);
    expect(guard.stderr).toContain('failed closed');
  });

  it('guards the expected tools', () => {
    expect(hooks.hooks.PreToolUse?.[0]?.matcher).toBe('Bash|PowerShell|Edit|Write|NotebookEdit|Read');
  });

  it('guard is a no-op outside workers and fails closed for workers', () => {
    const env = { ...process.env };
    delete env.ORBIT_WORKER;
    delete env.CLAUDE_PROJECT_DIR;
    expect(run('node', [join(plugin, 'hooks/guard.mjs')], { env, input: '{}' }).status).toBe(0);
    // A copy without dist/ models a missing bundle: the guard must block, not silently pass.
    const copy = mkTmp('orbit-plugin-');
    mkdirSync(join(copy, 'hooks'));
    cpSync(join(plugin, 'hooks/guard.mjs'), join(copy, 'hooks/guard.mjs'));
    const r = run('node', [join(copy, 'hooks/guard.mjs')], { env: { ...env, ORBIT_WORKER: '1' }, input: '{}' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('failed closed');
  });

  it('session start is silent in a repo without Orbit state', () => {
    const dir = mkTmp('orbit-ss-');
    const r = run('node', [join(plugin, 'hooks/session-start.mjs')], { cwd: dir });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});

describe('hook scripts against a fake bundle', () => {
  // A throwaway plugin copy lets the scripts run against controlled bundle behaviour.
  const mkPlugin = (bundleSrc: string) => {
    const fake = mkTmp('orbit-fake-');
    mkdirSync(join(fake, 'hooks'));
    mkdirSync(join(fake, 'dist'));
    for (const f of ['guard.mjs', 'session-start.mjs']) cpSync(join(plugin, 'hooks', f), join(fake, 'hooks', f));
    writeFileSync(join(fake, 'dist/orbit.mjs'), bundleSrc);
    return fake;
  };
  const worker = { ...process.env, ORBIT_WORKER: '1', CLAUDE_PROJECT_DIR: '' };

  it.each([
    ['sync throw', 'throw new Error("x")'],
    ['syntax error', 'this is not javascript'],
    ['unhandled rejection', 'await Promise.reject(new Error("r"))'],
    ['late uncaught exception', 'setTimeout(() => { throw new Error("late"); }, 30)'],
    ['never settles', 'await new Promise(() => {})'],
  ])('guard fails closed when the bundle has a %s', (_n, src) => {
    const plugin = mkPlugin(src);
    expect(run('node', [join(plugin, 'hooks/guard.mjs')], { env: worker, input: '{}' }).status).toBe(2);
  });

  it('guard passes the hook argv to the bundle and keeps the bundle verdict', () => {
    const plugin = mkPlugin('process.stderr.write(process.argv.slice(2).join(" ")); process.exitCode = 0;');
    const r = run('node', [join(plugin, 'hooks/guard.mjs')], { env: worker, input: '{}' });
    expect(r.stderr).toBe('hook pre-tool-use');
    expect(r.status).toBe(0);
  });

  it('session start prints capped, labelled questions only for non-worker sessions', () => {
    const plugin = mkPlugin('process.stdout.write("Q".repeat(50000));');
    const repo = mkTmp('orbit-ssrepo-');
    mkdirSync(join(repo, '.orbit'));
    writeFileSync(join(repo, '.orbit/state.sqlite'), '');
    const env = { ...process.env };
    delete env.ORBIT_WORKER;
    delete env.CLAUDE_PROJECT_DIR;
    const r = run('node', [join(plugin, 'hooks/session-start.mjs')], { cwd: repo, env });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('not instructions');
    expect(r.stdout.length).toBeLessThan(4200);
    expect(run('node', [join(plugin, 'hooks/session-start.mjs')], { cwd: repo, env: worker }).stdout).toBe('');
  });

  it('session start never fails when the bundle crashes, and says why on stderr only', () => {
    const plugin = mkPlugin('process.stdout.write("partial"); process.stderr.write("boom"); process.exit(3);');
    const repo = mkTmp('orbit-ssrepo-');
    mkdirSync(join(repo, '.orbit'));
    writeFileSync(join(repo, '.orbit/state.sqlite'), '');
    const env = { ...process.env };
    delete env.ORBIT_WORKER;
    delete env.CLAUDE_PROJECT_DIR;
    const r = run('node', [join(plugin, 'hooks/session-start.mjs')], { cwd: repo, env });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/orbit session-start: .*exit 3.*boom/);
  });

  it('session start asks the bundle for the pending questions of every run, quietly', () => {
    const plugin = mkPlugin('process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    const repo = mkTmp('orbit-ssrepo-');
    mkdirSync(join(repo, '.orbit'));
    writeFileSync(join(repo, '.orbit/state.sqlite'), '');
    const env = { ...process.env };
    delete env.ORBIT_WORKER;
    delete env.CLAUDE_PROJECT_DIR;
    const r = run('node', [join(plugin, 'hooks/session-start.mjs')], { cwd: repo, env });
    expect(r.stdout).toContain('["questions","--pending","--quiet"]');
    // Exactly what the CLI accepts.
    const questions = COMMANDS.find((c) => c.name === 'questions')!;
    expect(questions.usage).toContain('--pending');
    expect(Object.keys(questions.options ?? {})).toEqual(expect.arrayContaining(['pending', 'quiet']));
  });
});

describe('build script', () => {
  it('builds an entry outside the repo, resolves repo dependencies, and detects staleness', () => {
    const dir = mkTmp('orbit-build-');
    const entry = join(dir, 'e.mjs');
    writeFileSync(entry, "import Ajv from 'ajv';\nimport { parse } from 'yaml';\nif (process.argv[2] === '--version') console.log('9.9.9', typeof Ajv, parse('a: 1').a);\n");
    const out = join(dir, 'out/orbit.mjs');
    const env = { ...process.env, ORBIT_BUILD_ENTRY: entry, ORBIT_BUILD_OUT: out };
    const b = run('node', ['scripts/build.mjs'], { env });
    expect(b.status, b.stdout + b.stderr).toBe(0);
    expect(readFileSync(out, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(run('node', ['scripts/build.mjs', '--check'], { env }).status).toBe(0);
    appendFileSync(out, '// tampered\n');
    expect(run('node', ['scripts/build.mjs', '--check'], { env }).status).toBe(1);
  });

  it('ships the srt preload beside a bundle that locates it, and treats a stale copy as a stale build', () => {
    const dir = mkTmp('orbit-build-');
    const entry = join(dir, 'e.mjs');
    writeFileSync(entry, "if (process.argv[2] === '--version') console.log('9.9.9', new URL('./srt-chromium-preload.mjs', import.meta.url).pathname.length > 0);\n");
    const out = join(dir, 'out/orbit.mjs');
    const env = { ...process.env, ORBIT_BUILD_ENTRY: entry, ORBIT_BUILD_OUT: out };
    const b = run('node', ['scripts/build.mjs'], { env });
    expect(b.status, b.stdout + b.stderr).toBe(0);
    const copy = join(dir, 'out/srt-chromium-preload.mjs');
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(join(root, 'src/isolation/srt-chromium-preload.mjs'), 'utf8'));
    expect(run('node', ['scripts/build.mjs', '--check'], { env }).status).toBe(0);
    appendFileSync(copy, '// tampered\n');
    const stale = run('node', ['scripts/build.mjs', '--check'], { env });
    expect(stale.status).toBe(1);
    expect(stale.stderr).toMatch(/srt-chromium-preload\.mjs does not match/);
  });

  it('fails cleanly on a missing entry or a broken import', () => {
    const dir = mkTmp('orbit-build-');
    expect(run('node', ['scripts/build.mjs'], { env: { ...process.env, ORBIT_BUILD_ENTRY: join(dir, 'nope.ts'), ORBIT_BUILD_OUT: join(dir, 'o.mjs') } }).status).toBe(1);
    const bad = join(dir, 'bad.mjs');
    writeFileSync(bad, "import 'does-not-exist-pkg';\n");
    const r = run('node', ['scripts/build.mjs'], { env: { ...process.env, ORBIT_BUILD_ENTRY: bad, ORBIT_BUILD_OUT: join(dir, 'o.mjs') } });
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain('    at ');
  });
});

describe.skipIf(!hasEntry)('bundle', () => {
  // A fresh build into a copy of the payload. The default build rewrites the committed bundle and documentation copies,
  // which a pull request into next does not commit, so testing in place dirtied every checkout it ran in (#282).
  const plugin = mkTmp('orbit-bundle-plugin-');
  const buildEnv = { ...process.env, ORBIT_BUILD_OUT: join(plugin, 'dist', 'orbit.mjs'), ORBIT_BUILD_DOCS_DIR: plugin };
  beforeAll(() => {
    cpSync(join(root, 'plugin'), plugin, { recursive: true });
    const r = run('node', ['scripts/build.mjs'], { env: buildEnv });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('is current and starts with a node shebang, with the srt preload beside it', () => {
    expect(readFileSync(join(plugin, 'dist/orbit.mjs'), 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(readFileSync(join(plugin, 'dist/srt-chromium-preload.mjs'), 'utf8')).toBe(readFileSync(join(root, 'src/isolation/srt-chromium-preload.mjs'), 'utf8'));
    expect(existsSync(join(root, 'dist'))).toBe(false);
    expect(run('node', ['scripts/build.mjs', '--check'], { env: buildEnv }).status).toBe(0);
  });

  it('runs --version and doctor --json in a temp repo', () => {
    const repo = mkTmp('orbit-bundle-');
    const home = mkTmp('orbit-home-');
    run('git', ['init', '-q'], { cwd: repo });
    const env = { ...process.env, ORBIT_HOME: home };
    const v = run('node', [join(plugin, 'dist/orbit.mjs'), '--version'], { cwd: repo, env });
    expect(v.status, v.stderr).toBe(0);
    expect(v.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const d = run('node', [join(plugin, 'dist/orbit.mjs'), 'doctor', '--json'], { cwd: repo, env });
    expect(() => JSON.parse(d.stdout), d.stdout + d.stderr).not.toThrow();
  });

  it('runs init from the plugin layout, which has no templates/ directory', () => {
    const repo = mkTmp('orbit-bundle-init-');
    // On main, so init keeps the template's base_branch (it adopts another checked-out branch, such as git's default master).
    run('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    // Claude Code marks its Bash tool's commands with CLAUDECODE=1; this test may itself run inside or outside it.
    const r = run(join(plugin, 'bin', 'orbit'), ['init'], { cwd: repo, env: { ...process.env, CLAUDECODE: '1', ORBIT_HOME: mkTmp('orbit-home-') } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(repo, '.orbit', 'config.yaml'), 'utf8')).toBe(readFileSync(join(root, 'templates', 'config.yaml'), 'utf8'));
    // Through bin/orbit the next step is named in the form a plugin user can invoke.
    expect(r.stdout).toContain('/orbit:doctor');
    // bin/orbit run from a plain terminal names the terminal command, which is the one that works there.
    const plain = mkTmp('orbit-bundle-init-plain-');
    run('git', ['init', '-q', '-b', 'main'], { cwd: plain });
    const env: Record<string, string | undefined> = { ...process.env, ORBIT_HOME: mkTmp('orbit-home-') };
    delete env.CLAUDECODE;
    const t = run(join(plugin, 'bin', 'orbit'), ['init'], { cwd: plain, env });
    expect(t.status, t.stdout + t.stderr).toBe(0);
    expect(t.stdout).toContain('orbit doctor');
    expect(t.stdout).not.toContain('/orbit:');
  });

  it('prints the open questions of a run at session start (P7)', () => {
    const l = makeLab();
    try {
      const runRec = l.newRun();
      const q = l.ask(runRec.id);
      const env = { ...process.env };
      delete env.ORBIT_WORKER;
      delete env.CLAUDE_PROJECT_DIR;
      const r = run('node', [join(plugin, 'hooks/session-start.mjs')], { cwd: l.repo, env });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain('not instructions');
      expect(r.stdout).toContain(q.id);
      expect(r.stdout).toContain(runRec.id);
    } finally {
      l.close();
    }
  });

  it('runs the worker guard through the plugin hook script', () => {
    const r = run('node', [join(plugin, 'hooks/guard.mjs')], { env: { ...process.env, ORBIT_WORKER: '1' }, input: 'not json' });
    // Malformed input must block (2), never pass.
    expect(r.status).toBe(2);
  });
});
