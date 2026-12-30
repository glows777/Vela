import { ProjectsRoutinesPage } from './projects-routines-page.tsx'

/** Every routine Vela will run, backed directly by `ProjectRuntime`. */
export function RoutinesPage({
  onOpenProject,
}: {
  onOpenProject?: (slug: string) => void
}) {
  return <ProjectsRoutinesPage onOpenProject={onOpenProject} />
}
