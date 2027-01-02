// ESLint 配置：typescript-eslint 的严格规则加类型检查，函数复杂度和长度的上限，客户端平台隔离，以及共用模拟库的确定性约束。
// JavaScript 文件不做类型检查；测试文件不限函数长度，因为 describe 块本身就很长。
// 审查流程的脚本来自 setup-ai-review 模板，界面效果图的生成代码是文档工具，都不属于项目代码，不在这里检查。
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

const platformGlobals = [
  'wx',
  'WXWebAssembly',
  'window',
  'document',
  'navigator',
  'location',
  'localStorage',
  'fetch',
];

const simForbiddenMathMethods = [
  'random',
  'pow',
  'exp',
  'expm1',
  'log',
  'log1p',
  'log2',
  'log10',
  'sin',
  'cos',
  'tan',
  'asin',
  'acos',
  'atan',
  'atan2',
  'sinh',
  'cosh',
  'tanh',
  'asinh',
  'acosh',
  'atanh',
  'cbrt',
  'hypot',
];

export default defineConfig(
  {
    ignores: [
      '**/dist/',
      '**/coverage/',
      '**/test-results/',
      '**/playwright-report/',
      '.claude/worktrees/',
      '.claude/hooks/',
      '.github/scripts/',
      '.docs/design/ui-mock/',
      '.docs/design/canvas/',
      'evals/',
    ],
  },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      complexity: ['error', 10],
      'max-depth': ['error', 3],
      'max-params': ['error', 5],
      'max-lines-per-function': ['error', { max: 60, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    files: ['apps/client/src/**/*.ts'],
    ignores: [
      'apps/client/src/platform/**',
      'apps/client/src/main.*.ts',
      'apps/client/src/gallery/**',
    ],
    rules: {
      'no-restricted-globals': [
        'error',
        ...platformGlobals.map((name) => ({
          name,
          message: '微信和浏览器的全局对象只能在 platform 层和入口文件里使用。',
        })),
      ],
    },
  },
  {
    files: ['libs/sim/src/**/*.ts'],
    ignores: ['libs/sim/src/**/*.test.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'Date',
          message: '共用模拟规则 libs/sim 禁止读取本地时间 Date，请通过参数传入确定性时间戳。',
        },
      ],
      'no-restricted-properties': [
        'error',
        ...simForbiddenMathMethods.map((property) => ({
          object: 'Math',
          property,
          message:
            '共用模拟规则 libs/sim 禁止使用非确定性或跨引擎浮点函数，请改用整数或定点数算法。',
        })),
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'BinaryExpression[operator="**"]',
          message: '共用模拟规则 libs/sim 禁止浮点指数运算 **，请改用整数或定点数算法。',
        },
        {
          selector: 'AssignmentExpression[operator="**="]',
          message: '共用模拟规则 libs/sim 禁止浮点指数赋值运算 **=，请改用整数或定点数算法。',
        },
      ],
    },
  },
  {
    files: ['**/*.test.ts', '**/*.test.mjs'],
    rules: { 'max-lines-per-function': 'off' },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly', URL: 'readonly' },
    },
  },
  {
    files: ['tools/ops/**/*.mjs'],
    languageOptions: {
      globals: {
        fetch: 'readonly',
        AbortSignal: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
      },
    },
  },
  {
    files: ['apps/client/vite/*.wx.js'],
    languageOptions: { globals: { WXWebAssembly: 'readonly' } },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { module: 'writable', require: 'readonly' },
    },
  },
);
