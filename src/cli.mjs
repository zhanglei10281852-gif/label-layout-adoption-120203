// label-workbench 命令行入口。
//
//   node workbench.mjs plan [--inputs DIR] [--json]
//       领用前依据 inputs 既有资料输出两站凭据适用范围与裁决计划（不连设备）
//   node workbench.mjs run [--workdir DIR] [--inputs DIR] [--rack URL] [--south URL]
//       [--json] [--keep-devices]
//       驱动两套真实接口走完发借/实收/改版/加标记/核对/交叉确认/恢复重放全流程
//   node workbench.mjs sync --rack URL --south URL [--ledger FILE] [--inputs DIR]
//       接入在跑的设备，拉取命令与事件（处理重启代次），合并台账并修复可见范围
//   node workbench.mjs scope [LABEL] [--ledger FILE] [--at MINUTE] [--json]
//   node workbench.mjs verify LABEL --ticket RA [--ledger FILE] [--at MINUTE] [--swap]
//   node workbench.mjs propose --label B --reader Q --intent offrack [--tokens '{"short":"8"}']
//   node workbench.mjs ledger [--ledger FILE] [--json]
//   node workbench.mjs repair [--ledger FILE] [--json]

import { join } from 'node:path';
import { Ledger } from './ledger.mjs';
import {
  buildPlan,
  loadMaterials,
  runScenario,
  syncAndResolve,
  DEFAULT_INPUTS,
} from './scenario.mjs';
import { evaluateReader, resolveScope, verifyClaim } from './resolve.mjs';
import { renderDecision, renderPlanText, renderScopeMarkdown, renderScopeText } from './render.mjs';

const BOOLEAN_FLAGS = new Set(['json', 'swap', 'keep-devices', 'help', 'no-spawn']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) { flags[key] = true; continue; }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0] ?? 'help', args: positional.slice(1), flags };
}

function defaultLedgerPath() {
  return join(process.cwd(), '.workbench', 'ledger.json');
}

function printJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function usage() {
  process.stdout.write(`标签样式接续工作台（label-layout-adoption）

用法: node workbench.mjs <命令> [选项]

命令:
  plan     输出下次领用前的凭据适用范围说明与核对计划（只读 inputs）
  run      启动/接入两套现场模拟器，办理完整工作日流程并生成报告
  sync     从正在运行的两套设备同步证据，合并台账并重建两站可见范围
  scope    查询台账解析出的标签/读头适用范围（可给标签名）
  verify   核对旧凭条（如 A --ticket RA）在当前证据下的原位置借用是否有效
  propose  登记并裁决一个来自真实读头的脱架/回借申请
  ledger   查看台账凭据与事实摘要
  repair   从现有凭证重建并打印两站可见范围

通用选项:
  --inputs DIR      资料目录（默认仓库 inputs/）
  --ledger FILE     台账路径（默认 ./.workbench/ledger.json）
  --json            以 JSON 输出
  -h, --help        显示本帮助

run 专属:
  --workdir DIR     运行目录（默认 ./.workbench，存放 ledger/report/设备状态）
  --rack URL        接入外部 rack-readers 设备（需同时给 --south）
  --south URL       接入外部 south-style 设备
  --keep-devices    完成后不关闭自己启动的模拟器
`);
}

async function loadLedgerForQuery(flags) {
  const ledgerPath = flags.ledger ?? defaultLedgerPath();
  try {
    return { ledger: await Ledger.load(ledgerPath), ledgerPath };
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`台账不存在：${ledgerPath}。请先运行 \`node workbench.mjs run\` 或 \`node workbench.mjs sync --rack ... --south ...\`。`);
    }
    throw error;
  }
}

async function cmdPlan(flags) {
  const bundle = await loadMaterials(flags.inputs ?? DEFAULT_INPUTS);
  const plan = buildPlan(bundle);
  if (flags.json) printJson(plan);
  else process.stdout.write(renderPlanText(plan) + '\n');
}

async function cmdRun(flags) {
  const workdir = flags.workdir ?? join(process.cwd(), '.workbench');
  const report = await runScenario({
    inputsDir: flags.inputs ?? DEFAULT_INPUTS,
    workdir,
    rackUrl: flags.rack ?? null,
    southUrl: flags.south ?? null,
    keepDevices: Boolean(flags['keep-devices']),
  });
  const failed = report.checks.filter(c => !c.pass);
  if (flags.json) {
    printJson(report);
  } else {
    process.stdout.write(renderScopeMarkdown(report) + '\n');
    process.stdout.write(`\n报告文件：\n  ${report.reportPath}\n  ${report.markdownPath}\n  ${report.ledgerPath}\n`);
    process.stdout.write(`流程检查：${report.checks.length - failed.length}/${report.checks.length} 通过`);
    if (failed.length) {
      process.stdout.write('；失败项：' + failed.map(c => c.id).join(', '));
    }
    process.stdout.write('\n');
  }
  if (failed.length) process.exitCode = 1;
  return report;
}

async function cmdSync(flags) {
  if (!flags.rack || !flags.south) throw new Error('sync 需要同时提供 --rack URL 与 --south URL');
  const ledgerPath = flags.ledger ?? defaultLedgerPath();
  const result = await syncAndResolve({
    rackUrl: flags.rack, southUrl: flags.south, ledgerPath,
    inputsDir: flags.inputs ?? DEFAULT_INPUTS,
  });
  if (flags.json) printJson({ sync: result.sync, scope: result.scope, ledgerPath });
  else process.stdout.write(renderScopeText(result.scope) + `\n\n台账：${ledgerPath}\n`);
  return result.scope;
}

async function cmdScope(args, flags) {
  const label = args[0] ?? null;
  const atMinute = flags.at === true || flags.at === undefined ? null : Number(flags.at);
  const { ledger } = await loadLedgerForQuery(flags);
  const scope = resolveScope(ledger.state(), { atMinute: Number.isFinite(atMinute) ? atMinute : null });
  if (flags.json) {
    if (label) printJson(scope.labels[label] ?? { error: `未知标签 ${label}`, labels: Object.keys(scope.labels) });
    else printJson(scope);
    return;
  }
  if (label) {
    const s = scope.labels[label];
    if (!s) { process.stderr.write(`未知标签 ${label}；可选：${Object.keys(scope.labels).join(', ')}\n`); process.exitCode = 2; return; }
    process.stdout.write(`标签 ${label}：${s.statement}\n\n`);
    for (const reader of scope.readers) {
      const intents = reader === 'south' ? ['use', 'relend'] : reader === 'northRack' ? ['onrack'] : ['offrack', 'return'];
      for (const intent of intents) {
        const d = s.decisions[reader]?.[intent];
        if (d) process.stdout.write(renderDecision(d) + '\n\n');
      }
    }
    for (const alert of scope.alerts.filter(a => a.message.includes(label))) process.stdout.write(`告警 [${alert.level}] ${alert.code}: ${alert.message}\n`);
  } else {
    process.stdout.write(renderScopeText(scope) + '\n');
  }
}

async function cmdVerify(args, flags) {
  const label = args[0];
  const ticket = flags.ticket;
  if (!label || !ticket) throw new Error('用法：verify <LABEL> --ticket <TICKET-ID> [--swap] [--swap-slots N1,N2]');
  const { ledger } = await loadLedgerForQuery(flags);
  const atMinute = flags.at === undefined ? null : Number(flags.at);
  const swapSlots = flags['swap-slots'] ? String(flags['swap-slots']).split(',').map(s => s.trim()) : null;
  const result = verifyClaim(ledger.state(), {
    label, ticket, atMinute: Number.isFinite(atMinute) ? atMinute : null,
    swap: Boolean(flags.swap), swapSlots,
  });
  if (flags.json) printJson(result);
  else {
    process.stdout.write(`凭条核对 ${ticket} / ${label} → ${result.result}（${result.code}）\n`);
    for (const check of result.checks ?? []) process.stdout.write(`  ${check.pass ? '✓' : '✗'} ${check.name}：${check.detail}\n`);
    for (const reason of result.reasons ?? []) process.stdout.write(`- [${reason.code}] ${reason.message}\n`);
  }
  return result;
}

async function cmdPropose(flags) {
  const { label, reader, intent } = flags;
  if (!label || !reader || !intent) throw new Error('用法：propose --label B --reader Q|P|northRack|south --intent offrack|return|relend|onrack [--tokens \'{"short":"8"}\']');
  const { ledger, ledgerPath } = await loadLedgerForQuery(flags);
  let tokens = null;
  if (flags.tokens) {
    try { tokens = JSON.parse(String(flags.tokens)); } catch { throw new Error('--tokens 必须是 JSON 对象'); }
  }
  const atMinute = flags.at === undefined ? null : Number(flags.at);
  const decision = evaluateReader(ledger.state(), {
    label: String(label), reader: String(reader), intent: String(intent),
    atMinute: Number.isFinite(atMinute) ? atMinute : null, tokens,
  });
  const proposal = ledger.addProposal({
    id: `PROP-CLI-${Date.now().toString(36)}`, label: String(label), reader: String(reader), intent: String(intent),
    minute: Number.isFinite(atMinute) ? atMinute : null, verdict: decision.verdict, code: decision.code,
    number: decision.number ?? null, tokens: decision.viewTokens ?? tokens ?? null, scope: decision.scope ?? null,
    source: 'cli-propose',
  });
  await ledger.save();
  if (flags.json) printJson({ proposal, decision, ledgerPath });
  else process.stdout.write(renderDecision(decision) + `\n\n已登记申请 ${proposal.id} 到 ${ledgerPath}\n`);
  return decision;
}

async function cmdLedger(flags) {
  const { ledger } = await loadLedgerForQuery(flags);
  if (flags.json) printJson(ledger.data);
  else process.stdout.write(JSON.stringify(ledger.summary(), null, 2) + '\n');
}

async function cmdRepair(flags) {
  const { ledger, ledgerPath } = await loadLedgerForQuery(flags);
  const scope = resolveScope(ledger.state());
  if (flags.json) printJson({ ledgerPath, scope });
  else process.stdout.write(renderScopeText(scope) + `\n\n修复后的两站可见范围已由现有凭证重建（台账：${ledgerPath}）。\n`);
  return scope;
}

export async function runCli(argv) {
  const { command, args, flags } = parseArgs(argv);
  if (flags.help || command === 'help' || command === '--help' || command === '-h') { usage(); return; }
  switch (command) {
    case 'plan': return await cmdPlan(flags);
    case 'run': return await cmdRun(flags);
    case 'sync': return await cmdSync(flags);
    case 'scope': return await cmdScope(args, flags);
    case 'verify': return await cmdVerify(args, flags);
    case 'propose': return await cmdPropose(flags);
    case 'ledger': return await cmdLedger(flags);
    case 'repair': return await cmdRepair(flags);
    default:
      usage();
      throw new Error(`未知命令：${command}（运行 node workbench.mjs help 查看用法）`);
  }
}
