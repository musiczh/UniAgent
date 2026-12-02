import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

const outcome = await renderEventStream([], 'idle', 'plan-quota', {
  setup: `
    import { TokenUsagePanel } from './src/renderer/components/TokenUsagePanel';
    localStorage.clear();
    localStorage.setItem('uniagent.tokenUsage.source', 'native');
    const estimate = (cost, tokens, delta, method='direct') => ({method,fullWindowTokens:tokens,fullWindowCostUsd:cost,cacheHitRate:.85,
      averagePriceUsd:7,deltaPercent:delta,samples:4,inputTokens:100,cachedInputTokens:85});
    const row = (model,poolId='account',fiveHour=null,weekly=null,extra={}) => ({
      model,poolId,fiveHour,weekly,apiPrice:{input:2,cachedInput:.1,output:10},monthlyMultiple:null,weeklyMultiple:null,fiveHourMultiple:null,...extra
    });
    const now=Date.now(), day=86400000, hour=3600e3;
    const cycle=(cycleId,poolId,startedAt,endedAt,resetsAt,resetReason,status,peakUsedPercent,latestUsedPercent,poolWeekly,models)=>({
      cycleId,poolId,startedAt,endedAt,resetsAt,resetReason,status,peakUsedPercent,latestUsedPercent,poolWeekly,models
    });
    const plusCycles=[
      cycle('plus:old','account',now-21*day,now-14*day,now-14*day,'initial','closed',100,100,estimate(40,300e6,100),
        [row('gpt-6.1-sol','account',null,estimate(40,300e6,100))]),
      cycle('plus:prev','account',now-14*day,now-7*day,now-7*day,'official','closed',62,62,estimate(55,340e6,62),
        [row('gpt-6.2-astra','account',null,estimate(50,330e6,62)),row('gpt-6.2-sol','account',null,estimate(45,310e6,55))]),
      cycle('plus:active','account',now-7*day,now,now+5*day,'natural','active',37,37,estimate(50,341.2e6,37),
        [row('gpt-6.2-sol','account',estimate(14,52.1e6,23),estimate(14,341.2e6,23))])
    ];
    const geminiCycles=[
      cycle('gem:old','Gemini Models',now-20*3600e3,now-10*3600e3,now-10*3600e3,'official','closed',100,100,estimate(130,700e6,100),
        [row('gemini-4-carbon','Gemini Models',estimate(14,26.4e6,7,'pool'),null)]),
      cycle('gem:active','Gemini Models',now-8*3600e3,now,now+6*day,'official','active',7.8,7.8,estimate(100,600e6,8),
        [row('gemini-4-carbon','Gemini Models',estimate(14,26.4e6,7,'pool'),null)])
    ];
    const xaiCycles=[
      cycle('xai:prev','account',now-9*day,now-2*day,now-2*day,'natural','closed',100,100,estimate(40,300e6,100),
        [row('grok-4.7-build-fast','account',null,estimate(40,56.5e6,90))]),
      cycle('xai:pending','account',now-day,now,now+6*day,'natural','active',0,0,null,[])
    ];
    const anthropicCycles=[
      cycle('claude:active','account',now-2*day,now,now+5*day,'natural','active',42,42,estimate(238.5,800e6,42),
        [row('claude-fable-5','account',null,estimate(238.5,800e6,42))])
    ];
    const observations=(vendor,planKey,poolId,weekly,fiveHour)=>[
      ...(weekly===undefined?[]:[{vendor,planKey,poolId,kind:'weekly',capturedAt:now,resetsAt:now+6*day,usedPercent:weekly,precise:vendor!=='openai'}]),
      ...(fiveHour===undefined?[]:[{vendor,planKey,poolId,kind:'5h',capturedAt:now,resetsAt:now+2*hour,usedPercent:fiveHour,precise:vendor!=='openai'}])
    ];
    const plusModel=row('gpt-6.2-sol','account',estimate(14,52.1e6,23),estimate(14,341.2e6,23));
    const carryModel=row('gpt-6.2-astra','account',null,estimate(50,330e6,62),{fromPreviousCycle:true,
      sourceCycleId:'plus:prev',sourceCycleStartedAt:now-14*day,sourceCycleEndedAt:now-7*day});
    const fixtureResult={
      calculatedAt:Date.now(),
      groups:[
        {vendor:'openai',planKey:'plus',observations:observations('openai','plus','account',37,8),models:[plusModel,carryModel],cycles:plusCycles},
        {vendor:'google',planKey:'unknown',observations:observations('google','unknown','Gemini Models',7.8,29.1),
          models:[row('gemini-4-carbon','Gemini Models',estimate(14,26.4e6,7,'pool'),null)],cycles:geminiCycles},
        {vendor:'xai',planKey:'supergrok',observations:observations('xai','supergrok','account',0,undefined),
          models:[row('grok-4.7-build-fast','account',null,estimate(41.03,56.5e6,90),{fromPreviousCycle:true,
            sourceCycleId:'xai:prev',sourceCycleStartedAt:now-9*day,sourceCycleEndedAt:now-2*day})],cycles:xaiCycles},
        {vendor:'anthropic',planKey:'claude_max_5x',observations:observations('anthropic','claude_max_5x','account',42,undefined),
          models:[row('claude-fable-5','account',null,estimate(238.5,800e6,42))],cycles:anthropicCycles},
        {vendor:'moonshot',planKey:'plus',observations:observations('moonshot','plus','account',undefined,12),
          models:[row('kimi-k3','account',estimate(10,20e6,20),null)]}
      ],
      filteredModels:[{agent:'codex',model:'ferry-gpt-6.2-sol',reason:'非原厂模型',count:4}],
      missingVendors:[{vendor:'zhipu',reason:'同窗口有效样本不足'}]
    };
    const cachedResult={calculatedAt:Date.now(),groups:[
      {vendor:'openai',planKey:'plus',observations:[],models:[row('gpt-6.2-sol','account',estimate(14,52.1e6,23),estimate(14,341.2e6,23)),row('not-measurable')]}
    ],filteredModels:[],missingVendors:[]};
    window.__fixtureResult=fixtureResult;
    localStorage.setItem('uniagent.planQuota.result.v1',JSON.stringify(cachedResult));
    let config={usdToCnyRate:7.2,planOverrides:{}};
    let usage=0,refresh=0;
    window.__requests=()=>({usage,refresh});
    window.uniagent={
      getNativeTokenUsage:async query=>{
        usage++;
        return {range:query.period,stats:{tokens:42,cost:0,sessions:1,hours:0,codeLines:0,inputTokens:42,outputTokens:0,cachedTokens:0,reasoningTokens:0},
          heatmap:[],dailyTrend:[],toolBreakdown:[],modelBreakdown:[],skillBreakdown:[],projectBreakdown:[],mcpBreakdown:[]};
      },
      logTokenUsage:async()=>{},
      getAppSettings:async()=>({planQuota:config}),
      getPlanQuota:async()=>null,
      refreshPlanQuota:()=>{refresh++;return new Promise((resolve,reject)=>{
        window.__finish=()=>resolve(fixtureResult);
        window.__fail=()=>reject(new Error('outside test'));
        window.__empty=()=>resolve({...window.__fixtureResult,groups:[]});
      })},
      onPlanQuotaUpdated:cb=>{window.__pushQuota=cb;return()=>{window.__pushQuota=null;}},
      setAppSettings:async patch=>{
        config={...config,...patch.planQuota,planOverrides:{...config.planOverrides,...patch.planQuota.planOverrides}};
        return {planQuota:config};
      }
    };
    const fixture=document.body.appendChild(document.createElement('div'));
    fixture.id='plan-quota-fixture';
    fixture.style.cssText='position:absolute;left:0;top:0;width:1280px;height:800px;display:flex;overflow:auto';
    createRoot(fixture).render(React.createElement(TokenUsagePanel));
  `,
  inspect: `(async () => {
    const fixture=document.querySelector('#plan-quota-fixture');
    const wait=async (read,description)=>{
      const deadline=Date.now()+6000;
      while(!read()){
        if(Date.now()>deadline) throw new Error(description || 'Plan quota fixture timed out');
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      return read();
    };
    const button=(text,root=fixture)=>[...root.querySelectorAll('button')].find(item=>item.textContent.trim()===text);
    const tab=id=>fixture.querySelector('#token-view-tab-'+id);
    const refresh=()=>fixture.querySelector('[aria-label="刷新套餐额度测算"]');
    const card=vendor=>fixture.querySelector('.plan-quota-card [data-vendor="'+vendor+'"]')?.closest('.plan-quota-card');
    const headers=()=>[...new Set([...fixture.querySelectorAll('th[scope="col"]')].map(node=>node.textContent))];
    await wait(()=>fixture.querySelector('.token-usage-body')?.textContent.includes('用量概览'),'usage overview');
    const defaultToolbar=fixture.querySelector('.token-usage-actions')?.firstElementChild?.getAttribute('aria-label');
    const tabHeight=fixture.querySelector('.token-view-tabs').getBoundingClientRect().height;
    tab('quota').click();
    await wait(()=>refresh()?.getAttribute('aria-busy')==='true' && card('openai') && window.__finish,'cached quota available before refresh');
    const checkedCached=card('openai').textContent.includes('3.0×') && !card('openai').textContent.includes('not-measurable');
    const cachedHasCurve=!!card('openai').querySelector('.plan-quota-curve');
    window.__finish();
    await wait(()=>refresh()?.getAttribute('aria-busy')==='false','refresh finished');
    await wait(()=>card('openai')?.querySelectorAll('[data-cycle-id]').length===3,'weekly curve nodes');
    const directlyPriced=card('openai').textContent.includes('$2.00 / $0.10 / $10.00') && !card('openai').textContent.includes('实测') && !card('openai').textContent.includes('Δ23%');
    const unknownFee=!card('google').querySelector('.plan-quota-multiple') && card('google').textContent.includes('按池');
    const kpiCount=fixture.querySelectorAll('.plan-quota-kpis .token-stat-card').length;
    const curveNodes=card('openai').querySelectorAll('[data-cycle-id]').length;
    const cycleCount=card('openai').querySelector('.plan-quota-curve-count')?.textContent;
    const deltaPill=card('openai').querySelector('.plan-quota-delta')?.textContent.trim();
    const warmupText=card('xai')?.querySelector('.plan-quota-cycle-banner.warmup')?.textContent ?? '';
    const warmup=warmupText.includes('新周期累积中') && warmupText.includes('暂显示上周期');
    const singleText=card('anthropic')?.querySelector('.plan-quota-single-cycle')?.textContent ?? '';
    const singleCycle=singleText.includes('1 周期') && !singleText.includes('单周期');
    const fiveHourOnlyNoCurve=!card('moonshot')?.querySelector('.plan-quota-curve');
    const tableHeaders=headers();
    const avatarIcon=(vendor,className)=>!!card(vendor)?.querySelector('.plan-quota-avatar .'+className);
    const agentIcons=avatarIcon('openai','agent-icon-codex') && avatarIcon('google','agent-icon-antigravity') &&
      avatarIcon('xai','agent-icon-grok') && avatarIcon('anthropic','agent-icon-claude') && avatarIcon('moonshot','agent-icon-kimi');
    const noLetterAvatar=['openai','google','xai','anthropic','moonshot'].every(vendor=>
      card(vendor)?.querySelector('.plan-quota-avatar')?.textContent.trim()==='');
    openaiChart: {
      const node=card('openai').querySelector('[data-cycle-id="plus:prev"]');
      node.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));
      await wait(()=>card('openai').querySelector('.plan-quota-curve-tip'),'hover tooltip');
    }
    const tooltipText=card('openai').querySelector('.plan-quota-curve-tip')?.textContent ?? '';
    const tooltip=/官方重置/.test(tooltipText) && tooltipText.includes('$55.00') && tooltipText.includes('11.8×');
    card('openai').querySelector('[data-cycle-id="plus:prev"]').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await wait(()=>card('openai').querySelector('.plan-quota-cycle-banner.inspect'),'inspect banner');
    const inspectText=card('openai').querySelector('.plan-quota-cycle-banner.inspect')?.textContent ?? '';
    const inspectBanner=inspectText.includes('官方重置') && inspectText.includes('62%') && inspectText.includes('返回');
    const historicalTable=card('openai').textContent.includes('gpt-6.2-astra') && !card('openai').textContent.includes('52.1M');
    button('返回',card('openai')).click();
    await wait(()=>!card('openai').querySelector('.plan-quota-cycle-banner.inspect'),'returned latest');
    const returnedLatest=card('openai').textContent.includes('52.1M');
    const viewSelect=card('openai').querySelector('[aria-label="趋势视角"]');
    viewSelect.value='model:gpt-6.2-sol';
    viewSelect.dispatchEvent(new Event('change',{bubbles:true}));
    await wait(()=>button('Token',card('openai')),'Token metric appears for a single model');
    button('Token',card('openai')).click();
    const axisText=()=>[...card('openai').querySelectorAll('.plan-quota-curve-yaxis span')].map(node=>node.textContent);
    await wait(()=>axisText().length===4 && axisText().some(node=>/M|B|K/.test(node)),'token axis');
    const tokenAxis=/M|B|K/.test(axisText()[0] ?? '');
    button('倍率',card('openai')).click();
    await wait(()=>axisText().length===4 && axisText().every(node=>node.includes('×')),'multiple axis');
    const multipleAxis=true;
    button('金额',card('openai')).click();
    button('CNY').click();
    await wait(()=>card('openai').textContent.includes('¥100.80'),'cny prices');
    const pricesInCny=card('openai').textContent.includes('¥144/月') && card('openai').textContent.includes('¥14.40');
    const windowPicker=fixture.querySelector('[aria-label="额度窗口"]');
    button('5h',windowPicker).click();
    await wait(()=>!card('xai') && !!card('google')
      && headers().every(header=>header==='模型'||header==='5h 满额'||header==='API 价'||header==='月倍率'||header==='缓存'),'five hour filter');
    const fiveHourOnly=!headers().includes('周满额') && !!card('google') && !!card('moonshot') && !card('anthropic');
    card('google')?.querySelector('[data-cycle-id="gem:old"]')?.dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await wait(()=>!!card('google')?.querySelector('.plan-quota-cycle-banner.inspect'),'filtered cycle drill-down');
    const cycleFilteredTable=!!card('google')?.querySelector('.plan-quota-cycle-banner.inspect');
    button('返回',card('google')).click();
    button('周',windowPicker).click();
    await wait(()=>!card('google') && !!card('xai') && !!card('openai'),'weekly filter');
    const weeklyOnly=!headers().includes('5h 满额') && !!card('xai') && !!card('anthropic');
    button('全部',windowPicker).click();
    button('Antigravity').click();
    await wait(()=>!card('openai') && !!card('google'),'vendor filter');
    const vendorFiltered=fixture.querySelectorAll('.plan-quota-card').length===1;
    button('全部',fixture.querySelector('.plan-quota-vendors')).click();
    await wait(()=>!!card('openai'),'vendor reset');
    button('价目').click();
    const tier=await wait(()=>document.getElementById('plan-quota-tier-google:unknown'));
    tier.value='ai_pro';
    tier.dispatchEvent(new Event('change',{bubbles:true}));
    const rate=fixture.querySelector('#plan-quota-rate');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(rate,'8.0');
    rate.dispatchEvent(new Event('input',{bubbles:true}));
    await wait(()=>fixture.querySelector('[aria-label="Google · Antigravity月费"]').value==='19.99');
    button('保存').click();
    await wait(()=>card('google').textContent.includes('0.70×') && card('google').textContent.includes('¥159.92/月'),'saving a tier immediately updates multiplier and currency');
    const immediateSave=card('google').querySelector('.plan-quota-mult .plan-quota-sub')?.textContent==='5h' && fixture.textContent.includes('已保存');
    const unknownIdentityPreserved=card('google').querySelector('.plan-quota-card-title')?.textContent.includes('套餐待识别');
    const cachedAfterSave=JSON.parse(localStorage.getItem('uniagent.planQuota.result.v1'));
    const googleCycle= cachedAfterSave.groups.find(group=>group.vendor==='google')?.cycles?.[0];
    const cyclesRepriced=!!googleCycle && Math.abs((googleCycle.models[0].fiveHourMultiple ?? 0)-14/19.99)<1e-8;
    const details=fixture.querySelector('.plan-quota-note details');
    const initiallyClosed=!details.open;
    details.querySelector('summary').click();
    const filterDetails=details.open && details.textContent.includes('ferry-gpt-6.2-sol') && details.textContent.includes('同窗口有效样本不足');
    refresh().click();
    await wait(()=>window.__requests().refresh===2);
    window.__fail();
    await wait(()=>fixture.textContent.includes('已保留上次结果'),'error retained previous result');
    const retained=!!card('google');
    refresh().click();
    await wait(()=>window.__requests().refresh===3);
    window.__empty();
    await wait(()=>fixture.textContent.includes('暂无可测算套餐'),'empty state');
    await wait(()=>typeof window.__pushQuota==='function','push subscription');
    const pushed=JSON.parse(JSON.stringify(window.__fixtureResult));
    pushed.calculatedAt=window.__fixtureResult.calculatedAt+1;
    pushed.groups[0].models[0].weekly={...pushed.groups[0].models[0].weekly,fullWindowCostUsd:28};
    refresh().click();
    await wait(()=>window.__requests().refresh===4);
    window.__pushQuota(pushed);
    await wait(()=>card('openai')?.textContent.includes('6.0×'),'subscription push refreshes the view');
    const refreshStillPending=refresh().getAttribute('aria-busy')==='true';
    window.__finish();
    await wait(()=>refresh().getAttribute('aria-busy')==='false','manual refresh finished');
    const pushedCached=JSON.parse(localStorage.getItem('uniagent.planQuota.result.v1')).groups[0].models[0].weekly.fullWindowCostUsd===28;
    const warming={...pushed,calculatedAt:pushed.calculatedAt+1,groups:[{...pushed.groups[0],models:[],cycles:[
      {...pushed.groups[0].cycles[2],poolWeekly:null,models:[]}
    ]}]};
    window.__pushQuota(warming);
    await wait(()=>card('openai')?.textContent.includes('新周期累积中'),'first cycle with no usage stays visible');
    const separatePools=JSON.parse(JSON.stringify(pushed.groups.find(group=>group.vendor==='google')));
    separatePools.cycles.splice(1,0,{...separatePools.cycles[0],cycleId:'other:old',poolId:'Claude and GPT models',startedAt:Date.now()-16*3600e3});
    window.__pushQuota({...pushed,calculatedAt:warming.calculatedAt+1,groups:[separatePools]});
    await wait(()=>card('google')?.querySelector('[data-cycle-id="gem:active"]'),'multiple-pool chart');
    const poolsSeparated=card('google').querySelectorAll('[data-cycle-id]').length===2
      && !card('google').querySelector('[data-cycle-id="other:old"]');
    const knownGoogle=JSON.parse(JSON.stringify(window.__fixtureResult));
    knownGoogle.groups=knownGoogle.groups.map(group=>group.vendor==='google'?{...group,planKey:'ai_pro'}:group);
    knownGoogle.groups.push({...knownGoogle.groups.find(group=>group.vendor==='google'),planKey:'ai_ultra'});
    knownGoogle.calculatedAt=pushed.calculatedAt+10;
    window.__pushQuota(knownGoogle);
    await wait(()=>!document.getElementById('plan-quota-tier-google:unknown') && !!document.getElementById('plan-quota-tier-google:ai_pro'),
      'known google tier hides the unknown row');
    const knownGoogleSelect=document.getElementById('plan-quota-tier-google:ai_pro');
    const knownGoogleOptions=[...(knownGoogleSelect?.options??[])].map(option=>option.value);
    const knownGoogleForm=!document.getElementById('plan-quota-tier-google:unknown') && !!knownGoogleSelect
      && knownGoogleOptions.includes('ai_ultra_lite') && knownGoogleOptions.includes('ai_ultra');
    const googleTitles=[...fixture.querySelectorAll('.plan-quota-card [data-vendor="google"]')]
      .map(icon=>icon.closest('.plan-quota-card-title').textContent);
    const distinctGoogleCards=googleTitles.length===2 && googleTitles[0].includes('Google AI Pro') && googleTitles[1].includes('Google AI Ultra 20x');
    knownGoogleSelect.value='ai_ultra';
    knownGoogleSelect.dispatchEvent(new Event('change',{bubbles:true}));
    await wait(()=>knownGoogleSelect.value==='ai_ultra');
    button('保存').click();
    await wait(()=>card('google').querySelector('.plan-quota-price')?.textContent.includes('1,599.92'),'known price override');
    const knownIdentityPreserved=card('google').querySelector('.plan-quota-card-title').textContent.includes('Google AI Pro');
    tab('usage').click();
    await wait(()=>fixture.querySelector('.token-usage-body')?.textContent.includes('用量概览'),'usage tab');
    return {defaultToolbar,tabHeight,checkedCached,cachedHasCurve,directlyPriced,unknownFee,kpiCount,curveNodes,cycleCount,deltaPill,warmup,singleCycle,
      fiveHourOnlyNoCurve,tableHeaders,tooltip,inspectBanner,historicalTable,returnedLatest,tokenAxis,multipleAxis,pricesInCny,fiveHourOnly,cycleFilteredTable,weeklyOnly,
      vendorFiltered,immediateSave,cyclesRepriced,initiallyClosed,filterDetails,retained,pushedCached,refreshStillPending,poolsSeparated,
      agentIcons,noLetterAvatar,knownGoogleForm,unknownIdentityPreserved,distinctGoogleCards,knownIdentityPreserved,usageRequests:window.__requests().usage};
  })()`
})
assert.deepEqual(outcome, {
  defaultToolbar: '刷新 Token 用量', tabHeight: 38, checkedCached: true, cachedHasCurve: false, directlyPriced: true, unknownFee: true, kpiCount: 3,
  curveNodes: 3, cycleCount: '3 周期', deltaPill: '▼ 9.1%', warmup: true, singleCycle: true, fiveHourOnlyNoCurve: true,
  tableHeaders: ['模型', '5h 满额', '周满额', 'API 价', '月倍率', '缓存'], agentIcons: true, noLetterAvatar: true,
  tooltip: true, inspectBanner: true,
  historicalTable: true, returnedLatest: true, tokenAxis: true, multipleAxis: true, pricesInCny: true, fiveHourOnly: true, cycleFilteredTable: true, weeklyOnly: true, vendorFiltered: true,
  immediateSave: true, cyclesRepriced: true, initiallyClosed: true, filterDetails: true, retained: true, pushedCached: true, refreshStillPending: true,
  poolsSeparated: true, knownGoogleForm: true, unknownIdentityPreserved: true, distinctGoogleCards: true, knownIdentityPreserved: true, usageRequests: 1
})
console.log('Plan quota renderer: cached first frame, weekly curve drill-down, tooltip, metrics, filters, currencies, price editing, archived repricing, push updates and empty state passed')
