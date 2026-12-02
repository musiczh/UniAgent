import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

const result = await renderEventStream([], 'idle', 'requirement-task-counts-ui', {
  screenshot: { width: 1024, height: 640, path: 'out/test/requirement-task-counts-ui.png' },
  setup: `
    import {useState} from 'react';
    import {SpaceRequirementNavigation} from './src/renderer/components/WorkspaceBrowser';
    import {BROWSER_EXPANDED_KEY} from './src/renderer/scopeBrowser';
    localStorage.clear();localStorage.setItem(BROWSER_EXPANDED_KEY,JSON.stringify(['owner']));
    const sessions=[{id:'run',title:'运行任务',status:'running',createdAt:1,config:{agentId:'codex',projectId:'exec',requirementId:'r'}},{id:'done',title:'已回复任务',status:'completed',createdAt:1,config:{agentId:'codex',projectId:'owner',requirementId:'r'}},{id:'direct',title:'直属任务',status:'completed',createdAt:1,config:{agentId:'codex',projectId:'owner'}}];
    const data={projects:[{id:'owner',name:'主空间',isDefault:true},{id:'exec',name:'执行空间'}],projectsLoading:false,projectsError:'',requirements:[{id:'r',name:'DeepSeek superAgent',projectId:'owner',status:'active'}],requirementsEnabled:true,requirementsLoading:false,requirementsError:''};
    const host=document.body.appendChild(document.createElement('aside'));host.className='sidebar';host.style.cssText='position:fixed;left:20px;top:20px;width:300px;min-width:0;height:600px';
    const opened=[],created=[];
    function Fixture(){const [props,setProps]=useState({sessions,status:{},pending:{},unread:{done:'main'},location:{kind:'requirement',id:'r'}});window.updateCounts=patch=>setProps(current=>({...current,...patch}));return <SpaceRequirementNavigation data={data} {...props} onNavigate={value=>opened.push(value)} onCreate={value=>created.push(value)}/>;}
    const root=createRoot(host);root.render(<Fixture/>);window.countsFixture={host,sessions,opened,created,root};
  `,
  inspect: `(async()=>{
    const f=window.countsFixture,tick=()=>new Promise(r=>setTimeout(r,25));
    const wait=async(p,label)=>{for(let i=0;i<100;i++){if(p())return;await tick()}throw Error(label+': '+f.host.innerHTML)};
    const row=()=>f.host.querySelector('.scope-nav-row.requirement');
    const projectRows=()=>[...f.host.querySelectorAll('.scope-navigation .scope-nav-row:not(.requirement)')];
    const projectBadges=()=>projectRows().flatMap(item=>[...item.querySelectorAll('.scope-badge')].map(el=>({text:el.textContent.trim(),kind:el.dataset.taskCount||null,waiting:el.classList.contains('waiting')})));
    const badges=()=>[...row().querySelectorAll('[data-task-count]')].map(el=>({kind:el.dataset.taskCount,count:el.textContent.trim(),label:el.getAttribute('aria-label'),green:el.classList.contains('result')}));
    const resultBadge=()=>{
      const el=row().querySelector('.scope-badge.result'),digit=el?.querySelector('b');
      const box=el?.getBoundingClientRect(),text=digit?.getBoundingClientRect();
      return {text:el?.textContent,label:el?.getAttribute('aria-label'),title:el?.getAttribute('title'),color:el?getComputedStyle(el).color:null,
        background:el?getComputedStyle(el).backgroundColor:null,width:box?.width,height:box?.height,radius:el?getComputedStyle(el).borderRadius:null,
        graphic:!!el?.querySelector('svg'),inside:!!box&&!!text&&text.left>=box.left&&text.right<=box.right&&text.top>=box.top&&text.bottom<=box.bottom,
        stationary:!!digit&&[el,digit].every(node=>getComputedStyle(node).animationName==='none'&&getComputedStyle(node).transform==='none')};
    };
    const describedBy=()=>{const button=row().querySelector('.scope-nav-name'),id=button.getAttribute('aria-describedby'),node=id?document.getElementById(id):null;const box=node?.getBoundingClientRect();return {id,text:node?.textContent??null,hidden:!!box&&box.width<=1&&getComputedStyle(node).position==='absolute'}};
    await wait(()=>row(),'navigation');
    const initial=badges(),initialResult=resultBadge(),initialDescription=describedBy();
    const height=row().getBoundingClientRect().height;
    const initialProjectBadges=projectBadges(),projectNames=projectRows().map(item=>item.querySelector('.scope-nav-name').textContent.trim());
    window.updateCounts({unread:{done:'main',direct:'main'}});await tick();
    const directProjectBadges=projectBadges(),directRequirementBadges=badges();
    window.updateCounts({unread:{done:'main'}});await tick();
    window.updateCounts({unread:{done:'main',run:'side'}});await tick();
    const mixed=badges(),mixedResult=resultBadge(),mixedDescription=describedBy(),runningAnimation=getComputedStyle(row().querySelector('.ring-arc')).animationName;
    document.documentElement.dataset.colorTheme='ui-paper';await tick();const lightResult=resultBadge();
    delete document.documentElement.dataset.colorTheme;
    window.updateCounts({unread:{done:'side'}});await tick();const progressOnly=badges();
    window.updateCounts({unread:{done:'main'}});await tick();
    row().querySelector('.scope-nav-name').click();await tick();const afterRead=badges();
    window.updateCounts({unread:{}});await tick();const afterViewed=badges(),viewedDescription=describedBy();
    window.updateCounts({unread:{done:'main'}});await tick();const afterUnread=badges();
    window.updateCounts({status:{run:'completed'},unread:{done:'main',run:'main'}});await tick();const ended=badges(),endedResult=resultBadge();
    const standby={phase:'standby',version:1,awaitingAcceptance:false,updatedAt:1};
    window.updateCounts({sessions:f.sessions.map(s=>({...s,status:'completed',taskState:standby})),status:{},unread:{}});await tick();const deferred=badges();
    const verifying={phase:'verifying',version:1,awaitingAcceptance:false,updatedAt:1};
    window.updateCounts({sessions:f.sessions.map(s=>({...s,status:'completed',taskState:verifying})),status:{},unread:{done:'main'}});await tick();const verifyingCounts=badges();
    window.updateCounts({sessions:f.sessions.map(s=>({...s,archived:true})),status:{}});await tick();const archived=badges(),archivedDescription=describedBy();
    window.updateCounts({sessions:f.sessions,status:{run:'awaiting-approval'},pending:{run:true},unread:{done:'main',run:'main'}});await tick();
    const blocked={badges:badges(),waiting:row().querySelector('.scope-badge.waiting')?.textContent,graphic:!!row().querySelector('.scope-badge.waiting svg'),color:getComputedStyle(row().querySelector('.scope-badge.waiting')).color};
    window.updateCounts({status:{run:'running'},pending:{}});await tick();const resumed=badges();
    window.updateCounts({unread:{done:'main',run:'side'}});await tick();
    const layout=[];
    for(const width of [220,300,380]){f.host.style.width=width+'px';await tick();const bounds=row().getBoundingClientRect();layout.push({width,overflow:row().scrollWidth>row().clientWidth,height:bounds.height,icons:[...row().querySelectorAll('[data-task-count]')].map(el=>{const numeral=el.querySelector('b')||el,icon=el.getBoundingClientRect(),digit=numeral.getBoundingClientRect();return {inside:digit.left>=icon.left&&digit.right<=icon.right&&digit.top>=icon.top&&digit.bottom<=icon.bottom,stationary:getComputedStyle(numeral).animationName==='none'}})});}
    f.host.style.width='300px';
    const many=Array.from({length:24},(_,i)=>({...f.sessions[i<12?0:1],id:'many-'+i}));window.updateCounts({sessions:many,status:{},unread:Object.fromEntries(many.slice(12).map(s=>[s.id,'main']))});await tick();const twoDigits=badges();
    const twoDigitInside=[...row().querySelectorAll('[data-task-count]')].every(el=>{const icon=el.getBoundingClientRect(),digit=el.querySelector('b').getBoundingClientRect();return digit.left>=icon.left&&digit.right<=icon.right});
    const acceptanceMain=Object.fromEntries(many.slice(12).map(s=>[s.id,'main'])),runningSide=Object.fromEntries(many.slice(0,12).map(s=>[s.id,'side']));
    window.updateCounts({unread:{...acceptanceMain,...runningSide}});await tick();const multiProgress=resultBadge();
    const plus=row().querySelector('.scope-quick-create');
    const defaultPlus=getComputedStyle(plus).opacity;
    plus.click();await tick();
    const afterPlus=row().getBoundingClientRect();
    window.updateCounts({sessions:f.sessions,unread:{run:'side',done:'main'}});await tick();
    return {initial,initialResult,initialDescription,initialProjectBadges,projectNames,directProjectBadges,directRequirementBadges,mixed,mixedResult,mixedDescription,runningAnimation,lightResult,progressOnly,afterRead,afterViewed,viewedDescription,afterUnread,ended,endedResult,deferred,verifyingCounts,archived,archivedDescription,blocked,resumed,layout,twoDigits,twoDigitInside,multiProgress,defaultPlus,stablePlus:afterPlus.height===height,opened:f.opened,created:f.created};
  })()`
})

const running = { kind: 'running', count: '1', label: '1 个任务运行中', green: false }
const acceptanceOnly = { kind: 'result', count: '1', label: '1 个任务待验收', green: true }
const mixedResults = { kind: 'result', count: '2', label: '1 个任务待验收，1 个任务有新进展', green: true }
assert.deepEqual(result.initial, [running, acceptanceOnly], '运行中的任务用蓝环，已完成待验收并入唯一绿色数字')
assert.deepEqual(result.initialProjectBadges, [], '需求任务的结果不再给项目行数字')
assert.deepEqual(result.projectNames, ['主空间', '执行空间'])
assert.deepEqual(result.directRequirementBadges, result.initial, '项目直属任务的结果不会混进需求行')
assert.deepEqual(result.directProjectBadges, [{ text: '1', kind: null, waiting: false }], '项目行只统计项目直属任务的进展')
assert.equal(result.initialResult.color, 'rgb(63, 185, 80)', '待验收使用与项目一致的绿色')
assert.equal(result.initialResult.background, 'rgba(63, 185, 80, 0.13)', '绿色使用与项目一致的浅底色')
assert.equal(result.initialResult.height, 16, '绿色数字沿用项目角标的紧凑高度')
assert.equal(result.initialResult.width, 16, '单个数字收起为 16px')
assert.equal(result.initialResult.radius, '4px', '绿色数字沿用项目的圆角')
assert.equal(result.initialResult.graphic, false, '待验收不再显示黄色剪贴板图标')
assert.equal(result.initialResult.text, '1')
assert.equal(result.initialResult.label, '1 个任务待验收')
assert.equal(result.initialResult.title, result.initialResult.label)
assert.equal(result.initialDescription.id, 'requirement-badges-r', '需求按钮通过 aria-describedby 关联角标摘要')
assert.equal(result.initialDescription.text, '1 个任务运行中；1 个任务待验收', '键盘聚焦需求按钮时能读到运行中与待验收数量')
assert.equal(result.initialDescription.hidden, true, '摘要不影响视觉布局')
assert.ok(result.initialResult.inside && result.initialResult.stationary, '数字贴合角标且无动画')
assert.deepEqual(result.mixed, [running, mixedResults], '待验收与新进展合并为一个绿色数字')
assert.equal(result.mixedResult.text, '2')
assert.equal(result.mixedDescription.text, '1 个任务运行中；1 个任务待验收，1 个任务有新进展', '混合状态的摘要分别说明待验收与新进展')
assert.ok(result.mixedResult.inside && result.mixedResult.stationary)
assert.equal(result.runningAnimation, 'requirement-count-spin', '运行中蓝环保留原动画')
assert.equal(result.lightResult.color, 'rgb(42, 110, 63)', '绿色数字跟随浅色主题')
assert.ok(result.lightResult.inside && result.lightResult.stationary)
assert.deepEqual(result.progressOnly, [running, { kind: 'result', count: '1', label: '1 项任务有新进展', green: true }], '只有新进展时仍显示一个绿色数字')
assert.deepEqual(result.afterRead, result.initial, '打开需求不清除它的结果提醒')
assert.deepEqual(result.afterViewed, [running], '看完结果后只留下运行中的蓝环')
assert.equal(result.viewedDescription.text, '1 个任务运行中', '结果查看后摘要只保留运行中数量')
assert.deepEqual(result.afterUnread, result.initial)
assert.deepEqual(result.ended, [{ kind: 'result', count: '2', label: '2 个任务待验收', green: true }], '两个待验收合并显示为一个绿色数字')
assert.equal(result.endedResult.text, '2')
assert.deepEqual(result.deferred, [], '用户延后处理不显示结果提醒')
assert.deepEqual(result.verifyingCounts, [{ kind: 'result', count: '1', label: '1 项任务有新进展', green: true }], '待验证的任务只保留进展数字')
assert.deepEqual(result.archived, [], '归档任务不贡献数字')
assert.equal(result.archivedDescription.text, '', '没有角标时摘要为空')
assert.deepEqual(result.blocked, { badges: [{ kind: 'waiting', count: '1', label: '1 项任务需要处理', green: false }, acceptanceOnly], waiting: '1', graphic: false, color: 'rgb(210, 153, 34)' }, '需要回答时保留琥珀色提醒，与绿色数字并存')
assert.deepEqual(result.resumed, [running, mixedResults], '重新开始执行会恢复运行中的蓝环，旧结果仍算进展')
for (const item of result.layout) {
  assert.equal(item.overflow, false, '角标在侧栏宽度 ' + item.width + ' 下不溢出')
  assert.equal(item.height, 36, '需求行行高保持不变')
  assert.ok(item.icons.every((icon: any) => icon.inside && icon.stationary))
}
assert.deepEqual(result.twoDigits.map((item: any) => item.count), ['12', '12'])
assert.equal(result.twoDigitInside, true, '两位数仍贴合角标')
assert.equal(result.multiProgress.text, '24', '12 个待验收与 12 个新进展合并为一个绿色数字')
assert.equal(result.multiProgress.label, '12 个任务待验收，12 个任务有新进展', '两位数混合状态的摘要仍区分两类数量')
assert.ok(result.multiProgress.width > result.initialResult.width && result.multiProgress.inside, '多位数字会加宽角标且不溢出')
assert.equal(result.defaultPlus, '0')
assert.equal(result.stablePlus, true)
assert.deepEqual(result.opened, [{ kind: 'requirement', id: 'r' }])
assert.deepEqual(result.created, [{ projectId: 'owner', requirementId: 'r' }])
console.log('PASS requirement count UI: project rows stop aggregating requirement tasks, pending acceptance shares one green number with progress, mixed labels, keyboard summaries, themes, multiple digits, reminder clearing and sidebar layout')
