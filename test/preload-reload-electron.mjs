import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { build } from 'esbuild'

// Real Electron fixture for the stale-chunk recovery path. The page runs the
// real `preloadRecovery` module: a missing lazy chunk dispatches Vite's
// cancelable `vite:preloadError`, the original rejection must survive, the
// one-shot recovery reload must load the updated entry page, and every other
// navigation must stay blocked.
const root = await mkdtemp(resolve('out/test/preload-reload-'))
const html = (entry) => `<!doctype html><meta charset="UTF-8"><div id="root">${entry}</div><script type="module" src="./${entry}.js"></script>`
const pageSource = ({ chunk, lazy, boots }) => `
  import { recoverFromPreloadError } from './src/renderer/preloadRecovery'

  window.addEventListener('vite:preloadError', (event) => {
    recoverFromPreloadError(event, import.meta.url)
  })

  const boots = (Number(sessionStorage.getItem('ua-test-boots')) || 0) + 1
  sessionStorage.setItem('ua-test-boots', String(boots))
  window.__boots = boots
  window.__boot = Math.random()
  window.__chunk = '${chunk}'

  // Vite 5 __vitePreload: a failed dynamic import dispatches a cancelable
  // vite:preloadError and keeps rejecting unless a listener prevents it.
  const vitePreload = (load) => load().catch((error) => {
    const event = new Event('vite:preloadError', { cancelable: true })
    event.payload = error
    window.dispatchEvent(event)
    window.__preloadPrevented = event.defaultPrevented
    if (event.defaultPrevented) return undefined
    throw error
  })

  ${boots}

  window.__loadLazy = () => vitePreload(() => import('./${lazy}'))
    .then((module) => module.default)
    .catch((error) => {
      const failure = {
        isError: error instanceof Error,
        name: error && error.name,
        message: String((error && error.message) || error),
        prevented: window.__preloadPrevented === true,
        undefinedModule: error === undefined || /Cannot read properties of undefined/.test(String((error && error.message) || ''))
      }
      try { sessionStorage.setItem('ua-test-lazy-failure', JSON.stringify(failure)) } catch {}
      window.__lazyFailure = failure
      throw error
    })
`
const v1Boot = `
  // app-v1: the stale build entry.
`
const v2Boot = `
  let previous = null
  try { previous = JSON.parse(sessionStorage.getItem('ua-test-lazy-failure') || 'null') } catch {}
  window.__previousLazyRejection = previous
  window.__recoveryMarker = sessionStorage.getItem('ua-preload-reload')
  window.__loadLazyV2 = () => import('./${'lazy-v2.js'}').then((module) => module.default)
`
let child
try {
  await mkdir(join(root, 'renderer'))
  // The old build's lazy chunk exists first and disappears with the old build.
  await writeFile(join(root, 'renderer/lazy-v1.js'), "export default 'lazy-v1'")
  await writeFile(join(root, 'renderer/lazy-v2.js'), "export default 'lazy-v2'")
  await writeFile(join(root, 'renderer/other.html'), '<!doctype html><div id="root">other</div>')
  const bundlePage = (name, source, lazy) => build({
    stdin: { resolveDir: process.cwd(), loader: 'ts', contents: source },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    outfile: join(root, 'renderer', `${name}.js`),
    // Keep the dynamic chunk a real separate module request so deleting it on
    // disk produces the same failure as a stale build.
    plugins: [{
      name: `external-${lazy}`,
      setup(builder) {
        builder.onResolve({ filter: new RegExp(lazy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') },
          () => ({ path: `./${lazy}`, external: true }))
      }
    }]
  })
  await bundlePage('app-v1', pageSource({ chunk: 'app-v1', lazy: 'lazy-v1.js', boots: v1Boot }), 'lazy-v1.js')
  await bundlePage('app-v2', pageSource({ chunk: 'app-v2', lazy: 'lazy-v2.js', boots: v2Boot }), 'lazy-v2.js')
  await writeFile(join(root, 'renderer/index.html'), html('app-v1'))
  await writeFile(join(root, 'index-v2.html'), html('app-v2'))

  await build({ stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
    import assert from 'node:assert/strict';
    import {app,BrowserWindow} from 'electron';
    import {join} from 'node:path';
    import {readFile,rm,writeFile} from 'node:fs/promises';
    import {pathToFileURL} from 'node:url';
    import {installExternalNavigation} from './src/main/externalNavigation';
    const root=${JSON.stringify(root)};
    app.setPath('userData',join(root,'user-data')); app.disableHardwareAcceleration();
    // Destroying the negative-control window must never end the fixture early.
    app.on('window-all-closed',()=>{});
    const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    void app.whenReady().then(async()=>{ app.dock?.hide();
      const indexFile=join(root,'renderer/index.html');
      const indexUrl=pathToFileURL(indexFile).href;
      const otherUrl=pathToFileURL(join(root,'renderer/other.html')).href;
      const appV1Url=pathToFileURL(join(root,'renderer/app-v1.js')).href;

      // Negative control: without the allowlist the renderer reload is still
      // cancelled, which is the original black-screen bug.
      const blocked=new BrowserWindow({show:false,width:480,height:320});
      installExternalNavigation(blocked.webContents,()=>{});
      await blocked.loadFile(indexFile);
      const blockedBoot=await blocked.webContents.executeJavaScript('String(window.__boot)');
      await blocked.webContents.executeJavaScript('window.location.reload()').catch(()=>{});
      await delay(600);
      assert.equal(await blocked.webContents.executeJavaScript('String(window.__boot)'),blockedBoot,'without allowedReloadUrls a renderer reload is still cancelled');
      assert.equal(blocked.webContents.getURL(),indexUrl);
      blocked.destroy();

      const opened=[], failures=[];
      let finishes=0;
      const win=new BrowserWindow({show:false,width:480,height:320});
      installExternalNavigation(win.webContents,url=>{opened.push(url)},{allowedReloadUrls:[indexUrl]});
      win.webContents.on('did-fail-load',(_event,code,description,url)=>failures.push({code,description,url}));
      win.webContents.on('did-finish-load',()=>{finishes++});
      await win.loadFile(indexFile);
      const bootBefore=await win.webContents.executeJavaScript('String(window.__boot)');
      assert.equal(await win.webContents.executeJavaScript('window.__chunk'),'app-v1');
      assert.equal(await win.webContents.executeJavaScript('window.__boots'),1);

      // The stale build's lazy chunk disappears while the disk entry page now
      // points at the updated build.
      await rm(join(root,'renderer/lazy-v1.js'));
      await writeFile(indexFile,await readFile(join(root,'index-v2.html')));
      const reloadFinished=new Promise((resolveFinished,rejectFinished)=>{
        const timer=setTimeout(()=>rejectFinished(new Error('the stale-chunk reload never finished')),8000);
        win.webContents.once('did-finish-load',()=>{clearTimeout(timer);resolveFinished()});
      });
      const lazyOutcome=await Promise.race([
        win.webContents.executeJavaScript('window.__loadLazy()').then(()=>'resolved',()=>'rejected'),
        delay(3000).then(()=>'timeout')
      ]);
      assert.equal(lazyOutcome,'rejected','the missing lazy chunk must stay rejected (no prevented preload error)');
      await reloadFinished;

      const reloaded=await win.webContents.executeJavaScript('(async () => ({ chunk: window.__chunk, boots: window.__boots, boot: String(window.__boot), marker: window.__recoveryMarker, previous: window.__previousLazyRejection, lazyV2: await window.__loadLazyV2() }))()');
      assert.equal(reloaded.chunk,'app-v2','the reload must load the updated index.html and its new entry chunk');
      assert.notEqual(reloaded.boot,bootBefore,'the renderer reload must actually run');
      assert.equal(reloaded.boots,2,'exactly one automatic recovery reload');
      assert.equal(finishes,2,'the initial load plus exactly one recovery reload');
      assert.equal(reloaded.marker,appV1Url,'the recovery marker records the failed build entry');
      assert.equal(reloaded.previous && reloaded.previous.isError,true,'the failed dynamic import stays an Error');
      assert.match(String(reloaded.previous && reloaded.previous.message),/dynamically imported module/,'the original import failure is preserved');
      assert.equal(reloaded.previous && reloaded.previous.undefinedModule,false,'the failure must not collapse into "Cannot read properties of undefined"');
      assert.equal(reloaded.previous && reloaded.previous.prevented,false,'the preload error must not be prevented, or Vite resolves undefined');
      assert.equal(reloaded.lazyV2,'lazy-v2','the new build loads its own lazy chunk');
      assert.deepEqual(failures,[],'the reload must not fail to load');
      assert.deepEqual(opened,[],'a reload is never handed to the OS');

      // Every other navigation is still blocked, including another file:// page.
      await win.webContents.executeJavaScript('window.location.href='+JSON.stringify(otherUrl)).catch(()=>{});
      await delay(600);
      assert.equal(win.webContents.getURL(),indexUrl,'another file:// path must stay blocked');
      assert.equal(await win.webContents.executeJavaScript('window.__chunk'),'app-v2');
      await win.webContents.executeJavaScript('window.location.href="https://example.com/blocked"').catch(()=>{});
      await delay(600);
      assert.equal(win.webContents.getURL(),indexUrl,'external navigation must stay blocked inside the window');
      assert.deepEqual(opened,['https://example.com/blocked'],'a blocked external URL only reaches the OS opener');
      assert.equal(win.webContents.isDestroyed(),false,'blocked navigation must not destroy the window');
      win.destroy();
      console.log('preload reload: missing lazy chunk kept its original rejection (no prevented preload error, no undefined module), the one-shot recovery reload loaded the updated entry page and its new lazy chunk, and other file:// / external navigation stayed blocked');
      app.quit();
    }).catch(error=>{console.error(error);app.exit(1)});
  ` }, bundle: true, platform: 'node', format: 'esm', external: ['electron'], outfile: join(root, 'fixture.mjs') })

  const require = createRequire(import.meta.url)
  await new Promise((resolveExit, reject) => {
    const env = { ...process.env, HOME: root, UNIAGENT_USER_DATA: join(root, 'user-data') }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(require('electron'), [join(root, 'fixture.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error('preload reload fixture timed out: ' + (stdout + stderr).slice(-2000)))
    }, 45000)
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    // Wait for `close` so stdout/stderr are fully flushed before asserting.
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error('preload reload fixture exited with ' + (code ?? signal) + '\n' + (stdout + stderr).slice(-3000)))
        return
      }
      // No fallback marker: the complete assertion chain must have run.
      const marker = stdout.split('\n').find((line) => line.startsWith('preload reload: '))
      if (!marker) {
        reject(new Error('preload reload fixture exited without printing its complete pass marker\nstdout:\n' + stdout + '\nstderr:\n' + stderr))
        return
      }
      console.log(marker + ' [' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's]')
      resolveExit()
    })
  })
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
  await rm(root, { recursive: true, force: true })
}
