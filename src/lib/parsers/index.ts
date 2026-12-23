// Single entry point for schedule-file ingestion.

import type { ParsedSchedule, ParseOptions } from './types'
import { parseXER } from './xer-parser'
import { parseMSProjectXML } from './xml-parser'
import { parseP6Xml, isP6Xml } from './p6-xml-parser'
import { parseOfficeDocument } from './office-parser'
import { parsePDF } from './pdf-parser'
import { parseSpreadsheet } from './excel-parser'
import { cleanParsedText, decodeText, sniffFile, type FileKind } from './text-decode'

export type { ParsedSchedule, ParsedSourceType, ParseOptions, ProjectInFile } from './types'
export { parseXER, XerCutOffError } from './xer-parser'
export { parseMSProjectXML } from './xml-parser'
export { parseP6Xml } from './p6-xml-parser'
export type { ExceptionReport, ExceptionRecord } from './exceptions'
export { parsePDF } from './pdf-parser'
export { parseSpreadsheet } from './excel-parser'
export { parseOfficeDocument } from './office-parser'

export const SUPPORTED_EXTENSIONS = ['.xer', '.xml', '.pmxml', '.pdf', '.xlsx', '.xlsm', '.csv', '.docx', '.pptx'] as const

const OFFICE_EXT: Record<string, { name: string; kind: FileKind; save: string }> = {
  '.xlsx': { name: 'Excel .xlsx workbook', kind: 'xlsx', save: '.xlsx' }, '.xlsm': { name: 'Excel .xlsx workbook', kind: 'xlsx', save: '.xlsx' },
  '.docx': { name: 'Word .docx document', kind: 'docx', save: '.docx' }, '.pptx': { name: 'PowerPoint .pptx presentation', kind: 'pptx', save: '.pptx' },
}
const TEXT_EXT = new Set(['.xer', '.xml', '.pmxml', '.csv'])
const REALLY: Partial<Record<FileKind, { what: string; ext: string }>> = {
  xlsx: { what: 'an Excel workbook', ext: '.xlsx' }, docx: { what: 'a Word document', ext: '.docx' }, pptx: { what: 'a PowerPoint deck', ext: '.pptx' },
  pdf: { what: 'a PDF', ext: '.pdf' }, xer: { what: 'a P6 XER file', ext: '.xer' },
}

/** Refuses a file whose content is not what its name says, in words that tell the user what to do. */
function checkSignature(ext: string, kind: FileKind): void {
  if (kind === 'empty') throw new Error('This file is empty (0 bytes). Export the schedule again and upload the new file.')
  const office = OFFICE_EXT[ext]
  if (kind === 'ole') {
    if (office) throw new Error(`This ${office.name} is password-protected or in an old format. Remove the password, or save it as ${office.save}, and upload it again.`)
    if (TEXT_EXT.has(ext) || ext === '.pdf') throw new Error(`This file is named ${ext} but is an old-format or protected Office file (such as .xls, .doc or .mpp). Save or export it in a supported format and upload that.`)
    return
  }
  if (kind === 'zip' && (TEXT_EXT.has(ext) || ext === '.pdf')) throw new Error(`This file is named ${ext} but is a ZIP archive. Unzip it and upload the schedule file inside.`)
  if (office && kind === 'text') throw new Error(`This file is not ${office.kind === 'xlsx' ? 'an' : 'a'} ${office.name}: it holds plain text. If it is a table, rename it to .csv; otherwise save it as ${office.save} and upload it again.`)
  const real = REALLY[kind]
  const matches = office ? kind === office.kind : ext === '.pdf' ? kind === 'pdf' : false
  if (real && !matches && (office || TEXT_EXT.has(ext) || ext === '.pdf')) throw new Error(`${office ? `This file is not ${office.kind === 'xlsx' ? 'an' : 'a'} ${office.name}: it is ${real.what}.` : `This file is named ${ext} but is ${real.what}.`} Rename it to ${real.ext} and upload it again.`)
}

export async function parseScheduleFile(fileName: string, data: Buffer, scheduleId: string, opts: ParseOptions = {}): Promise<ParsedSchedule> {
  const ext = (fileName.toLowerCase().match(/\.[a-z0-9]+$/) || [''])[0]
  const kind = sniffFile(data)
  // An XER is an XER whatever it is called (mail systems and shares rename them to .txt).
  const parsed = kind === 'xer' ? parseXerText(decodeText(data), scheduleId, opts) : await parseByExtension(ext, kind, fileName, data, scheduleId, opts)
  // Summary rows alone are headings with no work under them.
  if (!parsed.activities.some(a => a.activityType !== 'summary')) {
    throw new Error(parsed.sourceType === 'pdf'
      ? 'No activities were found in this PDF. It may be a scan or a chart without text. Upload the P6 (.xer), MS Project (.xml) or Excel file instead, or a PDF of the activity table.'
      : 'No activities were found in this file. Check that the export includes the activities, and upload it again.')
  }
  return cleanParsedText(parsed, kind === 'text' || kind === 'xer' ? data : undefined)
}

function parseXerText(text: string, scheduleId: string, opts: { projectId?: string | null }): ParsedSchedule {
  if (!/^\s*ERMHDR\b/.test(text) && !/^%T\t/m.test(text)) throw new Error('This is not a P6 XER file: it has no XER header. In P6 use File › Export › Primavera PM (XER) and upload that file.')
  const tables = [...text.matchAll(/^%T\t([^\t\r\n]+)/gm)].map(m => m[1].trim())
  if (!tables.includes('TASK')) throw new Error(`This XER file has no activities${tables.length ? ` (it holds ${tables.slice(0, 6).join(', ')}${tables.length > 6 ? ', …' : ''})` : ''}. Export the project itself from P6 and upload it again.`)
  return parseXER(text, scheduleId, opts)
}

async function parseByExtension(ext: string, kind: FileKind, fileName: string, data: Buffer, scheduleId: string, opts: { projectId?: string | null }): Promise<ParsedSchedule> {
  if ((SUPPORTED_EXTENSIONS as readonly string[]).includes(ext)) checkSignature(ext, kind)
  switch (ext) {
    case '.xer':
      return parseXerText(decodeText(data), scheduleId, opts)
    case '.xml': {
      const text = decodeText(data)
      if (!text.trim()) throw new Error('The XML file is empty')
      if (isP6Xml(text)) return parseP6Xml(text, scheduleId, opts)
      if (!/<Project[\s>]/.test(text) || !/<Tasks[\s>]/.test(text)) {
        throw new Error('XML file is not a Microsoft Project XML export (no <Project>/<Tasks>) — in MS Project use File › Save As › XML')
      }
      return parseMSProjectXML(text, scheduleId)
    }
    case '.pdf':
      return parsePDF(data, scheduleId)
    case '.xlsx':
    case '.xlsm':
    case '.csv':
      return parseSpreadsheet(data, fileName, scheduleId)
    case '.docx':
      return parseOfficeDocument(data, fileName, scheduleId, 'docx')
    case '.pptx':
      return parseOfficeDocument(data, fileName, scheduleId, 'pptx')
    case '.doc':
    case '.ppt':
      throw new Error('Legacy .doc and .ppt files are not supported: save as .docx or .pptx and upload again')
    case '.mpp':
      throw new Error('Native .mpp files are binary — export from MS Project as XML (File › Save As › XML format) and upload the .xml')
    case '.xls':
      throw new Error('Legacy .xls workbooks are not supported — save as .xlsx or .csv and upload again')
    case '.pmxml': {
      const text = decodeText(data)
      if (!isP6Xml(text)) throw new Error('The file is not a Primavera P6 XML export (no <APIBusinessObjects>)')
      return parseP6Xml(text, scheduleId, opts)
    }
    case '.pp':
    case '.ppx':
      throw new Error('Asta Powerproject files are not supported — export to MS Project XML or .xlsx/.csv')
    default:
      throw new Error(`Unsupported file type "${ext || fileName}". Upload a P6 .xer, MS Project .xml, Excel .xlsx, .csv, .pdf, Word .docx or PowerPoint .pptx schedule`)
  }
}
