// Single entry point for schedule-file ingestion.

import type { ParsedSchedule, ParseOptions } from './types'
import { parseXER } from './xer-parser'
import { parseMSProjectXML } from './xml-parser'
import { parseP6Xml, isP6Xml } from './p6-xml-parser'
import { parseOfficeDocument } from './office-parser'
import { parsePDF } from './pdf-parser'
import { parseSpreadsheet } from './excel-parser'
import { decodeCp1252 } from './xer-codec'

export type { ParsedSchedule, ParsedSourceType, ParseOptions, ProjectInFile } from './types'
export { parseXER, XerCutOffError } from './xer-parser'
export { parseMSProjectXML } from './xml-parser'
export { parseP6Xml } from './p6-xml-parser'
export type { ExceptionReport, ExceptionRecord } from './exceptions'
export { parsePDF } from './pdf-parser'
export { parseSpreadsheet } from './excel-parser'
export { parseOfficeDocument } from './office-parser'

export const SUPPORTED_EXTENSIONS = ['.xer', '.xml', '.pmxml', '.pdf', '.xlsx', '.xlsm', '.csv', '.docx', '.pptx'] as const

/** Decode text: honours UTF-8/UTF-16 BOMs; falls back to Windows-1252 for non-UTF-8 files (how P6 writes XER; see xer-codec.ts). */
function decodeText(data: Buffer): string {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data.subarray(2))
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data.subarray(2))
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/^﻿/, '')
  } catch {
    return decodeCp1252(data)
  }
}

export async function parseScheduleFile(fileName: string, data: Buffer, scheduleId: string, opts: ParseOptions = {}): Promise<ParsedSchedule> {
  const ext = (fileName.toLowerCase().match(/\.[a-z0-9]+$/) || [''])[0]
  switch (ext) {
    case '.xer':
      return parseXER(decodeText(data), scheduleId, opts)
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
