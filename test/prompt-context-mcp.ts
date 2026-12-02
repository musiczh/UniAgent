import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { UNIAGENT_SESSION_PREFIX, ensureHandoffServer, handoffMcpServers, watchContextInbox, buildUniAgentSessionInstructions } from '../src/main/handoff'
import { bindTeamRuntime } from '../src/main/teamRuntime'

const roster = buildUniAgentSessionInstructions({ agents: [{ id: 'codex', name: 'Codex' }], roles: [{ executable: true, role: { id: 'kitty', name: 'kitty', agentId: 'codex' } }] })
ensureHandoffServer()
assert.equal(roster, `${UNIAGENT_SESSION_PREFIX}\n\nUniAgent MCP 可使用对象：\n角色：["kitty"]\nAgent：["Codex"]`)
const stop = watchContextInbox(async sessionId => {
  if (sessionId !== 'context-caller') throw new Error('unexpected-caller')
  return { sessionId, agentId: 'codex', model: 'fixture-model', channel: 'app', workspace: { workdir: '/fixture' } }
})
const descriptor = handoffMcpServers('context-caller').find(server => server.name === 'uniagent')!
const child = spawn(descriptor.command, descriptor.args, { env: { ...process.env, ...Object.fromEntries(descriptor.env.map(row => [row.name, row.value])) }, stdio: ['pipe', 'pipe', 'pipe'] })
const lines = createInterface({ input: child.stdout })
let id = 0
function request(method: string, params: unknown): Promise<any> {
  const requestId = ++id
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { lines.removeListener('line', receive); reject(new Error('MCP response timeout')) }, 5000)
    const receive = (line: string) => {
      const value = JSON.parse(line)
      if (value.id !== requestId) return
      clearTimeout(timer); lines.removeListener('line', receive); resolve(value)
    }
    lines.on('line', receive)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n')
  })
}
try {
  await request('initialize', { protocolVersion: '2024-11-05' })
  const tools = (await request('tools/list', {})).result.tools
  assert.equal(tools.filter((tool: any) => tool.name === 'uniagent_query').length, 1, 'an ordinary session lists exactly one full uniagent_query')
  assert.deepEqual(tools.find((tool: any) => tool.name === 'uniagent_query').inputSchema.properties.action.enum, ['list', 'detail', 'context'])
  const feishuTool = tools.find((tool: any) => tool.name === 'send_to_feishu')
  assert.ok(feishuTool?.description.includes('uniagent_channel_context'), 'send_to_feishu documents the active channel context block')
  assert.ok(feishuTool?.description.includes('uniagent_query(action="context")'), 'send_to_feishu documents live context verification')
  assert.ok(!feishuTool?.description.includes('uniagent_feishu_context'), 'send_to_feishu no longer requires the stripped legacy tag')
  assert.equal(new Set(tools.map((tool: any) => tool.name)).size, tools.length, 'an ordinary session never lists duplicate tool names')
  const result = await request('tools/call', { name: 'uniagent_query', arguments: { action: 'context' } })
  assert.deepEqual(JSON.parse(result.result.content[0].text), { sessionId: 'context-caller', agentId: 'codex', model: 'fixture-model', channel: 'app', workspace: { workdir: '/fixture' } })
  const crossSession = await request('tools/call', { name: 'uniagent_query', arguments: { action: 'context', id: 'other-session' } })
  assert.equal(crossSession.error.code, -32602, 'context cannot query another caller')
  const list = await request('tools/call', { name: 'uniagent_query', arguments: { action: 'list', type: 'agent' } })
  assert.ok(Array.isArray(JSON.parse(list.result.content[0].text).agents), 'existing directory queries remain usable')

  const sessionTools = async (sessionId: string): Promise<Array<{ name: string; inputSchema?: any }>> => {
    const descriptor = handoffMcpServers(sessionId).find(server => server.name === 'uniagent')!
    const childProcess = spawn(descriptor.command, descriptor.args, { env: { ...process.env, ...Object.fromEntries(descriptor.env.map(row => [row.name, row.value])) }, stdio: ['pipe', 'pipe', 'pipe'] })
    const linesList = createInterface({ input: childProcess.stdout })
    let nextId = 0
    const call = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
      const requestId = ++nextId
      const timer = setTimeout(() => { linesList.removeListener('line', receive); reject(new Error('team MCP response timeout')) }, 5000)
      const receive = (line: string) => {
        const value = JSON.parse(line)
        if (value.id !== requestId) return
        clearTimeout(timer); linesList.removeListener('line', receive); resolve(value)
      }
      linesList.on('line', receive)
      childProcess.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n')
    })
    try {
      await call('initialize', { protocolVersion: '2024-11-05' })
      const tools = (await call('tools/list', {})).result.tools as Array<{ name: string; inputSchema?: any }>
      assert.equal(new Set(tools.map(tool => tool.name)).size, tools.length, 'team sessions never list duplicate tool names')
      return tools
    } finally { linesList.close(); childProcess.kill('SIGTERM') }
  }
  bindTeamRuntime('team-leader-session', true, 'Leader instructions')
  bindTeamRuntime('team-member-session', false, 'Member instructions')
  const leaderTools = (await sessionTools('team-leader-session')).map(tool => tool.name)
  assert.ok(leaderTools.includes('uniagent_team'), 'the Leader sees the single unified team tool')
  assert.ok(leaderTools.includes('send_to_feishu'), 'the Leader keeps Feishu delivery')
  const leaderQueries = (await sessionTools('team-leader-session')).filter(tool => tool.name === 'uniagent_query')
  assert.equal(leaderQueries.length, 1, 'the Leader lists exactly one uniagent_query')
  assert.deepEqual(Object.keys(leaderQueries[0].inputSchema.properties), ['action'])
  assert.equal(leaderQueries[0].inputSchema.properties.action.const, 'context', 'the Leader only keeps the read-only context action')
  assert.ok(!leaderTools.includes('send_to_weixin') && !leaderTools.includes('uniagent_task'), 'the Leader exposes no cross-team task or WeChat tools')
  assert.equal(leaderTools.filter(name => ['ask_team_user', 'answer_member_question', 'review_team_task', 'report_team_task', 'update_team_project', 'send_team_message', 'dispatch_team_task', 'cancel_team_task', 'get_team_context'].includes(name)).length, 0, 'removed team tools are never exposed')
  const memberSurface = await sessionTools('team-member-session')
  const memberTools = memberSurface.map(tool => tool.name)
  const memberTeamTool = memberSurface.find(tool => tool.name === 'uniagent_team')!
  assert.ok(memberTeamTool, 'team members get their own peer collaboration surface')
  assert.deepEqual(memberTeamTool.inputSchema.properties.action.enum, ['dispatch', 'ask_leader', 'deliver'], 'members only see the three peer actions')
  assert.ok(!memberTools.some(name => ['send_to_feishu', 'send_to_weixin', 'uniagent_task', 'uniagent_automation', 'uniagent_query'].includes(name)), 'members cannot reach task, automation, query or channel tools')
  const leaderTeamTool = (await sessionTools('team-leader-session')).find(tool => tool.name === 'uniagent_team')!
  assert.deepEqual(leaderTeamTool.inputSchema.properties.action.enum, ['context', 'board', 'dispatch', 'steer', 'cancel', 'complete'], 'the Leader keeps the full lifecycle plus the board')
  console.log('PASS current context MCP, name-only roster, caller isolation, existing list queries and team tool surface')
} finally { stop(); lines.close(); child.kill('SIGTERM') }
