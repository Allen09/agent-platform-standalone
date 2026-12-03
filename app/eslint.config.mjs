import nextTs from 'eslint-config-next/typescript';
import nextVitals from 'eslint-config-next/core-web-vitals';
import { defineConfig, globalIgnores } from 'eslint/config';

const syntaxRules = [
  {
    selector: 'JSXOpeningElement[name.name="head"]',
    message:
      '禁止使用 head 标签，优先使用 metadata。三方 CSS、字体等资源可以在 globals.css 中顶部通过 @import 引入或者使用 next/font；preload, preconnect, dns-prefetch 通过 ReactDOM 的 preload、preconnect、dns-prefetch 方法引入；json-ld 可阅读 https://nextjs.org/docs/app/guides/json-ld',
  },
];

const nextConfigRestrictedSyntaxRules = [
  {
    selector:
      'Property[key.name=/^(root|outputFileTracingRoot)$/] > Literal[value=/^\\//]',
    message:
      '禁止在 next.config 中写死绝对路径，请改用 path.resolve(__dirname, ...)、import.meta.dirname 或 process.cwd() 动态拼接。',
  },
];

// 内核边界铁律：场景包与形态实现只能经内核公开入口进入，禁止深入 kernel 内部模块。
// 允许的公开面：
//   - `@/kernel`：治理内核公开入口（kernel/index.ts）
//   - `@/kernel/contracts`：治理语义契约
//   - `@/kernel/errors`：稳定错误码契约
//   - `@/kernel/util`：无状态纯工具（不含仓储 / 治理逻辑）
const kernelBoundaryPatterns = [
  {
    group: [
      '@/kernel/*',
      '!@/kernel/contracts',
      '!@/kernel/errors',
      '!@/kernel/util',
    ],
    message:
      '禁止直接引用内核内部实现；请从 `@/kernel` 公开入口或 `@/kernel/contracts`、`@/kernel/errors` 等公开契约导入。',
  },
];

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    settings: {
      // node_modules 里的 barrel 包（lucide-react 等）不参与 ExportMap 构建，
      // import/no-cycle 只需要项目源码的依赖图。
      'import/ignore': ['/node_modules/'],
    },
    rules: {
      // 内核执行器按设计在函数内动态 import 重依赖（见 kernel/quality/executors.ts），
      // 这类含动态 import 的回环不会造成模块初始化死锁，允许；纯静态环仍然报错。
      'import/no-cycle': [
        'error',
        { ignoreExternal: true, allowUnsafeDynamicCyclicDependency: true },
      ],
      'react-hooks/set-state-in-effect': 'off',
      'no-restricted-syntax': ['error', ...syntaxRules],
    },
  },
  {
    files: ['src/scenarios/**/*.{ts,tsx}', 'src/shapes/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', { patterns: kernelBoundaryPatterns }],
    },
  },
  {
    files: ['next.config.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...nextConfigRestrictedSyntaxRules],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next (trailing slash prunes the whole
    // directory instead of walking into it):
    '.next/',
    'out/',
    'build/',
    'next-env.d.ts',
    // Build artifacts:
    'server.js',
    'dist/',
    // Script files (CommonJS):
    'scripts/**/*.js',
  ]),
]);

export default eslintConfig;
