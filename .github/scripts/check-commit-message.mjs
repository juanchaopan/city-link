#!/usr/bin/env node
// 检查提交信息、步骤标记（Step:）、步骤文件范围与 PR 标题。
// 本地由 .githooks/commit-msg 调用：
//   node .github/scripts/check-commit-message.mjs --file <提交信息文件> [--branch <分支名>]
// 本地推送前或 CI 调用：
//   node .github/scripts/check-commit-message.mjs --range <base>..<head> [--branch <分支名>] [--pr-title <标题>]
//   node .github/scripts/check-commit-message.mjs --pr-title <标题> --branch <分支名>
// 合并提交与 git 生成的 Revert 提交跳过检查。fixup!/squash!/amend! 本地 --file 允许，--range 不允许。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const TYPES = [
  'feat',
  'fix',
  'docs',
  'style',
  'refactor',
  'perf',
  'test',
  'build',
  'ci',
  'chore',
  'revert',
];
const ISSUE_TYPE_TO_COMMIT = {
  feature: 'feat',
  fix: 'fix',
  refactor: 'refactor',
  maintenance: 'chore',
};
const VALID_STEPS = ['kickoff', 'architect', 'design', 'scaffold', 'implement'];
const MAX_HEADER_LENGTH = 100;
const GENERIC_HEADER = new RegExp(`^(${TYPES.join('|')})(\\([^()\\s][^()]*\\))?!?: \\S`);
const DEPS_HEADER = /^(fix|chore|build|ci)\(deps[^)]*\): \S/;
const STEP_LINE = new RegExp(`^Step: (${VALID_STEPS.join('|')})$`);
const ISSUE_BRANCH = /^(feature|fix|refactor|maintenance)\/(\d+)-.+$/;
const RELEASE_BRANCH = /^release\/(.+)$/;
const DEPS_BRANCH = /^(renovate|dependabot)\//;
const SCRATCH_BRANCH = /^scratch\//;
const EXAMPLE = 'feat(client): 支持八方向道路 (#12)';

function parseArgs(argv) {
  const args = { file: null, range: null, branch: null, prTitle: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--file' && next !== undefined) {
      args.file = next;
      i++;
    } else if (flag === '--range' && next !== undefined) {
      args.range = next;
      i++;
    } else if (flag === '--branch' && next !== undefined) {
      args.branch = next;
      i++;
    } else if (flag === '--pr-title' && next !== undefined) {
      args.prTitle = next;
      i++;
    } else {
      return null;
    }
  }
  return args;
}

function detectCurrentBranch() {
  try {
    return execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function classifyBranch(branch) {
  const name = (branch ?? '').trim();
  const issueMatch = name.match(ISSUE_BRANCH);
  if (issueMatch) {
    return {
      kind: 'issue',
      issueType: issueMatch[1],
      expectedType: ISSUE_TYPE_TO_COMMIT[issueMatch[1]],
      issueNumber: issueMatch[2],
    };
  }
  const releaseMatch = name.match(RELEASE_BRANCH);
  if (releaseMatch) {
    return { kind: 'release', version: releaseMatch[1] };
  }
  if (DEPS_BRANCH.test(name)) {
    return { kind: 'deps' };
  }
  if (SCRATCH_BRANCH.test(name)) {
    return { kind: 'scratch' };
  }
  if (name === 'main' || name === 'master') {
    return { kind: 'main' };
  }
  return { kind: 'other' };
}

function checkHeader(header, branchInfo, label) {
  if (header === '') return `${label}是空的`;
  if ([...header].length > MAX_HEADER_LENGTH) {
    return `${label}超过了 ${MAX_HEADER_LENGTH} 个字符`;
  }

  if (branchInfo.kind === 'issue') {
    const typePattern = new RegExp(`^${branchInfo.expectedType}(\\([^()\\s][^()]*\\))?!?: \\S`);
    if (!typePattern.test(header)) {
      return `${label}必须使用类型 "${branchInfo.expectedType}"（对应 ${branchInfo.issueType}/ 分支），例如：${branchInfo.expectedType}(scope): 简述 (#${branchInfo.issueNumber})`;
    }
    const issueRef = `(#${branchInfo.issueNumber})`;
    if (!header.includes(issueRef)) {
      return `${label}必须包含分支对应的 issue 编号 ${issueRef}`;
    }
    return null;
  }

  if (branchInfo.kind === 'release') {
    const expected = `chore(release): ${branchInfo.version}`;
    if (header !== expected) {
      return `${label}必须严格写成 "${expected}"`;
    }
    return null;
  }

  if (branchInfo.kind === 'deps') {
    if (!DEPS_HEADER.test(header)) {
      return `${label}必须符合依赖更新格式 "(fix|chore|build|ci)(deps...): <描述>"`;
    }
    return null;
  }

  if (!GENERIC_HEADER.test(header)) {
    return `${label}要写成 "<类型>(<范围>): <描述>"，类型可选 ${TYPES.join('、')}，例如：${EXAMPLE}`;
  }
  return null;
}

function isAllowedInStep(step, file) {
  const normalized = file.replace(/\\/g, '/');
  if (step === 'kickoff') {
    return normalized === '.docs/brief.md' || normalized.startsWith('.docs/reference/');
  }
  if (step === 'architect') {
    return normalized === '.docs/architecture.md' || normalized.startsWith('.docs/decisions/');
  }
  if (step === 'design') {
    return normalized.startsWith('.docs/design/');
  }
  if (step === 'scaffold' || step === 'implement') {
    return !normalized.startsWith('.docs/');
  }
  return false;
}

function checkStepFiles(step, files) {
  if (!files || files.length === 0) return null;
  const invalid = files.filter((file) => !isAllowedInStep(step, file));
  if (invalid.length === 0) return null;
  const sample = invalid.slice(0, 5).join('、');
  const suffix = invalid.length > 5 ? ` 等 ${invalid.length} 个文件` : '';
  return `Step: ${step} 不允许修改以下文件：${sample}${suffix}`;
}

function getStagedFiles() {
  const out = execFileSync('git', ['diff', '--cached', '--name-only', '-z'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out.split('\0').filter(Boolean);
}

function getCommitFiles(hash) {
  const out = execFileSync(
    'git',
    ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '-z', hash],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return out.split('\0').filter(Boolean);
}

function checkCommit(message, { allowFixups, branchInfo, getFiles }) {
  const lines = message.split(/\r?\n/).filter((line) => !line.startsWith('#'));
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  const header = (lines[0] ?? '').trim();

  if (header === '') return '提交信息是空的';
  if (/^Merge /.test(header) || /^Revert "/.test(header)) return null;
  if (/^(fixup|squash|amend)! /.test(header)) {
    return allowFixups ? null : 'fixup!/squash!/amend! 提交要在合并前整理掉';
  }

  const headerError = checkHeader(header, branchInfo, '第一行');
  if (headerError) return headerError;

  if (lines.length > 1 && lines[1].trim() !== '') {
    return '第一行和正文之间要空一行';
  }

  if (branchInfo.kind === 'issue') {
    const lastLine = lines[lines.length - 1].trim();
    const stepMatch = lastLine.match(STEP_LINE);
    if (!stepMatch) {
      return `最后一行必须为 "Step: <步骤>"（可选 ${VALID_STEPS.join('、')}）`;
    }
    const step = stepMatch[1];
    const files = getFiles ? getFiles() : [];
    const fileError = checkStepFiles(step, files);
    if (fileError) return fileError;
  }

  return null;
}

const args = parseArgs(process.argv.slice(2));
if (!args || (!args.file && !args.range && args.prTitle === null)) {
  console.error(
    '用法：check-commit-message.mjs --file <提交信息文件> [--branch <分支名>] | --range <base>..<head> [--branch <分支名>] [--pr-title <标题>] | --pr-title <标题> --branch <分支名>',
  );
  process.exit(1);
}

const branchName = args.branch !== null ? args.branch : detectCurrentBranch();
const branchInfo = classifyBranch(branchName);
const failures = [];

if (args.file) {
  const error = checkCommit(readFileSync(args.file, 'utf8'), {
    allowFixups: true,
    branchInfo,
    getFiles: getStagedFiles,
  });
  if (error) failures.push({ id: '本次提交', error });
}

if (args.range) {
  const log = execFileSync('git', ['log', '--no-merges', '--format=%H%x00%B%x1e', args.range], {
    encoding: 'utf8',
  });
  for (const record of log.split('\x1e')) {
    const [hash, body] = record.replace(/^\s+/, '').split('\x00');
    if (!hash) continue;
    const error = checkCommit(body ?? '', {
      allowFixups: false,
      branchInfo,
      getFiles: () => getCommitFiles(hash),
    });
    if (error) {
      failures.push({
        id: hash.slice(0, 8),
        error,
        header: (body ?? '').split(/\r?\n/)[0],
      });
    }
  }
}

if (args.prTitle !== null && branchInfo.kind !== 'main') {
  const title = args.prTitle.trim();
  if (!/^Revert "/.test(title)) {
    const error = checkHeader(title, branchInfo, 'PR 标题');
    if (error) failures.push({ id: 'PR 标题', error, header: title });
  }
}

if (failures.length > 0) {
  for (const { id, error, header } of failures) {
    console.error(`✗ ${id}${header ? `「${header}」` : ''}：${error}`);
  }
  process.exit(1);
}
