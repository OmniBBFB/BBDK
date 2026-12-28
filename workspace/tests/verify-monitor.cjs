const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {pathToFileURL}=require('node:url');
const path=require('node:path');

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME});
  try{
    const page=await browser.newPage({viewport:{width:1140,height:740}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(3500);
    await page.clock.install();
    await page.addInitScript(require('./tauri.cjs'),'Win32');
    await page.goto(pathToFileURL(path.resolve(process.argv[2]||path.join(__dirname,'../app/index.html'))).href);
    await page.evaluate(()=>{
      const core=window.__TAURI__.core, invoke=core.invoke;
      window.reads=[];
      window.requests=[];
      core.invoke=(op,args)=>{
        if(op==='voice_manage'){
          requests.push(args);
          return new Promise(resolve=>window.managed=resolve);
        }
        if(op!=='voice_resources')return invoke(op,args);
        reads.push(args.thread);
        if(window.defer)return new Promise(resolve=>window.finish=resolve);
        if(window.failed)throw Error('sensitive diagnostic');
        const at=Date.now(),n=reads.length;
        return {
          at,cpuPct:n%25+1.2,usedBytes:17*2**30,totalBytes:32*2**30,
          gpu:{name:'NVIDIA GeForce RTX 4070 Laptop GPU',utilPct:n*19%87,
            usedBytes:3.7*2**30,totalBytes:8*2**30,tempC:57},
          asr:{pid:39500,cpuPct:n===1?null:11.4,rssBytes:460*2**20,threads:37,startedAt:at-521000},
          tts:{pid:37740,cpuPct:0,rssBytes:1400*2**20,threads:26,startedAt:at-18122000}
        };
      };
    });
    const emit=message=>page.evaluate(m=>window.emit(m),message);
    const count=()=>page.evaluate(()=>reads.length);
    const step=()=>page.clock.fastForward(2100);
    const shot=name=>process.env.MONITOR_SHOTS?page.screenshot({path:path.join(process.env.MONITOR_SHOTS,name+'.png')}):null;
    const info={op:'voiceInfo',thread:randomUUID(),host:'work',id:'111111111111',follow:true};
    const preview=(phase,metrics,thread=info.thread,startedAt=0)=>emit({
      op:'voicePreview',thread,phase,metrics,text:'隐私测试',startedAt,follow:true
    });
    const button=page.locator('#voiceMonitorButton'),modal=page.locator('#voiceMonitor');
    const panel=()=>modal.innerText();
    assert(await button.isHidden());
    await emit(info);
    await emit({op:'voiceState',id:info.id,connected:true});
    await preview('idle');
    assert.equal(await button.innerText(),'设备未知');
    const at=Date.now();
    const asr={v:1,pid:39500,device:'cpu',compute:'int8',model:'small',readyAt:at-500000,
      fallback:'cuda_init',loadMs:1120,history:[
        {at:at-9000,phase:'sent',audioMs:5114,waitMs:1580,finalMs:2200,totalMs:3780,deliveryMs:282},
        {at:at-6000,phase:'draft',audioMs:2440,waitMs:2533,finalMs:3335,totalMs:5868,deliveryMs:167},
        {at:at-1000,phase:'cancelled',totalMs:null}
      ]};
    await preview('cancelled',asr);
    assert.equal(await button.innerText(),'CPU 回退');
    await step();
    assert.equal(await count(),0);
    await button.focus();
    await page.keyboard.press('Enter');
    assert(await modal.isVisible());
    assert.match(await panel(),/WSL 输入已连接/);
    assert.match(await panel(),/CUDA 初始化失败/);
    assert.match(await page.innerText("#monitorModel"),/Whisper small/);
    assert.match(await panel(),/中位数 4.82 秒 · P95 5.87 秒/);
    assert.match(await panel(),/2.53 秒/);
    assert.match(await panel(),/3.34 秒/);
    assert.match(await panel(),/167 ms/);
    assert.match(await panel(),/37740/);
    assert.doesNotMatch(await panel(),/隐私测试|NaN|undefined/);
    assert.equal(await count(),1);
    assert.equal(await page.textContent('#monitorProcesses tbody tr:first-child td:nth-child(3)'),'—');
    for(let i=0;i<30;i++)await step();
    assert.equal(await page.locator('#monitorMeters>div:first-child i').count(),30);
    assert.match(await panel(),/11.4%/);
    await shot('fallback');
    await page.click('#monitorHistory summary');
    assert.equal(await page.locator('#monitorHistory tbody tr').count(),3);
    assert.match(await panel(),/未发送/);
    assert.doesNotMatch(await panel(),/隐私测试/);
    await shot('history');
    await page.setViewportSize({width:700,height:460});
    assert(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert(await button.evaluate(el=>el.getBoundingClientRect().right<=innerWidth));
    await preview('idle',{...asr,device:'cuda',compute:'float16',fallback:null,history:[]});
    assert.equal(await button.innerText(),'GPU');
    assert.match(await panel(),/GPU · CUDA FP16/);
    assert.doesNotMatch(await panel(),/失败|5.87/);
    await preview('idle',asr,randomUUID());
    assert.equal(await button.innerText(),'GPU');
    await shot('gpu-small');
    await preview('idle',{...asr,model:'large-v3-turbo',device:'cuda',compute:'float16',fallback:null,history:[]});
    assert.match(await page.innerText("#monitorModel"),/Whisper Large V3 Turbo/);
    assert.doesNotMatch(await page.innerText("#monitorModel"),/Whisper small/);
    const model=page.locator('#monitorChoice'),apply=page.locator('#monitorApply');
    assert.equal(await model.inputValue(),'large-v3-turbo');
    assert.equal(await apply.innerText(),'重启语音');
    assert(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await shot('gpu-turbo');
    await page.evaluate(()=>window.failed=true);
    await step();
    assert.match(await panel(),/负载暂不可用/);
    assert.doesNotMatch(await panel(),/sensitive|NVIDIA|37740/);
    await page.evaluate(()=>window.failed=false);
    await step();
    assert.match(await panel(),/NVIDIA/);
    await page.evaluate(()=>{
      window.visible=value=>{
        Object.defineProperty(document,'hidden',{configurable:true,value:!value});
        document.dispatchEvent(new Event('visibilitychange'));
      };
      visible(false);
    });
    const paused=await count();
    await step();
    assert.equal(await count(),paused);
    await page.evaluate(()=>visible(true));
    assert.equal(await count(),paused+1);
    await page.evaluate(()=>window.defer=true);
    await step();
    await page.clock.fastForward(4050);
    assert.match(await panel(),/采样超时/);
    assert.doesNotMatch(await panel(),/37740/);
    await page.evaluate(()=>{window.defer=false;finish({at:Date.now()-10000,cpuPct:99})});
    assert.match(await panel(),/负载暂不可用/);
    const requests=()=>page.evaluate(()=>requests);
    const gpu={...asr,device:'cuda',compute:'float16',fallback:null,history:[]};
    await preview('idle',{...gpu,model:'unknown'});
    assert.equal(await button.innerText(),'GPU');
    assert(await apply.isDisabled()&&await model.isDisabled());
    assert.match(await panel(),/未知模型/);
    for(const phase of ['recording','recognizing','sending']){
      await preview(phase,gpu,info.thread,at);
      assert(await apply.isDisabled());
    }
    const question=page.locator('#question');
    await preview('draft',gpu,info.thread,at);
    await model.selectOption('large-v3-turbo');
    assert.equal(await apply.innerText(),'切换并重启');
    await apply.click();
    assert.match(await question.innerText(),/清空/);
    await question.locator('button[type=button]').click();
    assert.deepEqual(await requests(),[]);
    await apply.click();
    await preview('unconfirmed',gpu,info.thread,at+1);
    await question.locator('[value=ok]').click();
    assert.deepEqual(await requests(),[]);
    await apply.click();
    await question.locator('[value=ok]').click();
    await page.waitForFunction(()=>requests.length===1);
    assert.deepEqual(await requests(),[{thread:info.thread,model:'large-v3-turbo',expectedPid:gpu.pid,startedAt:at+1,allowDraft:true}]);
    assert(await apply.isDisabled()&&await model.isDisabled());
    await preview('offline');
    assert.match(await panel(),/正在重启/);
    const nextGpu={...gpu,pid:5620,model:'large-v3-turbo'};
    await preview('idle',nextGpu);
    assert(await apply.isDisabled());
    await page.evaluate(()=>managed({ok:true,message:'已启动 Turbo'}));
    assert.match(await panel(),/已启动 Turbo/);
    assert.equal(await model.inputValue(),nextGpu.model);
    assert.equal(await apply.innerText(),'重启语音');
    await apply.click();
    assert.deepEqual((await requests())[1],{thread:info.thread,model:nextGpu.model,expectedPid:5620,startedAt:0,allowDraft:false});
    await page.evaluate(()=>managed({ok:false,message:'采集端正在录音'}));
    assert.match(await panel(),/采集端正在录音/);
    assert(await apply.isEnabled());
    await preview('offline');
    assert.doesNotMatch(await panel(),/39500|FP16/);
    await preview('idle');
    assert.match(await panel(),/未提供监控数据.*Workspace/);
    assert(await apply.isDisabled());
    await page.keyboard.press('Escape');
    await modal.waitFor({state:'hidden'});
    const stopped=await count();
    await step();
    assert.equal(await count(),stopped);
    await page.evaluate(()=>window.defer=true);
    await button.click();
    await page.evaluate(()=>window.defer=false);
    const next=randomUUID();
    await emit({...info,thread:next});
    await page.evaluate(()=>finish({at:Date.now(),cpuPct:99.8}));
    assert.match(await panel(),/NVIDIA/);
    assert.doesNotMatch(await panel(),/99.8%/);
    assert.equal(await page.evaluate(()=>reads.at(-1)),next);
    await emit({op:'voiceError'});
    assert(await button.isHidden());
    assert(await modal.isHidden());
    assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/39500|隐私测试|cuda_init/);
    assert.deepEqual(errors,[]);
    console.log('PASS voice monitor device, privacy, phases, process isolation, timing, polling and layout');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
