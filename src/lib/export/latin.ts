// Text for the standard PDF fonts, which hold Windows-1252 only. RunF9 embeds no font (none is in the
// repository, and nothing is fetched while a report is made), so a letter those fonts lack is printed as its
// plain form ("Łódź" as "Lódz") and a script they lack as "?". One rule for every PDF. Pure.

const PLAIN: Record<string, string> = { ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', ħ: 'h', Ħ: 'H', ŧ: 't', Ŧ: 'T', ı: 'i', ŋ: 'n', Ŋ: 'N', ĸ: 'k', ə: 'e', Ə: 'E', ẞ: 'SS', '\u02bb': "'", '\u02bc': "'", '\u2032': "'", '\u2033': '"', '\u2044': '/', '\u2015': '—' }

/** Everything outside Windows-1252 (and outside `also`, characters the caller draws itself) as its closest plain form. */
export function toWinAnsi(text: string, also = ''): string {
  // Composed first: a letter and its accent stored apart ("e" + "´") is still "é".
  return text.normalize('NFC')
    .replace(/[\u2010\u2011\u2212]/g, '-').replace(/[\u2002-\u200a\u202f\u00a0]/g, ' ').replace(/[\u200b-\u200f\u2060\ufeff\u00ad\ufe0f]/g, '')
    .replace(/[^\x20-\x7e\xa1-\xff–—‘’‚“”„•…€™ŒœŠšŽžŸƒˆ˜†‡‰‹›]/gu, ch => {
      if (also.includes(ch)) return ch
      if (PLAIN[ch]) return PLAIN[ch]
      const bare = ch.normalize('NFKD').replace(/\p{M}/gu, '')
      if (bare !== ch && /^[\x20-\x7e]*$/.test(bare)) return bare
      return /\s/.test(ch) ? ' ' : '?'
    })
}

/** Printed once in a PDF that had to leave characters out. */
export const LEFT_OUT = 'Some characters in this schedule are not in the fonts of a PDF and print as "?". The Word and Excel downloads show them.'
/** True when toWinAnsi gives up on a letter of the text. */
export const leavesOut = (text: string): boolean => (toWinAnsi(text).match(/\?/g)?.length ?? 0) > (text.match(/\?/g)?.length ?? 0) && /\p{L}/u.test(text.replace(/[\u0000-\u024f\u1e00-\u1eff]/g, ''))
