import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { rendererRuntimePlugin } from './render-event-stream.mjs'

/**
 * Minimal offline DOM harness for component-level tests that need real clicks
 * (SSR cannot open a menu or drag a replay slider). Mirrors the EventStream
 * fixture: an isolated HOME/userData, hidden Electron window, esbuild bundle.
 *
 * `setup` runs before the component mounts, so it can install `window.uniagent`
 * stubs, `window.__componentProps` with callbacks, and event loggers.
 */
export async function renderComponent({
  component,
  props = {},
  setup = '',
  inspect,
  waitMs = 200,
  screenshot,
  buildPlugins = []
}) {
  const root = process.cwd()
  await mkdir(join(root, 'out/test'), { recursive: true })
  if (screenshot) await mkdir(dirname(screenshot.path), { recursive: true })
  const directory = await mkdtemp(join(root, 'out/test/component-dom-'))
  const resultFile = join(directory, 'result.json')
  let child
  try {
    const entrySource = `import React from 'react'; import {createRoot} from 'react-dom/client';
          import {${component.name}} from '${component.path}';
          import './src/renderer/styles.css';
          window.__fixtureErrors = [];
          window.addEventListener('error', event => window.__fixtureErrors.push(event.error?.stack || event.message));
          window.addEventListener('unhandledrejection', event => window.__fixtureErrors.push(String(event.reason)));
          window.__componentProps = ${JSON.stringify(props)};
          ${setup}
          const host = document.getElementById('root');
          const root = createRoot(host);
          const paint = (props) => root.render(React.createElement(${component.name}, props));
          paint(window.__componentProps);
          window.__componentHost = host;
          window.__rerender = (props) => { window.__componentProps = props; paint(props) };`
        await build({
      stdin: {
        contents: entrySource,
        resolveDir: root,
        loader: 'tsx'
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: join(directory, 'renderer.js'),
      plugins: [...buildPlugins, { name: 'offline-startup', setup(builder) {
        builder.onLoad({ filter: /\/src\/renderer\/startup\.ts$/ }, () => ({
          contents: 'export function updateStartup() {} export function enterStartup(onComplete) { onComplete(); return () => {} }', loader: 'js'
        }))
      } }, rendererRuntimePlugin(directory)]
    })
    await writeFile(join(directory, 'index.html'), '<meta charset="UTF-8"><style>html,body{margin:0;height:100%}#root{height:100%;display:flex;flex-direction:column;min-height:0}#root>*{min-height:0}</style><link rel="stylesheet" href="renderer.css"><div id="root"></div><div id="dock"></div><script src="renderer.js"></script>')
    await writeFile(join(directory, 'main.cjs'), `const {app,BrowserWindow}=require('electron');
      const fs=require('node:fs'); app.setPath('userData', ${JSON.stringify(join(directory, 'user-data'))});
      app.disableHardwareAcceleration();
      app.whenReady().then(async()=>{app.dock?.hide();const window=new BrowserWindow({show:false,...${JSON.stringify(screenshot ? { width: screenshot.width, height: screenshot.height } : {})}});
        await window.loadFile(${JSON.stringify(join(directory, 'index.html'))});
        await window.webContents.executeJavaScript('new Promise(resolve=>setTimeout(resolve,${Number(waitMs) || 0}))');
        const markup=await window.webContents.executeJavaScript(${JSON.stringify(inspect || 'document.body.innerHTML')}).catch(async error=>{
          const errors=await window.webContents.executeJavaScript('window.__fixtureErrors');
          throw new Error(error.message+'; renderer errors: '+JSON.stringify(errors));
        });
        if (${JSON.stringify(!!screenshot)}) {
          await window.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
          fs.writeFileSync(${JSON.stringify(screenshot?.path || '')}, (await window.webContents.capturePage()).toPNG());
        }
        fs.writeFileSync(${JSON.stringify(resultFile)},JSON.stringify(markup));app.quit();
      }).catch(error=>{console.error(error);app.exit(1)});`)
    const require = createRequire(resolve(root, 'package.json'))
    await new Promise((resolveExit, reject) => {
      const env = { ...process.env, HOME: directory, UNIAGENT_USER_DATA: join(directory, 'user-data') }
      delete env.ELECTRON_RUN_AS_NODE
      child = spawn(require('electron'), ['--no-sandbox', join(directory, 'main.cjs')], { env, stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000) })
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('component DOM fixture timed out')) }, 30_000)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('exit', code => { clearTimeout(timer); code === 0 ? resolveExit() : reject(new Error(`component DOM fixture exited ${code}: ${stderr}`)) })
    })
    return JSON.parse(await readFile(resultFile, 'utf8'))
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolveExit => {
        child.once('exit', resolveExit)
        child.kill('SIGTERM')
        const timer = setTimeout(() => child.kill('SIGKILL'), 1000)
        child.once('exit', () => clearTimeout(timer))
      })
    }
    await rm(directory, { recursive: true, force: true })
  }
}
