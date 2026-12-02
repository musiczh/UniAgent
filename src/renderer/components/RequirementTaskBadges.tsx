import type { RequirementTaskCounts } from '../scopeBrowser'
import './requirementTaskBadges.css'

export type RequirementBadgeCounts = Partial<Pick<RequirementTaskCounts, 'running' | 'acceptance' | 'unread' | 'waiting'>>

/**
 * 需求行角标的文案：需处理、运行中、以及合并后的绿色结果数字。绿色数字同时包含
 * 待验收与有新进展，因此在混合状态里分别说明两类数量，避免用户只看到合计数。
 */
export function requirementBadgeLabels(count?: RequirementBadgeCounts): { waiting: string; running: string; results: string } {
  const running = count?.running || 0, waiting = count?.waiting || 0
  const acceptance = count?.acceptance || 0, progress = count?.unread || 0
  return {
    waiting: waiting ? `${waiting} 项任务需要处理` : '',
    running: running ? `${running} 个任务运行中` : '',
    results: acceptance && progress ? `${acceptance} 个任务待验收，${progress} 个任务有新进展` : acceptance ? `${acceptance} 个任务待验收` : progress ? `${progress} 项任务有新进展` : ''
  }
}

/** 供需求按钮 aria-describedby 使用的完整摘要；没有角标时返回空串。 */
export function requirementBadgeSummary(count?: RequirementBadgeCounts): string {
  const labels = requirementBadgeLabels(count)
  return [labels.waiting, labels.running, labels.results].filter(Boolean).join('；')
}

/** 与角标同源的无障碍摘要，屏幕阅读器聚焦需求按钮时朗读，不影响视觉布局。 */
export function RequirementBadgeSummary({ id, count }: { id: string; count?: RequirementBadgeCounts }): JSX.Element {
  return <span className="scope-badge-summary" id={id}>{requirementBadgeSummary(count)}</span>
}

/**
 * Sidebar badges for one requirement row: an amber "needs an answer" reminder, the
 * spinning blue count of running tasks, and a single green number for results the
 * user has not looked at yet. Acceptance (a finished round awaiting review) shares
 * that green number with newer progress, so a requirement never shows the amber
 * clipboard icon or two green numbers next to each other — it matches the project
 * row's green count instead.
 */
export function RequirementTaskBadges({ count }: { count?: RequirementBadgeCounts }): JSX.Element | null {
  const labels = requirementBadgeLabels(count)
  const running = count?.running || 0, waiting = count?.waiting || 0
  const results = (count?.acceptance || 0) + (count?.unread || 0)
  if (!running && !waiting && !results) return null
  const runningSize = Math.max(22, 18 + String(running).length * 4)
  return <>
    {!!waiting && <span className="scope-badge waiting" data-task-count="waiting" title={labels.waiting} aria-label={labels.waiting}>{waiting}</span>}
    {!!running && <span className="requirement-count running" data-task-count="running" title={labels.running} aria-label={labels.running} style={{ width: runningSize, height: runningSize }}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><circle className="ring-track" cx="12" cy="12" r="10"/><circle className="ring-arc" cx="12" cy="12" r="10"/></svg>
      <b>{running}</b>
    </span>}
    {!!results && <span className="scope-badge result" data-task-count="result" title={labels.results} aria-label={labels.results}><b>{results}</b></span>}
  </>
}
