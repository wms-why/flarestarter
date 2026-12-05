/** 递归把叶子字符串字面量放宽成 `string`，让其它语言能赋值给 `typeof en`。 */
export type Widen<T> = T extends string ? string : { [K in keyof T]: Widen<T[K]> }
