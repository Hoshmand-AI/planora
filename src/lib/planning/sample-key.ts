// How RunF9 recognises its own sample projects. The sample data center is uploaded like any P6 file, so it is
// known by its project ID: it carries a Sample tag, never teaches firm history and is removed in one step.

export const DC_SAMPLE_NAME = 'Sample: Hyperscale Data Center (60 MW)'
/** The update series key of the sample's uploads (schedules.project_key). */
export const DC_SAMPLE_KEY = DC_SAMPLE_NAME.toLowerCase()
/** The sample built through the interview (src/lib/planning/sample.ts) */
export const PLAN_SAMPLE_NAME = 'Sample: Riverside Medical Office Building'

export const isSampleKey = (projectKey: string | null | undefined): boolean => (projectKey ?? '').trim().toLowerCase() === DC_SAMPLE_KEY
