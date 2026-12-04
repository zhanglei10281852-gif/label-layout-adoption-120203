// 工作台台账：把两站设备证据、既有凭证、读头申请与裁决持久化到一个 JSON 文件。
// 事实只追加、按 dedupeKey 幂等合并；设备重发/重启后的同一回证只追加 observation，
// 不产生第二份业务事实。纯解析逻辑见 resolve.mjs。

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const LEDGER_FORMAT = 'label-workbench-ledger/v1';

function nowIso() {
  return new Date().toISOString();
}

export class Ledger {
  constructor(path, data) {
    this.path = path;
    this.data = data;
  }

  static emptyData(materials = null) {
    return {
      format: LEDGER_FORMAT,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      materials,
      devices: {},
      facts: [],
      commands: [],
      proposals: [],
      checks: [],
    };
  }

  static async load(path) {
    const text = await readFile(path, 'utf8');
    const data = JSON.parse(text);
    if (data.format !== LEDGER_FORMAT) throw new Error('台账格式版本不匹配');
    return new Ledger(path, data);
  }

  static async openOrCreate(path, materials = null) {
    try {
      const text = await readFile(path, 'utf8');
      const data = JSON.parse(text);
      if (data.format !== LEDGER_FORMAT) throw new Error('台账格式版本不匹配');
      // 若新传入了资料且台账还没有资料快照，补上（老台账兼容）。
      if (!data.materials && materials) data.materials = materials;
      return new Ledger(path, data);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const ledger = new Ledger(path, Ledger.emptyData(materials));
      await ledger.save();
      return ledger;
    }
  }

  async save() {
    this.data.updatedAt = nowIso();
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = this.path + '.writing';
    await writeFile(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    await rename(tmp, this.path);
  }

  recordDevice(name, info) {
    this.data.devices[name] = { ...(this.data.devices[name] ?? {}), ...info, lastSeenAt: nowIso() };
  }

  upsertCommand(command, deviceName) {
    const key = `${deviceName}:${command.id}`;
    const index = this.data.commands.findIndex(c => c.key === key);
    const entry = {
      key,
      device: deviceName,
      id: command.id,
      verb: command.verb,
      subject: command.subject,
      phase: command.phase,
      receipt: command.receipt ?? null,
      signature: command.signature ?? null,
      updatedAt: nowIso(),
    };
    if (index >= 0) this.data.commands[index] = { ...this.data.commands[index], ...entry };
    else this.data.commands.push(entry);
    return entry;
  }

  // 加入一条业务事实。相同 dedupeKey 视为同一凭证/证据的重复送达，
  // 仅把新的设备观测（boot/seq）挂到 observations 上。
  addFact(input) {
    const dedupeKey = input.dedupeKey ?? [input.kind, input.source, input.label ?? '', input.credentialId ?? ''].join(':');
    const existing = this.data.facts.find(f => f.dedupeKey === dedupeKey);
    if (existing) {
      const observation = input.observation ?? null;
      if (observation && !(existing.observations ?? []).some(o => o.boot === observation.boot && o.seq === observation.seq && o.key === observation.key)) {
        existing.observations = existing.observations ?? [];
        existing.observations.push(observation);
      }
      // 业务字段以更“实”的回证为准：实施回证到达后补全关键字段，但不覆盖已确认凭证号。
      for (const field of ['short', 'style', 'detail', 'slot', 'rack', 'adapter', 'proof', 'credentialId', 'status', 'result']) {
        if (existing[field] === undefined || existing[field] === null) {
          if (input[field] !== undefined && input[field] !== null) existing[field] = input[field];
        }
      }
      return { fact: existing, duplicated: true };
    }
    const fact = {
      id: `f${String(this.data.facts.length + 1).padStart(4, '0')}`,
      dedupeKey,
      createdAt: nowIso(),
      observations: input.observation ? [input.observation] : [],
      ...input,
    };
    delete fact.observation;
    this.data.facts.push(fact);
    return { fact, duplicated: false };
  }

  addProposal(proposal) {
    const entry = {
      id: proposal.id ?? `p${String(this.data.proposals.length + 1).padStart(3, '0')}`,
      recordedAt: nowIso(),
      ...proposal,
    };
    // 确定性申请号（如 PROP-cp-q-16）重跑时按 id 覆盖，避免重复分配。
    const index = this.data.proposals.findIndex(p => p.id === entry.id);
    if (index >= 0) this.data.proposals[index] = { ...this.data.proposals[index], ...entry };
    else this.data.proposals.push(entry);
    return entry;
  }

  addCheck(check) {
    const entry = { id: check.id, recordedAt: nowIso(), ...check };
    const index = this.data.checks.findIndex(c => c.id === entry.id);
    if (index >= 0) this.data.checks[index] = entry;
    else this.data.checks.push(entry);
    return entry;
  }

  // 给纯解析引擎的状态视图（深拷贝必要部分，避免引擎意外改台账）。
  state() {
    return {
      materials: this.data.materials ?? null,
      facts: structuredClone(this.data.facts),
      proposals: structuredClone(this.data.proposals),
    };
  }

  summary() {
    const byKind = {};
    for (const fact of this.data.facts) byKind[fact.kind] = (byKind[fact.kind] ?? 0) + 1;
    return {
      path: this.path,
      format: this.data.format,
      devices: this.data.devices,
      factCount: this.data.facts.length,
      factsByKind: byKind,
      commandCount: this.data.commands.length,
      proposalCount: this.data.proposals.length,
      checkCount: this.data.checks.length,
      checks: this.data.checks,
      credentials: this.data.facts
        .filter(f => ['ticket', 'approval', 'receipt', 'scopeGrant'].includes(f.kind))
        .map(f => ({ id: f.credentialId, kind: f.kind, label: f.label, issuer: f.issuer, status: f.status ?? null, minute: f.minute })),
    };
  }
}
