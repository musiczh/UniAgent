import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

// The router page renders its own router conversation. It must report that
// transcript so its stream stays on the real-time window instead of being
// throttled as a background session (and must clear it when the session changes).
const result = await renderEventStream([], 'idle', 'router-visible-session-ui', {
  setup: `
    import {RouterPanel} from './src/renderer/components/RouterPanel';
    import {mergeSessionEvent} from './src/renderer/App';
    const config={enabled:true,agentId:'deepseek',model:'flash',version:1};
    const agent={id:'deepseek',name:'DeepSeek Harness',adapter:'deepseek',installed:true,models:[{id:'flash',label:'Flash',efforts:[]}],capabilities:{auxiliarySystemPrompt:true,protocol:'web',permissionModes:[]},lifecycle:{availability:'available'}};
    const routerChanges=new Set();
    let current={id:'router-a',title:'RouterAgent',status:'idle',createdAt:1,config:{agentId:'deepseek',model:'flash',managedPurpose:'router',workdir:'/fixture'}};
    // A request whose own transcript differs from the session currently listed:
    // opening its conversation shows another transcript (the reviewer's case).
    const requests=[{requestId:'needs-input-request',routerSessionId:'router-history',prompt:'待确认输入',scope:{kind:'global'},config,version:2,state:'needs_input',delivery:'queued',createdAt:2,updatedAt:2}];
    const changed=()=>routerChanges.forEach(cb=>cb());
    const message=id=>({sessionId:id,seq:0,ts:1,type:'user_message',payload:{text:'会话 '+id}});
    const visible=[];
    window.uniagent=new Proxy({getRouterSnapshot:async()=>({config,available:true,sessionId:current.id,requests}),
      getRouterReview:async requestId=>({request:{requestId},revision:0,attempts:[],feedbackHistory:[]}),
      getEvents:async id=>[message(id)],
      getRouterConversation:async id=>({sessionId:id,events:[message(id)]}),
      onRouterChanged:cb=>{routerChanges.add(cb);return()=>routerChanges.delete(cb)},onEvent:()=>()=>{},getPrefs:async()=>({lastByAgent:{}}),
      openRouter:async()=>({...current})},
      {get:(target,key)=>key in target?target[key]:String(key).startsWith('on')?()=>()=>{}:async()=>[]});
    const host=document.body.appendChild(document.createElement('div'));host.className='session-view';host.style.height='800px';
    const root=createRoot(host);
    root.render(React.createElement(RouterPanel,{agents:[agent],onOpenTask:()=>{},onSettings:()=>{},mergeEvent:mergeSessionEvent,onVisibleSession:id=>visible.push(id)}));
    window.routerVisible={host,visible,switchTo:id=>{current={...current,id,createdAt:current.createdAt+1};changed()}};
  `,
  inspect: `(async()=>{
    const f=window.routerVisible,tick=()=>new Promise(resolve=>setTimeout(resolve,10)),wait=async check=>{for(let i=0;i<150;i++){if(check())return;await tick()}throw Error('Router visibility timeout: '+JSON.stringify(f.visible)+' / '+f.host.textContent)};
    await wait(()=>f.host.textContent.includes('会话 router-a'));
    await wait(()=>f.visible.includes('router-a'));
    if(f.visible.at(-1)!=='router-a')throw Error('router transcript not reported: '+JSON.stringify(f.visible));
    f.switchTo('router-b');
    await wait(()=>f.host.textContent.includes('会话 router-b'));
    await wait(()=>f.visible.at(-1)==='router-b');
    // Opening the pending request's conversation displays its own transcript; the
    // reported real-time window must follow the detail, not the listed session.
    const viewButton=f.host.querySelector('[aria-label="查看 RouterAgent 会话"]');
    if(!viewButton)throw Error('no view-conversation button: '+[...f.host.querySelectorAll('button')].map(b=>b.getAttribute('aria-label')).join(','));
    viewButton.click();
    await wait(()=>f.host.querySelector('[data-router-detail]'));
    await wait(()=>f.visible.at(-1)==='router-history');
    f.host.querySelector('[aria-label="返回分配列表"]').click();
    await wait(()=>!f.host.querySelector('[data-router-detail]'));
    await wait(()=>f.visible.at(-1)==='router-b');
    return 'router-visible-session-ui: '+JSON.stringify(f.visible);
  })()`,
})
console.log(result || 'router-visible-session-ui: router transcript reported for streaming visibility')
