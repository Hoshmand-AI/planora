// Text from a schedule file or a person inside RunF9's Markdown reports. Names like "*HOLD* Pour slab" or
// "_TEMP_ power" must print as written, so what Markdown would read as formatting gets a backslash, and every
// reader of these reports (the PDF and Word renderer, the page) takes it out again. Pure.

const HIDE = '\\`*_[]<>|'
/** Private-use characters stand in for escaped ones while a line is split into runs and cells. */
const AT = 0xe100

/** `text` so that Markdown shows it exactly as written; ordinary names (and IDs like A_100) are left as they are. */
export function mdText(text: string): string {
  return text
    .replace(/\\(?=[\\`*_[\]<>|])/g, '\\\\')
    .replace(/[*`|]/g, '\\$&')
    .replace(/(?<![\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])/gu, run => '\\_'.repeat(run.length))
    .replace(/\[(?=[^\]]*\]\()/g, '\\[').replace(/<(?=https?:)/gi, '\\<')
}
/** Escaped characters out of the way of the Markdown patterns; `showEscapes` puts them back without their backslash. */
export const hideEscapes = (t: string): string => t.replace(/\\([\\`*_[\]<>|])/g, (_, c: string) => String.fromCharCode(AT + HIDE.indexOf(c)))
export const showEscapes = (t: string): string => t.replace(/[\ue100-\ue108]/g, c => HIDE[c.charCodeAt(0) - AT])
