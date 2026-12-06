import { interpolate, normalizeLocale, type Locale } from '@/features/i18n/locale'
import { en, type Dict as EmailDict } from './i18n/en'
import { zh } from './i18n/zh'

interface RenderInput {
  template: 'verify-email' | 'reset-password' | 'pro-activated'
  locale: Locale | string
  data: { url: string }
}

const DICTS: Record<Locale, EmailDict> = { en, zh }

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export async function renderEmail(input: RenderInput): Promise<{ subject: string; html: string; text: string }> {
  const dict = DICTS[normalizeLocale(input.locale)]
  const raw =
    input.template === 'verify-email' ? dict.email.verify
    : input.template === 'reset-password' ? dict.email.reset
    : dict.email.proActivated
  // 邮件文案和界面文案走同一套插值：`{app}` 解析成当前构建的品牌名（模板里
  // 不写字面量品牌）。注意先插值再转义——品牌名里的 & 等字符仍会被 esc 处理。
  const k = {
    subject: interpolate(raw.subject),
    heading: interpolate(raw.heading),
    body: interpolate(raw.body),
    button: interpolate(raw.button),
  }
  const url = input.data.url
  const html = `<!doctype html><html><body style="font-family:sans-serif;background:#f6f6f6">
<div style="max-width:480px;margin:24px auto;padding:24px;background:#fff;border-radius:8px">
<h1>${esc(k.heading)}</h1><p>${esc(k.body)}</p>
<p><a href="${esc(url)}" style="background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">${esc(k.button)}</a></p>
<p style="color:#888;font-size:12px">${esc(url)}</p></div></body></html>`
  const text = `${k.heading}\n\n${k.body}\n${url}`
  return { subject: k.subject, html, text }
}
