// 标签样式接续工作台的测试：
//   1) 纯裁决引擎的关键规则（撞号消歧、改版/标记闸门、交叉确认、换槽、取下、独立标签、编号唯一性、陈旧重放）；
//   2) runScenario 用仓库自带的两套真实 field-sim 接口走完整工作日并比对全部核对点；
//   3) FieldClient/syncDevice 的命令回证、分页与重启代次修复；
//   4) CLI 与 bin 的可移植启动。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_INPUTS,
  loadMaterials,
  runScenario,
  startSimDevice,
  syncDevice,
} from './src/scenario.mjs';
import {
  evaluateAdapterClaim,
  evaluateReader,
  resolveScope,
  verifyClaim,
} from './src/resolve.mjs';
import { Ledger } from './src/ledger.mjs';
import { BootConflictError } from './src/field-client.mjs';

const bundle = await loadMaterials();
const materials = bundle.materials;
const entry = fileURLToPath(new URL('./workbench.mjs', import.meta.url));
const bin = fileURLToPath(new URL('./bin/label-workbench.mjs', import.meta.url));

function stateWith(facts = [], proposals = []) {
  return { materials, facts: structuredClone(facts), proposals: structuredClone(proposals) };
}

const earlyFacts = [
  { kind: 'ticket', dedupeKey: 'ticket:RA', credentialId: 'RA', issuer: 'old-station', source: 'case', minute: 1,
    label: 'A', rack: 'northRack', slot: 'N1', short: '3', style: 1 },
  { kind: 'approval', dedupeKey: 'approval:B:2:SB2', credentialId: 'SB2', issuer: 'south-style', source: 'case', minute: 2,
    label: 'B', detail: 'row2', style: 2 },
  { kind: 'receipt', dedupeKey: 'receipt:RB', credentialId: 'RB', issuer: 'south-dispatch', source: 'device', minute: 11,
    label: 'B', rack: 'northRack', slot: 'N2' },
  { kind: 'rackDisplay', dedupeKey: 'rackDisplay:collision', source: 'device:rack-readers', minute: 12, key: 'collision',
    rack: 'northRack', displays: { A: ['N1', '3'], B: ['N2', '3'] } },
];

const rewriteFacts = [
  { kind: 'styleApplied', dedupeKey: 'styleApplied:B:known', source: 'device:rack-readers', minute: 15, key: 'known',
    label: 'B', slot: 'N2', short: '8', style: 3 },
  { kind: 'adapterAttached', dedupeKey: 'adapterAttached:B:K', source: 'device:rack-readers', minute: 15, key: 'adapter',
    label: 'B', adapter: 'K', supported: ['P'] },
];

const acceptFacts = [
  { kind: 'styleAccepted', dedupeKey: 'styleAccepted:B:3', credentialId: 'XCF-B-3', issuer: 'south-style',
    source: 'device:south-style', minute: 35, key: 'style-3', label: 'B', style: 3, replaces: 'SB2' },
];

const detachedAFact = {
  kind: 'physicalRemoved', dedupeKey: 'physicalRemoved:A:N1:left-A', source: 'device:rack-readers', minute: 30,
  key: 'detached-a', label: 'A', slot: 'N1', rack: 'northRack', proof: 'left-A',
};

const dActiveFact = {
  kind: 'styleActive', dedupeKey: 'styleActive:D:7', credentialId: 'ACTIVE-D-7', issuer: 'south-style',
  source: 'device:south-style', minute: 17, key: 'independent', label: 'D', detail: 'row4', style: 7,
};

test('撞号窗口（13 分）：P/Q 只见短码 3 时不能区分 A 与 B，裁决为 ambiguous', () => {
  const state = stateWith(earlyFacts);
  for (const reader of ['P', 'Q']) {
    const decision = evaluateReader(state, { label: 'B', reader, intent: 'offrack', atMinute: 13 });
    assert.equal(decision.verdict, 'ambiguous');
    assert.equal(decision.code, 'SHORT_COLLISION');
    const labels = decision.candidates.map(c => c.label).sort();
    assert.deepEqual(labels, ['A', 'B']);
    assert.equal(decision.number, '3');
  }
});

test('固定架按已确认槽位消歧：21 分 RA 核对有效，撞号不影响 A', () => {
  const state = stateWith([...earlyFacts]);
  const result = verifyClaim(state, { label: 'A', ticket: 'RA', atMinute: 21 });
  assert.equal(result.result, 'valid');
  assert.equal(result.code, 'CLAIM_VALID');
  assert.ok(result.checks.some(c => c.name === '同架撞号已由槽位消歧' && c.pass));
  const fixed = evaluateReader(state, { label: 'A', reader: 'northRack', intent: 'onrack', atMinute: 21 });
  assert.equal(fixed.verdict, 'allowed');
  assert.equal(fixed.code, 'SLOT_BINDING_OK');
});

test('B 改版有实施回证后：Q 凭备用码 8 放行脱架；P 凭 8+K 联合读数放行', () => {
  const state = stateWith([...earlyFacts, ...rewriteFacts]);
  const q = evaluateReader(state, { label: 'B', reader: 'Q', intent: 'offrack', atMinute: 16 });
  assert.equal(q.verdict, 'allowed');
  assert.equal(q.number, '8');
  assert.equal(q.code, 'OFFRACK_PROPOSAL_OK');
  assert.ok(q.reasons.some(r => r.code === 'ADAPTER_INVISIBLE_TO_READER'));

  const p = evaluateReader(state, { label: 'B', reader: 'P', intent: 'offrack', atMinute: 15 });
  assert.equal(p.verdict, 'allowed');
  assert.equal(p.number, '8');
  assert.deepEqual(p.viewTokens.adapter, 'K');
  assert.ok(p.reasons.some(r => r.code === 'ADAPTER_JOINT_READING'));
  assert.ok(p.conditions.some(c => c.code === 'ADAPTER_RETURN_REQUIRED_BEFORE_SOUTH'));
});

test('回借必须先有被受理的脱架分配', () => {
  const without = stateWith([...earlyFacts, ...rewriteFacts]);
  const blocked = evaluateReader(without, { label: 'B', reader: 'Q', intent: 'return', atMinute: 16 });
  assert.equal(blocked.verdict, 'blocked');
  assert.equal(blocked.code, 'NO_ACTIVE_OFFRACK');

  const withOut = stateWith([...earlyFacts, ...rewriteFacts], [
    { id: 'PROP-q', label: 'B', reader: 'Q', intent: 'offrack', verdict: 'allowed', number: '8', minute: 16 },
  ]);
  const ok = evaluateReader(withOut, { label: 'B', reader: 'Q', intent: 'return', atMinute: 16 });
  assert.equal(ok.verdict, 'allowed');
  assert.equal(ok.code, 'RETURN_PROPOSAL_OK');
});

test('南站复借闸门：17 分无交叉确认拒绝；35 分 styleAccepted 取代 SB2 后受理', () => {
  const before = stateWith([...earlyFacts, ...rewriteFacts]);
  const at17 = evaluateReader(before, { label: 'B', reader: 'south', intent: 'relend', atMinute: 17 });
  assert.equal(at17.verdict, 'blocked');
  assert.equal(at17.code, 'STYLE_NOT_CROSS_CONFIRMED');

  const after = stateWith([...earlyFacts, ...rewriteFacts, ...acceptFacts]);
  const at35 = evaluateReader(after, { label: 'B', reader: 'south', intent: 'relend', atMinute: 35 });
  assert.equal(at35.verdict, 'allowed');
  assert.equal(at35.code, 'SOUTH_STYLE_ACCEPTED');
  assert.equal(at35.grant.replaces, 'SB2');

  const scope = resolveScope(after);
  assert.equal(scope.labels.B.currentDisplay.short, '8');
  assert.ok(scope.alerts.some(a => a.code === 'OLD_STYLE_SUPERSEDED' && a.message.includes('SB2')));
  assert.equal(scope.invariants.oldStyleNotReactivated, true);
});

test('换槽控制后 RA 原位置核对降级为 stale-position，但凭条不注销', () => {
  const state = stateWith([...earlyFacts]);
  const swapped = verifyClaim(state, { label: 'A', ticket: 'RA', atMinute: 24, swap: true, swapSlots: ['N1', 'N2'] });
  assert.equal(swapped.result, 'stale-position');
  assert.equal(swapped.code, 'SLOT_EVIDENCE_STALE');
  const normal = verifyClaim(state, { label: 'A', ticket: 'RA', atMinute: 24 });
  assert.equal(normal.result, 'valid');
});

test('A 物理取下后：固定架与便携新脱架申请都拒绝；取下不等于退回', () => {
  const state = stateWith([...earlyFacts, detachedAFact]);
  const fixed = evaluateReader(state, { label: 'A', reader: 'northRack', intent: 'onrack' });
  assert.equal(fixed.verdict, 'blocked');
  assert.equal(fixed.code, 'PHYSICALLY_REMOVED');
  const portable = evaluateReader(state, { label: 'A', reader: 'Q', intent: 'offrack' });
  assert.equal(portable.verdict, 'blocked');
  assert.equal(portable.code, 'PHYSICALLY_REMOVED');
  const claim = verifyClaim(state, { label: 'A', ticket: 'RA', atMinute: 30 });
  assert.equal(claim.result, 'stale-position');
  const scope = resolveScope(state);
  assert.ok(scope.alerts.some(a => a.code === 'REMOVAL_WITHOUT_RETURN' && a.message.includes('left-A')));
});

test('错挂标记 K 到 C 被引擎与标记归属核对拒绝，owner 仍是 B', () => {
  const state = stateWith([...earlyFacts, ...rewriteFacts]);
  const claim = evaluateAdapterClaim(state, { label: 'C', adapter: 'K' });
  assert.equal(claim.verdict, 'blocked');
  assert.equal(claim.code, 'ADAPTER_WRONG_LABEL');
  assert.equal(claim.owner, 'B');
  const viaReader = evaluateReader(state, { label: 'C', reader: 'P', intent: 'offrack', tokens: { short: '4', adapter: 'K' } });
  assert.equal(viaReader.verdict, 'blocked');
  assert.equal(viaReader.code, 'ADAPTER_WRONG_LABEL');
});

test('D 是南站独立标签：南站凭 style7 放行，旧站读头与 northRack 不可见', () => {
  const state = stateWith([...earlyFacts, dActiveFact]);
  const south = evaluateReader(state, { label: 'D', reader: 'south', intent: 'use', atMinute: 17 });
  assert.equal(south.verdict, 'allowed');
  assert.equal(south.code, 'INDEPENDENT_CREDENTIAL');
  assert.equal(south.grant.credentialId, 'ACTIVE-D-7');
  assert.equal(evaluateReader(state, { label: 'D', reader: 'northRack', intent: 'onrack' }).code, 'LOCATION_OUT_OF_READER_SCOPE');
  assert.equal(evaluateReader(state, { label: 'D', reader: 'Q', intent: 'offrack' }).code, 'LOCATION_OUT_OF_READER_SCOPE');
});

test('陈旧晚到重放（B/N2/3/style2）不改变当前显示，也不复活旧授权', () => {
  const state = stateWith([
    ...earlyFacts, ...rewriteFacts, ...acceptFacts,
    { kind: 'lateDisplayReplay', dedupeKey: 'control:lateOldDisplay', source: 'case.control', minute: 12, replay: true,
      label: 'B', slot: 'N2', short: '3', style: 2 },
  ]);
  const scope = resolveScope(state);
  assert.equal(scope.labels.B.currentDisplay.short, '8');
  assert.ok(scope.alerts.some(a => a.code === 'STALE_REPLAY_IGNORED' && a.message.includes('B')));
});

test('编号唯一性：两个实体以同一编号脱架分配时 invariant 失败并报冲突', () => {
  const state = stateWith(earlyFacts, [
    { id: 'p-A', label: 'A', reader: 'Q', intent: 'offrack', verdict: 'allowed', number: '3', minute: 13 },
    { id: 'p-B', label: 'B', reader: 'Q', intent: 'offrack', verdict: 'allowed', number: '3', minute: 13 },
  ]);
  const scope = resolveScope(state);
  assert.equal(scope.invariants.noDuplicateOffrackNumber, false);
  assert.equal(scope.invariants.bNeverOffrackUnderOld3, false);
  assert.ok(scope.allocationConflicts.some(c => c.number === '3' && c.labels.includes('A') && c.labels.includes('B')));
});

test('runScenario 用两套真实接口完成全流程，42 项检查与 11 个核对点全部符合', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-run-test-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const report = await runScenario({ workdir: dir });

  const failed = report.checks.filter(c => !c.pass);
  assert.deepEqual(failed.map(c => `${c.id}:${c.detail}`), [], report.checks.map(c => `${c.id}=${c.pass}`).join('\n'));

  const cp = Object.fromEntries(report.checkpoints.map(c => [c.id, c]));
  assert.equal(cp['cp-p-13'].actual, 'ambiguous:SHORT_COLLISION');
  assert.equal(cp['cp-rewrite-a-15'].actual, 'valid');
  assert.equal(cp['cp-p-15b'].actual, 'allowed:OFFRACK_PROPOSAL_OK');
  assert.equal(cp['cp-q-16'].actual, 'allowed:OFFRACK_PROPOSAL_OK');
  assert.equal(cp['cp-q-16-return'].actual, 'allowed:RETURN_PROPOSAL_OK');
  assert.equal(cp['cp-south-17'].actual, 'blocked:STYLE_NOT_CROSS_CONFIRMED');
  assert.equal(cp['cp-verify-a-21'].actual, 'valid');
  assert.equal(cp['cp-swap-a'].actual, 'stale-position');
  assert.equal(cp['cp-detach-a-30'].actual, 'removed');
  assert.equal(cp['cp-south-35'].actual, 'allowed:SOUTH_STYLE_ACCEPTED');
  assert.equal(cp['cp-late-replay']?.pass ?? true, true);

  assert.deepEqual(report.scope.invariants, {
    noDuplicateOffrackNumber: true,
    bNeverOffrackUnderOld3: true,
    oldStyleNotReactivated: true,
  });
  assert.equal(report.scope.labels.B.currentDisplay.short, '8');
  assert.equal(report.scope.labels.B.currentDisplay.adopted, true);
  assert.equal(report.scope.labels.A.placement.status, 'removed');
  assert.equal(report.scope.labels.D.decisions.south.use.code, 'INDEPENDENT_CREDENTIAL');

  for (const name of ['ledger.json', 'report.json', 'scope-report.md', 'state-rack.json', 'state-south.json']) {
    await readFile(join(dir, name)); // 不抛即可
  }
  const markdown = await readFile(join(dir, 'scope-report.md'), 'utf8');
  assert.match(markdown, /RA/);
  assert.match(markdown, /SB2/);
  assert.match(markdown, /scope-report|两站标签凭据适用范围报告/);

  // 台账可重新加载并得到一致裁决。
  const reloaded = await Ledger.load(join(dir, 'ledger.json'));
  const rescope = resolveScope(reloaded.state());
  assert.equal(rescope.labels.B.currentDisplay.short, '8');
  assert.ok(reloaded.data.proposals.some(p => p.id === 'PROP-cp-q-16' && p.verdict === 'allowed'));

  // CLI：scope --json
  const scopeCli = spawnSync(process.execPath, [entry, 'scope', 'B', '--ledger', join(dir, 'ledger.json'), '--json'], { encoding: 'utf8' });
  assert.equal(scopeCli.status, 0, scopeCli.stderr);
  const scopeJson = JSON.parse(scopeCli.stdout);
  assert.equal(scopeJson.decisions.Q.offrack.verdict, 'allowed');
  assert.equal(scopeJson.decisions.south.relend.grant.replaces, 'SB2');

  // CLI：verify A/RA @21
  const verifyCli = spawnSync(process.execPath, [entry, 'verify', 'A', '--ticket', 'RA', '--at', '21', '--ledger', join(dir, 'ledger.json')], { encoding: 'utf8' });
  assert.equal(verifyCli.status, 0, verifyCli.stderr);
  assert.match(verifyCli.stdout, /valid（CLAIM_VALID）/);

  // CLI：propose 在 13 分撞号窗口必须给出 ambiguous
  const proposeCli = spawnSync(process.execPath, [entry, 'propose', '--label', 'B', '--reader', 'Q', '--intent', 'offrack', '--at', '13', '--ledger', join(dir, 'ledger.json')], { encoding: 'utf8' });
  assert.equal(proposeCli.status, 0, proposeCli.stderr);
  assert.match(proposeCli.stdout, /撞号待辨/);

  // plan 从任意 cwd 启动都能找到内置 inputs
  const planCli = spawnSync(process.execPath, [entry, 'plan', '--json'], { cwd: tmpdir(), encoding: 'utf8' });
  assert.equal(planCli.status, 0, planCli.stderr);
  const plan = JSON.parse(planCli.stdout);
  assert.equal(plan.checkpoints.length, 11);
  assert.ok(plan.credentials.some(c => c.id === 'RA'));

  // bin 包装同样可启动
  const binCli = spawnSync(process.execPath, [bin, 'plan'], { encoding: 'utf8' });
  assert.equal(binCli.status, 0, binCli.stderr);
  assert.match(binCli.stdout, /凭据适用范围说明/);
});

test('FieldClient 与 syncDevice：命令回证入库、409 代次冲突、重启后按回证键修复', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-client-test-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const device = await startSimDevice(join(DEFAULT_INPUTS, 'station-a.json'), join(dir, 'state.json'), 'rack-client-test');
  t.after(() => device.stop());

  const ledger = new Ledger(join(dir, 'ledger.json'), Ledger.emptyData(materials));
  const firstSync = await syncDevice(ledger, device);
  assert.equal(firstSync.boot, 1);
  assert.equal(Object.values(ledger.data.devices)[0].source, 'rack-readers');

  const accepted = await device.client.postCommand({ id: 'ut-rewrite', verb: 'rewrite', subject: 'B' });
  assert.equal(accepted.status, 202);
  const reported = await device.client.panelReport({ key: 'known', commandId: 'ut-rewrite' });
  assert.equal(reported.status, 201);
  assert.equal(reported.row.kind, 'styleApplied');

  await syncDevice(ledger, device);
  const applied = ledger.data.facts.find(f => f.kind === 'styleApplied');
  assert.ok(applied, 'styleApplied 事实应从事件入库');
  assert.equal(String(applied.short), '8');

  // 相同请求号重试返回 200 原记录。
  const retry = await device.client.postCommand({ id: 'ut-rewrite', verb: 'rewrite', subject: 'B' });
  assert.equal(retry.status, 200);
  assert.equal(retry.record.phase, 'observed');
  assert.equal(retry.record.receipt, 'known');

  // 重启开新 boot：旧代游标 409 带新 boot。
  const rebooted = await device.client.reboot();
  assert.ok(rebooted.boot >= 2);
  await assert.rejects(
    () => device.client.eventsPage(1, 0, 4, 'object'),
    error => error instanceof BootConflictError && error.newBoot === rebooted.boot,
  );

  // syncDevice 内部处理 409，并从持久命令回证键重建被清掉的业务事实（幂等）。
  const repaired = await syncDevice(ledger, device);
  assert.equal(repaired.boot, rebooted.boot);
  assert.ok(repaired.reconstructed >= 1);
  const appliedCount = ledger.data.facts.filter(f => f.kind === 'styleApplied').length;
  assert.equal(appliedCount, 1, '同一语义事实不得因重建重复');

  await device.stop();
});
