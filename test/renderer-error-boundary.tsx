import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

// Real DOM fixture (React does not run error boundaries during SSR). It loads
// the real startup overlay markup/CSS plus the real startup module, so the
// hand-over from the boot overlay to the recovery UI is verified with the
// project's actual stacking and animation code.
const directory = await mkdtemp(resolve('out/test/renderer-error-boundary-'))
const resultFile = join(directory, 'result.json')
let child
try {
  await mkdir(directory, { recursive: true })
  // The real overlay markup, minus the build-time icon placeholders.
  const startupMarkup = (await readFile('src/renderer/startup.html', 'utf8'))
    .replace(/\{\{startup-icon:[^}]+\}\}/g, 'data:,')
  await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import React, { useEffect, useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { AppErrorBoundary, MarkdownErrorBoundary } from './src/renderer/components/ErrorBoundary';
        import { recoverFromPreloadError, resetPreloadReloadStateForTests } from './src/renderer/preloadRecovery';
        import { updateStartup } from './src/renderer/startup';
        import './src/renderer/styles.css';
        import './src/renderer/startup.css';

        function Exploding({ label }) {
          if (window.__explode) throw new Error('boom: ' + label);
          return React.createElement('p', { className: 'ok-' + label }, 'rendered ' + label);
        }

        function StartupRecoveryChild() {
          const [revision, setRevision] = useState(0);
          window.__bumpStartupChild = () => setRevision((value) => value + 1);
          if (window.__explode) throw new Error('boom: startup');
          useEffect(() => {
            if (window.__startupInitError) updateStartup('', true);
          }, [revision]);
          return React.createElement('div', {
            id: 'startup-workspace',
            className: 'app',
            ref: (element) => { if (element) element.inert = !!window.__startupInitError; }
          }, 'workspace-' + revision);
        }

        const roots = {};
        function mount(id, element) {
          const root = createRoot(document.getElementById(id));
          roots[id] = root;
          root.render(element);
          return root;
        }

        function MarkdownFixture() {
          const [revision, setRevision] = useState(0);
          window.__bumpMarkdownRevision = () => setRevision((value) => value + 1);
          return React.createElement('div', { id: 'md-fixture' },
            React.createElement('span', { id: 'sibling' }, '同窗口其它内容'),
            React.createElement(MarkdownErrorBoundary, {
              resetKey: revision,
              fallbackText: '原始 **Markdown** <script>window.__pwned = true<\\/script>',
              onReload: () => { window.__reloads++ }
            }, React.createElement(Exploding, { label: 'markdown' })));
        }

        function AppFixture() {
          const [revision, setRevision] = useState(0);
          window.__bumpAppRevision = () => setRevision((value) => value + 1);
          return React.createElement(AppErrorBoundary, {
            onReload: () => { window.__reloads++ },
            onError: () => { window.__appErrors++ }
          }, React.createElement(Exploding, { key: revision, label: 'app' }));
        }

        window.__updateStartup = updateStartup;
        window.__resetPreloadReload = resetPreloadReloadStateForTests;
        window.__mountStartupBoundary = () => mount('startup-root', React.createElement(AppErrorBoundary,
          { onReload: () => { window.__startupReloads++ } }, React.createElement(StartupRecoveryChild)));
        window.__unmountStartupBoundary = () => { roots['startup-root']?.unmount(); };
        window.__mountMarkdown = () => mount('md-root', React.createElement(AppErrorBoundary,
          { onError: () => { window.__markdownOuterErrors++ } }, React.createElement(MarkdownFixture)));
        window.__mountApp = () => mount('app-root', React.createElement(AppFixture));
        window.__mountReloadingApp = () => mount('reloading-root', React.createElement(AppErrorBoundary,
          { isReloading: true, onReload: () => { window.__reloads++ } }, React.createElement(Exploding, { label: 'reloading' })));

        // The real preload recovery state marks the renderer as reloading.
        window.__mountReloadingMarkdown = () => {
          recoverFromPreloadError(new Event('vite:preloadError'), 'build-reload',
            { getItem: () => null, setItem: () => {} }, () => { window.__autoReloads++ });
          mount('md2-root', React.createElement(MarkdownErrorBoundary, {
            fallbackText: '重载中的原文',
            onReload: () => { window.__reloads++ }
          }, React.createElement(Exploding, { label: 'md2' })));
        };
      `
    },
    bundle: true,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    outfile: join(directory, 'fixture.js'),
    define: { 'process.env.NODE_ENV': '"production"' }
  })
  await writeFile(join(directory, 'index.html'), [
    '<!doctype html><html><head><meta charset="UTF-8">',
    '<style>html,body,#root{width:100%;height:100%;margin:0;background:#0f1011;color:#e8e8e8}</style>',
    '<link rel="stylesheet" href="./fixture.css">',
    '</head><body>',
    startupMarkup,
    '<div id="root"></div>',
    '<div id="startup-root"></div><div id="md-root"></div><div id="app-root"></div>',
    '<div id="reloading-root"></div><div id="md2-root"></div>',
    '<script>',
    'window.__diagnostics = []; window.__reloads = 0; window.__autoReloads = 0; window.__appErrors = 0;',
    'window.__markdownOuterErrors = 0; window.__startupReloads = 0; window.__restarts = 0; window.__explode = true; window.__startupInitError = false; window.__uncaught = [];',
    'window.addEventListener("error", (event) => { window.__uncaught.push(String(event.message || event.error)) });',
    'window.uniagent = { reportDiagnostic: async (issue) => { window.__diagnostics.push(issue) }, onStartupFailed: () => () => {}, restartApp: async () => { window.__restarts++ } };',
    '</script>',
    '<script src="./fixture.js"></script>',
    '</body></html>'
  ].join(''))
  const inspect = `(async () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 30));
    const until = async (condition, timeout = 3000) => {
      const deadline = Date.now() + timeout;
      while (!condition()) {
        if (Date.now() > deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return true;
    };
    const q = (selector, root = document) => root.querySelector(selector);
    const textOf = (selector, root = document) => q(selector, root)?.textContent ?? null;
    const buttons = (selector) => [...document.querySelectorAll(selector)].map((button) => button.textContent);
    const hitAt = (selector) => {
      const target = q(selector);
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { tag: hit?.tagName ?? null, text: hit?.textContent ?? null, isTarget: hit === target, insideStartup: !!(hit && hit.closest('#ua-startup')) };
    };

    // The real boot overlay: CSS applied, animation running, covering the window.
    const startup = q('#ua-startup');
    const startupStyled = await until(() => startup && getComputedStyle(startup).position === 'fixed');
    await flush();
    const startupBefore = {
      exists: !!startup,
      styled: startupStyled,
      hidden: startup.hidden,
      display: getComputedStyle(startup).display,
      zIndex: getComputedStyle(startup).zIndex,
      ariaModal: startup.getAttribute('aria-modal'),
      ariaBusy: startup.getAttribute('aria-busy')
    };

    // A root boundary catches a render error before startup finishes.
    window.__mountStartupBoundary();
    await flush();
    const boundary = q('#startup-root .app-error-boundary');
    const boundaryStyled = await until(() => boundary && getComputedStyle(boundary).zIndex === '10010');
    await flush();
    const startupAfter = {
      styled: boundaryStyled,
      hidden: startup.hidden,
      display: getComputedStyle(startup).display,
      ariaModal: startup.getAttribute('aria-modal'),
      ariaBusy: startup.getAttribute('aria-busy'),
      boundaryZ: boundary ? getComputedStyle(boundary).zIndex : null,
      startupZ: getComputedStyle(startup).zIndex,
      title: textOf('#startup-root .app-error-boundary-title'),
      buttons: buttons('#startup-root .app-error-boundary-actions button')
    };
    const primary = '#startup-root .app-error-boundary-actions .app-error-boundary-primary';
    const hitReleased = hitAt(primary);

    // Even a still-visible boot overlay must never intercept the recovery UI.
    startup.hidden = false;
    await flush();
    const startupVisibleAgain = { hidden: startup.hidden, display: getComputedStyle(startup).display };
    const hitVisible = hitAt(primary);
    q(primary).click();
    await flush();
    const clicks = { reloads: window.__startupReloads };
    startup.hidden = true;

    // Once handed over, a later startup update must not bring the overlay back
    // while the root error boundary is still active.
    window.__updateStartup('阶段更新');
    const afterStageUpdate = { hidden: startup.hidden, display: getComputedStyle(startup).display };
    window.__updateStartup('', true);
    const afterErrorUpdate = {
      hidden: startup.hidden,
      display: getComputedStyle(startup).display,
      ariaModal: startup.getAttribute('aria-modal'),
      title: textOf('#ua-startup-title')
    };

    // Clicking retry hands startup error reporting back to the remounted App.
    // If initialization then fails while the workspace stays inert, the startup
    // error overlay and its restart button must become visible and clickable.
    window.__explode = false;
    window.__startupInitError = true;
    q('#startup-root .app-error-boundary-secondary').click();
    await flush();
    const restartButton = q('#ua-startup-restart');
    const hitRestart = hitAt('#ua-startup-restart');
    restartButton?.click();
    await flush();
    const retryStartupFailure = {
      rootFallback: !!q('#startup-root .app-error-boundary'),
      mainInert: !!q('#startup-workspace')?.inert,
      startupHidden: startup.hidden,
      display: getComputedStyle(startup).display,
      ariaModal: startup.getAttribute('aria-modal'),
      title: textOf('#ua-startup-title'),
      restartHidden: restartButton ? restartButton.hidden : null,
      hitRestart,
      restarts: window.__restarts
    };

    // A second render failure after retry must hide the startup error screen again.
    window.__explode = true;
    window.__startupInitError = false;
    window.__bumpStartupChild();
    await flush();
    const secondCrash = {
      rootFallback: !!q('#startup-root .app-error-boundary'),
      startupHidden: startup.hidden,
      hitPrimary: hitAt(primary)
    };

    window.__unmountStartupBoundary();
    await flush();
    const uncaught = window.__uncaught.slice();

    // ---- MarkdownErrorBoundary: local plain-text degradation only ----
    window.__mountMarkdown();
    await flush();
    const mdFallback = q('#md-root .md-render-fallback');
    const mdBody = mdFallback?.querySelector('.md-render-fallback-body');
    const markdown = {
      sibling: textOf('#sibling'),
      hasFallback: !!mdFallback,
      label: textOf('#md-root .md-render-fallback-label'),
      bodyText: mdBody?.textContent ?? null,
      bodyHtml: mdBody?.innerHTML ?? null,
      injectedScripts: document.querySelectorAll('#md-root script').length,
      pwned: !!window.__pwned,
      buttons: buttons('#md-root .md-render-fallback-button'),
      diagnostics: window.__diagnostics
        .filter((issue) => issue.code === 'markdown_render_error')
        .map((issue) => ({ code: issue.code, message: issue.message, hasStack: !!issue.stack, source: issue.source })),
      outerBoundary: !!q('#md-root .app-error-boundary'),
      outerErrors: window.__markdownOuterErrors
    };

    // New content (resetKey) retries and recovers without a reload.
    window.__explode = false;
    window.__bumpMarkdownRevision();
    await flush();
    const markdownAfterReset = {
      fallback: !!q('#md-root .md-render-fallback'),
      rendered: textOf('#md-root .ok-markdown'),
      sibling: textOf('#sibling')
    };

    // The local retry button recovers after a later failure.
    window.__explode = true;
    window.__bumpMarkdownRevision();
    await flush();
    window.__explode = false;
    q('#md-root .md-render-fallback-button').click();
    await flush();
    const markdownAfterRetry = {
      fallback: !!q('#md-root .md-render-fallback'),
      rendered: textOf('#md-root .ok-markdown'),
      diagnostics: window.__diagnostics.filter((issue) => issue.code === 'markdown_render_error').length
    };

    // The local reload button asks the host to reload (never reloads on its own).
    window.__explode = true;
    window.__bumpMarkdownRevision();
    await flush();
    const reloadsBeforeMarkdownReload = window.__reloads;
    [...document.querySelectorAll('#md-root .md-render-fallback-button')].at(-1).click();
    await flush();
    const markdownReload = { reloads: window.__reloads - reloadsBeforeMarkdownReload };

    // ---- AppErrorBoundary: root fallback instead of unmounting the window ----
    window.__mountApp();
    await flush();
    const appBoundary = q('#app-root .app-error-boundary');
    const app = {
      hasFallback: !!appBoundary,
      role: appBoundary?.getAttribute('role') ?? null,
      title: textOf('#app-root .app-error-boundary-title'),
      text: textOf('#app-root .app-error-boundary-text'),
      detail: textOf('#app-root .app-error-boundary-detail'),
      buttons: buttons('#app-root .app-error-boundary-actions button'),
      onError: window.__appErrors,
      startupHidden: startup.hidden,
      diagnostics: window.__diagnostics
        .filter((issue) => issue.code === 'render_error' && issue.message === 'boom: app')
        .map((issue) => ({ code: issue.code, message: issue.message, hasStack: !!issue.stack, source: issue.source }))
    };

    // Manual retry restores the current view.
    window.__explode = false;
    [...document.querySelectorAll('#app-root .app-error-boundary-actions button')]
      .find((button) => button.textContent === '尝试恢复当前视图').click();
    await flush();
    const appAfterRetry = {
      fallback: !!q('#app-root .app-error-boundary'),
      rendered: textOf('#app-root .ok-app')
    };

    // Reload asks the host (window.location.reload by default) instead of crashing.
    window.__explode = true;
    window.__bumpAppRevision();
    await flush();
    const reloadsBeforeAppReload = window.__reloads;
    [...document.querySelectorAll('#app-root .app-error-boundary-actions button')]
      .find((button) => button.textContent === '重新加载界面').click();
    await flush();
    const appReload = { reloads: window.__reloads - reloadsBeforeAppReload };

    // ---- Reloading states ----
    window.__mountReloadingApp();
    await flush();
    const reloading = {
      title: textOf('#reloading-root .app-error-boundary-title'),
      text: textOf('#reloading-root .app-error-boundary-text'),
      detail: !!q('#reloading-root .app-error-boundary-detail'),
      buttons: buttons('#reloading-root .app-error-boundary-actions button')
    };
    const reloadsBeforeReloadingClick = window.__reloads;
    q('#reloading-root .app-error-boundary-actions button').click();
    await flush();
    reloading.reloads = window.__reloads - reloadsBeforeReloadingClick;

    // The markdown boundary reads the real preload recovery state, not just a prop.
    window.__mountReloadingMarkdown();
    await flush();
    const markdownReloading = {
      label: textOf('#md2-root .md-render-fallback-label'),
      buttons: buttons('#md2-root .md-render-fallback-button'),
      autoReloads: window.__autoReloads
    };
    const reloadsBeforeMarkdownReloadingClick = window.__reloads;
    q('#md2-root .md-render-fallback-button').click();
    await flush();
    markdownReloading.reloads = window.__reloads - reloadsBeforeMarkdownReloadingClick;
    window.__resetPreloadReload();

    return { startupBefore, startupAfter, hitReleased, startupVisibleAgain, hitVisible, clicks, afterStageUpdate, afterErrorUpdate, retryStartupFailure, secondCrash, uncaught, markdown, markdownAfterReset, markdownAfterRetry, markdownReload, app, appAfterRetry, appReload, reloading, markdownReloading };
  })()`
  await writeFile(join(directory, 'main.cjs'), `const {app,BrowserWindow}=require('electron');
    const fs=require('node:fs');app.setPath('userData',${JSON.stringify(join(directory, 'user-data'))});
    app.disableHardwareAcceleration();
    app.whenReady().then(async()=>{app.dock?.hide();
      const window=new BrowserWindow({show:false,width:900,height:700});
      await window.loadFile(${JSON.stringify(join(directory, 'index.html'))});
      await window.webContents.executeJavaScript('new Promise(resolve=>setTimeout(resolve,120))');
      const result=await window.webContents.executeJavaScript(${JSON.stringify(inspect)});
      fs.writeFileSync(${JSON.stringify(resultFile)},JSON.stringify(result));app.quit();
    }).catch(error=>{console.error(error);app.exit(1)});`)
  const require = createRequire(resolve('package.json'))
  await new Promise((resolveExit, reject) => {
    const env = { ...process.env, HOME: directory, UNIAGENT_USER_DATA: join(directory, 'user-data') }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(require('electron'), ['--no-sandbox', join(directory, 'main.cjs')], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-3000) })
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('renderer error boundary fixture timed out')) }, 30000)
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('exit', (code) => {
      clearTimeout(timer)
      code === 0 ? resolveExit() : reject(new Error(`renderer error boundary fixture exited ${code}: ${stderr}`))
    })
  })
  const result = JSON.parse(await readFile(resultFile, 'utf8'))

  // P1 #1: the boot overlay must hand the window over to the recovery UI.
  assert.equal(result.startupBefore.exists, true, 'the real startup overlay markup is loaded outside #root')
  assert.equal(result.startupBefore.styled, true, 'the real startup.css gives the overlay its fixed layer')
  assert.equal(result.startupBefore.hidden, false, 'the overlay is visible while startup is in progress')
  assert.equal(result.startupBefore.display, 'block')
  assert.equal(result.startupBefore.zIndex, '10000')
  assert.equal(result.startupBefore.ariaModal, 'true')
  assert.equal(result.startupBefore.ariaBusy, 'true')

  assert.equal(result.startupAfter.hidden, true, 'a render failure hides the boot overlay')
  assert.equal(result.startupAfter.display, 'none')
  assert.equal(result.startupAfter.ariaModal, 'false')
  assert.equal(result.startupAfter.ariaBusy, 'false')
  assert.equal(result.startupAfter.boundaryZ, '10010', 'the recovery overlay is above the boot overlay')
  assert.equal(result.startupAfter.startupZ, '10000')
  assert.equal(result.startupAfter.styled, true, 'the real styles.css applies the recovery overlay z-index')
  assert.equal(result.startupAfter.title, '界面渲染出现异常')
  assert.deepEqual(result.startupAfter.buttons, ['重新加载界面', '尝试恢复当前视图'])

  assert.equal(result.hitReleased.isTarget, true, 'the released boot overlay no longer covers the recovery button')
  assert.equal(result.hitReleased.insideStartup, false)
  assert.deepEqual(result.startupVisibleAgain, { hidden: false, display: 'block' }, 'the fixture can make the boot overlay visible again')
  assert.equal(result.hitVisible.isTarget, true, 'a still-visible boot overlay must not intercept the recovery button')
  assert.equal(result.hitVisible.insideStartup, false)
  assert.equal(result.clicks.reloads, 1, 'clicking the recovery button triggers the reload callback')
  assert.deepEqual(result.afterStageUpdate, { hidden: true, display: 'none' }, 'later startup stages cannot bring the overlay back')
  assert.equal(result.afterErrorUpdate.hidden, true, 'a startup failure update cannot re-cover the recovery UI')
  assert.equal(result.afterErrorUpdate.display, 'none')
  assert.equal(result.afterErrorUpdate.ariaModal, 'false')
  assert.notEqual(result.afterErrorUpdate.title, '启动异常', 'the startup failure screen stays released while root fallback is visible')
  assert.equal(result.retryStartupFailure.rootFallback, false, 'retrying clears the root error boundary')
  assert.equal(result.retryStartupFailure.mainInert, true, 'the remounted workspace is inert during startup failure')
  assert.equal(result.retryStartupFailure.startupHidden, false, 'startup failure after retry restores the startup error screen')
  assert.equal(result.retryStartupFailure.display, 'block')
  assert.equal(result.retryStartupFailure.ariaModal, 'true')
  assert.equal(result.retryStartupFailure.title, '启动异常')
  assert.equal(result.retryStartupFailure.restartHidden, false, 'the restart button is visible when init fails after retry')
  assert.equal(result.retryStartupFailure.hitRestart?.isTarget, true, 'the restart button is directly clickable')
  assert.equal(result.retryStartupFailure.restarts, 1, 'clicking restart invokes window.uniagent.restartApp')
  assert.equal(result.secondCrash.rootFallback, true, 'a subsequent render crash is still caught by the root boundary')
  assert.equal(result.secondCrash.startupHidden, true, 'a subsequent render crash hides the startup overlay again')
  assert.equal(result.secondCrash.hitPrimary?.isTarget, true, 'the recovery button stays directly clickable after a second crash')
  assert.deepEqual(result.uncaught, [], 'the startup hand-over must not throw')

  // MarkdownErrorBoundary: local plain-text degradation only.
  assert.equal(result.markdown.sibling, '同窗口其它内容', 'the sibling of the failing message keeps rendering')
  assert.equal(result.markdown.hasFallback, true, 'a failing markdown block is caught locally')
  assert.equal(result.markdown.label, '内容渲染异常，已切换为纯文本显示')
  assert.equal(result.markdown.bodyText, '原始 **Markdown** <script>window.__pwned = true</script>', 'the raw text is shown verbatim')
  assert.ok(result.markdown.bodyHtml.includes('&lt;script&gt;'), 'the fallback escapes markup instead of injecting it')
  assert.equal(result.markdown.injectedScripts, 0, 'no markup from the source is executed')
  assert.equal(result.markdown.pwned, false)
  assert.deepEqual(result.markdown.buttons, ['重试', '重新加载'])
  assert.equal(result.markdown.diagnostics.length, 1, 'the failure is reported once')
  assert.deepEqual(
    { code: result.markdown.diagnostics[0].code, message: result.markdown.diagnostics[0].message, hasStack: result.markdown.diagnostics[0].hasStack, source: result.markdown.diagnostics[0].source },
    { code: 'markdown_render_error', message: 'boom: markdown', hasStack: true, source: 'renderer' })
  assert.equal(result.markdown.outerBoundary, false, 'the local fallback keeps the root boundary idle')
  assert.equal(result.markdown.outerErrors, 0, 'a local failure does not reach the root boundary')

  // resetKey (new content) clears the failure automatically.
  assert.deepEqual(result.markdownAfterReset, { fallback: false, rendered: 'rendered markdown', sibling: '同窗口其它内容' })
  assert.deepEqual(result.markdownAfterRetry, { fallback: false, rendered: 'rendered markdown', diagnostics: 1 },
    'retry recovers and the same streaming failure is not reported again')
  assert.equal(result.markdownReload.reloads, 1, 'the local reload button delegates to the host reload')

  // AppErrorBoundary: root fallback instead of unmounting the window.
  assert.equal(result.app.hasFallback, true, 'the root error boundary replaces the tree instead of unmounting it')
  assert.equal(result.app.role, 'alert')
  assert.equal(result.app.title, '界面渲染出现异常')
  assert.equal(result.app.detail, 'boom: app', 'the error message is shown as a hint')
  assert.equal(result.app.startupHidden, true, 'the root boundary also releases the boot overlay')
  assert.deepEqual(result.app.buttons, ['重新加载界面', '尝试恢复当前视图'])
  assert.equal(result.app.onError, 1, 'onError receives the failure once')
  assert.equal(result.app.diagnostics.length, 1)
  assert.deepEqual(
    { code: result.app.diagnostics[0].code, message: result.app.diagnostics[0].message, hasStack: result.app.diagnostics[0].hasStack, source: result.app.diagnostics[0].source },
    { code: 'render_error', message: 'boom: app', hasStack: true, source: 'renderer' })
  assert.deepEqual(result.appAfterRetry, { fallback: false, rendered: 'rendered app' }, 'retry restores the current view')
  assert.equal(result.appReload.reloads, 1, 'reload delegates to the host')

  // A pending preload recovery explains the automatic reload.
  assert.equal(result.reloading.title, '界面资源已更新，正在重新加载…')
  assert.equal(result.reloading.text, '正在加载最新的界面资源，请稍候。')
  assert.equal(result.reloading.detail, false, 'the raw error is not shown while an automatic reload is pending')
  assert.deepEqual(result.reloading.buttons, ['立即重新加载'])
  assert.equal(result.reloading.reloads, 1, 'the pending reload still offers an immediate reload')
  assert.equal(result.markdownReloading.label, '界面资源已更新，正在重新加载…', 'the markdown boundary reads the live preload reload state')
  assert.deepEqual(result.markdownReloading.buttons, ['立即重新加载'])
  assert.equal(result.markdownReloading.autoReloads, 1, 'the stale chunk triggers the one-shot automatic reload')
  assert.equal(result.markdownReloading.reloads, 1)

  console.log('renderer-error-boundary: startup hand-over (real startup.css + startup module), local markdown fallback, root fallback, diagnostics and reload states passed')
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise((resolveExit) => {
      child.once('exit', resolveExit)
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 1000)
      child.once('exit', () => clearTimeout(timer))
    })
  }
  await rm(directory, { recursive: true, force: true })
}
