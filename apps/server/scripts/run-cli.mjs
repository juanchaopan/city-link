// 部署和核对两个命令行入口共用的错误处理。

/** 等流里排队的内容写完。管道的写入在部分系统上是异步的，直接退出会截断输出。 */
function flush(stream) {
  return new Promise((resolve) => stream.write('', resolve));
}

/**
 * 运行 main。失败时只打印错误信息和错误码，以 1 退出：
 * 交给 Node 打印的话，miniprogram-ci 里抛出的错误会带出整个文件的压缩源码。
 * 主动退出是因为 miniprogram-ci 上传云函数后留下 900 秒的定时器，会拖住进程。
 */
export async function runCli(main) {
  try {
    await main();
  } catch (error) {
    process.exitCode = 1;
    const code = error?.code === undefined ? '' : `（错误码 ${error.code}）`;
    console.error(`失败：${error?.message ?? error}${code}`);
    await Promise.all([flush(process.stdout), flush(process.stderr)]);
    process.exit();
  }
}
