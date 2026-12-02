import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { renderEventStream } from './regression/render-event-stream.mjs'

for (const width of [1360, 1024]) {
  const result = await renderEventStream([], 'idle', 'team-task-actions-ui', {
    keyEvents: [{ type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }],
    screenshot: { width, height: 760, path: resolve('out/test/team-task-actions-ui-' + width + '.png') },
    setup: `
      import {SessionTaskContent} from './src/renderer/components/TaskDetail';
      import {TeamSessionProvider} from './src/renderer/components/TeamSessionExtras';
      import {Composer} from './src/renderer/components/Composer';
      import {TurnStatusBar} from './src/renderer/components/EventStream';
      const noop=()=>{},errors=[],calls=[],ipcReads=[];
      window.addEventListener('error',e=>errors.push(e.message));
      window.addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
      const agent={id:'codex',name:'Codex',adapter:'codex',installed:true,models:[],capabilities:{modelSelect:false,permissionModes:[]}};
      const choices=[{label:'继续推进',text:'请根据当前专家团结论继续细化下一步计划。'},{label:'查看明细',text:'请列出各成员输出与验证记录。'}];
      const baseProject=()=>({
        id:'tp-ui',revision:1,name:'专家团协同任务',goal:'完成专家团交付',spaceId:'space-1',spaceRoots:['/fixture'],teamId:'team-1',
        team:{id:'team-1',revision:1,name:'Google+Sol开发团队',description:'',rules:'',leaderMemberId:'leader',status:'active',createdAt:1,updatedAt:1,limits:{concurrency:0,maxAssignments:0,taskMinutes:0,runMinutes:0},members:[
          {id:'leader',role:{id:'role-leader',name:'Leader',agentId:'codex',permissionMode:'ask'}},
          {id:'member',role:{id:'role-member',name:'研究员',agentId:'codex',permissionMode:'read-only'}}
        ]},
        memberSessions:{leader:'team-leader',member:'team-member'},
        runId:1,status:'waiting_user',phase:'汇总',summary:'',sharedContext:{brief:'',decisions:[],openQuestions:[]},
        assignments:[],inbox:[],inboxSeq:0,handledInboxSeq:0,interactions:[],artifacts:[],messages:[],previousResults:[],
        createdAt:1,updatedAt:2,activeMs:100
      });
      let project=baseProject();
      let leaderSession={
        id:'team-leader',title:'专家团任务',createdAt:1,status:'completed',
        teamBinding:{teamProjectId:'tp-ui',memberId:'leader',isLeader:true},
        config:{agentId:'codex',workdir:'/fixture'},
        submittedUserMessages:[{type:'user_message',userOrdinal:1,acceptedAt:1,textHash:'input'}],
        quickReplies:choices
      };
      let memberSession={
        id:'team-member',title:'成员任务',createdAt:1,status:'completed',readOnly:true,
        teamBinding:{teamProjectId:'tp-ui',memberId:'member'},
        config:{agentId:'codex',workdir:'/fixture'},
        submittedUserMessages:[{type:'user_message',userOrdinal:1,acceptedAt:1,textHash:'m-input'}],
        quickReplies:[{label:'不应出现',text:'member'}]
      };
      let currentSession=leaderSession,statusOverride='idle',phase='active',archivedCalled=false,prefill={text:'',nonce:0};
      const baseEvents=[
        {sessionId:'team-leader',seq:1,ts:1,type:'user_message',state:'success',payload:{text:'开始专家团任务'}},
        {sessionId:'team-leader',seq:2,ts:30001,type:'agent_message',state:'success',payload:{text:'专家团结论已整理完成。'}},
        {sessionId:'team-leader',seq:3,ts:30002,type:'turn_completed',state:'success',payload:{}}
      ];
      let events=baseEvents;
      const snapshot=()=>({
        record:{formatVersion:1,taskId:currentSession.id,version:1,phase,inputRevision:'input',reports:[],history:[],operations:[]},
        busy:false,pendingDecisions:0,inputRevision:'input',turnRevision:'turn'
      });
      window.uniagent=new Proxy({
        getTaskState:async id=>{ipcReads.push({state:id});return snapshot()},
        getTaskDecisions:async id=>{ipcReads.push({decisions:id});return []},
        decideTask:async(id,input)=>{
          calls.push({decide:id,disposition:input.disposition});
          phase=input.disposition==='archive'?'archived':input.disposition;
          leaderSession={...leaderSession,archived:phase==='archived',taskState:{phase,version:2,updatedAt:3,awaitingAcceptance:false}};
          if(phase==='archived')project={...project,archivedAt:Date.now(),revision:project.revision+1};
          currentSession=leaderSession;
          render();
          return snapshot();
        },
        unarchiveSession:async id=>{
          calls.push({unarchive:id});
          phase='active';
          const {archivedAt:_removed,...rest}=project;
          project={...rest,revision:project.revision+1};
          leaderSession={...leaderSession,archived:false,taskState:{phase:'active',version:3,updatedAt:4,awaitingAcceptance:false}};
          currentSession=leaderSession;
          render();
          return leaderSession;
        },
        listPresets:async()=>[]
      },{get:(t,k)=>k in t?t[k]:String(k).startsWith('on')?()=>noop:async()=>null});
      const capabilities={agentId:'codex',workdir:'/fixture',source:'native',candidates:[],errors:[],actions:{goal:false,review:false,plan:null}};
      const host=document.body.appendChild(document.createElement('div'));
      host.style.cssText='position:fixed;left:300px;right:0;top:0;bottom:0;display:flex;background:var(--bg)';
      const root=createRoot(host);
      const render=()=>root.render(
        React.createElement(TeamSessionProvider,{project,sessions:[leaderSession,memberSession],agents:[agent],onOpenMember:noop},
          React.createElement(SessionTaskContent,{
            session:currentSession,status:statusOverride,events,
            onArchived:()=>{archivedCalled=true},
            composer:React.createElement(React.Fragment,null,
              React.createElement(TurnStatusBar,{events,status:statusOverride}),
              React.createElement(Composer,{
                key:currentSession.id,sessionId:currentSession.id,status:statusOverride,agent,config:currentSession.config,
                prefill,queue:[],capabilities,capabilitiesReady:true,contextUsed:0,contextWindow:0,
                onSend:async()=>render(),onForceSend:noop,onInterrupt:noop,onUpdateConfig:noop,
                onSetCollaborationMode:noop,onRunNativeAction:noop,onDequeue:noop,onPromoteQueue:noop,onEditQueueItem:noop
              })
            )
          },React.createElement('p',null,'专家团对话内容'))
        )
      );
      render();
      window.teamUiFixture={
        host,calls,ipcReads,errors,choices,
        archivedCalled:()=>archivedCalled,
        prefill:text=>{prefill={text,nonce:prefill.nonce+1};render()},
        setProject:patch=>{project={...baseProject(),...patch,revision:project.revision+1};render()},
        setStatus:next=>{statusOverride=next;render()},
        setErrorEvent:message=>{events=[...baseEvents,{sessionId:'team-leader',seq:4,ts:30003,type:'error',state:'error',payload:{message}}];render()},
        resetLeader:()=>{phase='active';archivedCalled=false;statusOverride='idle';events=baseEvents;project=baseProject();leaderSession={...leaderSession,archived:false,status:'completed',taskState:undefined,quickReplies:choices};currentSession=leaderSession;render()},
        switchToMember:()=>{ipcReads.length=0;currentSession=memberSession;statusOverride='idle';render()}
      };
    `,
    inspect: `(async()=>{
      const f=window.teamUiFixture,q=s=>f.host.querySelector(s),tick=()=>new Promise(r=>setTimeout(r,20));
      const wait=async(p,label)=>{for(let i=0;i<150;i++){if(p())return;await tick()}throw Error(label+': '+f.host.textContent+' / '+f.errors)};
      const input=()=>q('.composer-input textarea')||q('.composer-input [contenteditable]');
      const inputText=()=>input()?.value??input()?.innerText??'';
      const actionTexts=()=>[...f.host.querySelectorAll('.task-decision-actions button')].map(b=>(b.querySelector('span:first-child')||b).textContent.trim());
      await wait(()=>q('.task-decision-actions .quick-reply')&&input(),'initial team leader controls');
      const bar=q('.task-shared-composer .plan-bar').getBoundingClientRect();
      const composer=q('.composer-wrap').getBoundingClientRect();
      const timer=q('.task-shared-composer .turn-timer').getBoundingClientRect();
      const actions=q('.task-decision-actions').getBoundingClientRect();
      const buttons=[...f.host.querySelectorAll('.task-decision-actions button')].map(b=>b.getBoundingClientRect());
      const layout={
        sameBar:q('.task-decision-actions').parentElement===q('.turn-timer').parentElement,
        timerDone:q('.turn-timer').classList.contains('st-done'),
        center:Math.abs((timer.left+actions.right)/2-(composer.left+composer.right)/2),
        above:bar.bottom<=composer.top,
        equalHeights:buttons.every(r=>Math.abs(r.top-timer.top)<1&&Math.abs(r.bottom-timer.bottom)<1),
        overflow:f.host.scrollWidth>f.host.clientWidth,
        labels:actionTexts()
      };
      // Quick reply prefill preserves existing draft, focuses input, does not send, and shows tooltip on focus.
      f.prefill('已有草稿');await wait(()=>inputText()==='已有草稿','prefill');
      q('.quick-reply').click();await wait(()=>inputText()==='已有草稿\\n'+f.choices[0].text,'quick reply inserted');
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const focusedAfterClick=input()===document.activeElement;
      q('.quick-reply').focus();await tick();
      const tooltip=q('.quick-reply-tooltip').textContent,tooltipVisible=getComputedStyle(q('.quick-reply-tooltip')).display!=='none';

      // Standby hides 暂存, retains 待验证 & 完成 & quick replies; verifying toggles back to 待推进; 完成 archives, hides composer, 恢复任务 restores draft.
      actionTexts();
      [...f.host.querySelectorAll('.task-decision-actions button')].find(b=>b.textContent==='暂存').click();
      await wait(()=>q('.task-standby')&&!actionTexts().includes('暂存'),'standby entered');
      const standbyLabels=actionTexts();
      [...f.host.querySelectorAll('.task-decision-actions button')].find(b=>b.textContent==='待验证').click();
      await wait(()=>q('.task-standby')?.textContent.includes('待验证')&&actionTexts().includes('待推进'),'verifying entered');
      const verifyingLabels=actionTexts();
      [...f.host.querySelectorAll('.task-decision-actions button')].find(b=>b.textContent==='待推进').click();
      await wait(()=>q('.task-standby')?.textContent.includes('待推进')&&actionTexts().includes('待验证'),'returned to standby');
      [...f.host.querySelectorAll('.task-decision-actions button')].find(b=>b.textContent==='完成').click();
      await wait(()=>f.archivedCalled()&&!q('.task-shared-composer')?.checkVisibility(),'archived');
      const archivedBanner=q('.task-standby').textContent;
      [...f.host.querySelectorAll('button')].find(b=>b.textContent==='恢复任务').click();
      await wait(()=>q('.task-shared-composer')?.checkVisibility()&&!q('.task-decision-notices .task-standby'),'restored');
      const restoredDraft=inputText();

      // Busy / waiting_members / pending interactions hide actions.
      f.resetLeader();await wait(()=>q('.task-decision-actions'),'reset leader');
      f.setStatus('waiting_members');f.setProject({status:'waiting_members'});await tick();
      const hiddenWaitingMembers=!q('.task-decision-actions');
      f.setStatus('idle');f.setProject({status:'waiting_user',assignments:[{id:'a1',runId:1,status:'running'}]});await tick();
      const hiddenActiveAssignment=!q('.task-decision-actions');
      f.setProject({status:'waiting_user',interactions:[{id:'i1',runId:1,kind:'leader_question',memberId:'leader',state:'pending'}]});await tick();
      const hiddenLeaderQuestion=!q('.task-decision-actions');
      f.setProject({status:'waiting_user',interactions:[{id:'i2',runId:1,kind:'native_approval',memberId:'member',state:'pending'}]});await tick();
      const hiddenMemberApproval=!q('.task-decision-actions');

      // Failed project state shows 关闭任务, hides 暂存 & quick replies, and does not render a top error banner.
      f.setProject({status:'failed',error:'团队执行失败示例'});
      await wait(()=>actionTexts().length===1&&actionTexts()[0]==='关闭任务','failed team state');
      const failedState={
        labels:actionTexts(),
        errorBanner:!!q('.task-current-error'),
        noticeAlerts:f.host.querySelectorAll('.task-decision-notices [role="alert"]').length,
        quickCount:f.host.querySelectorAll('.quick-reply').length
      };
      const statusFailureBanners={};
      f.setErrorEvent('单轮执行错误');
      for(const nextStatus of ['error','interrupted','cancelled']){
        f.setProject({status:'waiting_user',error:undefined});
        f.setStatus(nextStatus);
        await wait(()=>actionTexts().length===1&&actionTexts()[0]==='关闭任务','failed status '+nextStatus);
        statusFailureBanners[nextStatus]={
          errorBanner:!!q('.task-current-error'),
          noticeAlerts:f.host.querySelectorAll('.task-decision-notices [role="alert"]').length
        };
      }

      // Non-leader member renders no task decision controls and performs no lifecycle IPC reads.
      f.switchToMember();await tick();await tick();
      const memberState={actions:!!q('.task-decision-actions'),notices:!!q('.task-decision-notices'),ipcReads:f.ipcReads.length};

      return {layout,focusedAfterClick,tooltip,tooltipVisible,standbyLabels,verifyingLabels,archivedBanner,restoredDraft,
        hiddenWaitingMembers,hiddenActiveAssignment,hiddenLeaderQuestion,hiddenMemberApproval,failedState,statusFailureBanners,memberState,calls:f.calls,errors:f.errors};
    })()`
  })
  assert.deepEqual(result.errors, [])
  assert.equal(result.layout.sameBar, true)
  assert.equal(result.layout.timerDone, true)
  assert.ok(result.layout.center < 1, 'timer and actions are centered: ' + result.layout.center)
  assert.equal(result.layout.above, true)
  assert.equal(result.layout.equalHeights, true)
  assert.equal(result.layout.overflow, false)
  assert.deepEqual(result.layout.labels, ['暂存', '待验证', '完成', '继续推进', '查看明细'])
  assert.equal(result.focusedAfterClick, true)
  assert.equal(result.tooltip, '请根据当前专家团结论继续细化下一步计划。')
  assert.equal(result.tooltipVisible, true)
  assert.deepEqual(result.standbyLabels, ['待验证', '完成', '继续推进', '查看明细'])
  assert.deepEqual(result.verifyingLabels, ['待推进', '完成', '继续推进', '查看明细'])
  assert.match(result.archivedBanner, /任务已归档/)
  assert.equal(result.restoredDraft, '已有草稿\n请根据当前专家团结论继续细化下一步计划。')
  assert.equal(result.hiddenWaitingMembers, true)
  assert.equal(result.hiddenActiveAssignment, true)
  assert.equal(result.hiddenLeaderQuestion, true)
  assert.equal(result.hiddenMemberApproval, true)
  assert.deepEqual(result.failedState, { labels: ['关闭任务'], errorBanner: false, noticeAlerts: 0, quickCount: 0 })
  assert.deepEqual(result.statusFailureBanners, {
    error: { errorBanner: false, noticeAlerts: 0 },
    interrupted: { errorBanner: false, noticeAlerts: 0 },
    cancelled: { errorBanner: false, noticeAlerts: 0 }
  })
  assert.deepEqual(result.memberState, { actions: false, notices: false, ipcReads: 0 })
  assert.deepEqual(result.calls, [
    { decide: 'team-leader', disposition: 'standby' },
    { decide: 'team-leader', disposition: 'verifying' },
    { decide: 'team-leader', disposition: 'standby' },
    { decide: 'team-leader', disposition: 'archive' },
    { unarchive: 'team-leader' }
  ])
  console.log('PASS team leader decision actions, quick replies, standby/archive/restore, busy/interaction hiding, failed close and member isolation at ' + width)
}
