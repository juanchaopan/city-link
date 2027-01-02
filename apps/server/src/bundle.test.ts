// 云端不安装依赖，部署包必须自带全部代码。这里把云函数打包到系统临时目录：
// 那里找不到仓库的 node_modules，漏打进包的依赖会直接加载失败。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROTOCOL_VERSION } from '@city-link/protocol';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SERVER_DIR = fileURLToPath(new URL('..', import.meta.url));
const CALL_PING = `
  require('./index.js')
    .main({ action: 'ping', protocolVersion: ${String(PROTOCOL_VERSION)} }, { request_id: 'bundle' })
    .then((response) => process.stdout.write(JSON.stringify(response)));
`;

/** 列出一个打包产物里还会在运行时加载的模块，包括写在 try 里、缺了也不报错的。 */
async function listRuntimeImports(entry: string): Promise<string[]> {
  const { metafile } = await build({
    entryPoints: [entry],
    bundle: true,
    packages: 'external',
    platform: 'node',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  return Object.values(metafile.outputs).flatMap(({ imports }) => imports.map(({ path }) => path));
}

describe('云函数部署包', () => {
  let outDir: string;

  beforeAll(() => {
    outDir = mkdtempSync(join(tmpdir(), 'city-link-game-'));
    execFileSync(process.execPath, ['scripts/build.mjs', outDir], { cwd: SERVER_DIR });
  }, 30_000);

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  it('只加载 Node 自带的模块', async () => {
    const imports = await listRuntimeImports(join(outDir, 'index.js'));

    expect(imports).toContain('crypto');
    expect(imports.filter((path) => !isBuiltin(path))).toEqual([]);
  });

  it('package.json 不声明需要云端安装的依赖', () => {
    const manifest: unknown = JSON.parse(readFileSync(join(outDir, 'package.json'), 'utf8'));

    expect(manifest).toMatchObject({ name: 'game', main: 'index.js' });
    expect(manifest).not.toHaveProperty('dependencies');
  });

  it('离开仓库也能加载并响应 ping', () => {
    const output = execFileSync(process.execPath, ['-e', CALL_PING], {
      cwd: outDir,
      encoding: 'utf8',
      env: { ...process.env, NODE_PATH: '', OPENID_HASH_SALT: 'unit-test-salt' },
    });
    const lastLine = output.trim().split(/\r?\n/).at(-1) ?? '';

    expect(JSON.parse(lastLine)).toMatchObject({ ok: true, requestId: 'bundle' });
  });
});
