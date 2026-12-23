// File names in download headers. A header holds only Latin-1, so a name with a long dash, curly quotes or Chinese
// letters goes in twice (RFC 6266): in plain ASCII for old readers, and encoded with every character it has. Pure.

export function attachment(fileName: string, kind: 'attachment' | 'inline' = 'attachment'): string {
  const name = fileName.toWellFormed().replace(/[\u0000-\u001f\u007f]/g, '_') || 'download'
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/gu, '_')
  if (plain === name) return `${kind}; filename="${name}"`
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${kind}; filename="${plain}"; filename*=UTF-8''${encoded}`
}

/** The file name a download header gives: the full one when it has it. Null when there is none. */
export function fileNameOf(header: string | null | undefined): string | null {
  const full = /filename\*=UTF-8''([^;]+)/i.exec(header ?? '')?.[1]
  if (full) { try { return decodeURIComponent(full) } catch { /* the plain one, then */ } }
  return /filename="([^"]+)"/.exec(header ?? '')?.[1] ?? null
}
