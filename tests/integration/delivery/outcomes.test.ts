import { readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeLab, type Lab } from '../../unit/cli/lab.ts';
import { atomicWriteJson } from '../../../src/core/fsx.ts';
import { OrbitError } from '../../../src/core/errors.ts';
import { observePull, revertsDelivery, stablePatchId, type DeliveredPull } from '../../../src/delivery/history.ts';
import { refreshDeliveries } from '../../../src/observability/deliveries.ts';
import { parseFalseDones } from '../../../src/bench/scorecard.ts';

const head = '1'.repeat(40), tree = '2'.repeat(40), merge = '3'.repeat(40), tip = '4'.repeat(40);
const editedHead = '5'.repeat(40), earlier = '6'.repeat(40), base = '7'.repeat(40);
const url = (n: number) => 'https://github.com/acme/app/pull/' + n;
const labs: Lab[] = [];
function lab() { const l = makeLab(); labs.push(l); return l; }
afterEach(() => labs.splice(0).forEach(l => l.close()));

function seed(l: Lab, n: number, ended = 3000) {
  const id = l.newRun().id;
  l.db().run("UPDATE runs SET mode=?,state='SUCCEEDED',orbit_version='0.5.0',created_at=1000,ended_at=?,base_revision=? WHERE id=?",
    n ? 'autonomous-delivery' : 'autonomous', ended, base, id);
  if (n) atomicWriteJson(join(l.repo,'.orbit','runs',id,'delivery.json'), { commit:head, tree, pr:{url:url(n),number:n} });
  return id;
}

async function fakeReader(d: DeliveredPull) {
  if (d.number === 6) throw new OrbitError('NOT_FOUND', 'private details about a reviewer');
  const state = d.number === 1 ? 'OPEN' : d.number === 2 ? 'CLOSED' : 'MERGED';
  return observePull('acme/app', d, { number:d.number, state, headRefOid:d.number === 4 ? editedHead : head,
    baseRefName:'main', mergeCommitSha:state === 'MERGED' ? merge : null, mergedAt:null }, async (path) => {
    if (path === 'commits/' + editedHead) return 'f'.repeat(40);
    if (path === 'compare/' + head + '...' + editedHead) return JSON.stringify({ status:'ahead', ahead_by:2 });
    if (path === 'commits/main') return d.number === 5 ? tip : merge;
    if (path.startsWith('compare/' + merge)) return JSON.stringify({status:'ahead', commits:[{sha:tip,message:'This reverts commit ' + earlier + '.'}]});
    if (path.startsWith('compare/' + base)) return earlier + '\n' + head;
    throw Error('Unexpected API read ' + path);
  });
}

describe('delivered pull request outcomes (#307)', () => {
  it('tracks all delivery outcomes without changing routing and drafts the revert locally', async () => {
    const l = lab(), db = l.db();
    const ids = Array.from({length:7}, (_,n) => seed(l,n));
    for (const id of ids.slice(1)) db.run("INSERT INTO route_outcomes(run_id,work_kind,provider,model_id,outcome,ts) VALUES(?,'code','fake','model','verified',2900)",id);
    const original = db.all('SELECT * FROM route_outcomes');
    const read = vi.fn(fakeReader);
    const refreshed = await l.cli(['stats','--refresh-deliveries','--since','1970-01-01T00:00:02Z','--json'], {seams:{deliveryReader:read}});
    expect(refreshed.code, refreshed.err).toBe(0);
    const result = JSON.parse(refreshed.out);
    expect(result.deliveries.counts).toEqual({ open:1,'closed-unmerged':1,'merged-as-delivered':1,'merged-after-edits':1,reverted:1,unknown:1,not_measured:1 });
    expect(result.deliveries).toMatchObject({merge_rate:0.75,edited_share:1/3,reverted_share:1/3});
    expect(result.deliveries.by_version['0.5.0'].counts).toEqual(result.deliveries.counts);
    expect(result.deliveries.by_route).toContainEqual(expect.objectContaining({route:{provider:'fake',model:'model',work_kind:'code',difficulty:null,role:'implementer'},merge_rate:0.75}));
    expect(result.deliveries.runs).toContainEqual({run_id:ids[4],added_commits:2,state:'merged-after-edits',reason:null});
    expect(result.deliveries.runs).toContainEqual({run_id:ids[6],added_commits:null,state:'unknown',reason:'NOT_FOUND'});
    const path = join(l.repo,'.orbit','runs','retro-drafts',ids[5] + '-revert.json');
    expect(result.retro_drafts).toEqual([path]);
    const draft = JSON.parse(readFileSync(path,'utf8'));
    expect(parseFalseDones(JSON.stringify([draft]))[0]).toMatchObject({orbit_version:'0.5.0',ref:ids[5],found_by:'revert',link:'https://github.com/acme/app/commit/' + tip});
    expect(existsSync(join(l.repo,'docs','scorecards','false-dones.json'))).toBe(false);
    expect(db.all('SELECT * FROM route_outcomes')).toEqual(original);
    expect(JSON.stringify(db.all('SELECT * FROM delivery_outcomes'))).not.toContain('reviewer');
    expect(JSON.stringify(db.all('SELECT * FROM delivery_refreshes'))).not.toContain('acme');
    const text = await l.cli(['stats'], {seams:{deliveryReader:read}});
    expect(text.out).toContain('fake/model');
    expect(text.out).toContain(ids[0] + ': not-measured');
    expect(read).toHaveBeenCalledTimes(6);
  });

  it('skips repeat service reads across restarts and preserves null rates before any decision', async () => {
    const l = lab();
    seed(l,1); seed(l,1);
    const read = vi.fn(fakeReader);
    for (const now of [1000,1001,1000 + 86_400_000]) await refreshDeliveries(l.db(),l.repo,{},now,read,{daily:true});
    expect(read).toHaveBeenCalledTimes(2);
    const result = await l.cli(['stats','--json']);
    expect(JSON.parse(result.out).deliveries).toMatchObject({merge_rate:null,edited_share:null,reverted_share:null,counts:{open:2}});
    const denied = await l.cli(['stats','--refresh-deliveries'],{env:{ORBIT_WORKER:'1'},seams:{deliveryReader:read}});
    expect(denied.code).not.toBe(0);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('refreshes an older delivery after its run directory has been pruned', async () => {
    const l = lab(), id = seed(l,3), db = l.db();
    db.run("INSERT INTO events(run_id,type,actor,data_json,ts) VALUES(?,'delivery.completed','controller',?,3000)",id,JSON.stringify({commit:head,tree,pr:3}));
    db.run("INSERT INTO actions(id,run_id,kind,idempotency_key,target_json,state,receipt_json,created_at,updated_at) VALUES('a',?,'pr_create','key','{}','SUCCEEDED',?,2000,3000)",id,JSON.stringify({number:3,url:url(3)}));
    rmSync(join(l.repo,'.orbit','runs',id),{recursive:true});
    await refreshDeliveries(db,l.repo,{},4000,fakeReader);
    expect(db.get('SELECT state FROM delivery_outcomes WHERE run_id=?',id)).toEqual({state:'merged-as-delivered'});
  });

  it('keeps a known outcome through a later failed read and drafts a revert only once', async () => {
    const l = lab(), id = seed(l,5), db = l.db();
    const first = await refreshDeliveries(db,l.repo,{},4000,fakeReader);
    expect(first).toHaveLength(1);
    expect(await refreshDeliveries(db,l.repo,{},5000,fakeReader)).toEqual([]);
    await refreshDeliveries(db,l.repo,{},6000,async () => { throw new OrbitError('PROVIDER_TRANSIENT','rate limited'); });
    expect(db.get('SELECT state,revert_sha FROM delivery_outcomes WHERE run_id=?',id)).toEqual({state:'reverted',revert_sha:tip});
  });

  it('distinguishes additional commits from equivalent rebased patches on a changed base', async () => {
    const d = { url: url(3), number: 3, commit: head, tree, base };
    const patch = (line: string) => 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-before\n+' + line + '\n';
    const originalPatch = await stablePatchId(patch('after'));
    const addedPatch = await stablePatchId(patch('extra'));
    for (const extra of [false, true]) {
      const final = extra ? [tip, editedHead] : [editedHead];
      const result = await observePull('acme/app', d, { number: 3, state: 'MERGED', headRefOid: editedHead,
        baseRefName: 'main', mergeCommitSha: merge, mergedAt: null }, async path => {
        if (path === 'commits/main') return merge;
        if (path === 'commits/' + editedHead) return '9'.repeat(40);
        if (path.startsWith('compare/' + head)) return JSON.stringify({ status: 'diverged', ahead_by: 17 });
        if (path.startsWith('compare/' + base)) return head;
        throw Error(path);
      }, { finalCommits: async () => final, patchId: async sha => extra && sha === editedHead ? addedPatch : originalPatch });
      expect(result).toMatchObject({ state: extra ? 'merged-after-edits' : 'merged-as-delivered', edits: extra ? 1 : 0 });
    }
  });

  it('requires an exact target in a standard trailer or a linked revert PR merged on this base', async () => {
    const targets = new Set([merge]);
    expect(revertsDelivery('Mention of This reverts commit ' + merge + '.', targets)).toBe(false);
    expect(revertsDelivery('This reverts commit ' + head + '.',targets)).toBe(false);
    expect(revertsDelivery('This reverts commit ' + merge + ', reversing\nchanges made to its parent.',targets)).toBe(true);
    for (const merged of [false,true]) {
      const d = {url:url(1),number:1,commit:head,tree,base};
      const result = await observePull('acme/app',d,{number:1,state:'MERGED',headRefOid:head,baseRefName:'main',mergeCommitSha:merge,mergedAt:null},
        async path => {
          if (path === 'commits/main') return tip;
          if (path.startsWith('compare/')) return JSON.stringify({status:'ahead',commits:[{sha:tip,message:'maintenance'}]});
          if (path.startsWith('issues/')) return JSON.stringify({number:9,repository_url:'https://api.github.com/repos/acme/app',body:'Reverts acme/app#1'});
          if (path === 'pulls/9') return JSON.stringify({merged,merge_commit_sha:tip,head:'revert-1-original',base:'main'});
          throw Error(path);
        });
      expect(result.state).toBe(merged ? 'reverted' : 'merged-as-delivered');
    }
  });
});
