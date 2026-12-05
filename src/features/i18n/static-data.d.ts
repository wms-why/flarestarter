import type { CopyId } from './slices'

/**
 * 路由声明自己需要哪些文案切片：`staticData: { copy: ['billing'] }`。
 *
 * 这是个空接口的模块扩展——TanStack Router 的 `staticData` 本来就是给应用方
 * 挂自定义数据的，类型由应用补。`CopyId` 是字面量联合，写错切片名编译不过。
 */
declare module '@tanstack/react-router' {
  interface StaticDataRouteOption {
    copy?: readonly CopyId[]
  }
}
