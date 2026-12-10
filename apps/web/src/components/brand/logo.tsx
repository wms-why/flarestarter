import { APP_NAME } from '@/lib/brand'

/**
 * 品牌字标 —— 由 `APP_NAME` 驱动（见 `lib/brand.ts`），不写死任何产品名。
 *
 * 两段式的视觉（`Flare` 粗体 + `Starter` 58% 透明度）不是硬编码字面量，而是
 * 对名字本身的一次拆分：`FlareStarter` 这种 PascalCase 名字按第一个大写字母
 * 边界切成两段，第二段弱化；拆不开（`Acme`、`acme`、`Acme App` 只有一个大写
 * 起头）就整名一起渲染，绝不丢字。
 */
function brandSegments(name: string): [string] | [string, string] {
  const match = name.match(/^([A-Z][a-z0-9]*)([A-Z].*)$/)
  return match ? [match[1], match[2]] : [name]
}

export function Logo({ size = 18, compact = false }: { size?: number; compact?: boolean }) {
  const [lead, rest] = brandSegments(APP_NAME)

  return (
    <span
      className="inline-flex items-center gap-[9px] font-display font-semibold tracking-[-0.3px] text-foreground"
      style={{ fontSize: size }}
    >
      <span
        className="inline-flex shrink-0 items-center justify-center rounded-lg"
        style={{
          width: 28,
          height: 28,
          background: 'var(--primary)',
          color: 'var(--primary-foreground)',
        }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 1.5 14.2 9.8 22.5 12 14.2 14.2 12 22.5 9.8 14.2 1.5 12 9.8 9.8Z" />
        </svg>
      </span>
      {!compact && (
        <span>
          {lead}
          {rest && <span className="font-medium opacity-[0.58]">{rest}</span>}
        </span>
      )}
    </span>
  )
}
