// Text for the standard PDF fonts, which hold Windows-1252 only. RunF9 embeds no font (none is in the
// repository, and nothing is fetched while a report is made), so a letter those fonts lack is printed as its
// plain form ("Łódź" as "Lódz") and a script they lack as "?". One rule for every PDF. Pure.

const PLAIN: Record<string, string> = { ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', ħ: 'h', Ħ: 'H', ŧ: 't', Ŧ: 'T', ı: 'i', ŋ: 'n', Ŋ: 'N', ĸ: 'k', ə: 'e', Ə: 'E', ẞ: 'SS', '\u02bb': "'", '\u02bc': "'", '\u2032': "'", '\u2033': '"', '\u2044': '/', '\u2015': '—' }

/** Everything outside Windows-1252 (and outside `also`, characters the caller draws itself) as its closest plain form. */
export function toWinAnsi(text: string, also = ''): string {
  // Composed first: a letter and its accent stored apart ("e" + "´") is still "é".
  return text.normalize('NFC')
    .replace(/[\u2010\u2011\u2212]/g, '-').replace(/[\u2002-\u200a\u202f\u00a0]/g, ' ').replace(/[\u200b-\u200f\u2060\ufeff\u00ad\ufe0f]/g, '')
    .replace(/[^\x20-\x7e\xa1-\xff–—‘’‚“”„•…€™ŒœŠšŽžŸƒˆ˜†‡‰‹›]/gu, (ch, at: number, all: string) => {
      if (also.includes(ch)) return ch
      if (PLAIN[ch]) return PLAIN[ch]
      // "⅜" is "3/8" (with a fraction slash) and "℃" is "°C": every part of the plain form that the fonts have.
      const bare = ch.normalize('NFKD').replace(/\p{M}/gu, '').replace(/\u2044/g, '/')
      if (bare === ch || !/^[\x20-\x7e\xa1-\xff]*$/.test(bare)) return /\s/.test(ch) ? ' ' : '?'
      // After a digit "1⅜" is "1 3/8", not "13/8", and "10⁶" is "10^6", not "106".
      const joined = /\d/.test(all[at - 1] ?? '')
      return (joined && bare.includes('/') ? ' ' : joined && /[⁰⁴-⁹]/.test(ch) ? '^' : '') + bare
    })
}

/** Printed once in a PDF that had to leave characters out. */
export const LEFT_OUT = 'Some characters in this schedule are not in the fonts of a PDF and print as "?". The Word and Excel downloads show them.'
/** True when a PDF prints "?" for a character of the text. `shown`: the text as that PDF writes it. */
export const leavesOut = (text: string, shown = toWinAnsi(text)): boolean => (shown.match(/\?/g)?.length ?? 0) > (text.match(/\?/g)?.length ?? 0)
