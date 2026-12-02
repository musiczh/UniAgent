import assert from 'node:assert/strict'
import type { UAEvent } from '../src/shared/types'
import { renderEventStream } from './regression/render-event-stream.mjs'

// Regression: a local file link that is re-inserted after the decoration pass
// (React re-render, annotation highlight churn) keeps its `<a href>` and therefore
// still renders blue with a hand cursor and a hover underline — but the click
// handler only opens verified `.md-path` targets, so the click used to be
// swallowed silently. Markdown must re-decorate late markup and must also verify
// on click as a fallback.
const sessionId = 'markdown-late-link'
const dir = '/Users/bytedance/project/workspaces/publish-success-phase2-android/output/commercial-intercept-20261127'
const report = `${dir}/report.md`
const message = `已完成排查，完整报告已保存至 **[report.md](file://${report})**（证据在 \`output/evidence/\`）。

- 另一处链接：[report.md](file://${report})
`
const events: UAEvent[] = [
  { sessionId, seq: 1, ts: 1, type: 'user_message', state: 'success', payload: { text: '排查一下' } },
  { sessionId, seq: 2, ts: 2, type: 'agent_message', state: 'success', payload: { id: 'a1', turnId: 't1', text: message } }
]

const setup = `
  window.uniagent = {
    homeDir: '/Users/bytedance',
    fsListDir: async (_sessionId, path, root) => {
      (window.__listRequests ||= []).push({ path, root: root || null });
      if (path === '' && root === ${JSON.stringify(dir)}) return { ok: true, root, dirPath: '', entries: [
        { name: 'report.md', path: 'report.md', kind: 'file', size: 43043, ext: 'md', isSymlink: false }
      ] };
      if (path === 'output') return { ok: true, root: '/repo', dirPath: 'output', entries: [] };
      return { ok: false, root: '/repo', dirPath: path, entries: [], error: 'missing' };
    },
    fsReadFile: async () => null,
    openExternal: async (url) => { (window.__externalOpens ||= []).push(url); }
  };
  // Wait until every report.md link is actionable, then hand back the anchors.
  window.__links = () => [...document.querySelectorAll('.agent-md a')].filter(a => (a.textContent || '').includes('report.md'));
  // Replace an anchor with a bare, undecorated clone of itself: exactly what a
  // late React commit produces (blue + hand cursor, no md-local-path/md-path).
  window.__rebuild = (index) => {
    const from = window.__links()[index];
    const clone = document.createElement('a');
    clone.setAttribute('href', from.dataset.localHref || from.getAttribute('href') || '');
    clone.textContent = 'report.md';
    from.replaceWith(clone);
    return clone;
  };
`

const inspect = `(async () => {
  const waitFor = async (probe, timeout = 4000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (probe()) return true; await new Promise(r => setTimeout(r, 25)); }
    return false;
  };
  const decorated = (links) => links.length === 2 && links.every(a => a.classList.contains('md-local-path') && a.classList.contains('md-path'));
  await waitFor(() => decorated(window.__links()));

  // 1) Click a link that the decoration pass must re-verify after a late re-render.
  const rebuilt = window.__rebuild(0);
  const beforeRescan = { cls: rebuilt.className, href: rebuilt.getAttribute('href'), cursor: getComputedStyle(rebuilt).cursor };
  await waitFor(() => rebuilt.classList.contains('md-path'));
  const afterRescan = { cls: rebuilt.className, href: rebuilt.getAttribute('href'), path: rebuilt.dataset.path };
  rebuilt.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

  // 2) Click *before* the re-scan can decorate it: the click itself must still open.
  const early = window.__rebuild(1);
  const earlyBefore = { cls: early.className, href: early.getAttribute('href'), cursor: getComputedStyle(early).cursor };
  early.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  await waitFor(() => (window.__openedFiles || []).length >= 2);
  const earlyAfter = { cls: early.className, path: early.dataset.path, href: early.getAttribute('href') };

  // 3) A missing file must stay inert (no open, no blue).
  const missing = document.createElement('a');
  missing.setAttribute('href', '/Users/bytedance/missing/nope.md');
  document.querySelector('.agent-md')?.append(missing);
  missing.textContent = 'nope.md';
  missing.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 200));
  const missingAfter = { cls: missing.className, href: missing.getAttribute('href') };

  return JSON.stringify({
    beforeRescan, afterRescan, earlyBefore, earlyAfter, missingAfter,
    opened: window.__openedFiles || [],
    externalOpens: window.__externalOpens || [],
    errors: window.__fixtureErrors || []
  });
})()`

type Rendered = {
  beforeRescan: { cls: string; href: string | null; cursor: string }
  afterRescan: { cls: string; href: string | null; path: string | null }
  earlyBefore: { cls: string; href: string | null; cursor: string }
  earlyAfter: { cls: string; href: string | null; path: string | null }
  missingAfter: { cls: string; href: string | null }
  opened: Array<[string, number | null]>
  externalOpens: string[]
  errors: string[]
}

const rendered = JSON.parse(await renderEventStream(events, 'idle', sessionId, {
  setup,
  inspect,
  fileLinks: true
})) as Rendered

assert.deepEqual(rendered.errors, [], 'fixture renders without errors')

// The late re-render produced a bare anchor: blue + hand cursor, still unmarked.
assert.equal(rendered.beforeRescan.cls, '', 're-inserted link starts undecorated')
assert.equal(rendered.beforeRescan.href, report, 're-inserted link still carries its raw href')
assert.equal(rendered.beforeRescan.cursor, 'pointer', 'undecorated link still looks clickable')
assert.ok(rendered.afterRescan.cls.split(' ').includes('md-local-path'), 're-scan marks the late link as a local path')
assert.ok(rendered.afterRescan.cls.split(' ').includes('md-path'), 're-scan verifies the late link')
assert.equal(rendered.afterRescan.path, report)
assert.equal(rendered.afterRescan.href, report, 'verified link keeps its raw href for the click handler')

// A click that lands before the re-scan finished must not be swallowed.
assert.equal(rendered.earlyBefore.cls, '', 'early-clicked link is undecorated at click time')
assert.equal(rendered.earlyBefore.cursor, 'pointer')
assert.ok(rendered.earlyAfter.cls.split(' ').includes('md-path'), 'click-time verification promotes the link')
assert.equal(rendered.earlyAfter.path, report, 'click-time verification records the resolved path')

assert.deepEqual(rendered.opened, [[report, null], [report, null]], 'both late links open exactly once')
assert.deepEqual(rendered.missingAfter, { cls: 'md-local-path', href: null }, 'a missing local file stays inert and plain')
assert.deepEqual(rendered.externalOpens, [], 'local links never go through the external shell')

console.log('markdown late local link recovery tests passed')
