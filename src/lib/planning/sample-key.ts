// How RunF9 recognises its own sample projects. The sample data center is uploaded like any P6 file, so it is
// known by its project ID: it carries a Sample tag, never teaches firm history and is removed in one step.

export const DC_SAMPLE_NAME = 'Sample: Hyperscale Data Center (60 MW)'
/** The update series key of the sample's uploads (schedules.project_key). */
export const DC_SAMPLE_KEY = DC_SAMPLE_NAME.toLowerCase()
/** The sample is this many files. No more than this are left out of an organization's upload count. */
export const DC_SAMPLE_FILES = 4
/**
 * Uploads that count toward a plan's limit. The sample is recognised by a project ID that anyone can type into a
 * file, so only as many uploads as the sample has are free; the rest count like any other.
 */
export const uploadsUsed = (n: { own: number; sample: number }): number => n.own + Math.max(0, n.sample - DC_SAMPLE_FILES)
/** The sample built through the interview (src/lib/planning/sample.ts) */
export const PLAN_SAMPLE_NAME = 'Sample: Riverside Medical Office Building'

export const isSampleKey = (projectKey: string | null | undefined): boolean => (projectKey ?? '').trim().toLowerCase() === DC_SAMPLE_KEY
