'use strict';

function createVoiceMonitor(phases) {
  const modal=$('#voiceMonitor'), button=$('#voiceMonitorButton');
  const history=$('#monitorHistory'), meters=$('#monitorMeters');
  const missing='—';
  const elapsed=ms=>!Number.isFinite(ms)?missing:ms<1000?ms+' ms':(Math.round(ms/10)/100).toFixed(2)+' 秒';
  const clock=at=>new Date(at).toLocaleTimeString('zh-CN',{hour12:false});
  const percent=n=>Number.isFinite(n)?Number(n.toFixed(1))+'%':missing;
  const gib=n=>Number.isFinite(n)?(n/2**30).toFixed(1)+' GiB':missing;
  const reasons={
    no_device:'未检测到可用的 CUDA 设备',
    cuda_init:'CUDA 初始化失败',
    runtime:'CUDA 运行库不可用',
    out_of_memory:'GPU 初始化时内存不足'
  };
  let thread,metrics,phase,connected,timer,generation=0;
  const samples=[];
  const choice=$('#monitorChoice'), apply=$('#monitorApply'), result=$('#monitorResult');
  const models=Object.fromEntries([...choice.options].filter(o=>o.value).map(o=>[o.value,o.text]));
  const needsApproval=()=>phase==='draft'||phase==='unconfirmed';
  let startedAt,pending=false;

  function feedback(message='',state=''){
    result.textContent=message;
    result.dataset.state=state;
  }

  function available(){
    return metrics?.pid>0&&Object.hasOwn(models,metrics.model)&&
      Number.isSafeInteger(startedAt)&&startedAt>=0&&
      (['idle','sent','cancelled','empty','error'].includes(phase)||(needsApproval()&&startedAt>0));
  }

  function controls(){
    choice.disabled=apply.disabled=pending||!available();
    apply.textContent=pending?'正在重启…':choice.value&&choice.value!==metrics?.model?'切换并重启':'重启语音';
  }

  choice.onchange=()=>{feedback();controls()};
  apply.onclick=async()=>{
    if(pending||!available()||!Object.hasOwn(models,choice.value))return;
    const request={thread,model:choice.value,expectedPid:metrics.pid,startedAt,allowDraft:needsApproval()};
    if(request.allowDraft){
      const previous=phase;
      if(!await ask('清空当前语音草稿并重启？','本次转写尚未确认送达。需要保留时，请先取消并复制转写。'))return;
      if(thread!==request.thread||metrics?.pid!==request.expectedPid||startedAt!==request.startedAt||phase!==previous){
        feedback('采集状态已变化，请重新确认。','error');
        return;
      }
    }
    pending=true;
    controls();
    feedback('等待 BBDK 重新就绪，请稍候再说话。');
    let reply;
    try{reply=await desktop.manageVoice(request)}catch{}
    pending=false;
    if(thread===request.thread){
      feedback(reply?.message||'无法管理语音服务，请检查 BBDK 安装。',reply?.ok?'ok':'error');
    }
    choice.value=Object.hasOwn(models,metrics?.model)?metrics.model:'';
    controls();
  };

  function row(parent,values){
    const tr=add(parent,'tr');
    for(const value of values)add(tr,'td','',String(value??missing));
  }

  function timing(records){
    const complete=records.filter(t=>Number.isFinite(t.totalMs));
    const latest=complete.at(-1);
    $('#monitorTotal').textContent=elapsed(latest?.totalMs);
    $('#monitorAudio').textContent=latest?clock(latest.at)+' · 录音 '+elapsed(latest.audioMs):'暂无定稿';
    $('#monitorWait').textContent=elapsed(latest?.waitMs);
    $('#monitorFinal').textContent=elapsed(latest?.finalMs);
    $('#monitorDelivery').textContent=elapsed(latest?.deliveryMs);
    const [wait,final]=$('.monitorBar').children;
    wait.style.flexGrow=latest?.waitMs||0;
    final.style.flexGrow=latest?.finalMs||0;
    const times=complete.map(t=>t.totalMs).sort((a,b)=>a-b);
    const n=times.length;
    const median=n&&Math.round((times[Math.floor((n-1)/2)]+times[Math.floor(n/2)])/2);
    $('#monitorStats').textContent=n
      ?'最近 '+n+' 次定稿 · 中位数 '+elapsed(median)+' · P95 '+elapsed(times[Math.ceil(n*.95)-1])
      :'从录音结束算到文字定稿，投递耗时单独统计';
    history.hidden=!records.length;
    const failures=records.filter(r=>r.phase==='error').length;
    history.querySelector('summary').textContent='最近 '+records.length+' 次录音 · '+n+' 次定稿'+
      (failures?' · '+failures+' 次失败':'');
    const rows=history.querySelector('tbody');
    rows.replaceChildren();
    for(const r of records.slice().reverse()){
      row(rows,[clock(r.at),elapsed(r.audioMs),elapsed(r.waitMs),elapsed(r.finalMs),
                elapsed(r.totalMs),elapsed(r.deliveryMs),phases[r.phase]?.[0]||missing]);
    }
  }

  function status(){
    const gpu=metrics?.device==='cuda',cpu=metrics?.device==='cpu';
    const fallback=cpu&&metrics.fallback;
    const device=gpu?'GPU':fallback?'CPU 回退':cpu?'CPU':'设备未知';
    button.dataset.device=gpu?'gpu':fallback?'fallback':'';
    button.querySelector('span').textContent=device;
    const reason=fallback?(reasons[metrics.fallback]||'GPU 不可用')+'，已切换到 CPU。':
      phase==='offline'?'采集端未连接，等待 BBDK 就绪。':
      !metrics?'未提供监控数据。请先重开 Workspace，再检查 BBDK 版本。':'';
    button.setAttribute('aria-label','查看语音监控 · '+device);
    button.title='查看语音监控 · '+device+(reason?' · '+reason:'');
    if(!modal.open)return;
    $('#monitorDevice').dataset.device=button.dataset.device;
    $('#monitorDevice').textContent=device+(gpu?' · CUDA':'')+
      (metrics?.compute==='float16'?' FP16':metrics?.compute==='int8'?' · INT8':'');
    const model=Object.hasOwn(models,metrics?.model)?models[metrics.model]:'未知模型';
    $('#monitorModel').textContent=metrics?model+' · 加载 '+elapsed(metrics.loadMs):'';
    controls();
    $('#monitorPhase').textContent=phases[phase]?.[0]||missing;
    $('#monitorChannel').textContent='WSL 输入'+(connected==null?'待确认':connected?'已连接':'未连接');
    $('#monitorWarning').textContent=reason;
    timing(metrics?.history||[]);
  }

  function resources(data){
    const gpu=data?.gpu;
    $('#monitorCard').textContent=gpu?gpu.name+(Number.isFinite(gpu.tempC)?' · '+gpu.tempC+' °C':''):
      data?'未获取到 NVIDIA 显卡信息':'';
    meters.replaceChildren();
    const ratio=x=>Number.isFinite(x?.usedBytes)&&x.totalBytes>0?100*x.usedBytes/x.totalBytes:null;
    const metricsList=[
      ['CPU',percent(data?.cpuPct),s=>s.cpuPct],
      ['内存',gib(data?.usedBytes),ratio,data?.totalBytes],
      ['GPU',percent(gpu?.utilPct),s=>s.gpu?.utilPct],
      ['显存',gib(gpu?.usedBytes),s=>ratio(s.gpu),gpu?.totalBytes]
    ];
    for(const [title,value,read,capacity] of metricsList){
      const meter=add(meters,'div');
      add(meter,'span','',title);
      add(meter,'strong','',value);
      if(capacity)add(meter,'small','',' / '+gib(capacity));
      const trend=add(meter,'div','monitorTrend');
      trend.style.setProperty('--start',31-samples.length);
      trend.title=title+'使用率，每 2 秒采样，最多显示 30 个点';
      for(const item of samples){
        const pct=read(item);
        const bar=add(trend,'i');
        if(Number.isFinite(pct)){
          bar.style.height=Math.max(2,Math.min(100,pct))+'%';
          bar.title=clock(item.at)+' · '+percent(pct);
        }
      }
    }
    const rows=$('#monitorProcesses tbody');
    rows.replaceChildren();
    const asr=metrics&&data?.asr?.pid===metrics.pid?data.asr:null;
    for(const [name,proc,pid] of [['识别 · Whisper',asr,metrics?.pid],['播报 · CosyVoice',data?.tts]]){
      const seconds=Math.max(0,Math.floor((data?.at-proc?.startedAt)/1000));
      const age=proc?.startedAt?[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60]
        .map(n=>String(n).padStart(2,'0')).join(':'):missing;
      row(rows,[name,proc?.pid??pid,
        percent(proc?.cpuPct),Number.isFinite(proc?.rssBytes)?Math.round(proc.rssBytes/2**20)+' MiB':missing,
        proc?.threads,age]);
    }
  }

  function restart(){
    const run=++generation;
    clearTimeout(timer);
    samples.length=0;
    if(!modal.open||document.hidden||!thread)return;
    $('#monitorSample').textContent='正在读取负载';
    resources(null);
    const active=()=>run===generation&&modal.open&&!document.hidden;
    async function poll(){
      if(!active())return;
      timer=setTimeout(()=>{
        if(!active())return;
        samples.length=0;
        resources(null);
        $('#monitorSample').textContent='采样超时，等待读取负载';
      },4000);
      let data;
      try{data=await desktop.voiceResources(thread)}catch{}
      if(!active())return;
      clearTimeout(timer);
      if(Number.isFinite(data?.at)&&Math.abs(Date.now()-data.at)<6000){
        samples.push(data);
        if(samples.length>30)samples.shift();
        $('#monitorSample').textContent=clock(data.at)+' 更新 · 每 2 秒采样';
      }else{
        samples.length=0;
        data=null;
        $('#monitorSample').textContent='负载暂不可用，正在重试';
      }
      resources(data);
      timer=setTimeout(poll,2000);
    }
    poll();
  }

  button.onclick=()=>{
    showModal(modal);
    status();
    restart();
  };
  $('#monitorClose').onclick=()=>modal.close();
  modal.addEventListener('close',()=>{if(!modal.open)restart()});
  document.addEventListener('visibilitychange',restart);
  return {
    bind(value){
      thread=value;
      connected=metrics=null;
      phase='offline';
      choice.value='';
      feedback();
      button.hidden=!thread||!desktop.windows;
      history.open=false;
      if(!thread)modal.close();
      status();
      restart();
    },
    channel(value){
      if(connected===value)return;
      connected=value;
      status();
    },
    preview(next,report,at){
      const previous=metrics?.pid,previousModel=metrics?.model;
      startedAt=at;
      phase=next;
      metrics=next!=='offline'&&report?.v===1&&Array.isArray(report.history)?report:null;
      if(!pending&&(previous!==metrics?.pid||previousModel!==metrics?.model)){
        choice.value=Object.hasOwn(models,metrics?.model)?metrics.model:'';
        feedback();
      }
      status();
      if(previous!==metrics?.pid)restart();
    }
  };
}
