import { ProjectsV2RoutinesPage } from './projects-v2-routines-page.tsx'

/** Every routine Vela will run, backed directly by `ProjectRuntime`. */
export function RoutinesPage({
  onOpenProjectV2,
}: {
  onOpenProjectV2?: (slug: string) => void
}) {
  return <ProjectsV2RoutinesPage onOpenProjectV2={onOpenProjectV2} />
}
