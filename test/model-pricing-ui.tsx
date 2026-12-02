import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

const result = await renderEventStream([], 'idle', 'model-pricing-ui', {
  setup: `
    import {ModelMenuHeader,ModelMenuOption,ModelPicker} from './src/renderer/components/ModelPicker';
    const qoderModels=[
      {id:'qoder-cheap',label:'Qwen3.8-Flash',efforts:[],pricing:{kind:'credits-multiplier',multiplier:0.04}},
      {id:'qoder-normal',label:'Qwen4-Max',efforts:[],pricing:{kind:'credits-multiplier',multiplier:0.5}},
      {id:'qoder-free',label:'Free model',efforts:[],pricing:{kind:'credits-multiplier',multiplier:0}},
      {id:'qoder-unpriced',label:'BYOK model',efforts:[]}
    ];
    const nikaModels=[
      {id:'native/priced',label:'Priced native',efforts:['low','high'],nikaHealth:{status:'available',checkedAt:123},loadPercent:42,pricing:{kind:'usd-per-mtok',input:5,output:30,cachedInput:0.5,cacheWrite:0}},
      {id:'nika-auto',label:'Nika Auto',efforts:[]}
    ];
    const plainModels=[{id:'plain',label:'Plain model',efforts:[]}];
    window.pricingFixture={choices:[]};
    function Fixture(){return <div style={{padding:40}}>
      <div id="qoder-menu" style={{width:334}}><ModelMenuHeader models={qoderModels}/>{qoderModels.map(model=><ModelMenuOption key={model.id} model={model} selected={model.id==='qoder-normal'} onSelect={()=>{}}/>)}</div>
      <div id="nika-menu" style={{width:334,marginTop:24}}><ModelMenuHeader models={nikaModels} pinned/>{nikaModels.map(model=><ModelMenuOption key={model.id} model={model} selected={model.id==='native/priced'} pinnedModel={model.id==='native/priced'?model.id:null} onSelect={()=>{}} onTogglePin={()=>{}}/>)}</div>
      <div id="plain-menu" style={{width:300,marginTop:24}}><ModelMenuHeader models={plainModels}/>{plainModels.map(model=><ModelMenuOption key={model.id} model={model} selected={false} onSelect={()=>{}}/>)}</div>
      <div id="picker" style={{marginTop:24}}><ModelPicker models={qoderModels} value="qoder-normal" onChange={id=>window.pricingFixture.choices.push(id)}/></div>
    </div>}
    createRoot(document.body.appendChild(document.createElement('div'))).render(<Fixture/>);
  `,
  inspect: `(async()=>{
    const wait=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,20))}throw Error('Model pricing fixture timeout: '+document.body.textContent.slice(-2000))};
    const right=element=>element.getBoundingClientRect().right;
    await wait(()=>document.querySelector('#qoder-menu .model-pricing'));
    const qoderHeader=document.querySelector('#qoder-menu .sb-model-menu-price');
    const qoderPrices=[...document.querySelectorAll('#qoder-menu .model-pricing')];
    const qoderMissing=[...document.querySelectorAll('#qoder-menu [role=option]')].find(row=>row.textContent.includes('BYOK model'));
    const nikaHeader=document.querySelector('#nika-menu .sb-model-menu-price');
    const nikaPrice=document.querySelector('#nika-menu .model-pricing-usd');
    const nikaRow=document.querySelector('#nika-menu .nika-model-row');
    document.querySelector('#picker .mp-trigger').click();
    await wait(()=>document.querySelector('#picker .mp-menu'));
    const pickerPrices=[...document.querySelectorAll('#picker .mp-menu .model-pricing')].map(element=>element.textContent);
    const pickerCheap=[...document.querySelectorAll('#picker .mp-menu [role=option]')].find(row=>row.textContent.includes('Qwen3.8-Flash'));
    pickerCheap.click();await wait(()=>window.pricingFixture.choices.length===1);
    return {
      qoderTexts:qoderPrices.map(element=>element.textContent),
      qoderHeaderText:qoderHeader.textContent,
      qoderAligned:qoderPrices.every(element=>Math.abs(right(element)-right(qoderHeader))<0.5),
      qoderMissingPrice:!!qoderMissing.querySelector('.model-pricing'),
      nikaText:nikaPrice.textContent,
      nikaTitle:nikaPrice.title,
      nikaHeaderText:nikaHeader.textContent,
      nikaAligned:Math.abs(right(nikaPrice)-right(nikaHeader))<0.5,
      nikaLoad:nikaRow.querySelector('.mp-load')?.textContent,
      nikaPin:!!nikaRow.querySelector('.nika-model-pin'),
      nikaAutoSpacer:document.querySelector('#nika-menu .nika-model-pin-spacer')?.getBoundingClientRect().width,
      plainHeader:document.querySelector('#plain-menu .sb-sub-title')?.textContent,
      plainHasPricingHead:!!document.querySelector('#plain-menu .sb-model-menu-head'),
      pickerPrices,
      pickerChoices:window.pricingFixture.choices,
      errors:window.__fixtureErrors
    };
  })()`
})

assert.deepEqual(result.qoderTexts, ['0.04×', '0.50×', '0.00×'])
assert.equal(result.qoderHeaderText, '费率')
assert.equal(result.qoderAligned, true, 'Qoder rate header and every multiplier share one right edge')
assert.equal(result.qoderMissingPrice, false, 'models without a native rate do not render a placeholder')
assert.equal(result.nikaText, '$5.00 / $30.00')
assert.match(result.nikaTitle, /缓存读 \$0\.50/)
assert.match(result.nikaTitle, /缓存写 \$0\.00/)
assert.match(result.nikaTitle, /USD \/ 百万 Token/)
assert.equal(result.nikaHeaderText, '输入 / 输出')
assert.equal(result.nikaAligned, true, 'Nika price header and row price share one right edge')
assert.equal(result.nikaLoad, '42%')
assert.equal(result.nikaPin, true)
assert.equal(result.nikaAutoSpacer, 54, 'Nika Auto reserves the pin column so other rows stay aligned')
assert.equal(result.plainHeader, '模型')
assert.equal(result.plainHasPricingHead, false, 'unpriced model lists keep the existing single-label header')
assert.deepEqual(result.pickerPrices, ['0.04×', '0.50×', '0.00×'])
assert.deepEqual(result.pickerChoices, ['qoder-cheap'])
assert.deepEqual(result.errors, [])
console.log('PASS model pricing: Qoder credits, Nika USD rates, missing data, aligned headers, pin/load layout and picker selection')
