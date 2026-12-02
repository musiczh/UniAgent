const text = { type: 'string' }
const number = { type: 'integer', minimum: 0 }
const stringList = { type: 'array', items: text }
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })

/**
 * One tool for the whole team runtime. TeamService validates every action, so
 * the descriptor only tells each role what it may call. The Leader keeps the
 * full lifecycle; members get the three peer actions they need to cooperate
 * without routing everything through the Leader's context.
 */
export const LEADER_TEAM_TOOLS = [
  {
    name: 'uniagent_team',
    description: '仅 Leader：Agent 团队唯一入口。action=context 读取团队项目、派单、成果与收件箱（可选 sections、artifactId、cursor、limit 分页读取长文本）；action=board 读取两级协作面板（不传 entryId 返回一级索引，传 entryId + 可选 offset 读取二级详情原文）；action=dispatch 异步派单到成员固定 Session（memberId、title、prompt 必填；需要交给组员的前置结论、背景信息或文件绝对路径直接写进 prompt；可选 expectedOutput、requestId 幂等、expectedDelivererMemberId（新派单请省略该字段，不要传空字符串；省略即不限制，链路中完成最终工作的成员均可调用 deliver；仅在需要强制锁定整条互派链路只能由某位最终成员交付时填写，非指定成员调用 deliver 会被拒收；若首棒成员会互派给下游成员（如执行员 → 审查员）并由下游交付，应填最终交付成员或省略，不要填首棒被派单成员；对根派单 resumeOf 续做时省略会沿用原值，需改锁请显式传新的最终交付成员）；对已结束的派单传 resumeOf 续做/返工）；action=steer 向正在执行且支持 steer 的成员追加补充约束（memberId、message），回答组员异步提问时传 questionId；action=cancel 取消派单（assignmentId 或 memberId，可选 reason）；action=complete 提交最终交付（summary 必填，可选 artifactRefs：已登记 id 或空间内文件绝对路径）。若 [team_event] 载荷含 deliveryToken，调用本工具（尤其是 complete）时请传回该 deliveryToken 以确认已收到本批事件。成员权限沿用原角色配置，派单不能更改权限。',
    inputSchema: schema({
      action: { enum: ['context', 'board', 'dispatch', 'steer', 'cancel', 'complete'] },
      sections: { type: 'array', items: { type: 'string', enum: ['assignments', 'artifacts', 'inbox'] } },
      artifactId: text,
      offset: number,
      cursor: text,
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      entryId: text,
      deliveryToken: text,
      memberId: text,
      title: text,
      prompt: text,
      expectedOutput: text,
      expectedDelivererMemberId: { type: 'string', description: '可选；新派单请省略该字段（不要传空字符串），省略即不限制。仅用于强制锁定整条互派链路的最终交付者（其它成员调用 deliver 会被拒收）。若首棒成员会互派给下游由下游交付，应填最终交付成员或省略，不要填首棒成员；resumeOf 续做时省略会沿用原值，改锁需显式传入目标成员。' },
      resumeOf: text,
      reason: text,
      requestId: text,
      message: text,
      questionId: text,
      assignmentId: text,
      summary: text,
      artifactRefs: stringList
    }, ['action'])
  }
]

export const MEMBER_TEAM_TOOLS = [
  {
    name: 'uniagent_team',
    description: '组员：Agent 团队协作入口，不需要经过 Leader。action=dispatch 直接向另一位非 Leader 组员派单/发信息（memberId、title、prompt 必填；不可派给自己或 Leader；可选 expectedOutput、artifactRefs、requestId 幂等）；action=ask_leader 异步向 Leader 提问并立即返回（question 必填，可选 context），你应继续当前工作，等 Leader 用 steer 回复；action=deliver 主动把最终结果交付给 Leader 并唤醒它（summary 必填，可选 result、artifactRefs）。同一链路反复回流会被互派返工上限拦截，请先自行收敛再互派。',
    inputSchema: schema({
      action: { enum: ['dispatch', 'ask_leader', 'deliver'] },
      memberId: text,
      title: text,
      prompt: text,
      expectedOutput: text,
      artifactRefs: stringList,
      requestId: text,
      question: text,
      context: text,
      summary: text,
      result: text
    }, ['action'])
  }
]

/** Backwards-compatible alias: the Leader surface is the canonical team tool. */
export const TEAM_TOOLS = LEADER_TEAM_TOOLS
