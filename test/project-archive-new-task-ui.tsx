import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

const result = await renderEventStream([], 'idle', 'project-archive-new-task', {
  screenshot: { width: 1280, height: 900, path: 'out/test/project-archive-new-task-ui.png' },
  setup: `
    import {NewTaskPanel} from './src/renderer/components/NewTaskPanel';
    import {emptyNativeCapabilitySnapshot} from './src/shared/nativeCapabilities';
    import {installMarkdownInputDriver} from './test/fixtures/markdown-input-driver.mjs';
    installMarkdownInputDriver();
    localStorage.clear();
    const listeners=new Set(),created=[];
    let projects=[
      {id:'a',name:'默认项目',isDefault:true,primaryDirectory:'/fixture/a',additionalDirectories:[]},
      {id:'p',name:'活跃项目',primaryDirectory:'/fixture/p',additionalDirectories:[]},
      {id:'z',name:'项目 Z',primaryDirectory:'/fixture/z',additionalDirectories:[]}
    ];
    const notifyProjects=()=>{listeners.forEach(listener=>listener());window.dispatchEvent(new Event('uniagent-projects-changed'))};
    window.uniagent=new Proxy({homeDir:'/fixture',
      getPrefs:async()=>({lastAgentId:'codex',lastByAgent:{}}),setPrefs:async(_id,patch)=>({lastAgentId:'codex',lastByAgent:{codex:patch}}),
      getAppSettings:async()=>({defaultTaskWorktree:false}),
      listProjects:async()=>projects.map(project=>({...project})),
      onProjectsChanged:listener=>{listeners.add(listener);return()=>listeners.delete(listener)},
      listRequirements:async()=>[],listPresets:async()=>[],
      getPersonalAssistant:async()=>undefined,
      getRouterSnapshot:async()=>({config:{enabled:false},available:false}),
      getProjectGitInfo:async()=>({canCreateWorktree:false,branches:[]}),
      getNativeCapabilities:async input=>emptyNativeCapabilitySnapshot(input.agentId,input.workdir)
    },{get:(target,key)=>key in target?target[key]:String(key).startsWith('on')?()=>()=>{}:async()=>[]});
    const agent={id:'codex',name:'Codex',adapter:'codex',defaultModel:'model',models:[{id:'model',label:'Model',efforts:[]}],installed:true,capabilities:{modelSelect:true,reasoningEffort:false,permissionModes:[{id:'ask',label:'询问'}]},lifecycle:{availability:'available'}};
    const seed={projectId:'z'};
    const prefill={text:'保留的草稿'};
    const host=document.body.appendChild(document.createElement('div'));host.style.cssText='position:fixed;inset:0';
    const root=createRoot(host);
    root.render(<NewTaskPanel agents={[agent]} enabledAgentIds={['codex']} promptPrefill={prefill} quickCreateSeed={seed} onCreate={async config=>{created.push(config);return {id:'task-'+created.length,config,status:'idle',createdAt:1,title:'Fixture'}}} onCommitCreatedSession={()=>{}}/>);
    window.archiveTaskFixture={host,created,
      archiveZ:()=>{projects=projects.map(project=>project.id==='z'?{...project,archived:true}:project);notifyProjects()},
      restoreZ:()=>{projects=projects.map(project=>project.id==='z'?{...project,archived:false}:project);notifyProjects()}
    };
  `,
  inspect: `(async()=>{
    const f=window.archiveTaskFixture,tick=()=>new Promise(resolve=>setTimeout(resolve,25)),q=selector=>f.host.querySelector(selector),
      alerts=()=>[...f.host.querySelectorAll('[role=alert]')].map(element=>element.textContent.trim()),
      wait=async(predicate,label)=>{for(let index=0;index<160;index++){if(predicate())return;await tick()}throw Error('timeout '+label+': '+f.host.textContent.slice(0,400))};
    await wait(()=>q('.new-task-send-btn')&&q('.project-picker-trigger')&&q('.prompt-input'),'panel');
    const triggerText=()=>q('.project-picker-trigger').textContent.trim();
    const draft=()=>window.__markdownInput.text(q('.prompt-input'));
    const initial={trigger:triggerText(),draft:draft(),disabled:q('.new-task-send-btn').disabled,alerts:alerts()};
    f.archiveZ();
    await wait(()=>alerts().some(text=>text.includes('所选项目已归档')),'archived scope error');
    const afterArchive={trigger:triggerText(),draft:draft(),disabled:q('.new-task-send-btn').disabled,alerts:alerts()};
    const createdBefore=f.created.length;
    q('.new-task-send-btn').click();await tick();await tick();
    const clickBlocked=f.created.length===createdBefore;
    const field=q('.prompt-input');field.focus();
    field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',metaKey:true,bubbles:true,cancelable:true}));
    await tick();await tick();
    const enterBlocked=f.created.length===createdBefore;
    const submitAlerts=alerts();
    q('.project-picker-trigger').click();
    await wait(()=>q('.project-picker-pop [role=option]'),'picker options');
    const optionLabels=[...q('.project-picker-pop').querySelectorAll('[role=option]')].map(element=>element.textContent.trim());
    [...q('.project-picker-pop').querySelectorAll('[role=option]')].find(element=>element.textContent.includes('默认项目')).click();
    await tick();await tick();
    const afterSwitch={trigger:triggerText(),draft:draft(),disabled:q('.new-task-send-btn').disabled,alerts:alerts()};
    q('.new-task-send-btn').click();
    await wait(()=>f.created.length===createdBefore+1,'send after choosing an active project');
    return {initial,afterArchive,clickBlocked,enterBlocked,submitAlerts,optionLabels,afterSwitch,createdProjectId:f.created.at(-1)?.projectId,createdCount:f.created.length};
  })()`
})

assert.equal(result.initial.trigger, '项目 Z', 'the draft starts in the project chosen before it was archived')
assert.equal(result.initial.draft, '保留的草稿')
assert.deepEqual(result.initial.alerts, [], 'no error while the project is still active')
assert.ok(result.afterArchive.trigger.startsWith('项目 Z'), 'an archived selection is preserved instead of silently switching to the default project')
assert.ok(result.afterArchive.trigger.includes('已归档'), 'the picker marks the preserved selection as archived')
assert.ok(!result.afterArchive.trigger.includes('默认项目'))
assert.equal(result.afterArchive.draft, '保留的草稿', 'archiving a project never drops the draft')
assert.equal(result.afterArchive.disabled, true, 'the send button is visibly blocked')
assert.ok(result.afterArchive.alerts.some(text => text.includes('所选项目已归档，请先恢复项目或重新选择')), 'the archived scope error is shown proactively')
assert.equal(result.clickBlocked, true, 'clicking send cannot create a task in the archived project')
assert.equal(result.enterBlocked, true, '⌘⏎ cannot create a task in the archived project')
assert.ok(result.submitAlerts.some(text => text.includes('所选项目已归档')), 'the blocked submit keeps an explicit error')
assert.ok(!result.optionLabels.some(text => text.includes('项目 Z')), 'the archived project is no longer selectable')
assert.ok(result.afterSwitch.trigger.startsWith('默认项目'), 'an explicit user choice switches the project')
assert.ok(!result.afterSwitch.trigger.includes('已归档'))
assert.equal(result.afterSwitch.draft, '保留的草稿')
assert.equal(result.afterSwitch.disabled, false)
assert.deepEqual(result.afterSwitch.alerts, [], 'choosing an active project clears the archived error')
assert.equal(result.createdProjectId, 'a', 'the eventual submission goes where the user explicitly selected')
assert.equal(result.createdCount, 1)
console.log('PASS archived-project draft: selection preserved, proactive error, click/⌘⏎ blocked, explicit switch required, draft intact')
