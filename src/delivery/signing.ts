import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { OrbitError } from '../core/errors.ts';
import { DELIVERY_MODES } from '../policy/config.ts';
import type { OrbitConfig } from '../policy/types.ts';

const fix = 'Configure user.signingkey and gpg.format in the controller Git configuration, and unlock the signing key.';

function readSetting(repo: string, name: string, env: NodeJS.ProcessEnv): string {
  const r = spawnSync('git', ['-C', repo, 'config', '--get', name], { encoding: 'utf8', env, timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : '';
}

/** Only controller Git configuration may select a signer. The command and arguments are never taken from a worker. */
export function signingSettings(repo: string, env: NodeJS.ProcessEnv = process.env) {
  const format = readSetting(repo, 'gpg.format', env) || 'openpgp';
  let key = readSetting(repo, 'user.signingkey', env);
  if (!key || !['ssh', 'openpgp', 'x509'].includes(format)) throw new OrbitError('CONFIG_INVALID', fix);
  const paths: string[] = [];
  if (format === 'ssh' && !key.startsWith('key::') && !key.startsWith('ssh-')) {
    key = key.startsWith('~/') ? join(env.HOME || homedir(), key.slice(2)) : isAbsolute(key) ? key : resolve(repo, key);
    paths.push(key, key.replace(/\.pub$/, ''));
  }
  if (env.GNUPGHOME) paths.push(env.GNUPGHOME);
  if (env.SSH_AUTH_SOCK) paths.push(env.SSH_AUTH_SOCK);
  const args = ['-c', `gpg.format=${format}`, '-c', `user.signingkey=${key}`, '-c', 'gpg.program=gpg', '-c', 'gpg.x509.program=gpgsm', '-c', 'gpg.ssh.program=ssh-keygen'];
  return { args, paths };
}

/** Sign an empty tree in a disposable repository. No object or ref is written to the repository under test. */
export function signingProblem(config: OrbitConfig, repo: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!DELIVERY_MODES.has(config.mode) || !config.delivery.commit?.sign) return null;
  const dir = mkdtempSync(join(tmpdir(), 'orbit-signing-'));
  try {
    const { args } = signingSettings(repo, env);
    const probe = (argv: string[], input = '') => spawnSync('git', argv, {
      cwd: dir, input, env: { PATH: env.PATH, HOME: env.HOME, USER: env.USER, TMPDIR: env.TMPDIR, GNUPGHOME: env.GNUPGHOME, SSH_AUTH_SOCK: env.SSH_AUTH_SOCK, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', SSH_ASKPASS_REQUIRE: 'never' },
      encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (probe(['init', '--bare', '-q']).status !== 0) return fix;
    const tree = probe(['hash-object', '-w', '-t', 'tree', '--stdin']);
    if (tree.status !== 0) return fix;
    const commit = probe([...args, '-c', 'user.name=Orbit signing check', '-c', 'user.email=orbit@localhost', 'commit-tree', '-S', tree.stdout.trim(), '-F', '-'], 'Orbit signing capability check\n');
    return commit.status === 0 ? null : fix;
  } catch { return fix; }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
