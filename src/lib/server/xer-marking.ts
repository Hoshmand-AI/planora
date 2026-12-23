import { markXer as markXerRaw, XerMarkingError } from '@/lib/export/markings'
import { ApiError } from './api'

/** A marked XER that cannot carry its marking is refused with the reason, never sent unmarked. */
export const markXer: typeof markXerRaw = (text, marking) => {
  try { return markXerRaw(text, marking) } catch (err) {
    if (err instanceof XerMarkingError) throw new ApiError(409, err.message, 'xer_marking')
    throw err
  }
}
