import type { Project } from '@shared/types'

/**
 * Archiving a project is reversible and never touches its sessions or files, but
 * it does cascade to the project's active requirements — always say so.
 */
export function confirmArchiveProject(project: Project, activeRequirementCount?: number): boolean {
  const cascade = activeRequirementCount && activeRequirementCount > 0
    ? `归档该项目将同时归档其关联的 ${activeRequirementCount} 个未归档需求，并从侧边栏与新建选择器中隐藏。`
    : '归档该项目将同时归档其关联的所有未归档需求，并从侧边栏与新建选择器中隐藏。'
  return window.confirm(
    `确定归档项目「${project.name}」？\n\n${cascade}不会归档或删除其下会话或磁盘文件，后续可在设置中恢复。`
  )
}
