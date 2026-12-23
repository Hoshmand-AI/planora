// A project's two names. Its title is the name P6 shows (the project's own WBS node); its Project ID is the short name P6
// files it under. Whatever another program or a later upload finds the project by (update series, file names, the ID written
// into exported schedules) goes by the Project ID. Pure.

/** The Project ID, or the title where the file gave one name for both (and for uploads from before RunF9 kept the two apart). */
export const projectIdOf = (s: { name: string; projectCode?: string | null }): string => s.projectCode || s.name

/** The title with its Project ID, wherever a project is chosen or named among others: several can carry one P6 name. */
export const nameWithId = (s: { name: string; projectCode?: string | null }): string => (s.projectCode && s.projectCode !== s.name ? `${s.name} (${s.projectCode})` : s.name)

/** Title and Project ID of an upload. An update keeps the name its project already has, so a project is never renamed by a file. */
export function projectNames(file: { projectName: string; projectsInFile?: { name: string; imported: boolean }[] | null }, project?: { name: string; projectCode?: string | null } | null): { name: string; projectCode: string | null } {
  if (project) return { name: project.name, projectCode: project.projectCode ?? null }
  const title = file.projectsInFile?.find(p => p.imported)?.name.replace(/\s+/g, ' ').trim().slice(0, 200)
  return title && title !== file.projectName ? { name: title, projectCode: file.projectName } : { name: file.projectName, projectCode: null }
}
