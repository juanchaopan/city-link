// 把 game 云函数和它的全部依赖（包括 wx-server-sdk）打成一个文件。云端不安装依赖，
// 线上运行的版本由 pnpm-lock.yaml 决定，见 .docs/decisions/0019-dependency-vulnerabilities.md。
// 用法：node scripts/build.mjs [输出目录，默认 dist/game]。输出目录会先清空。
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { BUNDLE_TARGET, FUNCTION_NAME } from './expected-function.mjs';

const outDir = process.argv[2] ?? `dist/${FUNCTION_NAME}`;
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: ['src/index.ts'],
  outfile: `${outDir}/index.js`,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: BUNDLE_TARGET,
});

copyFileSync('cloud/config.json', `${outDir}/config.json`);
writeFileSync(
  `${outDir}/package.json`,
  `${JSON.stringify({ name: FUNCTION_NAME, version, private: true, main: 'index.js' }, null, 2)}\n`,
);
