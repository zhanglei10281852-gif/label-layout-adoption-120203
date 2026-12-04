#!/usr/bin/env node
// 安装为 bin 后使用：label-workbench <command>
import { runCli } from '../src/cli.mjs';

runCli(process.argv.slice(2)).catch(error => {
  process.stderr.write(`工作台失败：${error.message}\n`);
  process.exit(1);
});
