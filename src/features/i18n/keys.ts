import type { en } from './dictionaries/en'

/**
 * 所有合法文案 key（点路径字面量联合）。
 *
 * 为什么不用 `keyof` 递归到底：`sponsor.tiers.*.perks` 这类叶子是 `string[]`，
 * 它不是一条文案，不能生成 `sponsor.tiers.backer.perks.0` 这种假 key——读数组
 * 只能经 `useDict()`。所以递归**遇到数组立即停止**（返回 never）。
 */
type Paths<T> = T extends string
  ? never
  : T extends readonly unknown[]
    ? never
    : {
        [K in keyof T & string]: T[K] extends string ? K : `${K}.${Paths<T[K]>}`
      }[keyof T & string]

export type TranslationKey = Paths<typeof en>

/** 点路径对应的值类型（只对真实存在的 key 有意义）。 */
type At<T, K extends string> = K extends `${infer H}.${infer R}`
  ? H extends keyof T
    ? At<T[H], R>
    : never
  : K extends keyof T
    ? T[K]
    : never

/**
 * 模板里出现的 `{name}` 占位符名。
 *
 * 这是「占位符参数类型化」的地基：key 决定参数，调用点少传、拼错、多传都编译不过。
 */
type Placeholders<S extends string> = S extends `${string}{${infer P}}${infer Rest}`
  ? P | Placeholders<Rest>
  : never

/**
 * 某个 key **必须由调用方补**的参数。
 *
 * `app` 不算：它由 `translate()` 的全局参数自动解析（见 `locale.ts` 的 `GLOBAL_PARAMS`），
 * 要求每个调用点传 `{ app }` 是不可维护的。只含 `{app}` 的文案因此不需要任何参数。
 */
export type ParamsOf<K extends TranslationKey> = Exclude<
  Placeholders<Extract<At<typeof en, K>, string>>,
  'app'
>

/**
 * **无占位符**的 key（`{app}` 不算，见上）。
 *
 * 给「调用点没法补参数」的地方用：key 来自数据库、映射表或错误码时，签名只能收一个普通的
 * `(key) => string`——写成 `(key: TranslationKey) => string` 会把参数类型化整个绕开（`TFn`
 * 可赋值给它，于是函数体里任何 key 都编译通过）。把表声明成 `Record<…, NoParamKey>`，往里写
 * 一条带 `{amount}` 的 key 就会在**声明处**编译失败，而不是等到界面上渲染出 `{amount}`。
 */
export type NoParamKey = {
  [K in TranslationKey]: [ParamsOf<K>] extends [never] ? K : never
}[TranslationKey]

/**
 * 该 key 的参数表。`app` 永远可选：默认由全局参数解析，调用点只在要覆盖时才传
 * （见 `locale.node.test.ts` 的覆盖用例）。
 */
export type TranslationParams<K extends TranslationKey> = {
  [P in ParamsOf<K>]: string | number
} & { app?: string }

/**
 * `t()` 的尾参：没有占位符 → 不接受参数；有占位符 → 必须传（且只能传这些）。
 *
 * 用可变元组 + 条件类型实现，所以 `t('common.appName', { app: 'x' })` 和多传一个
 * 不存在的占位符都会报错，而不是运行时静默留着 `{amount}`。
 */
export type TranslationArgs<K extends TranslationKey> = [ParamsOf<K>] extends [never]
  ? [params?: { app?: string }]
  : [params: TranslationParams<K>]
