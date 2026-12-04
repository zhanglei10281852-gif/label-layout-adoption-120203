// 工作日演练编排：加载 inputs 资料，通过两套真实 HTTP 现场接口办理
//   真发借(dispatch) → 实收(received/RB) → 撞号读数(collision)
//   → B 改版(rewrite/styleApplied 8+style3) + 加可拆标记(attach-adapter/K)
//   → P/Q 脱架与回借裁决 → 南站 styleAccepted 交叉确认后复借
//   → A/RA 多次核对（含写屏复核、21 分核验、换槽控制）→ A 物理取下(detached/left-A)
//   → 旧网关重启重报同码、旧审批重传、旧发借申请幂等重放
// 所有业务结论由 resolve.mjs 从台账证据算出；本模块只负责取证、登记与比对。

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BootConflictError, FieldClient } from './field-client.mjs';
import { Ledger } from './ledger.mjs';
import {
  evaluateAdapterClaim,
  evaluateReader,
  resolveScope,
  verifyClaim,
} from './resolve.mjs';
import { renderScopeMarkdown } from './render.mjs';

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_INPUTS = join(PACKAGE_ROOT, 'inputs');
export const SIM_SCRIPT = join(PACKAGE_ROOT, 'field-sim.mjs');

export async function loadMaterials(inputsDir = DEFAULT_INPUTS) {
  const read = async name => JSON.parse(await readFile(join(inputsDir, name), 'utf8'));
  const [caseData, consumer, rackConfig, southConfig] = await Promise.all([
    read('case.json'),
    read('consumer.json'),
    read('station-a.json'),
    read('station-b.json'),
  ]);
  return {
    dir: inputsDir,
    case: caseData,
    consumer,
    rackConfig,   // 架位传感器和便携端（object wire）
    southConfig,  // 南站兼容审核和发借台（lines wire）
    materials: {
      readers: caseData.readers,
      labels: caseData.labels,
      options: caseData.options,
      consumer,
      case: caseData,
    },
  };
}

// 计划中的核对点（plan 命令与 run 实际比对共用同一份预言表）。
export const CHECKPOINT_TABLE = [
  { id: 'cp-p-13', minute: 13, title: 'P 在改版/挂标记前为 B 请求脱架', label: 'B', reader: 'P', intent: 'offrack', expected: 'ambiguous',
    why: '13 分 B 仍显示短码 3 且 K 未附着；P 只见 short，与 A(RA/N1/3) 在同架撞号，不能脱架到 3' },
  { id: 'cp-rewrite-a-15', minute: 15, title: 'B 写屏后立即复核 A 的 RA 原位置借用', kind: 'claim', label: 'A', ticket: 'RA', expected: 'valid',
    why: 'B 改版只改变 B 自己的显示；12 分固定架读数仍确认 A=[N1,3]，RA 绑定 N1 不受影响' },
  { id: 'cp-p-15b', minute: 15, title: '改版 + K 之后 P 联合读数为 B 提脱架', label: 'B', reader: 'P', intent: 'offrack', expected: 'allowed',
    why: 'P 读到 {short:8, adapter:K}，两个字段共同唯一指向 B；styleApplied 与 adapterAttached 都是实施回证' },
  { id: 'cp-q-16', minute: 16, title: 'Q（只读短码）为 B 提脱架', label: 'B', reader: 'Q', intent: 'offrack', expected: 'allowed',
    why: '改版采用后 B 显示旧站字典备用短码 8，Q 读 8 唯一；Q 不需要也读不了 K' },
  { id: 'cp-q-16-return', minute: 16, title: 'Q 为 B 提回借/回架', label: 'B', reader: 'Q', intent: 'return', expected: 'allowed',
    why: '已有被受理的 Q/8 脱架分配，同读数可登记回借；物理退回仍需独立回证' },
  { id: 'cp-south-17', minute: 17, title: '南站在交叉确认前受理 B 重新申请范围', label: 'B', reader: 'south', intent: 'relend', expected: 'blocked', code: 'STYLE_NOT_CROSS_CONFIRMED',
    why: 'styleApplied 只是架侧实施；南站原审批 SB2 只认已签旧样式 style2，新样式 3 须等 35 分 styleAccepted' },
  { id: 'cp-verify-a-21', minute: 21, title: '现场按旧凭条 RA 核对 A（verifyRackClaim）', kind: 'claim', label: 'A', ticket: 'RA', expected: 'valid',
    why: '21 分前 A 仍在 N1，RA 字段 (northRack,N1,3,style1) 与固定架证据一致，撞号由槽位消歧' },
  { id: 'cp-swap-a', minute: 24, title: 'N1↔N2 换槽控制后重新核对 A 的原位置', kind: 'swap', label: 'A', ticket: 'RA', swapSlots: ['N1', 'N2'], expected: 'stale-position',
    why: '换槽使 RA 原记 N1 的槽位证据失效，必须固定读头重新绑定；凭条不注销、不重新激活任何旧授权' },
  { id: 'cp-detach-a-30', minute: 30, title: 'A 物理取下（unrack 回证 left-A）', kind: 'physical', label: 'A', slot: 'N1', expected: 'removed',
    why: 'detached 回证证明物理取下；它既不是借方退回，也不是网关采用，RA 旧借用仍可查' },
  { id: 'cp-south-35', minute: 35, title: '拿到交叉确认后南站复借成立', label: 'B', reader: 'south', intent: 'relend', expected: 'allowed', code: 'SOUTH_STYLE_ACCEPTED',
    why: 'accept-style 命令的 style-3 回证 styleAccepted{style:3,replaces:SB2} 到达，新样式被字典承认' },
  { id: 'cp-late-replay', minute: 12, title: '旧网关恢复重报同一短码/旧样式控制', kind: 'replay', expected: 'stale-ignored',
    why: '重启代次后的 collision 重发与 lateOldDisplay[B,N2,3,2] 都是旧快照；不得把 B 拉回 3 或复活 SB2' },
];

const PLAN_RULES = [
  '短码不是身份：同架 A/B 都显示 3 时，只有固定架的 (rack,slot) 能按 RA/RB 消歧。',
  'B 改用备用短码 8 必须有 rack 设备 styleApplied 回证；调度或计划不算采用。',
  'B 的新站复借必须有 south 设备 styleAccepted（style3 取代 SB2）才算受理；17 分的申请只能挂起。',
  '转接标记 K 仅绑定 B 且仅 P 有联合读数；Q 与其他旧终端认不了；K 是旧站财产，移交南站前物理拆下交回。',
  'slot 证据仅在实物仍在槽位时成立；换槽/写屏后必须重新核对 A 的 RA 原位置。',
  '物理取下(detached)、借方退回、网关采用(styleApplied/styleAccepted) 是三种独立事实，不得互替。',
  '旧网关重报同码、南站收到旧版发借申请都按幂等/重放处理：合并不改当前范围，不复活旧样式授权。',
  'D 是南站独立标签，凭 style7/row4 自身凭证继续使用；C 维持 N3/4 旧字典在位，错挂 K 一律拒绝。',
  '同一架两个实体不得脱架到同一编号：B 只能用 8（或 P 的 8+K 联合），A 的 3 始终绑定 RA/N1 链。',
];

export function buildPlan(materialsBundle) {
  const { materials } = materialsBundle;
  const credentials = [
    { id: 'RA', kind: '旧站固定架旧凭条', label: 'A', statement: '字段 ticket=RA, rack=northRack, slot=N1, short=3, style=1；现场已印出，可按架+槽继续核对，原凭条始终可查询。' },
    { id: 'SB2', kind: '南站原审批凭证', label: 'B', statement: '只认已签旧版样式 (detail=row2, styleRevision=2)；B 改版到 style3 后，只有拿到交叉确认 styleAccepted 才能认新样式，确认后 SB2 被取代但仍可查。' },
    { id: 'RB', kind: '实收凭证（计划）', label: 'B', statement: '7 分南站真发 dispatch(B,south→north)，11 分 B 实收 northRack/N2，回证 RB；真发与真收分别取证。' },
    { id: 'K', kind: '可拆转接标记（班内）', label: 'B', statement: '旧站所有备用标记 K，15 分附着 B，P 的联合读数可确认；Q 等旧终端不认；移交南站前须物理拆下并交回旧站。' },
    { id: 'D-STYLE7', kind: '南站独立标签凭证', label: 'D', statement: 'D 在 S4，styleActive 回证 (row4, style7) 为其自身旧凭证链，继续按原凭证使用，与 B 的改版/替换无关。' },
    { id: 'C', kind: '旧站字典在位记录', label: 'C', statement: 'C 在 N3 显示短码 4（style1），按各自旧凭证在架使用；wrongAdapter 控制要求拒绝把 K 错挂到 C。' },
  ];
  return { materials, credentials, checkpoints: CHECKPOINT_TABLE, rules: PLAN_RULES };
}

// ---------- 设备进程与同步 ----------

export async function startSimDevice(configPath, statePath, name) {
  const child = spawn(process.execPath, [SIM_SCRIPT, configPath, statePath, '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderrChunks = [];
  child.stderr.on('data', chunk => stderrChunks.push(chunk));
  const rl = createInterface({ input: child.stdout });
  const linePromise = once(rl, 'line');
  const exitPromise = once(child, 'exit').then(([code]) => {
    throw new Error(`现场设备 ${name} 提前退出 code=${code}：${Buffer.concat(stderrChunks).toString('utf8').slice(0, 500)}`);
  });
  let line;
  try {
    [line] = await Promise.race([linePromise, exitPromise]);
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
  rl.close();
  const info = JSON.parse(line);
  const client = new FieldClient(info.url, { name });
  // 回环地址已由 listen 回调给出；/device 由 syncDevice 首次拉取并记录 boot。
  return {
    name, child, client, url: info.url, configPath, statePath,
    config: JSON.parse(await readFile(configPath, 'utf8')),
    boot: 1,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const down = once(child, 'exit');
      child.kill('SIGTERM');
      await down;
    },
  };
}

function observationFromRow(row, boot) {
  return { boot, seq: row.seq, key: row.key, kind: row.kind, commandId: row.payload?.command ?? null, at: new Date().toISOString() };
}

// 把设备事件行映射为业务事实输入（语义以报告原始字段为准）。
export function rowToFact(config, row, boot, overrides = {}) {
  const p = row.payload ?? {};
  const base = {
    source: `device:${config.source}`,
    deviceSource: config.source,
    minute: row.minute ?? null,
    key: row.key,
    seq: row.seq,
    observation: observationFromRow(row, boot),
    ...overrides,
  };
  switch (row.kind) {
    case 'rackDisplay':
      return { ...base, kind: 'rackDisplay', dedupeKey: `rackDisplay:${config.source}:${row.key}`, rack: p.rack, displays: p };
    case 'styleApplied':
      return { ...base, kind: 'styleApplied', dedupeKey: `styleApplied:${p.label}:${row.key}`, label: p.label, slot: p.slot, short: p.short, style: p.style };
    case 'adapterAttached':
      return { ...base, kind: 'adapterAttached', dedupeKey: `adapterAttached:${p.label}:${p.adapter}`, label: p.label, adapter: p.adapter, supported: p.supported ?? ['P'] };
    case 'detached':
      return { ...base, kind: 'physicalRemoved', dedupeKey: `physicalRemoved:${p.label}:${p.slot}:${p.proof}`, label: p.label, slot: p.slot, rack: 'northRack', proof: p.proof };
    case 'received':
      return { ...base, kind: 'receipt', dedupeKey: `receipt:${p.label}:${p.rack}:${p.slot}`, credentialId: overrides.credentialId ?? `RCV-${p.label}-${row.minute}`, issuer: 'south-dispatch', label: p.label, rack: p.rack, slot: p.slot };
    case 'approvedStyle':
      return { ...base, kind: 'approval', dedupeKey: `approval:${p.label}:${p.style}:${p.oldProof ?? row.key}`, credentialId: p.oldProof ?? `SB-${p.label}-${p.style}`, issuer: 'south-style', label: p.label, detail: p.detail, style: p.style };
    case 'styleAccepted':
      return { ...base, kind: 'styleAccepted', dedupeKey: `styleAccepted:${p.label}:${p.style}`, credentialId: overrides.credentialId ?? `XCF-${p.label}-${p.style}`, issuer: 'south-style', label: p.label, style: p.style, replaces: p.replaces ?? null };
    case 'styleActive':
      return { ...base, kind: 'styleActive', dedupeKey: `styleActive:${p.label}:${p.style}`, credentialId: `ACTIVE-${p.label}-${p.style}`, issuer: 'south-style', label: p.label, detail: p.detail, style: p.style };
    default:
      return { ...base, kind: row.kind ?? 'deviceObservation', payload: p };
  }
}

export async function ingestRow(ledger, device, row, overrides = {}) {
  const factInput = rowToFact(device.config, row, device.boot, overrides);
  const result = ledger.addFact(factInput);
  return { fact: result.fact, duplicated: result.duplicated };
}

// 从在跑设备拉取命令与全部事件（处理重启代次 409），合并进台账。
// 设备重启会清空旧 boot 的 journal，但 /commands 记录与 observed 回证键保留；
// 回证键对应的报告定义就在站点资料 config.reports 中，可据此把旧代业务事实修复回台账。
export async function syncDevice(ledger, device, { overrideForRow = null } = {}) {
  const dev = await device.client.device();
  device.boot = dev.boot;
  ledger.recordDevice(device.name, { source: dev.source, role: dev.role, boot: dev.boot, wire: dev.wire, commands: dev.commands, url: device.url ?? device.client.baseUrl });
  const commands = await device.client.commands();
  for (const command of commands) ledger.upsertCommand(command, device.name);
  const rows = [];
  try {
    rows.push(...await device.client.allEvents(dev.boot, dev.wire));
  } catch (error) {
    if (!(error instanceof BootConflictError)) throw error;
    device.boot = error.newBoot;
    rows.push(...await device.client.allEvents(error.newBoot, dev.wire));
  }
  for (const row of rows) await ingestRow(ledger, device, row, overrideForRow?.(row) ?? {});

  // 用持久化的 observed 命令回证键修复被重启/分页遗漏的事件事实（幂等合并）。
  let reconstructed = 0;
  for (const command of commands) {
    if (command.phase !== 'observed' || !command.receipt) continue;
    const report = device.config?.reports?.[command.receipt];
    if (!report) continue;
    const syntheticRow = {
      seq: null, key: command.receipt, minute: report.minute ?? null, kind: report.kind,
      payload: { ...(report.payload ?? {}), command: command.id },
      reconstructed: true,
    };
    await ingestRow(ledger, device, syntheticRow, overrideForRow?.(syntheticRow) ?? {});
    reconstructed += 1;
  }
  return { boot: device.boot, rows: rows.length, reconstructed };
}

function baselineFacts(materialsBundle) {
  const { case: scenario, consumer } = materialsBundle;
  const facts = [];
  const historyById = new Map();
  for (const row of scenario.history ?? []) historyById.set(String(row[4]), row);

  const prior = consumer.prior;
  const claimRow = historyById.get(prior.ticket);
  facts.push({
    kind: 'ticket',
    dedupeKey: `ticket:${prior.ticket}`,
    credentialId: prior.ticket,
    issuer: 'old-station-rack-readers',
    source: 'inputs/consumer.json + inputs/case.json history',
    minute: claimRow?.[0] ?? 1,
    label: claimRow?.[2] ?? 'A',
    rack: prior.rack,
    slot: prior.slot,
    short: prior.short,
    style: prior.style,
    readback: consumer.readback,
    note: consumer.contract,
  });

  for (const row of scenario.history ?? []) {
    const [minute, kind, label, arg, id] = row;
    if (kind === 'approvedStyle') {
      facts.push({
        kind: 'approval',
        dedupeKey: `approval:${label}:${arg}:${id}`,
        credentialId: id,
        issuer: 'south-style',
        source: 'inputs/case.json history',
        minute,
        label,
        style: arg,
        detail: scenario.labels[label]?.detail ?? null,
        scope: 'signed-old-style',
      });
    }
  }
  return facts;
}

// ---------- 主流程 ----------

export async function runScenario(options = {}) {
  const inputsDir = options.inputsDir ?? DEFAULT_INPUTS;
  const workdir = options.workdir ?? join(PACKAGE_ROOT, '.workbench');
  await mkdir(workdir, { recursive: true });
  const startedAt = new Date().toISOString();
  const steps = [];
  const checkpointResults = [];
  const checks = [];
  const noteStep = (phase, action, detail = {}) => {
    const entry = { seq: steps.length + 1, phase, action, at: new Date().toISOString(), ...detail };
    steps.push(entry);
    return entry;
  };
  // 兼容两种调用：check(id, title, pass, detail) 与简写 check(id, pass, detail)。
  const check = (id, ...rest) => {
    let title; let pass; let detail;
    if (rest.length >= 3) { [title, pass, detail] = rest; }
    else { [pass, detail] = rest; title = id; }
    const entry = { id, title, pass: Boolean(pass), detail: typeof detail === 'string' ? detail : JSON.stringify(detail ?? '') };
    checks.push(entry);
    return entry;
  };

  const bundle = await loadMaterials(inputsDir);
  const ledgerPath = join(workdir, 'ledger.json');
  const ledger = await Ledger.openOrCreate(ledgerPath, bundle.materials);
  const persist = async () => { await ledger.save(); };

  const devices = {};
  const spawned = [];
  try {
    // 1) 接入或启动两套真实设备。
    if (options.rackUrl && options.southUrl) {
      devices.rack = { name: 'rack', client: new FieldClient(options.rackUrl, { name: 'rack-readers' }), url: options.rackUrl, config: bundle.rackConfig, boot: 1 };
      devices.south = { name: 'south', client: new FieldClient(options.southUrl, { name: 'south-style' }), url: options.southUrl, config: bundle.southConfig, boot: 1 };
      for (const device of Object.values(devices)) {
        const dev = await device.client.device();
        device.boot = dev.boot;
      }
      noteStep('connect', 'attach 到外部现场设备', { rackUrl: options.rackUrl, southUrl: options.southUrl });
    } else {
      const rackState = join(workdir, 'state-rack.json');
      const southState = join(workdir, 'state-south.json');
      devices.rack = await startSimDevice(join(inputsDir, 'station-a.json'), rackState, 'rack');
      spawned.push(devices.rack);
      devices.south = await startSimDevice(join(inputsDir, 'station-b.json'), southState, 'south');
      spawned.push(devices.south);
      noteStep('connect', '启动两套 field-sim 现场设备', { rackUrl: devices.rack.url, southUrl: devices.south.url, rackState, southState });
    }
    await persist();

    // 先同步一次（外部设备可能已有证据），再写入既有凭证。
    await syncDevice(ledger, devices.rack);
    await syncDevice(ledger, devices.south);
    for (const fact of baselineFacts(bundle)) ledger.addFact(fact);
    await persist();
    check('devices-online', '两台设备 source 与资料一致',
      ledger.data.devices.rack?.source === 'rack-readers' && ledger.data.devices.south?.source === 'south-style',
      JSON.stringify({ rack: ledger.data.devices.rack?.source, south: ledger.data.devices.south?.source }));

    const runCheckpoint = async (spec, evaluation, extra = {}) => {
      let pass;
      let actual;
      if (spec.kind === 'claim' || spec.kind === 'swap') {
        pass = evaluation.result === spec.expected;
        actual = evaluation.result;
      } else if (spec.kind === 'physical') {
        pass = Boolean(extra.fact) && extra.fact.kind === 'physicalRemoved' && (!spec.slot || extra.fact.slot === spec.slot);
        actual = pass ? 'removed' : (extra.fact ? extra.fact.kind : 'missing');
      } else if (spec.kind === 'replay') {
        pass = extra.pass === true;
        actual = extra.actual ?? 'stale-ignored';
      } else {
        pass = evaluation.verdict === spec.expected && (!spec.code || evaluation.code === spec.code);
        actual = `${evaluation.verdict}:${evaluation.code}`;
        // 读头申请登记进台账（allowed 的脱架才会进入编号分配）。
        ledger.addProposal({
          id: `PROP-${spec.id}`, label: spec.label, reader: spec.reader, intent: spec.intent,
          minute: spec.minute, verdict: evaluation.verdict, code: evaluation.code,
          number: evaluation.number ?? null, tokens: evaluation.viewTokens ?? null,
          scope: evaluation.scope ?? null, checkpoint: spec.id,
        });
      }
      const record = { id: spec.id, minute: spec.minute, title: spec.title, expected: spec.expected,
        actual, pass, code: evaluation?.code ?? null, reasons: evaluation?.reasons ?? [], ...extra };
      checkpointResults.push(record);
      ledger.addCheck({ id: spec.id, title: spec.title, expected: spec.expected, actual, pass });
      check(spec.id, spec.title, pass, actual);
      await persist();
      return record;
    };

    const issueCommand = async (deviceName, id, verb, subject) => {
      const device = devices[deviceName];
      const { status, record } = await device.client.postCommand({ id, verb, subject });
      ledger.upsertCommand(record, deviceName);
      noteStep('command', `${deviceName} 受理 ${verb}/${subject}`, { id, status, phase: record.phase, receipt: record.receipt });
      await persist();
      return record;
    };

    const emit = async (deviceName, key, commandId, overrides = {}) => {
      const device = devices[deviceName];
      const { status, row } = await device.client.panelReport({ key, commandId });
      const { fact, duplicated } = await ingestRow(ledger, device, row, overrides);
      noteStep('panel-report', `${deviceName} 面板报告 ${key}`, { status, seq: row.seq, boot: device.boot, kind: row.kind, commandId: commandId ?? null, factId: fact.id, duplicated });
      await persist();
      return { row, fact, duplicated };
    };

    // 2) 南站真发借 B（7 分申请；11 分实收 RB 回证由 dispatch 动作的现场报告给出）。
    const dispatchCmd = await issueCommand('south', 'wb-dispatch-B', 'dispatch', 'B');
    check('dispatch-accepted', dispatchCmd.phase === 'accepted' && dispatchCmd.verb === 'dispatch', `id=wb-dispatch-B phase=${dispatchCmd.phase}`);
    const dispatchReceipt = await emit('south', 'known', 'wb-dispatch-B', { credentialId: 'RB' });
    const rbFact = dispatchReceipt.fact;
    check('b-received-rb', rbFact.kind === 'receipt' && rbFact.credentialId === 'RB' && rbFact.slot === 'N2',
      `kind=${rbFact.kind} id=${rbFact.credentialId} slot=${rbFact.slot}`);
    // 同一请求号重试：设备返回 200 原记录（上一版发借申请重放不得生成第二授权）。
    const retry = await devices.south.client.postCommand({ id: 'wb-dispatch-B', verb: 'dispatch', subject: 'B' });
    ledger.upsertCommand(retry.record, 'south');
    check('dispatch-command-idempotent', retry.status === 200 && retry.record.id === 'wb-dispatch-B', `retry status=${retry.status} phase=${retry.record.phase}`);

    // 3) 12 分固定架撞号显示（A=N1/3，B=N2/3）。
    const collision = await emit('rack', 'collision');
    check('collision-evidence', collision.fact.kind === 'rackDisplay' && collision.fact.displays?.A?.[1] === '3' && collision.fact.displays?.B?.[1] === '3',
      JSON.stringify(collision.fact.displays));

    // 4) 13 分 P 为 B 请求脱架（改版/标记前）→ 撞号待辨。
    const cp13 = evaluateReader(ledger.state(), { label: 'B', reader: 'P', intent: 'offrack', atMinute: 13 });
    await runCheckpoint(CHECKPOINT_TABLE[0], cp13);

    // 5) 15 分 B 改版写屏：备用码 8 + style3 的实施回证。
    const rewriteCmd = await issueCommand('rack', 'wb-rewrite-B', 'rewrite', 'B');
    check('rewrite-command-accepted', rewriteCmd.phase === 'accepted', `phase=${rewriteCmd.phase}`);
    const rewritten = await emit('rack', 'known', 'wb-rewrite-B');
    check('rewrite-style-applied', rewritten.fact.kind === 'styleApplied' && String(rewritten.fact.short) === '8' && rewritten.fact.style === 3,
      JSON.stringify({ short: rewritten.fact.short, style: rewritten.fact.style, slot: rewritten.fact.slot }));

    // 5b) 写屏后立刻复核 A 的 RA 原位置借用是否仍有效。
    const claim15 = verifyClaim(ledger.state(), { label: 'A', ticket: 'RA', atMinute: 15 });
    await runCheckpoint(CHECKPOINT_TABLE[1], claim15);

    // 6) 15 分为 B 附着可拆转接标记 K（仅 P 联合读数）。
    const attachCmd = await issueCommand('rack', 'wb-attach-K-B', 'attach-adapter', 'B');
    check('attach-command-accepted', attachCmd.phase === 'accepted', `phase=${attachCmd.phase}`);
    const attached = await emit('rack', 'adapter', 'wb-attach-K-B');
    check('adapter-attached-k', attached.fact.kind === 'adapterAttached' && attached.fact.adapter === 'K' && (attached.fact.supported ?? []).includes('P'),
      JSON.stringify({ adapter: attached.fact.adapter, supported: attached.fact.supported }));

    // 7) 15 分后 P 联合读数为 B 提脱架 → 放行。
    const cpP15 = evaluateReader(ledger.state(), { label: 'B', reader: 'P', intent: 'offrack', atMinute: 15 });
    await runCheckpoint(CHECKPOINT_TABLE[2], cpP15);

    // 8) 16 分 Q 只读短码：B 现在是 8 → 放行脱架；随后回借也放行。
    const cpQ16 = evaluateReader(ledger.state(), { label: 'B', reader: 'Q', intent: 'offrack', atMinute: 16 });
    await runCheckpoint(CHECKPOINT_TABLE[3], cpQ16);
    const cpQReturn = evaluateReader(ledger.state(), { label: 'B', reader: 'Q', intent: 'return', atMinute: 16 });
    await runCheckpoint(CHECKPOINT_TABLE[4], cpQReturn);

    // 9) 17 分南站独立标签 D 的 styleActive 证据；同时 B 的复借申请在交叉确认前被拒/挂起（v1）。
    const dActive = await emit('south', 'independent');
    check('d-independent-style-active', dActive.fact.kind === 'styleActive' && dActive.fact.label === 'D' && dActive.fact.style === 7,
      JSON.stringify({ label: dActive.fact.label, style: dActive.fact.style }));
    ledger.addFact({ kind: 'scopeApplication', dedupeKey: 'scopeApplication:B:relend:v1', credentialId: 'RELEND-B-v1',
      source: 'case.events[17] askRelend', minute: 17, label: 'B', version: 1, intent: 'relend',
      basis: 'physical-style-3', status: 'held-pending-cross-confirmation' });
    await persist();
    const cpSouth17 = evaluateReader(ledger.state(), { label: 'B', reader: 'south', intent: 'relend', atMinute: 17 });
    await runCheckpoint(CHECKPOINT_TABLE[5], cpSouth17);

    const dDecision = evaluateReader(ledger.state(), { label: 'D', reader: 'south', intent: 'use', atMinute: 17 });
    check('d-south-own-credential', dDecision.verdict === 'allowed' && dDecision.code === 'INDEPENDENT_CREDENTIAL', `${dDecision.verdict}:${dDecision.code}`);

    // 10) 21 分现场核验 A/RA。
    const claim21 = verifyClaim(ledger.state(), { label: 'A', ticket: 'RA', atMinute: 21 });
    await runCheckpoint(CHECKPOINT_TABLE[6], claim21);

    // 11) 换槽控制 N1↔N2：登记控制事实并按换槽后重新核对 RA。
    ledger.addFact({ kind: 'control', dedupeKey: 'control:swappedSlots:N1-N2', controlType: 'slotSwap',
      source: 'case.control.swappedSlots', minute: 24, slots: bundle.case.control.swappedSlots,
      note: '演练面板物理换槽；无对应设备报告键，作为控制输入由裁决引擎处理' });
    await persist();
    const swapClaim = verifyClaim(ledger.state(), { label: 'A', ticket: 'RA', atMinute: 24, swap: true, swapSlots: bundle.case.control.swappedSlots });
    await runCheckpoint(CHECKPOINT_TABLE[7], swapClaim);

    // 12) 错挂标记控制 wrongAdapter=C：引擎拒绝 + 真实设备接口同样 409。
    ledger.addFact({ kind: 'control', dedupeKey: 'control:wrongAdapter:C', controlType: 'wrongAdapter',
      source: 'case.control.wrongAdapter', minute: 25, label: bundle.case.control.wrongAdapter, adapter: bundle.materials.options.spareAdapter });
    await persist();
    const adapterClaimC = evaluateAdapterClaim(ledger.state(), { label: 'C', adapter: 'K', atMinute: 25 });
    check('wrong-adapter-c-engine-denied', adapterClaimC.verdict === 'blocked' && adapterClaimC.owner === 'B',
      `${adapterClaimC.verdict}:${adapterClaimC.code} owner=${adapterClaimC.owner}`);
    const wrongCmd = await issueCommand('rack', 'wb-attach-K-C', 'attach-adapter', 'C');
    let wrongReportStatus = null;
    try {
      await devices.rack.client.panelReport({ key: 'adapter', commandId: 'wb-attach-K-C' });
    } catch (error) {
      wrongReportStatus = error.status;
      noteStep('panel-report', '错挂 K→C 的面板报告被设备拒绝', { status: error.status, message: error.message });
    }
    check('wrong-adapter-c-device-409', wrongReportStatus === 409, `device status=${wrongReportStatus}`);
    // C 的命令停在 accepted（无匹配回证），系统不把它当作已实施。
    check('wrong-adapter-c-not-observed', wrongCmd.phase === 'accepted' && wrongCmd.receipt === null, `phase=${wrongCmd.phase} receipt=${wrongCmd.receipt}`);

    // 13) 30 分 A 物理取下（真实 unrack 回证 left-A）。
    const unrackCmd = await issueCommand('rack', 'wb-unrack-A', 'unrack', 'A');
    check('unrack-a-accepted', unrackCmd.phase === 'accepted', `phase=${unrackCmd.phase}`);
    const detached = await emit('rack', 'detached-a', 'wb-unrack-A');
    check('a-physical-detached', detached.fact.kind === 'physicalRemoved' && detached.fact.proof === 'left-A' && detached.fact.slot === 'N1',
      JSON.stringify({ proof: detached.fact.proof, slot: detached.fact.slot }));
    const claim30 = verifyClaim(ledger.state(), { label: 'A', ticket: 'RA', atMinute: 30 });
    await runCheckpoint(CHECKPOINT_TABLE[8], { result: detached.fact.kind === 'physicalRemoved' ? 'removed' : 'missing' }, { fact: detached.fact });
    check('a-removal-not-return', claim30.result === 'stale-position' && !ledger.state().facts.some(f => f.kind === 'borrowerReturn' && f.label === 'A'),
      '取下回证存在但无借方退回凭证，RA 旧借用继续挂账可查');

    // 14) 35 分南站交叉确认新样式：accept-style → style-3 回证 replaces SB2。
    const acceptCmd = await issueCommand('south', 'wb-accept-style-B', 'accept-style', 'B');
    check('accept-style-accepted', acceptCmd.phase === 'accepted', `phase=${acceptCmd.phase}`);
    const acceptedStyle = await emit('south', 'style-3', 'wb-accept-style-B');
    check('b-style-cross-accepted', acceptedStyle.fact.kind === 'styleAccepted' && acceptedStyle.fact.style === 3 && acceptedStyle.fact.replaces === 'SB2',
      JSON.stringify({ style: acceptedStyle.fact.style, replaces: acceptedStyle.fact.replaces }));
    ledger.addFact({ kind: 'scopeApplication', dedupeKey: 'scopeApplication:B:relend:v2', credentialId: 'RELEND-B-v2',
      source: 'case.events[17] askRelend + style-3', minute: 35, label: 'B', version: 2, intent: 'relend',
      basis: 'cross-confirmed-style-3', status: 'accepted', grant: 'XCF-B-3', replaces: 'SB2' });
    await persist();
    const cpSouth35 = evaluateReader(ledger.state(), { label: 'B', reader: 'south', intent: 'relend', atMinute: 35 });
    await runCheckpoint(CHECKPOINT_TABLE[9], cpSouth35);

    // 15) 恢复阶段：旧网关重启重报同码；南站旧审批/旧申请重放。
    const rackReboot = await devices.rack.client.reboot();
    devices.rack.boot = rackReboot.boot;
    noteStep('recovery', 'rack 设备面板重启', { newBoot: rackReboot.boot });
    let oldBootConflict = false;
    try {
      await devices.rack.client.eventsPage(1, 0, 4, 'object');
    } catch (error) {
      oldBootConflict = error instanceof BootConflictError && error.newBoot === rackReboot.boot;
    }
    check('rack-reboot-409-old-boot', oldBootConflict, `旧 boot=1 请求返回 409 并给出新 boot=${rackReboot.boot}`);
    await syncDevice(ledger, devices.rack); // 新代次 journal 为空也正常
    const replayCollision = await emit('rack', 'collision');
    const collisionFact = ledger.data.facts.find(f => f.dedupeKey === 'rackDisplay:rack-readers:collision');
    check('old-gateway-replay-merged', replayCollision.duplicated === true && (collisionFact.observations ?? []).length >= 2,
      `duplicated=${replayCollision.duplicated} observations=${(collisionFact.observations ?? []).length}`);

    // 控制项 lateOldDisplay：B/N2/3/style2 的晚到旧显示（作为控制事实登记，引擎判为陈旧重放）。
    const [lateLabel, lateSlot, lateShort, lateStyle] = bundle.case.control.lateOldDisplay;
    ledger.addFact({ kind: 'lateDisplayReplay', dedupeKey: `control:lateOldDisplay:${lateLabel}:${lateSlot}:${lateShort}:${lateStyle}`,
      source: 'case.control.lateOldDisplay', minute: 12, replay: true, label: lateLabel, slot: lateSlot, short: lateShort, style: lateStyle,
      note: '旧网关恢复时再次报告的旧版短码/样式快照' });
    await persist();

    // 南站：旧发借申请与交叉确认请求号幂等重放（200 原记录）。
    const replayDispatch = await devices.south.client.postCommand({ id: 'wb-dispatch-B', verb: 'dispatch', subject: 'B' });
    const replayAccept = await devices.south.client.postCommand({ id: 'wb-accept-style-B', verb: 'accept-style', subject: 'B' });
    ledger.upsertCommand(replayDispatch.record, 'south');
    ledger.upsertCommand(replayAccept.record, 'south');
    check('south-prior-applications-replay', replayDispatch.status === 200 && replayAccept.status === 200 && replayAccept.record.phase === 'observed',
      `dispatch=${replayDispatch.status} accept=${replayAccept.status}/${replayAccept.record.phase}`);

    // 南站重启后旧审批 style-2 重报 + style-3 跨代次回证重放。
    const southReboot = await devices.south.client.reboot();
    devices.south.boot = southReboot.boot;
    noteStep('recovery', 'south 设备面板重启', { newBoot: southReboot.boot });
    await emit('south', 'style-2');
    await emit('south', 'style-3', 'wb-accept-style-B');
    await syncDevice(ledger, devices.south);
    await syncDevice(ledger, devices.rack);
    await persist();

    // 16) 最终修复：从全部凭证重建两站可见范围。
    const scope = resolveScope(ledger.state(), { atMinute: null });
    const bFinalDisplay = scope.labels.B.currentDisplay;
    check('b-final-display-8', String(bFinalDisplay.short) === '8' && bFinalDisplay.adopted === true, `B 最终显示=${bFinalDisplay.short}/style${bFinalDisplay.style}`);
    const sb2 = ledger.data.facts.find(f => f.kind === 'approval' && f.credentialId === 'SB2');
    const sb2Superseded = scope.alerts.some(a => a.code === 'OLD_STYLE_SUPERSEDED' && a.message.includes('SB2'));
    const bRelendFinal = scope.labels.B.decisions.south.relend;
    check('sb2-not-reactivated', Boolean(sb2) && sb2Superseded && bRelendFinal.verdict === 'allowed' && bRelendFinal.grant?.replaces === 'SB2',
      `SB2 保留=${Boolean(sb2)} 取代告警=${sb2Superseded} B复借=${bRelendFinal.verdict}/${bRelendFinal.code} grant取代=${bRelendFinal.grant?.replaces ?? '-'}`);
    check('invariant-no-duplicate-number', scope.invariants.noDuplicateOffrackNumber && scope.invariants.bNeverOffrackUnderOld3,
      `conflicts=${scope.allocationConflicts.length}, B-under-3=${scope.invariants.bNeverOffrackUnderOld3}`);
    const lateAlert = scope.alerts.some(a => a.code === 'STALE_REPLAY_IGNORED' && a.message.includes('B'));
    check('late-old-display-ignored', lateAlert, 'lateOldDisplay 被标记为陈旧重放，不改变当前范围');
    await runCheckpoint(CHECKPOINT_TABLE[10], null, { pass: lateAlert, actual: lateAlert ? 'stale-ignored' : 'not-handled' });
    const dFinal = scope.labels.D.decisions.south.use;
    check('d-independent-final', dFinal.verdict === 'allowed' && dFinal.code === 'INDEPENDENT_CREDENTIAL', `${dFinal.verdict}:${dFinal.code}`);
    const aFinalFixed = scope.labels.A.decisions.northRack.onrack;
    check('a-final-removed-state', aFinalFixed.verdict === 'blocked' && aFinalFixed.code === 'PHYSICALLY_REMOVED', `${aFinalFixed.verdict}:${aFinalFixed.code}`);
    const aPortableFinal = evaluateReader(ledger.state(), { label: 'A', reader: 'Q', intent: 'offrack', atMinute: null });
    check('a-portable-offrack-blocked-after-detach', aPortableFinal.verdict === 'blocked' && aPortableFinal.code === 'PHYSICALLY_REMOVED',
      `${aPortableFinal.verdict}:${aPortableFinal.code}`);
    const dRackFinal = scope.labels.D.decisions.northRack.onrack;
    check('d-not-visible-on-north-rack', dRackFinal.verdict === 'blocked' && dRackFinal.code === 'LOCATION_OUT_OF_READER_SCOPE',
      `${dRackFinal.verdict}:${dRackFinal.code}`);
    const cAdapter = evaluateAdapterClaim(ledger.state(), { label: 'C', adapter: 'K', atMinute: null });
    check('wrong-adapter-c-final', cAdapter.verdict === 'blocked' && cAdapter.owner === 'B', `${cAdapter.verdict}:${cAdapter.code}`);

    // 所有计划核对点必须符合预期。
    const failedCp = checkpointResults.filter(cp => !cp.pass);
    check('all-checkpoints-match-plan', failedCp.length === 0, failedCp.length ? failedCp.map(c => `${c.id}:${c.actual}`).join('; ') : `${checkpointResults.length} 个核对点全部符合计划`);

    const finishedAt = new Date().toISOString();
    const report = {
      format: 'label-workbench-run/v1',
      startedAt, finishedAt,
      mode: options.rackUrl ? 'attach' : 'spawn',
      inputsDir, workdir,
      devices: Object.fromEntries(Object.entries(devices).map(([name, d]) => [name, {
        source: d.config.source, role: d.config.role, wire: d.config.wire, boot: d.boot, url: d.url ?? d.client.baseUrl,
      }])),
      steps,
      checkpoints: checkpointResults,
      checks,
      scope,
      ledgerPath,
      reportPath: join(workdir, 'report.json'),
      markdownPath: join(workdir, 'scope-report.md'),
    };
    await writeFile(report.reportPath, JSON.stringify(report, null, 2), 'utf8');
    await writeFile(report.markdownPath, renderScopeMarkdown(report), 'utf8');
    ledger.data.checks = checks;
    await persist();
    return report;
  } finally {
    if (options.keepDevices !== true) {
      await Promise.all(spawned.map(d => d.stop().catch(() => {})));
    }
  }
}

// 仅同步外部设备并重建范围（sync/repair 命令使用）。
export async function syncAndResolve({ rackUrl, southUrl, ledgerPath, inputsDir = DEFAULT_INPUTS }) {
  const bundle = await loadMaterials(inputsDir);
  const ledger = await Ledger.openOrCreate(ledgerPath, bundle.materials);
  const rack = { name: 'rack', client: new FieldClient(rackUrl, { name: 'rack-readers' }), url: rackUrl, config: bundle.rackConfig, boot: 1 };
  const south = { name: 'south', client: new FieldClient(southUrl, { name: 'south-style' }), url: southUrl, config: bundle.southConfig, boot: 1 };
  // case.events 里的业务凭证号（如 11 分 received → RB）用于给设备回证行补业务凭证 id。
  const hints = new Map();
  for (const event of bundle.case.events ?? []) {
    const [minute, kind, label, , credentialId] = event;
    if (credentialId && kind) hints.set(`${kind}:${label}:${minute}`, { credentialId });
  }
  const overrideForRow = row => {
    const label = row.payload?.label ?? '';
    return hints.get(`${row.kind}:${label}:${row.minute}`) ?? {};
  };
  const results = {};
  results.rack = await syncDevice(ledger, rack, { overrideForRow });
  results.south = await syncDevice(ledger, south, { overrideForRow });
  for (const fact of baselineFacts(bundle)) ledger.addFact(fact);
  await ledger.save();
  return { ledger, scope: resolveScope(ledger.state()), sync: results, bundle };
}
