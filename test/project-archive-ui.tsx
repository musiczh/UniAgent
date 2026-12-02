import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

const result = await renderEventStream([], 'idle', 'project-archive-ui', {
  screenshot: { width: 1280, height: 860, path: 'out/test/project-archive-ui.png' },
  setup: `
    import {useState} from 'react';
    import {SpaceRequirementNavigation,WorkspaceDetail,useWorkspaceData} from './src/renderer/components/WorkspaceBrowser';
    import {SessionList} from './src/renderer/components/SessionList';
    import {projectTaskBoard} from './src/shared/taskBoard';
    localStorage.clear();
    const listeners=new Set(), confirmations=[], archiveCalls=[], created=[], locations=[], sessionWrites=[];
    let projects=[
      {id:'a',name:'默认项目',primaryDirectory:'/fixture/a',additionalDirectories:[],isDefault:true},
      {id:'p',name:'进行中项目',primaryDirectory:'/fixture/p',additionalDirectories:[]},
      {id:'z',name:'已归档项目',primaryDirectory:'/fixture/z',additionalDirectories:[],archived:true}
    ];
    const requirements=[
      {id:'r1',name:'需求一',projectId:'p',status:'active',dir:'/fixture/r1',docPath:'/fixture/r1/context.md',createdAt:1,updatedAt:1},
      {id:'r2',name:'归档项目需求',projectId:'z',status:'active',dir:'/fixture/r2',docPath:'/fixture/r2/context.md',createdAt:1,updatedAt:1}
    ];
    const sessions=[
      {id:'s-a',title:'默认项目任务',status:'completed',createdAt:1,updatedAt:9,config:{agentId:'codex',projectId:'a',workdir:'/fixture/a'}},
      {id:'s-p',title:'需求任务',status:'completed',createdAt:1,updatedAt:8,config:{agentId:'codex',projectId:'p',requirementId:'r1',workdir:'/fixture/p'}},
      {id:'s-p2',title:'项目直属任务',status:'completed',createdAt:1,updatedAt:7,config:{agentId:'codex',projectId:'p',workdir:'/fixture/p'}},
      {id:'s-z',title:'归档项目任务',status:'completed',createdAt:1,updatedAt:6,config:{agentId:'codex',projectId:'z',workdir:'/fixture/z'}}
    ];
    let confirmResult=true;
    window.confirm=message=>{confirmations.push(String(message));return confirmResult};
    const emitProjects=()=>listeners.forEach(listener=>listener());
    window.uniagent={
      homeDir:'/fixture',
      listProjects:async()=>projects.map(project=>({...project})),
      onProjectsChanged:listener=>{listeners.add(listener);return()=>listeners.delete(listener)},
      listRequirements:async()=>requirements.map(requirement=>({...requirement})),
      onRequirementsChanged:()=>()=>{},
      updateRequirement:async(id,patch)=>({...requirements.find(requirement=>requirement.id===id),...patch}),
      setProjectArchived:async(id,archived)=>{
        archiveCalls.push([id,archived]);
        projects=projects.map(project=>project.id===id?{...project,archived}:project);
        emitProjects();
        return projects.find(project=>project.id===id);
      },
      getTaskBoard:async query=>projectTaskBoard(sessions,()=>[],query),
      onTaskBoardChanged:()=>()=>{},
      createSession:async()=>{throw Error('navigation must never create sessions')},
      getProjectGitInfo:async()=>({canCreateWorktree:false,branches:[]})
    };
    for(const key of ['archiveSession','unarchiveSession','deleteSession','renameSession','pinSession'])window.uniagent[key]=async(...args)=>sessionWrites.push([key,args]);
    const agent={id:'codex',name:'Codex',adapter:'codex',models:[],capabilities:{},lifecycle:{availability:'available'}};
    const host=document.body.appendChild(document.createElement('div'));
    host.style.cssText='position:fixed;inset:0;display:flex;gap:16px;padding:8px';
    function Fixture(){
      const data=useWorkspaceData(true);
      const [location,setLocation]=useState({kind:'space',id:'p'});
      window.navigateFixture=setLocation;
      return <><aside className="sidebar" id="nav" style={{width:240,minWidth:240}}><SpaceRequirementNavigation data={data} location={location} sessions={sessions} pending={{}} unread={{}} status={{}} onNavigate={next=>{locations.push(next);setLocation(next)}} onCreate={seed=>created.push(seed)} onOpenTask={()=>{}}/></aside><main id="detail" style={{flex:1,minWidth:0,overflow:'auto'}}><WorkspaceDetail key={location.kind+location.id} location={location} data={data} requirementsEnabled sessions={sessions} pending={{}} unread={{}} status={{}} sessionsLoading={false} onRetrySessions={async()=>{}} onNavigate={next=>{locations.push(next);setLocation(next)}} onCreate={seed=>created.push(seed)} onOpenTask={()=>{}} onManage={()=>{}}/></main><aside id="sessions" style={{width:240,minWidth:240,overflow:'auto'}}><SessionList sessions={sessions} agents={[agent]} activeId={null} statusBySession={{}} unreadBySession={{}} onSelect={()=>{}} onArchive={()=>{}} onUnarchive={()=>{}} onDelete={()=>{}} onArchiveMany={()=>{}} onDeleteMany={()=>{}} onRename={()=>{}} onPin={()=>{}} requirementsEnabled/></aside></>;
    }
    createRoot(host).render(<Fixture/>);
    window.archiveFixture={host,confirmations,archiveCalls,created,locations,sessionWrites,projects:()=>projects,confirm:value=>confirmResult=value};
  `,
  inspect: `(async()=>{
    let stage='start';
    try {
    const f=window.archiveFixture,tick=()=>new Promise(resolve=>setTimeout(resolve,30)),check=(value,label)=>{if(!value)throw Error(label)},
      wait=async(predicate,label)=>{for(let index=0;index<150;index++){if(predicate())return;await tick()}throw Error('timeout '+label)},
      nav=()=>f.host.querySelector('#nav'),detail=()=>f.host.querySelector('#detail'),sessionsHost=()=>f.host.querySelector('#sessions'),
      projectRow=name=>[...nav().querySelectorAll('.scope-nav-row')].find(element=>element.querySelector('.scope-nav-name')?.textContent===name),
      menu=()=>document.querySelector('.ctx-menu'),menuLabels=()=>[...document.querySelectorAll('.ctx-menu [role=menuitem]')].map(element=>element.textContent.trim()),
      menuItem=label=>[...document.querySelectorAll('.ctx-menu [role=menuitem]')].find(element=>element.textContent.trim()===label),
      rightClick=element=>element.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:40,clientY:40})),
      chooseView=async value=>{nav().querySelector('[aria-label="切换侧栏视图"]').click();await wait(()=>document.querySelector('[data-sidebar-view]'),'view menu');document.querySelector('[data-sidebar-view="'+value+'"]').click();await tick()};
    await wait(()=>projectRow('进行中项目'),'navigation');
    stage='sidebar';
    const archivedProjectHidden=!projectRow('已归档项目')&&!nav().textContent.includes('已归档项目');
    rightClick(projectRow('默认项目'));await tick();
    const defaultHasNoMenu=!menu();

    // 侧边栏右键归档：确认提醒级联需求，确认后项目从项目视图消失。
    rightClick(projectRow('进行中项目'));await wait(()=>menu()&&menu().getAttribute('aria-label')==='项目操作','project menu');
    const sidebarMenuLabels=menuLabels();
    f.confirm(false);menuItem('归档').click();await tick();await tick();
    const cancelKeptProject=f.archiveCalls.length===0&&!!projectRow('进行中项目');
    const cancelConfirmation=f.confirmations.at(-1);
    f.confirm(true);rightClick(projectRow('进行中项目'));await wait(()=>menu(),'reopen menu');
    menuItem('归档').click();await wait(()=>!projectRow('进行中项目'),'archived project hidden');
    const sidebarArchiveCall=f.archiveCalls.at(-1);

    // 需求视图与需求详情在归档主项目下不能新建。
    stage='requirement-view';
    await chooseView('requirement');await tick();
    const requirementPlus=(()=>{const button=nav().querySelector('[aria-label="在需求一下新建任务"]');return button?button.disabled:null})();
    window.navigateFixture({kind:'requirement',id:'r1'});
    await wait(()=>detail().querySelector('.scope-heading h1')?.textContent==='需求一','requirement detail');
    const requirementCreateDisabled=detail().querySelector('.scope-actions .primary').disabled;
    const requirementBadge=!!detail().querySelector('.scope-heading .task-execution-status');

    // 归档项目详情：徽标、禁用新建、「更多」中直接恢复。
    stage='archived-detail';
    window.navigateFixture({kind:'space',id:'z'});
    await wait(()=>detail().querySelector('.scope-heading h1')?.textContent==='已归档项目','archived detail');
    const detailBadge=detail().querySelector('.scope-heading .task-execution-status')?.textContent;
    const requirementsCreateDisabled=detail().querySelector('.scope-actions .primary').disabled;
    [...detail().querySelectorAll('[role=tab]')].find(element=>element.textContent==='直属任务').click();await tick();
    const tasksCreateDisabled=detail().querySelector('.scope-actions .primary').disabled;
    detail().querySelector('[aria-label="工作详情更多操作"]').click();await wait(()=>detail().querySelector('.scope-more-menu'),'more menu');
    const archivedMoreLabels=[...detail().querySelectorAll('.scope-more-menu [role=menuitem]')].map(element=>element.textContent.trim());
    [...detail().querySelectorAll('.scope-more-menu [role=menuitem]')].find(element=>element.textContent.trim()==='恢复').click();
    await wait(()=>!detail().querySelector('.scope-heading .task-execution-status'),'restore clears badge');
    const detailRestoreCall=f.archiveCalls.at(-1);
    const restoredCreateEnabled=!detail().querySelector('.scope-actions .primary').disabled;

    // 默认项目详情永远不提供归档。
    stage='default-detail';
    window.navigateFixture({kind:'space',id:'a'});
    await wait(()=>detail().querySelector('.scope-heading h1')?.textContent==='默认项目','default detail');
    detail().querySelector('[aria-label="工作详情更多操作"]').click();await wait(()=>detail().querySelector('.scope-more-menu'),'default more menu');
    const defaultMoreLabels=[...detail().querySelectorAll('.scope-more-menu [role=menuitem]')].map(element=>element.textContent.trim());
    detail().querySelector('[aria-label="工作详情更多操作"]').click();await tick();

    // 任务视图：项目分组头右键可归档/恢复。
    stage='task-view';
    await chooseView('task');await wait(()=>nav().querySelector('[data-task-group="active:space:p"]'),'task project group');
    const projectGroupToggle=()=>nav().querySelector('[data-task-group="active:space:p"] .scope-task-group-toggle');
    rightClick(projectGroupToggle());await wait(()=>menu()&&menu().getAttribute('aria-label')==='项目操作','task group menu');
    const taskGroupMenuLabels=menuLabels();
    menuItem('恢复').click();await wait(()=>!f.projects().find(project=>project.id==='p').archived,'project restored from task group');
    const taskGroupRestoreCall=f.archiveCalls.at(-1);

    // 会话列表按项目分组：已归档项目收进底部抽屉，右键菜单归档/恢复。
    stage='session-list';
    sessionsHost().querySelector('[data-view="byProject"]').click();await tick();await tick();
    stage='session-list:switched';
    const groupHead=id=>sessionsHost().querySelector('[data-sort-key="project:'+id+'"] .sl-group-head');
    const activeProjectGroupHasAdd=!!groupHead('p')?.querySelector('.sl-group-add');
    if(!groupHead('z'))throw Error('missing z group '+JSON.stringify({keys:[...sessionsHost().querySelectorAll('[data-sort-key]')].map(element=>element.dataset.sortKey),views:[...sessionsHost().querySelectorAll('[data-view]')].map(element=>element.dataset.view+':'+element.getAttribute('aria-pressed')),text:sessionsHost().textContent.slice(0,300)}));
    rightClick(groupHead('z'));await wait(()=>menu()&&menu().getAttribute('aria-label')==='项目操作','session project menu');
    const sessionMenuLabels=menuLabels();
    menuItem('归档项目').click();await wait(()=>!groupHead('z'),'z leaves active groups');
    const sessionArchiveCall=f.archiveCalls.at(-1);
    stage='session-list:archived-z';
    const drawerAfterArchiving=sessionsHost().querySelector('.sl-body .sl-archive .sl-archive-head')?.textContent;
    sessionsHost().querySelector('.sl-body .sl-archive .sl-archive-head').click();await tick();
    stage='session-list:drawer-open';
    const drawerGroup=sessionsHost().querySelector('[data-sort-key="project:z"]');
    const drawerGroupHasNoAdd=!!drawerGroup&&!drawerGroup.querySelector('.sl-group-add');
    rightClick(drawerGroup.querySelector('.sl-group-head'));await wait(()=>menu()&&menu().getAttribute('aria-label')==='项目操作','drawer menu');
    const drawerMenuLabels=menuLabels();
    menuItem('恢复项目').click();await wait(()=>!sessionsHost().querySelector('.sl-body .sl-archive'),'drawer disappears after restore');
    const sessionRestoreCall=f.archiveCalls.at(-1);
    stage='session-list:default-group';
    rightClick(groupHead('a'));await tick();
    const defaultSessionGroupHasNoMenu=!menu();

    return {archivedProjectHidden,defaultHasNoMenu,sidebarMenuLabels,cancelKeptProject,cancelConfirmation,
      sidebarArchiveCall,requirementPlus,requirementCreateDisabled,requirementBadge,detailBadge,requirementsCreateDisabled,
      tasksCreateDisabled,archivedMoreLabels,detailRestoreCall,restoredCreateEnabled,defaultMoreLabels,taskGroupMenuLabels,
      taskGroupRestoreCall,activeProjectGroupHasAdd,sessionMenuLabels,sessionArchiveCall,drawerAfterArchiving,
      drawerGroupHasNoAdd,drawerMenuLabels,sessionRestoreCall,defaultSessionGroupHasNoMenu,creates:f.created.length,locations:f.locations.length};
    } catch (error) { return {error:String(error),stage}; }
  })()`
})

assert.equal(result.error, undefined, 'UI fixture failed: ' + JSON.stringify(result))
assert.equal(result.archivedProjectHidden, true, '项目视图隐藏已归档项目')
assert.equal(result.defaultHasNoMenu, true, '默认项目不弹归档菜单')
assert.deepEqual(result.sidebarMenuLabels, ['归档'])
assert.equal(result.cancelKeptProject, true, '取消确认不会归档')
assert.match(result.cancelConfirmation, /确定归档项目「进行中项目」/)
assert.match(result.cancelConfirmation, /归档该项目将同时归档其关联的 1 个未归档需求/)
assert.match(result.cancelConfirmation, /不会归档或删除其下会话或磁盘文件/)
assert.deepEqual(result.sidebarArchiveCall, ['p', true])
assert.equal(result.requirementPlus, true, '归档主项目的需求不能快捷新建任务')
assert.equal(result.requirementCreateDisabled, true, '归档主项目的需求详情禁用新建任务')
assert.equal(result.requirementBadge, false, '需求本身未归档，不显示需求归档徽标')
assert.equal(result.detailBadge, '已归档')
assert.equal(result.requirementsCreateDisabled, true, '归档项目禁用新建需求')
assert.equal(result.tasksCreateDisabled, true, '归档项目禁用新建任务')
assert.deepEqual(result.archivedMoreLabels, ['项目设置与工作树', '恢复'])
assert.deepEqual(result.detailRestoreCall, ['z', false])
assert.equal(result.restoredCreateEnabled, true, '恢复项目后重新允许新建')
assert.deepEqual(result.defaultMoreLabels, ['项目设置与工作树'], '默认项目不显示归档入口')
assert.deepEqual(result.taskGroupMenuLabels, ['恢复'])
assert.deepEqual(result.taskGroupRestoreCall, ['p', false])
assert.equal(result.activeProjectGroupHasAdd, true, '未归档项目分组保留新建按钮')
assert.deepEqual(result.sessionMenuLabels, ['归档项目'])
assert.deepEqual(result.sessionArchiveCall, ['z', true])
assert.match(result.drawerAfterArchiving, /已归档项目/)
assert.equal(result.drawerGroupHasNoAdd, true, '已归档项目分组不显示新建按钮')
assert.deepEqual(result.drawerMenuLabels, ['恢复项目'])
assert.deepEqual(result.sessionRestoreCall, ['z', false])
assert.equal(result.defaultSessionGroupHasNoMenu, true, '默认项目分组不弹归档菜单')
assert.equal(result.creates, 0, '浏览与归档不得创建会话')
console.log('PASS project archive UI: sidebar/detail/task-group/session-list archive and restore, cascade warning, default protection and disabled creation')
