// Reads the JSON a person's browser or an API client sends. Characters the database refuses (NUL, half an emoji) or
// that make an exported workbook unreadable are taken out of every text here, as the importer does for files, so a
// name typed or pasted into RunF9 is as safe to store and export as one from a schedule.

import { storableText } from '@/lib/parsers/text-decode'

const SUSPECT = /[\u0000\ufffe\uffff]|\\u(?:0000|fff[ef]|d[89a-f])/i

export const parseStorable = (text: string): unknown => (SUSPECT.test(text) ? JSON.parse(text, (_, v) => (typeof v === 'string' ? storableText(v) : v)) : JSON.parse(text))
/** Like req.json(): throws when the body is not JSON. */
export const readJson = async (req: Request): Promise<any> => parseStorable(await req.text()) // eslint-disable-line @typescript-eslint/no-explicit-any
