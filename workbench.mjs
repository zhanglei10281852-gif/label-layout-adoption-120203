#!/usr/bin/env node
// 标签样式接续工作台 —— 仓库根入口。
//
// 作为 CLI：  node workbench.mjs <plan|run|sync|scope|verify|propose|ledger|repair>
// 作为库：    import { runScenario, resolveScope, FieldClient, Ledger, ... } from './workbench.mjs'

export * from './src/field-client.mjs';
export * from './src/ledger.mjs';
export * from './src/resolve.mjs';
export * from './src/scenario.mjs';
export {
  renderDecision,
  renderPlanText,
  renderScopeMarkdown,
  renderScopeText,
} from './src/render.mjs';
export { runCli } from './src/cli.mjs';

import { pathToFileURL } from 'node:url';
import { runCli } from './src/cli.mjs';

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  runCli(process.argv.slice(2)).catch(error => {
    process.stderr.write(`工作台失败：${error.message}\n`);
    process.exitCode = 1;
  });
}
