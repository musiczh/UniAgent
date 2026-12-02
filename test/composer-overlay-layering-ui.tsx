import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

/**
 * The composer status bar opens its run-config menu upward and the model entry
 * expands a wide submenu to the right. At common column widths that submenu
 * covers the circular send button, which the status bar deliberately raises
 * (z-index 51) above the context-meter panel. Menus are transient overlays and
 * must outrank that action layer; otherwise the send button paints through the
 * option list and swallows clicks on the model rows underneath it.
 *
 * This fixture reproduces the overlap with the real Composer + styles.css and
 * hit-tests the covered point, so a regression fails on paint order rather than
 * on a CSS declaration.
 */
const models = ['Seed-Evolving', 'Seed-2.1-Pro-0915', 'Seed-2.1-Turbo', 'DeepSeek-V4.1-Flash',
  'GLM-5.4', 'GPT-6.2-Sol', 'GPT-6.1-Sol', 'GPT-6-Astra', 'GPT-5.6-Sol']
  .map((label, index) => ({ id: `m${index}`, label, efforts: ['low', 'high', 'xhigh'], loadPercent: 20 + index }))

const ui = await renderEventStream([], 'idle', 'composer-overlay-layering', {
  screenshot: { width: 1280, height: 820, path: 'out/test/composer-overlay-layering.png' },
  setup: `
    import {Composer} from './src/renderer/components/Composer';
    import {agentForSession} from './src/shared/types';
    import {emptyNativeCapabilitySnapshot} from './src/shared/nativeCapabilities';
    const models=${JSON.stringify(models)};
    const contract={models,currentModelId:'m6',
      permissionModes:[{id:'full',label:'完全放开'}],commands:[],collaborationModes:['default']};
    window.uniagent=new Proxy({homeDir:'/fixture',getPrefs:async()=>({lastByAgent:{}})},
      {get:(target,key)=>key in target?target[key]:String(key).startsWith('on')?()=>()=>{}:async()=>[]});
    window.overlayConfigs=[];
    const host=document.body.appendChild(document.createElement('div'));
    host.className='session-view';
    host.style.cssText='position:fixed;left:0;right:0;bottom:0;height:420px;--conversation-column-width:640px';
    createRoot(host).render(<Composer sessionId="composer-overlay-layering" status="idle"
      config={{agentId:'traex',model:'m6',effort:'xhigh',permissionMode:'full',workdir:'/fixture'}}
      agent={agentForSession({id:'traex',name:'TraeX',adapter:'traex',installed:true,models,
        capabilities:{modelSelect:true,reasoningEffort:true,permissionModes:[{id:'full',label:'完全放开'}]}}, {agentContract:contract})}
      queue={[]} capabilities={emptyNativeCapabilitySnapshot('traex','/fixture')} capabilitiesReady={true} contextUsed={0}
      onSend={()=>{}} onForceSend={()=>{}} onInterrupt={()=>{}}
      onUpdateConfig={patch=>window.overlayConfigs.push(patch)} onSetCollaborationMode={()=>{}}
      onRunNativeAction={()=>{}} onDequeue={()=>{}} onPromoteQueue={()=>{}} onEditQueueItem={()=>{}}
      onCompact={async()=>{}} canCompact={false} compacting={false}/>);
  `,
  inspect: `(async()=>{
    const tick=()=>new Promise(resolve=>setTimeout(resolve,40));
    const wait=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await tick()}throw Error('composer overlay fixture timeout: '+document.body.textContent)};
    await wait(()=>document.querySelector('.sb-agent > summary'));
    document.querySelector('.sb-agent > summary').click();await tick();
    [...document.querySelectorAll('.sb-sub-entry')].find(row=>row.querySelector('.sb-entry-body')?.firstChild?.textContent.trim()==='模型').click();
    await wait(()=>document.querySelector('.sb-sub-menu'));
    await tick();await tick();
    const menu=document.querySelector('.sb-sub-menu'),send=document.querySelector('.composer-send-btn'),popover=document.querySelector('.sb-agent .sb-menu-pop');
    const rect=element=>{const box=element.getBoundingClientRect();return {left:box.left,top:box.top,right:box.right,bottom:box.bottom,width:box.width,height:box.height}};
    const m=rect(menu),s=rect(send);
    const covered=Math.min(m.right,s.right)-Math.max(m.left,s.left);
    const coveredHeight=Math.min(m.bottom,s.bottom)-Math.max(m.top,s.top);
    const overlapArea=Math.max(0,covered)*Math.max(0,coveredHeight);
    // Sample the middle of the real intersection: by construction it is inside both
    // the option list and the send button, so the hit test is meaningful even when
    // only a sliver of the button is covered.
    const point={x:(Math.max(m.left,s.left)+Math.min(m.right,s.right))/2,y:(Math.max(m.top,s.top)+Math.min(m.bottom,s.bottom))/2};
    const hit=document.elementFromPoint(point.x,point.y);
    const before=window.overlayConfigs.length;
    document.elementFromPoint(point.x,point.y)?.closest('button')?.click();await tick();
    return {menu:m,send:s,popover:rect(popover),overlapArea,point,
      hit:hit?{tag:hit.tagName,className:String(hit.className),insideMenu:!!hit.closest('.sb-sub-menu'),insideSend:!!hit.closest('.composer-send-btn')}:null,
      modelChanged:window.overlayConfigs.length>before?window.overlayConfigs.at(-1).model:null,
      loadBadges:menu.querySelectorAll('.mp-load').length,
      zIndex:{send:getComputedStyle(send).zIndex,menu:getComputedStyle(menu).zIndex,popover:getComputedStyle(popover).zIndex},
      errors:window.__fixtureErrors};
  })()`
})

assert.ok(ui.overlapArea > 0, `fixture layout must place the open model list over the send button (area ${ui.overlapArea})`)
assert.equal(ui.hit?.insideMenu, true, 'the open model list must paint above the composer send button')
assert.equal(ui.hit?.insideSend, false, 'the send button must not punch through the open model list')
assert.ok(ui.loadBadges > 0, 'the fixture must render the provider load badges shown in the reported screenshot')
assert.match(String(ui.modelChanged), /^m[0-8]$/, 'a click on the covered model row must select that model instead of hitting the send button')
assert.ok(Number(ui.zIndex.popover) > Number(ui.zIndex.send), 'the status-bar popover must outrank the raised send button')
assert.deepEqual(ui.errors, [])
console.log('PASS composer status-bar menus paint above the raised send button and stay clickable')
