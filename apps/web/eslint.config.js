import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'

/**
 * 扁平 ESLint 配置：TypeScript 推荐规则 + 本项目特有的架构边界。
 *
 * 边界靠 lint 挡住（快、报在编辑器里），`src/architecture.node.test.ts` 再用
 * TS 编译器 API 复核一遍（能覆盖 `eslint .` 扫不到的东西，例如单向依赖与环）。
 *
 * 注意：后面的配置块**整体覆盖**同名的 rules 键，不是合并。所以下面把共用规则
 * 抽成常量，需要两条边界同时生效的块（`src/components/**`）显式并集，否则
 * 「客户端不许读 env」会静默顶掉「不许直接 import 字典」。
 */

const DICT_MESSAGE =
  '不要直接 import 字典：组件用 useTranslation()/useDict()，head() 用 seoCopy()。'

const ENV_MESSAGE =
  '客户端组件不要 import @/lib/env —— 它会拖进 cloudflare:workers，在浏览器里直接炸。' +
  '开关值从路由 loader data 读（rootRoute.useLoaderData() 的 creditsEnabled / rustEnabled）。'

/** 字典文件的目标集：静态 import 用 `group`，动态 import / require 用选择器。 */
const DICT_PATTERNS = [
  // 任何语言码（`en`、`zh`、未来的 `ja`、`pt-BR`），不是只认 en/zh。
  '**/i18n/[a-z][a-z]',
  '**/i18n/[a-z][a-z]-[A-Z][A-Z]',
  '@/features/*/i18n/*',
  '@/features/i18n/dictionaries',
  '@/features/i18n/core/[a-z][a-z]',
  '@/features/i18n/core/[a-z][a-z]-[A-Z][A-Z]',
  // 共享切片同样是字典本体：`@/features/i18n/slices/<id>` 不能直接拉。
  '@/features/i18n/slices/*',
  '**/i18n/slices/*',
]

/** 与上面同一目标集的正则，用于 AST 选择器（动态 import / require）。 */
const DICT_RE =
  '(?:^|\\/)i18n\\/[a-z]{2}(?:-[A-Z]{2})?$|(?:^|\\/)i18n\\/core\\/[a-z]{2}(?:-[A-Z]{2})?$|(?:^|\\/)i18n\\/(?:dictionaries|slices)(?:\\/|$)'

/** 动态 import / require 的字典禁令（两条 AST 选择器）。 */
const DICT_SYNTAX = [
  {
    selector: `ImportExpression[source.value=/${DICT_RE}/]`,
    message: `不要动态 import 字典：${DICT_MESSAGE}`,
  },
  {
    selector: `CallExpression[callee.name='require'] > Literal[value=/${DICT_RE}/]`,
    message: `不要 require 字典：${DICT_MESSAGE}`,
  },
]

/** 客户端组件不许读 worker env（静态 + 动态两条路都堵）。 */
const envSyntaxRule = {
  selector: "ImportExpression[source.value=/^@\\/lib\\/env($|\\.)/]",
  message: `不要动态 import @/lib/env：${ENV_MESSAGE}`,
}

export default tseslint.config(
  {
    // 生成物与构建产物永不 lint。
    ignores: [
      'dist/**',
      '.wrangler/**',
      'drizzle/**',
      'worker-configuration.d.ts',
      'src/routeTree.gen.ts',
      'node_modules/**',
    ],
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    extends: [...tseslint.configs.recommended],
    languageOptions: {
      parserOptions: {
        ecmaVersion: 2024,
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      // CF Workers 没有 process.env —— 唯一入口是 src/lib/env.ts。
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message: 'CF Workers 无 process.env：请用 src/lib/env.ts 的 env。',
        },
      ],

      // 类型安全里最值钱的两条：显式 any 与「声明了却没用」。
      '@typescript-eslint/no-explicit-any': 'error',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'none',
          ignoreRestSiblings: true,
        },
      ],

      // React 的两条硬规则。`exhaustive-deps` 是 error：漏依赖是真实的
      // stale-closure bug，不是风格问题。
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  {
    /**
     * 测试里的 `any` 只用在一种地方：给第三方 payload 搭**局部** fixture
     * （`const ev: any = { id, type, data: { object: … } }`）。
     *
     * Stripe / 各计费商 SDK 的事件类型是全字段必填的联合体，写全一个
     * `invoice.paid` 要 20 行和 TypeScript 无关的噪音；真正的边界在 src 里，
     * 那里 `no-explicit-any` 是 error。所以只对测试文件关掉这一条，而不是
     * 改成 warn —— warn 等于没人看。
     */
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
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
        { patterns: [{ group: DICT_PATTERNS, message: DICT_MESSAGE }] },
      ],
      // 动态 import / require 走的是另一条规则（见上面的注释）。
      'no-restricted-syntax': ['error', ...DICT_SYNTAX],
    },
  },
  {
    /**
     * 客户端组件不许直接读 worker env。
     *
     * `@/lib/env` re-export `cloudflare:workers`，在浏览器里解析不了；即使 SSR
     * 能过，组件也会被耦合到「只能跑在 Worker 里」。开关值一律从路由 loader
     * data 拿（`rootRoute.useLoaderData()` 的 `creditsEnabled` / `rustEnabled`）。
     *
     * 这个块的 rules 覆盖上面的字典块（见文件头注释），所以两条禁令在这里并集。
     */
    files: ['src/components/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: DICT_PATTERNS, message: DICT_MESSAGE },
            { group: ['@/lib/env', '@/lib/env.*'], message: ENV_MESSAGE },
          ],
        },
      ],
      'no-restricted-syntax': ['error', ...DICT_SYNTAX, envSyntaxRule],
    },
  },
)
