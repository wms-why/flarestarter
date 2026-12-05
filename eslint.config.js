import tsParser from '@typescript-eslint/parser'

export default [
  {
    // Apply our custom rules to all src TS/TSX files, using the TS parser
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2024,
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message:
            'CF Workers 无 process.env：请用 src/lib/env.ts 的 env。',
        },
      ],
    },
  },
  {
    /**
     * 客户端代码不许直接碰字典文件。
     *
     * 直接 `import` 会绕开切口机制：要么把整份字典打进 entry（体积），要么在
     * 路由/组件里拿到「本该按需加载」的文案（首帧不同步）。正确入口：
     * - 组件里：`useTranslation()` 的 `t()` / `useDict()`
     * - `head()` 里：`seoCopy()`（core 的 SEO 文案，任何路由都能同步拿到）
     *
     * 例外：i18n 自己（core/slices/dictionaries 要互相引用）、邮件模板（server-only，
     * 本来就该静态读整份字典）、测试（要检查整表）。
     *
     * `no-restricted-imports` 的 patterns **不检查动态 import**（`await import('…/i18n/en')`
     * 会静默通过），所以下面再补一条 AST 选择器，把同一个目标集盖住。
     */
    files: ['src/**/*.{ts,tsx}'],
    ignores: [
      'src/features/i18n/**',
      'src/features/email/**',
      '**/*.test.ts',
      '**/*.test.tsx',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                // 任何语言码（`en`、`zh`、未来的 `ja`、`pt-BR`），不是只认 en/zh。
                '**/i18n/[a-z][a-z]',
                '**/i18n/[a-z][a-z]-[A-Z][A-Z]',
                '@/features/*/i18n/*',
                '@/features/i18n/dictionaries',
                '@/features/i18n/core/[a-z][a-z]',
                '@/features/i18n/core/[a-z][a-z]-[A-Z][A-Z]',
              ],
              message:
                '不要直接 import 字典：组件用 useTranslation()/useDict()，head() 用 seoCopy()。',
            },
          ],
        },
      ],
      // 动态 import / require 走的是另一条规则（见上面的注释）。
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ImportExpression[source.value=/(?:^|\\/)i18n\\/[a-z]{2}(?:-[A-Z]{2})?$|(?:^|\\/)i18n\\/core\\/[a-z]{2}(?:-[A-Z]{2})?$|(?:^|\\/)i18n\\/dictionaries(?:\\/|$)/]',
          message:
            '不要动态 import 字典：组件用 useTranslation()/useDict()，head() 用 seoCopy()。',
        },
        {
          selector:
            "CallExpression[callee.name='require'] > Literal[value=/(?:^|\\/)i18n\\/[a-z]{2}(?:-[A-Z]{2})?$|(?:^|\\/)i18n\\/core\\/[a-z]{2}(?:-[A-Z]{2})?$|(?:^|\\/)i18n\\/dictionaries(?:\\/|$)/]",
          message:
            '不要 require 字典：组件用 useTranslation()/useDict()，head() 用 seoCopy()。',
        },
      ],
    },
  },
  {
    // Never lint generated or built files
    ignores: [
      'dist/**',
      '.wrangler/**',
      'drizzle/**',
      'worker-configuration.d.ts',
      'src/routeTree.gen.ts',
      'node_modules/**',
      'docs/**', // standalone docs app — has its own toolchain
    ],
  },
]
