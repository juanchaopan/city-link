#!/usr/bin/env node
// 核对云端 game 云函数的 Node 版本、超时、环境变量和定时触发器，只读取，不改云端。
// 由 task deploy-check 运行，不需要先构建。
// 说明见 .docs/decisions/0020-cloud-function-deploy-check.md。
// 环境变量：MINIPROGRAM_PRIVATE_KEY_PATH 微信代码上传密钥的路径。
import { checkFunction } from '../apps/server/scripts/function-deploy.mjs';
import { runCli } from '../apps/server/scripts/run-cli.mjs';
import { connectWechat } from './wechat.mjs';

await runCli(async () => {
  const { gameFunction } = await connectWechat();
  await checkFunction(gameFunction);
});
