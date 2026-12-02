import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

// Exercise the real board and projection; only Electron IPC is replaced.
const result = await renderEventStream([], 'idle', 'task-board-actions', {
  setup: `
    import {TaskBoard} from './src/renderer/components/TaskBoard';
    import {projectTaskBoard} from './src/shared/taskBoard';
    import {ARCHIVE_CANCELLED} from './src/shared/worktreeArchive';
    const teamProjects=[
      {id:'tp-running',team:{leaderMemberId:'lead'},memberSessions:{lead:'team-running'},runId:1,status:'waiting_members',assignments:[{runId:1,status:'running'}],interactions:[],inbox:[]},
      {id:'tp-blocked',team:{leaderMemberId:'lead'},memberSessions:{lead:'team-blocked'},runId:1,status:'waiting_user',assignments:[],interactions:[{runId:1,memberId:'lead',state:'pending',kind:'leader_question'}],inbox:[]},
      {id:'tp-done',team:{leaderMemberId:'lead'},memberSessions:{lead:'team-done'},runId:1,status:'waiting_user',assignments:[],interactions:[],inbox:[]},
      {id:'tp-verifying',team:{leaderMemberId:'lead'},memberSessions:{lead:'team-verifying'},runId:1,status:'waiting_user',assignments:[],interactions:[],inbox:[]},
      {id:'tp-cancel',team:{leaderMemberId:'lead'},memberSessions:{lead:'team-cancel'},runId:1,status:'waiting_user',assignments:[],interactions:[],inbox:[]}
    ];
    const sessions=[
      {id:'running',title:'执行中的任务',status:'running',createdAt:1,updatedAt:100,config:{agentId:'codex',projectId:'p'}},
      {id:'done',title:'刚完成未查看',status:'completed',createdAt:2,updatedAt:90,config:{agentId:'codex',projectId:'p',requirementId:'r'},taskMetadata:{description:'修正任务创建前的 Git 检测行为：非 Git 目录应禁用工作树功能并允许创建任务，避免误导用户。'.repeat(4)}},
      {id:'wait',title:'等待授权',status:'awaiting-approval',createdAt:3,updatedAt:80,config:{agentId:'codex',projectId:'p'}},
      {id:'race',title:'读取时状态变化',status:'completed',createdAt:4,updatedAt:70,config:{agentId:'codex',projectId:'p'}},
      {id:'readonly',title:'只读任务',status:'completed',readOnly:true,createdAt:5,updatedAt:60,config:{agentId:'codex',projectId:'p'}},
      {id:'team-running',title:'运行中专家团',status:'idle',createdAt:6,updatedAt:50,teamBinding:{teamProjectId:'tp-running',memberId:'lead',isLeader:true},config:{agentId:'codex',projectId:'p'}},
      {id:'team-blocked',title:'待回答专家团',status:'awaiting-approval',createdAt:7,updatedAt:40,teamBinding:{teamProjectId:'tp-blocked',memberId:'lead',isLeader:true},config:{agentId:'codex',projectId:'p'}},
      {id:'team-done',title:'待决策专家团',status:'completed',createdAt:8,updatedAt:30,teamBinding:{teamProjectId:'tp-done',memberId:'lead',isLeader:true},config:{agentId:'codex',projectId:'p'},taskMetadata:{description:'专家团总结完成，等待在任务看板中直接归档处理，不需要弹窗确认。'.repeat(3)}},
      {id:'team-verifying',title:'待验证专家团',status:'completed',taskState:{phase:'verifying',version:1,updatedAt:1,awaitingAcceptance:false},createdAt:9,updatedAt:25,teamBinding:{teamProjectId:'tp-verifying',memberId:'lead',isLeader:true},config:{agentId:'codex',projectId:'p'}},
      {id:'order-top',title:'同组最新卡片',status:'completed',taskState:{phase:'verifying',version:1,updatedAt:1,awaitingAcceptance:false},createdAt:10,updatedAt:200,config:{agentId:'codex',projectId:'p',requirementId:'r'},taskMetadata:{description:'归档顶部卡片后，同组旧卡片须保持在列顶。'}},
      {id:'order-mid',title:'他组中间卡片',status:'completed',taskState:{phase:'verifying',version:1,updatedAt:1,awaitingAcceptance:false},createdAt:11,updatedAt:150,config:{agentId:'codex',projectId:'p'}},
      {id:'order-old',title:'同组较早卡片',status:'completed',taskState:{phase:'verifying',version:1,updatedAt:1,awaitingAcceptance:false},createdAt:12,updatedAt:10,config:{agentId:'codex',projectId:'p',requirementId:'r'}},
      {id:'compact-card',title:'无描述紧凑卡片',status:'completed',taskState:{phase:'verifying',version:1,updatedAt:1,awaitingAcceptance:false},createdAt:13,updatedAt:5,config:{agentId:'codex',projectId:'p'}},
      {id:'team-cancel',title:'可取消团队卡片',status:'completed',taskState:{phase:'verifying',version:1,updatedAt:1,awaitingAcceptance:false},createdAt:14,updatedAt:4,teamBinding:{teamProjectId:'tp-cancel',memberId:'lead',isLeader:true},config:{agentId:'codex',projectId:'p'}}
    ];
    let listener=()=>{}, fail=true, failOpen=true, teamArchiveFails=true, confirmCalls=0, release, releaseState, holdState=false;const calls=[],opened=[],cancelledRequests=[];
    window.confirm=()=>{confirmCalls++;return true};
    const state=id=>({record:{formatVersion:1,taskId:id,version:7,phase:sessions.find(s=>s.id===id).taskState?.phase||'active',inputRevision:'input',reports:[],history:[],operations:[]},inputRevision:'input',turnRevision:'turn',busy:id==='race',pendingDecisions:0});
    window.uniagent=new Proxy({
      getTaskBoard:async query=>projectTaskBoard(sessions,()=>[],query,()=>true,[],teamProjects),getEvents:async()=>[],getTaskDecisions:async()=>[],
      getTaskState:async(id,requestId)=>{if(holdState){await new Promise(r=>releaseState=r)}return state(id)},
      decideTask:async(id,input,requestId)=>{calls.push({id,input,requestId});await new Promise(r=>release=r);if(cancelledRequests.includes(requestId))throw Error(ARCHIVE_CANCELLED);if(id==='team-done'&&input.disposition==='archive'&&teamArchiveFails){teamArchiveFails=false;throw Error('team_still_running')}if(fail)throw Error('写入失败');sessions.find(s=>s.id===id).taskState={phase:input.disposition==='archive'?'archived':input.disposition,version:8,updatedAt:1};listener();return state(id)},
      cancelTaskAction:async requestId=>{cancelledRequests.push(requestId);if(releaseState){const r=releaseState;releaseState=undefined;r()}if(release){const r=release;release=undefined;r()}},
      interrupt:async id=>{calls.push({interrupt:id});sessions.find(s=>s.id===id).status='interrupted';listener()},
      onTaskBoardChanged:cb=>{listener=cb;return()=>{listener=()=>{}}}
    },{get:(t,k)=>k in t?t[k]:()=>()=>{}});
    const host=document.body.appendChild(document.createElement('div'));host.style.cssText='position:absolute;inset:0;width:1024px;height:640px;display:flex;background:var(--bg)';
    function Fixture(){const [unread,setUnread]=React.useState({done:'main'});return React.createElement(TaskBoard,{projects:[{id:'p',name:'同名归属'}],requirements:[{id:'r',name:'同名归属',projectId:'p'}],teamProjects,unreadBySession:unread,onOpenTask:async id=>{if(failOpen)throw Error('打开失败');opened.push(id);setUnread({})},onCreate:()=>{}})}
    createRoot(host).render(React.createElement(Fixture));
    window.actionFixture={host,calls,opened,cancelledRequests,confirmCount:()=>confirmCalls,allow:()=>fail=false,allowOpen:()=>failOpen=false,setHoldState:v=>holdState=v,release:()=>release(),measure:()=>{
      const card=host.querySelector('[data-task-id=done]'),group=card.querySelector('.task-board-card-actions'),button=group.querySelector('button'),rect=button.getBoundingClientRect(),description=card.querySelector('.task-board-card-description');
      return {height:card.offsetHeight,descriptionWidth:description.offsetWidth,descriptionHeight:description.offsetHeight,opacity:getComputedStyle(group).opacity,pointerEvents:getComputedStyle(group).pointerEvents,background:getComputedStyle(group).backgroundColor,cardBackground:getComputedStyle(card).backgroundColor,hit:document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)?.closest('[data-action]')?.dataset.action};
    }};
  `,
  mouseEvents: [
    `(async()=>{const f=window.actionFixture;for(let i=0;i<120&&!f.host.querySelector('[data-task-id=done]');i++)await new Promise(r=>setTimeout(r,25));const card=f.host.querySelector('[data-task-id=done]');card.scrollIntoView({block:'center'});await new Promise(r=>requestAnimationFrame(r));f.normal=f.measure();const rect=card.getBoundingClientRect();f.target={x:rect.x+15,y:rect.y+10,element:document.elementFromPoint(rect.x+15,rect.y+10)?.className};return {type:'mouseMoved',x:f.target.x,y:f.target.y}})()`,
    `(()=>{const f=window.actionFixture;f.hovered=f.measure();return {type:'mouseMoved',x:1,y:1}})()`
  ],
  inspect: `(async()=>{
    const f=window.actionFixture,q=s=>f.host.querySelector(s),tick=()=>new Promise(r=>setTimeout(r,25)),wait=async(p,label)=>{for(let i=0;i<120;i++){if(p())return;await tick()}throw Error(label)};
    await wait(()=>q('[data-task-id=done]'),'board data');
    const groupHeadings=()=>[...f.host.querySelectorAll('.task-board-group-head')].map(e=>({kind:e.dataset.scopeKind,text:e.textContent}));
    const actionsFor=id=>[...q('[data-task-id='+id+']').querySelectorAll('[data-action]')].map(button=>button.dataset.action);
    const initial={dot:!!q('[data-task-id=done] .task-board-unread'),yellowText:!!q('[data-column=decision] .task-board-status'),groups:[...f.host.querySelectorAll('[data-column=decision] .task-board-group-head')].map(e=>e.dataset.scopeKind),headings:groupHeadings(),columnCounts:[...f.host.querySelectorAll('.task-board-column>header>span,.archive-rail>span')].map(e=>e.textContent),blocked:q('[data-task-id=wait] [data-action=archive]')?.disabled,doneActions:actionsFor('done'),readonly:actionsFor('readonly'),teamRunning:actionsFor('team-running'),teamRunningPauseEnabled:!q('[data-task-id=team-running] [data-action=pause]')?.disabled,teamBlocked:actionsFor('team-blocked'),teamBlockedDisabled:['standby','verifying','archive'].every(action=>q('[data-task-id=team-blocked] [data-action='+action+']')?.disabled),teamDone:actionsFor('team-done'),teamDoneEnabled:!q('[data-task-id=team-done] [data-action=archive]')?.disabled,teamVerifying:actionsFor('team-verifying'),standbyIcon:!!q('[data-task-id=done] [data-action=standby] svg circle'),verifyingIcon:!!q('[data-task-id=done] [data-action=verifying] svg')};
    if (!q('.task-board-card-open')) return {initial};
    const scroll=q('[data-column=decision] .task-board-column-scroll');const scrollbar=getComputedStyle(scroll,'::-webkit-scrollbar').display;
    const restored=f.measure();q('[data-task-id=done] .task-board-card-open').focus();await tick();const focused=f.measure(),visible=focused.opacity;
    const layouts=[];
    for(const width of [640,1024,1360]){f.host.style.width=width+'px';await tick();for(const id of ['done','running','team-done']){const card=q('[data-task-id='+id+']'),open=card.querySelector('.task-board-card-open'),style=getComputedStyle(open),heading=card.querySelector('.task-board-card-heading'),description=card.querySelector('.task-board-card-description'),controls=card.querySelector('.task-board-card-actions').getBoundingClientRect();layouts.push({width,id,titlePadding:getComputedStyle(heading).paddingRight,descriptionPadding:description&&getComputedStyle(description).paddingRight,descriptionFills:!description||Math.abs(description.getBoundingClientRect().width-(open.getBoundingClientRect().width-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)))<1,contained:controls.left>=card.getBoundingClientRect().left&&controls.right<=card.getBoundingClientRect().right});}}
    f.host.style.width='1024px';await tick();
    q('[data-task-id=done] .task-board-card-open').click();await wait(()=>q('[role=alert]'),'failed open');const retainedDot=!!q('[data-task-id=done] .task-board-unread');
    f.allowOpen();q('[data-task-id=done] .task-board-card-open').click();await wait(()=>!q('[data-task-id=done] .task-board-unread'),'mark viewed');
    q('[data-task-id=done] [data-action=standby]').click();await wait(()=>f.calls.length===1,'first write');
    const locked=q('[data-task-id=done] [data-action=archive]').disabled;
    f.release();await wait(()=>q('[role=alert]')?.textContent.includes('写入失败'),'failure retained');const retained=!!q('[data-column=decision] [data-task-id=done]');
    f.allow();q('[data-task-id=done] [data-action=standby]').click();await wait(()=>f.calls.length===2,'retry');f.release();await wait(()=>q('[data-column=standby] [data-task-id=done]'),'deferred');
    const standbyActions=actionsFor('done');
    q('[data-task-id=done] [data-action=verifying]').click();await wait(()=>f.calls.length===3,'standby to verifying');f.release();await wait(()=>q('[data-column=verifying] [data-task-id=done]'),'entered verifying');
    const verifyingActions=actionsFor('done');
    q('[data-task-id=done] [data-action=standby]').click();await wait(()=>f.calls.length===4,'verifying to standby');f.release();await wait(()=>q('[data-column=standby] [data-task-id=done]'),'returned to standby');
    q('[data-task-id=done] [data-action=verifying]').click();await wait(()=>f.calls.length===5,'standby to verifying again');f.release();await wait(()=>q('[data-column=verifying] [data-task-id=done]'),'re-entered verifying');
    q('[data-task-id=race] [data-action=archive]').click();await wait(()=>q('[role=alert]')?.textContent.includes('任务仍在执行'),'race guarded');
    const guarded=f.calls.length===5;
    q('[data-task-id=running] [data-action=pause]').click();await wait(()=>q('[data-column=decision] [data-task-id=running]'),'interrupted');
    q('[data-task-id=done] [data-action=archive]').click();await wait(()=>f.calls.length===7,'archive');
    const doneArchiveProgress={text:q('[data-task-id=done] .task-board-card-progress')?.textContent,spinner:!!q('[data-task-id=done] .task-board-card-progress .si-spinner'),cancel:!!q('[data-task-id=done] [data-action=cancel-archive]')};
    f.release();await wait(()=>!q('[data-column=verifying] [data-task-id=done]'),'archived and hidden');
    const beforeTeamPause=f.calls.length;q('[data-task-id=team-running] [data-action=pause]').click();await wait(()=>f.calls.length===beforeTeamPause+1,'team pause');
    const teamPauseCall=f.calls.at(-1);
    const beforeBlockedClicks=f.calls.length;
    for(const action of ['standby','verifying','archive'])q('[data-task-id=team-blocked] [data-action='+action+']').click();
    await tick();const blockedIgnored=f.calls.length===beforeBlockedClicks;
    q('[data-task-id=team-done] [data-action=standby]').click();await wait(()=>f.calls.length===beforeBlockedClicks+1,'team standby');f.release();await wait(()=>q('[data-column=standby] [data-task-id=team-done]'),'team deferred');
    q('[data-task-id=team-done] [data-action=verifying]').click();await wait(()=>f.calls.length===beforeBlockedClicks+2,'team verifying');f.release();await wait(()=>q('[data-column=verifying] [data-task-id=team-done]'),'team verifying entered');
    q('[data-task-id=team-done] [data-action=standby]').click();await wait(()=>f.calls.length===beforeBlockedClicks+3,'team return standby');f.release();await wait(()=>q('[data-column=standby] [data-task-id=team-done]'),'team returned');
    q('[data-task-id=team-done] [data-action=verifying]').click();await wait(()=>f.calls.length===beforeBlockedClicks+4,'team verifying again');f.release();await wait(()=>q('[data-column=verifying] [data-task-id=team-done]'),'team re-entered verifying');
    q('[data-task-id=team-done] [data-action=archive]').click();await wait(()=>f.calls.length===beforeBlockedClicks+5,'team archive fail');
    const teamLocked=q('[data-task-id=team-done] [data-action=archive]').disabled;
    f.release();await wait(()=>q('[role=alert]')?.textContent.includes('agent团队仍在执行'),'team failure retained');
    const teamRetained=!!q('[data-column=verifying] [data-task-id=team-done]');
    q('[data-task-id=team-done] [data-action=archive]').click();await wait(()=>f.calls.length===beforeBlockedClicks+6,'team archive ok');
    f.release();await wait(()=>!q('[data-column=verifying] [data-task-id=team-done]'),'team archived');
    const teamCancelSilent=!q('[role=alert]');

    // Cancel during getTaskState cold history load (no decideTask call, silent recovery, unchanged card height).
    const doneHeightBefore=q('[data-task-id=order-top]').offsetHeight;
    f.setHoldState(true);const callsBeforeStateCancel=f.calls.length;
    q('[data-task-id=order-top] [data-action=archive]').click();
    await wait(()=>!!q('[data-task-id=order-top] .task-board-card-progress'),'checking progress');
    const stateProgress={text:q('[data-task-id=order-top] .task-board-card-progress').textContent,heightUnchanged:q('[data-task-id=order-top]').offsetHeight===doneHeightBefore,actionsHidden:getComputedStyle(q('[data-task-id=order-top] .task-board-card-actions')).opacity==='0'};
    q('[data-task-id=order-top] [data-action=cancel-archive]').click();
    await wait(()=>!q('[data-task-id=order-top] .task-board-card-progress'),'state cancel restores card');
    const stateCancelOk=f.calls.length===callsBeforeStateCancel&&f.cancelledRequests.length===1&&!q('[role=alert]')&&!!q('[data-column=verifying] [data-task-id=order-top]');
    f.setHoldState(false);

    // Cancel during pending decideTask.
    q('[data-task-id=order-top] [data-action=archive]').click();
    await wait(()=>f.calls.length===callsBeforeStateCancel+1,'decide pending');
    q('[data-task-id=order-top] [data-action=cancel-archive]').click();
    await wait(()=>!q('[data-task-id=order-top] .task-board-card-progress'),'decide cancel restores card');
    const decideCancelOk=f.cancelledRequests.length===2&&!q('[role=alert]')&&!!q('[data-column=verifying] [data-task-id=order-top]');

    // Compact single-line card (no description/worktree) keeps exact height and shows compact overlay.
    const compactHeight=q('[data-task-id=compact-card]').offsetHeight;
    q('[data-task-id=compact-card] [data-action=archive]').click();
    await wait(()=>!!q('[data-task-id=compact-card] .task-board-card-progress.is-compact'),'compact overlay');
    const compactProgress={isCompact:true,heightUnchanged:q('[data-task-id=compact-card]').offsetHeight===compactHeight,text:q('[data-task-id=compact-card] .task-board-card-progress').textContent};
    q('[data-task-id=compact-card] [data-action=cancel-archive]').click();
    await wait(()=>!q('[data-task-id=compact-card] .task-board-card-progress'),'compact cancel restores card');

    // Team card archive cancel via inline cancel button.
    q('[data-task-id=team-cancel] [data-action=archive]').click();
    await wait(()=>!!q('[data-task-id=team-cancel] .task-board-card-progress'),'team progress');
    q('[data-task-id=team-cancel] [data-action=cancel-archive]').click();
    await wait(()=>!q('[data-task-id=team-cancel] .task-board-card-progress'),'team inline cancel restores card');

    // Same-column order stability: archiving order-top leaves order-old above order-mid.
    const verifyingOrderBefore=[...f.host.querySelectorAll('[data-column=verifying] .task-board-card')].map(el=>el.dataset.taskId);
    const callsBeforeOrderArchive=f.calls.length;
    q('[data-task-id=order-top] [data-action=archive]').click();
    await wait(()=>f.calls.length===callsBeforeOrderArchive+1,'order-top archive pending');
    f.release();await wait(()=>!q('[data-column=verifying] [data-task-id=order-top]'),'order-top archived');
    const verifyingOrderAfter=[...f.host.querySelectorAll('[data-column=verifying] .task-board-card')].map(el=>el.dataset.taskId);

    q('[aria-label=展开已归档列]').click();await wait(()=>q('[data-column=archived] [data-task-id=done]')&&q('[data-column=archived] [data-task-id=team-done]'),'archive content opens directly');
    const archivedTeamActions=actionsFor('team-done');
    return {initial,standbyActions,verifyingActions,target:f.target,normal:f.normal,hovered:f.hovered,restored,focused,headingsAfterArchive:groupHeadings(),scrollbar,visible,layouts,retainedDot,locked,retained,guarded,doneArchiveProgress,teamPauseCall,blockedIgnored,teamLocked,teamRetained,teamCancelSilent,stateProgress,stateCancelOk,decideCancelOk,compactProgress,verifyingOrderBefore,verifyingOrderAfter,archivedTeamActions,confirmCount:f.confirmCount(),opened:f.opened,calls:f.calls,overflow:f.host.scrollWidth>f.host.clientWidth};
  })()`
})
assert.equal(result.initial.dot, true); assert.equal(result.initial.yellowText, false)
assert.deepEqual(result.initial.groups.sort(), ['requirement','space'])
assert.equal(result.initial.headings.length, 5)
assert.ok(result.initial.headings.every((heading: any) => heading.text === '同名归属'), 'requirement and space group headings show only their names')
assert.deepEqual(result.initial.columnCounts, ['2', '6', '0', '6', '0'], 'column totals and the collapsed archive total remain visible')
assert.deepEqual(result.initial.doneActions, ['standby', 'verifying', 'archive', 'delete'])
assert.deepEqual(result.standbyActions, ['verifying', 'archive', 'delete'])
assert.deepEqual(result.verifyingActions, ['standby', 'archive', 'delete'])
assert.ok(result.headingsAfterArchive.some((heading: any) => heading.kind === 'requirement'))
assert.ok(result.headingsAfterArchive.every((heading: any) => heading.text === '同名归属'), 'group counts stay absent after task transitions and archive expansion')
assert.equal(result.initial.blocked, true); assert.deepEqual(result.initial.readonly, ['delete'], 'read-only records retain deletion while task lifecycle actions stay unavailable')
assert.deepEqual(result.initial.teamRunning, ['pause', 'delete'], 'running team cards expose the ordinary pause action')
assert.equal(result.initial.teamRunningPauseEnabled, true)
assert.deepEqual(result.initial.teamBlocked, ['standby', 'verifying', 'archive', 'delete'], 'blocked team cards keep the ordinary action set visible')
assert.equal(result.initial.teamBlockedDisabled, true)
assert.deepEqual(result.initial.teamDone, ['standby', 'verifying', 'archive', 'delete'], 'decision team cards match ordinary tasks')
assert.deepEqual(result.initial.teamVerifying, ['standby', 'archive', 'delete'], 'verifying team cards can move back to standby')
assert.equal(result.initial.teamDoneEnabled, true)
assert.equal(result.initial.standbyIcon, true)
assert.equal(result.initial.verifyingIcon, true)
assert.equal(result.scrollbar, 'none'); assert.equal(result.visible, '1')
assert.ok(result.layouts.every((layout: any) => layout.titlePadding === '0px' && (!layout.descriptionPadding || layout.descriptionPadding === '0px') && layout.descriptionFills && layout.contained), 'titles and descriptions use the full content width while overlay actions stay within the card: ' + JSON.stringify(result.layouts))
assert.equal(result.normal.opacity, '0'); assert.equal(result.normal.pointerEvents, 'none')
assert.equal(result.hovered.opacity, '1', 'hover target: ' + JSON.stringify(result.target)); assert.equal(result.hovered.pointerEvents, 'auto')
assert.equal(result.restored.opacity, '0'); assert.equal(result.restored.pointerEvents, 'none')
assert.notEqual(result.hovered.background, 'rgba(0, 0, 0, 0)', 'the action group masks the underlying text')
assert.notEqual(result.hovered.background, result.hovered.cardBackground, 'the action background is distinguishable from the hovered card')
assert.equal(result.hovered.hit, 'standby', 'the overlay receives the pointer above the card text')
assert.equal(result.focused.hit, 'standby', 'keyboard focus also exposes the overlay')
for (const state of [result.hovered, result.restored, result.focused]) {
  assert.equal(state.height, result.normal.height, 'showing actions does not resize the card')
  assert.equal(state.descriptionWidth, result.normal.descriptionWidth, 'showing actions does not reflow text')
  assert.equal(state.descriptionHeight, result.normal.descriptionHeight)
}
assert.equal(result.retainedDot, true); assert.equal(result.locked, true); assert.equal(result.retained, true); assert.equal(result.guarded, true)
assert.equal(result.doneArchiveProgress.spinner, true)
assert.equal(result.doneArchiveProgress.cancel, true)
assert.match(result.doneArchiveProgress.text || '', /正在归档…/)
assert.deepEqual(result.teamPauseCall, { interrupt: 'team-running' }, 'team pause uses the ordinary interrupt route')
assert.equal(result.blockedIgnored, true, 'blocked team actions never bypass their disabled state')
assert.equal(result.teamLocked, true); assert.equal(result.teamRetained, true); assert.equal(result.teamCancelSilent, true)
assert.equal(result.stateProgress.heightUnchanged, true, 'inline progress bar never stretches card height')
assert.equal(result.stateProgress.actionsHidden, true, 'hover action bar stays hidden while archiving progress is shown')
assert.match(result.stateProgress.text, /正在核对状态…/)
assert.equal(result.stateCancelOk, true, 'cancelling during getTaskState stops before decideTask without alert')
assert.equal(result.decideCancelOk, true, 'cancelling during decideTask restores card cleanly without alert')
assert.equal(result.compactProgress.isCompact, true)
assert.equal(result.compactProgress.heightUnchanged, true, 'compact single-line card preserves height')
assert.match(result.compactProgress.text, /正在归档…/)
assert.deepEqual(result.verifyingOrderBefore.indexOf('order-top') < result.verifyingOrderBefore.indexOf('order-old'), true)
assert.deepEqual(
  result.verifyingOrderAfter,
  result.verifyingOrderBefore.filter((id: string) => id !== 'order-top'),
  'archiving a card preserves exact relative order of all remaining cards in the same column'
)
assert.deepEqual(result.archivedTeamActions, ['delete'], 'archived team cards only keep delete')
assert.equal(result.confirmCount, 0, 'team card archive commits without UI confirmation')
assert.deepEqual(result.opened, ['done']); assert.equal(result.overflow, false)
assert.equal(result.calls[0].input.actionId, result.calls[1].input.actionId)
assert.equal(result.calls[2].input.disposition, 'verifying')
assert.equal(result.calls[3].input.disposition, 'standby')
assert.equal(result.calls[4].input.disposition, 'verifying')
assert.deepEqual(result.calls[5], { interrupt: 'running' })
assert.equal(result.calls[6].input.disposition, 'archive'); assert.equal(result.calls[6].input.expectedVersion, 7)
assert.deepEqual(result.calls[7], { interrupt: 'team-running' })
assert.deepEqual(result.calls.slice(8, 12).map((c: any) => c.input.disposition), ['standby', 'verifying', 'standby', 'verifying'])
assert.deepEqual(result.calls.slice(12, 14).map((c: any) => c.input.disposition), ['archive', 'archive'])
assert.ok(result.calls.slice(8, 14).every((c: any) => c.id === 'team-done'), 'team lifecycle actions all use decideTask')
console.log('PASS real board: unread cleared only after successful open, separate scopes, hover/focus controls, pending lock, inline archive progress & cancel, compact card overlay, same-column order stability, failed retry identity, state race rejection, ordinary interrupt/defer/archive transitions for team cards and hidden scrollbars')
