// 把裁决结果渲染成终端文本与 Markdown 凭据适用范围说明。

const VERDICT_CN = { allowed: '放行', blocked: '拒绝', ambiguous: '撞号待辨' };

export function renderDecision(decision) {
  const lines = [];
  lines.push(`裁决：${decision.label} @ ${decision.reader} / ${decision.intent} → ${VERDICT_CN[decision.verdict] ?? decision.verdict}（${decision.code}）`);
  if (decision.number) lines.push(`编号：${decision.number}`);
  if (decision.scope) lines.push(`适用范围：${decision.scope}`);
  if (decision.candidates?.length) {
    lines.push('候选实体：' + decision.candidates.map(c => `${c.label}[${Object.entries(c.tokens ?? {}).map(([k, v]) => `${k}=${v}`).join(',')}]`).join('；'));
  }
  for (const reason of decision.reasons ?? []) lines.push(`- [${reason.code}] ${reason.message}`);
  for (const condition of decision.conditions ?? []) lines.push(`  条件：[${condition.code}] ${condition.message}`);
  if (decision.grant) lines.push(`授予凭证：${decision.grant.credentialId}（style ${decision.grant.style}${decision.grant.replaces ? `，取代 ${decision.grant.replaces}` : ''}）`);
  return lines.join('\n');
}

function decisionCell(d) {
  if (!d) return '-';
  const tag = VERDICT_CN[d.verdict] ?? d.verdict;
  const num = (d.number !== null && d.number !== undefined && typeof d.number !== 'object') ? ` #${d.number}` : '';
  return `${tag}${num}（${d.code}）`;
}

function southCell(s) {
  const rel = s.decisions.south?.relend;
  const use = s.decisions.south?.use;
  if (rel?.verdict === 'allowed' && rel.grant?.replaces) return decisionCell(rel);
  return decisionCell(use ?? rel);
}

// 完整范围报告（Markdown），写入 workdir/scope-report.md。
export function renderScopeMarkdown(report) {
  const scope = report.scope;
  const lines = [];
  lines.push('# 两站标签凭据适用范围报告');
  lines.push('');
  lines.push(`- 生成时刻：${report.finishedAt ?? new Date().toISOString()}`);
  lines.push(`- 场景营业时钟截止：minute ${scope.atMinute ?? '全量'}`);
  if (report.devices) {
    for (const [name, info] of Object.entries(report.devices)) {
      lines.push(`- 设备 ${name}：source=${info.source} boot=${info.boot} wire=${info.wire} url=${info.url ?? '（外部接入）'}`);
    }
  }
  lines.push('');
  lines.push('## 一、结论速览（下一次实际领用前必须知道）');
  lines.push('');
  lines.push('| 标签 | 实体批位 | 当前显示 | 占位 | 固定架 northRack | 便携 P(short+adapter) | 便携 Q(short) | 南站 (detail,style) |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const label of scope.readers && Object.keys(scope.labels).sort()) {
    const s = scope.labels[label];
    const disp = `${s.currentDisplay?.short ?? '?'}${s.currentDisplay?.adopted ? '✓实施' : ''}`;
    const place = `${s.placement.rack ?? '?'}/${s.placement.slot ?? '?'}${s.placement.status === 'removed' ? '·已取下' : ''}`;
    lines.push(`| ${label} | ${s.detail ?? '-'} / rev${s.dictionaryStyle ?? '-'} | ${disp} | ${place} | ${decisionCell(s.decisions.northRack?.onrack)} | ${decisionCell(s.decisions.P?.offrack)} | ${decisionCell(s.decisions.Q?.offrack)} | ${southCell(s)} |`);
  }
  lines.push('');
  lines.push('> 放行/拒绝/撞号待辨均由接收地点当时实际显示、读头能力、占位证明与实体批位共同决定；短码本身不是身份。');
  lines.push('');
  lines.push('## 二、逐标签凭据与适用范围');
  lines.push('');
  for (const label of Object.keys(scope.labels).sort()) {
    const s = scope.labels[label];
    lines.push(`### 标签 ${label}`);
    lines.push('');
    lines.push(`- 范围说明：${s.statement}`);
    lines.push('- 凭据链：');
    if (!s.credentials.length) lines.push('  - （无独立凭证记录，按资料字典旧字段在位使用）');
    for (const c of s.credentials) {
      lines.push(`  - ${c.kind} ${c.id ?? ''} minute=${c.minute ?? '-'}${c.status ? ` status=${c.status}` : ''}${c.replaces ? ` replaces=${c.replaces}` : ''}`);
    }
    if (s.adapter.attached) lines.push(`- 转接标记：${s.adapter.adapter} 已附着，支持读头 ${(s.adapter.supported ?? []).join('/')}；Q 等旧终端不可读；移交南站前须拆下交回旧站。`);
    else if (s.adapter.returned) lines.push(`- 转接标记：${s.adapter.adapter} 已拆下交回。`);
    lines.push('');
  }
  lines.push('## 三、关键核对点（按营业时刻）');
  lines.push('');
  lines.push('| 时刻 | 核对点 | 期望 | 实际 | 结果 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const cp of report.checkpoints ?? []) {
    lines.push(`| ${cp.minute ?? '-'} | ${cp.title} | ${cp.expected} | ${cp.actual ?? cp.verdict ?? '-'} | ${cp.pass ? '✅' : '❌'} |`);
  }
  lines.push('');
  lines.push('## 四、控制事件与风险处置');
  lines.push('');
  for (const alert of scope.alerts ?? []) {
    lines.push(`- [${alert.level}] **${alert.code}**：${alert.message}`);
  }
  if (!scope.alerts?.length) lines.push('- 无告警。');
  lines.push('');
  lines.push('## 五、不变量核对');
  lines.push('');
  for (const [key, value] of Object.entries(scope.invariants ?? {})) lines.push(`- ${key}: ${value ? '满足' : '违反'}`);
  if (scope.allocationConflicts?.length) {
    lines.push('');
    lines.push('### 编号分配冲突');
    for (const conflict of scope.allocationConflicts) lines.push(`- 编号 ${conflict.number}：${conflict.labels.join('、')}`);
  }
  lines.push('');
  lines.push('## 六、本次流程检查');
  lines.push('');
  for (const check of report.checks ?? []) {
    const title = check.title && check.title !== check.id ? ` ${check.title}` : '';
    lines.push(`- ${check.pass ? '✅' : '❌'} **${check.id}**${title}${check.detail ? ` — ${check.detail}` : ''}`);
  }
  lines.push('');
  return lines.join('\n');
}

export function renderScopeText(scope) {
  const lines = [];
  lines.push('两站可见范围（' + (scope.atMinute === null ? '全量证据' : `minute<=${scope.atMinute}`) + '）');
  lines.push('='.repeat(72));
  for (const label of Object.keys(scope.labels).sort()) {
    const s = scope.labels[label];
    lines.push(`\n[${label}] ${s.statement}`);
    for (const reader of scope.readers) {
      const intents = reader === 'south' ? ['use', 'relend'] : reader === 'northRack' ? ['onrack'] : ['offrack', 'return'];
      for (const intent of intents) {
        const d = s.decisions[reader]?.[intent];
        if (!d) continue;
        lines.push(`  ${reader.padEnd(9)} ${intent.padEnd(8)} ${String(d.verdict).padEnd(9)} #${d.number ?? '-'}  ${d.code}`);
      }
    }
  }
  lines.push('\n编号分配：');
  for (const a of scope.allocations) lines.push(`  ${a.label} → #${a.number} via ${a.reader}（${a.proposalId}${a.adapter ? '+' + a.adapter : ''}）`);
  if (scope.allocationConflicts.length) lines.push('  冲突：' + scope.allocationConflicts.map(c => `#${c.number}(${c.labels.join('/')})`).join(', '));
  lines.push('\n告警：');
  for (const a of scope.alerts) lines.push(`  [${a.level}] ${a.code}: ${a.message}`);
  lines.push('\n不变量：' + Object.entries(scope.invariants).map(([k, v]) => `${k}=${v}`).join('  '));
  return lines.join('\n');
}

export function renderPlanText(plan) {
  const lines = [];
  lines.push('下次实际领用前 —— 两站凭据适用范围说明（计划，基于 inputs 既有资料）');
  lines.push('='.repeat(72));
  lines.push('');
  lines.push('读头能力：');
  for (const [reader, fields] of Object.entries(plan.materials.readers)) lines.push(`  ${reader.padEnd(9)} 可读字段：${fields.join(', ')}`);
  lines.push('');
  lines.push('既有凭据与适用范围：');
  for (const cred of plan.credentials) lines.push(`  - ${cred.id} [${cred.kind}] ${cred.label}：${cred.statement}`);
  lines.push('');
  lines.push('工作日裁决计划（运行 `node workbench.mjs run` 以真实接口取证并比对）：');
  lines.push(`  ${'时刻'.padEnd(5)} ${'标签'.padEnd(3)} ${'读头'.padEnd(9)} ${'意图'.padEnd(9)} ${"期望".padEnd(10)} 说明`);
  for (const cp of plan.checkpoints) {
    lines.push(`  ${String(cp.minute ?? '-').padEnd(5)} ${String(cp.label ?? '-').padEnd(3)} ${String(cp.reader ?? cp.kind ?? '-').padEnd(9)} ${String(cp.intent ?? cp.kind ?? '-').padEnd(9)} ${String(cp.expected ?? '-').padEnd(10)} ${cp.why ?? cp.title ?? ''}`);
  }
  lines.push('');
  lines.push('硬性边界：');
  for (const rule of plan.rules) lines.push(`  - ${rule}`);
  return lines.join('\n');
}
