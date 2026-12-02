import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startModelGateway, type GatewayRoute } from '../src/main/model-source-gateway/gateway'

const received: any[] = []
let release: (() => void) | undefined
const upstream = createServer((req, res) => { void (async () => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk)
  const bytes = Buffer.concat(chunks), body = req.url?.includes('/files') ? { file: bytes.toString() } : JSON.parse(bytes.toString()); received.push({ url: req.url, authorization: req.headers.authorization, key: req.headers['x-api-key'], body })
  if (body.contextError) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'maximum context length exceeded' } })); return }
  if (body.wait) await new Promise<void>(resolve => { release = resolve })
  res.setHeader('content-type', body.stream ? 'text/event-stream' : 'application/json')
  res.end(body.stream ? 'event: response.output_text.delta\ndata: {"delta":"hi"}\n\nevent: response.completed\ndata: {"response":{"status":"completed"}}\n\n' : JSON.stringify({ content: [{ text: 'ok' }], extra: 'kept' }))
})().catch(() => res.destroy()) })
upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
const port = (upstream.address() as any).port
const routes: GatewayRoute[] = ['anthropic-messages', 'openai-responses', 'openai-chat'].map(protocol => ({ id: 'fixture/' + protocol, endpoint: { id: protocol, protocol: protocol as any, baseUrl: `http://127.0.0.1:${port}/api`, auth: protocol === 'anthropic-messages' ? 'x-api-key' : 'bearer' }, token: 'local-fixture', apiKey: 'upstream-fixture', models: ['alias'], modelMap: { alias: 'actual-model' } }))
const gateway = await startModelGateway(0, { routes }), origin = `http://127.0.0.1:${(gateway.server.address() as any).port}`
const url = (protocol: string, resource: string) => `${origin}/s/fixture/e/${protocol}${resource}`
try {
  for (const [protocol, resource] of [['anthropic-messages', '/v1/messages'], ['openai-responses', '/responses'], ['openai-chat', '/chat/completions']]) {
    const body = { model: 'alias', messages: [{ role: 'user', content: 'hello' }], tools: [{ custom: { untouched: true } }], extension: { keep: [1, 2] } }
    const response = await fetch(url(protocol, resource), { method: 'POST', headers: { Authorization: 'Bearer local-fixture' }, body: JSON.stringify(body) })
    assert.equal(response.status, 200); assert.equal((await response.json() as any).extra, 'kept')
    const request = received.at(-1); assert.equal(request.body.model, 'actual-model'); assert.deepEqual(request.body.tools, body.tools); assert.deepEqual(request.body.extension, body.extension)
    assert.equal(request.url, protocol === 'anthropic-messages' ? '/api/v1/messages' : '/api' + resource)
    assert.ok(request.authorization === 'Bearer upstream-fixture' || request.key === 'upstream-fixture')
  }
  assert.equal((await fetch(url('openai-chat', '/chat/completions'), { method: 'POST', body: '{}' })).status, 401)
  const beta = await fetch(url('anthropic-messages', '/v1/messages?beta=true'), { method: 'POST', headers: { Authorization: 'Bearer local-fixture' }, body: JSON.stringify({ model: 'alias', messages: [{ role: 'user', content: 'SDK beta query' }] }) })
  assert.equal(beta.status, 200, 'Anthropic SDK beta query must reach the upstream')
  assert.equal(received.at(-1).url, '/api/v1/messages?beta=true')
  for (const resource of ['/v1/messages?beta=true&redirect=other', '/v1/messages?beta=true&beta=false', '/v1/messages?beta=invalid']) assert.equal((await fetch(url('anthropic-messages', resource), { method: 'POST', headers: { Authorization: 'Bearer local-fixture' }, body: JSON.stringify({ model: 'alias' }) })).status, 404)
  assert.equal((await fetch(url('openai-chat', '/messages'), { method: 'POST', headers: { Authorization: 'Bearer local-fixture' }, body: '{}' })).status, 404)
  const stream = await fetch(url('openai-responses', '/responses'), { method: 'POST', headers: { Authorization: 'Bearer local-fixture' }, body: JSON.stringify({ model: 'alias', stream: true }) })
  assert.match(await stream.text(), /response.completed/)
  const context = await fetch(url('openai-responses', '/responses'), { method: 'POST', headers: { Authorization: 'Bearer local-fixture' }, body: JSON.stringify({ model: 'alias', stream: true, contextError: true }) })
  assert.equal(context.status, 200); assert.match(await context.text(), /context_length_exceeded/)
  gateway.update({ routes: [...routes, { ...routes[0], id: 'fixture/anthropic-messages/deepseek/1', token: 'deepseek-only', files: true }, { ...routes[1], id: 'fixture/openai-responses/codex/1', token: 'codex-only', kimi: true }] })
  const scoped = `${origin}/s/fixture/e/anthropic-messages/a/deepseek/r/1`
  const file = await fetch(scoped + '/v1/files', { method: 'POST', headers: { Authorization: 'Bearer deepseek-only', 'content-type': 'multipart/form-data; boundary=fixture' }, body: '--fixture\r\nfile contents\r\n--fixture--' })
  assert.equal(file.status, 200); assert.match(received.at(-1).body.file, /file contents/)
  assert.equal((await fetch(scoped + '/v1/files/file_fixture', { method: 'DELETE', headers: { Authorization: 'Bearer codex-only' } })).status, 401, 'Agent tokens cannot access another route')
  const kimi = await fetch(`${origin}/s/fixture/e/openai-responses/a/codex/r/1/responses`, { method: 'POST', headers: { Authorization: 'Bearer codex-only' }, body: JSON.stringify({ model: 'alias', tools: [{ type: 'function', name: 'fixture', parameters: { $defs: { Args: { type: 'object', properties: { text: { type: 'string' } } } }, $ref: '#/$defs/Args' } }], input: [{ type: 'message', role: 'user', id: 'foreign-provider-id', content: 'hello' }] }) })
  assert.equal(kimi.status, 200); assert.equal(received.at(-1).body.input[0].id, undefined); assert.equal(received.at(-1).body.tools[0].parameters.type, 'object')
  const pending = fetch(url('openai-chat', '/chat/completions'), { method: 'POST', headers: { Authorization: 'Bearer local-fixture' }, body: JSON.stringify({ model: 'alias', wait: true }) })
  while (!release) await new Promise(resolve => setTimeout(resolve, 1))
  gateway.update({ routes: [] }); release()
  assert.equal((await pending).status, 200, 'in-flight request retains original route')
  assert.equal((await fetch(url('openai-chat', '/chat/completions'), { method: 'POST', headers: { Authorization: 'Bearer local-fixture' }, body: '{}' })).status, 404)

  const tempKimiHome = await mkdtemp(join(tmpdir(), 'uniagent-gateway-kimi-blobs-'))
  const relayed: any[] = []
  let kimiGateway: Awaited<ReturnType<typeof startModelGateway>> | undefined
  try {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8])
    const pngHash = createHash('sha256').update(pngBytes).digest('hex')
    const jpegHash = createHash('sha256').update(jpegBytes).digest('hex')
    const pngBase64 = pngBytes.toString('base64')
    const jpegBase64 = jpegBytes.toString('base64')
    const pngDir = join(tempKimiHome, 'sessions', 'wd_a', 'session_1', 'agents', 'main', 'blobs')
    const jpegDir = join(tempKimiHome, 'sessions', 'wd_a', 'session_2', 'agents', 'sub1', 'blobs')
    await mkdir(pngDir, { recursive: true })
    await mkdir(jpegDir, { recursive: true })
    const pngBlobPath = join(pngDir, pngHash)
    await writeFile(pngBlobPath, pngBytes)
    await writeFile(join(jpegDir, jpegHash), jpegBytes)

    const kimiRoutes: GatewayRoute[] = [
      { id: 'fixture/openai-chat/kimi/1', endpoint: { id: 'openai-chat', protocol: 'openai-chat', baseUrl: `http://127.0.0.1:${port}/api`, auth: 'bearer' }, token: 'kimi-token', apiKey: 'upstream-fixture', models: ['alias'], modelMap: { alias: 'actual-model' } },
      { id: 'fixture/openai-responses/kimi/1', endpoint: { id: 'openai-responses', protocol: 'openai-responses', baseUrl: `http://127.0.0.1:${port}/api`, auth: 'bearer' }, token: 'kimi-token', apiKey: 'upstream-fixture', models: ['alias'], modelMap: { alias: 'actual-model' } },
      { id: 'fixture/anthropic-messages/kimi/1', endpoint: { id: 'anthropic-messages', protocol: 'anthropic-messages', baseUrl: `http://127.0.0.1:${port}/api`, auth: 'x-api-key' }, token: 'kimi-token', apiKey: 'upstream-fixture', models: ['alias'], modelMap: { alias: 'actual-model' } },
      { id: 'fixture/openai-chat/codex/1', endpoint: { id: 'openai-chat', protocol: 'openai-chat', baseUrl: `http://127.0.0.1:${port}/api`, auth: 'bearer' }, token: 'codex-token', apiKey: 'upstream-fixture', models: ['alias'], modelMap: { alias: 'actual-model' } },
      { id: 'fixture/openai-chat/kimi/2', endpoint: { id: 'openai-chat', protocol: 'openai-chat', baseUrl: `http://127.0.0.1:${port}/api`, auth: 'bearer' }, token: 'kimi-trae-token', apiKey: 'upstream-fixture', upstream: 'trae', models: ['alias'], modelMap: { alias: 'actual-model' } }
    ]
    kimiGateway = await startModelGateway(
      0,
      { routes: kimiRoutes },
      (route, resource, input, res) => {
        relayed.push({ route: route.id, resource, input })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return Promise.resolve()
      },
      { kimiHome: tempKimiHome }
    )
    const kimiOrigin = `http://127.0.0.1:${(kimiGateway.server.address() as any).port}`

    const chatRes = await fetch(`${kimiOrigin}/s/fixture/e/openai-chat/a/kimi/r/1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer kimi-token' },
      body: JSON.stringify({
        model: 'alias',
        messages: [{
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `blobref:image/png;${pngHash}`, detail: 'high' } },
            { type: 'image_url', image_url: { url: 'https://example.com/ok.png' } },
            { type: 'image_url', image_url: { url: `blobref:image/jpeg;${jpegHash}` } },
            { type: 'image_url', image_url: { url: `blobref:image/png;${'0'.repeat(64)}` } },
            { type: 'image_url', image_url: { url: 'blobref:image/png;../../etc/passwd' } }
          ]
        }]
      })
    })
    assert.equal(chatRes.status, 200)
    assert.deepEqual(received.at(-1).body.messages[0].content, [
      { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}`, detail: 'high' } },
      { type: 'image_url', image_url: { url: 'https://example.com/ok.png' } },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } },
      { type: 'text', text: '[media missing]' },
      { type: 'text', text: '[media missing]' }
    ])

    const responsesRes = await fetch(`${kimiOrigin}/s/fixture/e/openai-responses/a/kimi/r/1/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer kimi-token' },
      body: JSON.stringify({
        model: 'alias',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_image', detail: 'low', image_url: `blobref:image/png;${pngHash}` },
              { type: 'input_image', image_url: `blobref:image/png;${'0'.repeat(64)}` }
            ]
          },
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: [{ type: 'input_image', image_url: `blobref:image/png;${pngHash}` }]
          }
        ]
      })
    })
    assert.equal(responsesRes.status, 200)
    assert.deepEqual(received.at(-1).body.input, [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', detail: 'low', image_url: `data:image/png;base64,${pngBase64}` },
          { type: 'input_text', text: '[media missing]' }
        ]
      },
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: [{ type: 'input_image', image_url: `data:image/png;base64,${pngBase64}` }]
      }
    ])

    const anthropicRes = await fetch(`${kimiOrigin}/s/fixture/e/anthropic-messages/a/kimi/r/1/v1/messages`, {
      method: 'POST',
      headers: { Authorization: 'Bearer kimi-token' },
      body: JSON.stringify({
        model: 'alias',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'url', url: `blobref:image/png;${pngHash}` } },
              { type: 'image', source: { type: 'url', url: `blobref:image/png;${'0'.repeat(64)}` } }
            ]
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tool_1',
                content: [{ type: 'image', source: { type: 'url', url: `blobref:image/png;${pngHash}` } }]
              }
            ]
          }
        ]
      })
    })
    assert.equal(anthropicRes.status, 200)
    assert.deepEqual(received.at(-1).body.messages, [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBase64 } },
          { type: 'text', text: '[media missing]' }
        ]
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool_1',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBase64 } }]
          }
        ]
      }
    ])

    const codexRes = await fetch(`${kimiOrigin}/s/fixture/e/openai-chat/a/codex/r/1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer codex-token' },
      body: JSON.stringify({
        model: 'alias',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `blobref:image/png;${pngHash}` } }] }]
      })
    })
    assert.equal(codexRes.status, 200)
    assert.equal(received.at(-1).body.messages[0].content[0].image_url.url, `blobref:image/png;${pngHash}`)

    const relayRes = await fetch(`${kimiOrigin}/s/fixture/e/openai-chat/a/kimi/r/2/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer kimi-trae-token' },
      body: JSON.stringify({
        model: 'alias',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `blobref:image/png;${pngHash}` } }] }]
      })
    })
    assert.equal(relayRes.status, 200)
    assert.equal(relayed.at(-1).input.messages[0].content[0].image_url.url, `data:image/png;base64,${pngBase64}`)

    await rm(pngBlobPath)
    const evictedRes = await fetch(`${kimiOrigin}/s/fixture/e/openai-chat/a/kimi/r/1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer kimi-token' },
      body: JSON.stringify({
        model: 'alias',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `blobref:image/png;${pngHash}` } }] }]
      })
    })
    assert.equal(evictedRes.status, 200)
    assert.deepEqual(received.at(-1).body.messages[0].content, [{ type: 'text', text: '[media missing]' }])
  } finally {
    kimiGateway?.server.closeAllConnections()
    kimiGateway?.server.close()
    await rm(tempKimiHome, { recursive: true, force: true })
  }

  console.log('✓ model gateway: three protocols, credentials, model mapping, extensions, streams and immutable active routes')
} finally { gateway.server.closeAllConnections(); gateway.server.close(); upstream.closeAllConnections(); upstream.close() }
