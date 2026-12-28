const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const path=require('node:path');

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME});
  try{
    for(const mode of ['current','legacy','retry','changed','interrupted','truncated','cycle','gap']){
      const page=await browser.newPage();
      page.setDefaultTimeout(3500);
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.addInitScript(require('./tauri.cjs'),'Win32');
      await page.addInitScript(mode=>{
        const chat={id:'111111111111',kind:'chat',name:'接管',stationKey:'key',workstation:'work',thread:'alpha'};
        localStorage.setItem('workspace-v3',JSON.stringify({sessions:[chat],layout:1,visible:[chat.id],active:chat.id}));
        const text=['开头 **中文** ✈️\n\n[查看报告](http://127.0.0.1:8766/r/','reportId)\n\n```js\nconst x = ','42;\n```\n结尾'];
        const offset=i=>new TextEncoder().encode(text.slice(0,i).join('')).length;
        const cursor=i=>i?'ad-part:'+JSON.stringify({Source:'',ID:'long',End:offset(i)}):'older';
        const fragment=i=>({
          role:'assistant',message_id:i===2?'long':'long:part:'+offset(i+1),text:text[i],truncated:false,
          ...(mode==='legacy'?{}:{part:{id:'long',start:offset(i),end:offset(i+1),total:offset(3),version:'one'}})
        });
        window.queries=[];
        window.respond=m=>{
          if(m.op!=='remote')return;
          const reply=(result,error)=>queueMicrotask(()=>emit({op:'remote',id:m.id,result,error}));
          if(m.method==='info')return reply({paired:true,station_key:'key',workstation:'work'});
          if(m.method==='sessions.list')return reply({items:[{session_id:'alpha',state:'idle',can_send_message:true,updated_at_ms:1}]});
          if(m.method!=='history.page')throw Error('Unexpected write: '+m.method);
          const key=m.params.cursor;
          queries.push(key||'first');
          if(key==='older')return reply({items:[{role:'assistant',message_id:'earlier',text:'旧消息'}]});
          const i=!key?2:key===cursor(2)?1:0;
          const item=fragment(i);
          if(i===1&&mode==='retry'&&queries.length<=3)return reply(null,'connection');
          if(i===1&&queries.length===2){
            if(mode==='interrupted')return reply(null,'connection');
            if(mode==='cycle')return reply({items:[item],next_cursor:key});
            if(mode==='truncated')return reply({items:[{role:'assistant',message_id:'long',text:'丢失',truncated:true}]});
            if(mode==='gap')item.part.end--;
            if(mode==='changed')item.part.version='two';
          }
          reply({items:[item],next_cursor:cursor(i)});
        };
      },mode);
      await page.goto(pathToFileURL(path.resolve(__dirname,'../app/index.html')).href);
      const messages=page.locator('.history .assistant');
      if(['retry','changed','truncated','gap','cycle'].includes(mode)){
        const retry=page.getByRole('button',{name:'重试加载正文'});
        await retry.waitFor();
        assert.equal(await messages.count(),0);
        await page.fill('.composer textarea','本地草稿');
        await retry.click();
        assert.equal(await page.inputValue('.composer textarea'),'本地草稿');
      }
      await messages.first().waitFor();
      if(mode==='retry'){
        const cursors=await page.evaluate(()=>queries);
        assert.equal(cursors.filter(c=>c==='first').length,1);
        assert.equal(cursors[1],cursors[3]);
      }
      if(mode==='interrupted'){
        const cursors=await page.evaluate(()=>queries);
        assert.equal(cursors.length,4);
        assert.equal(cursors[1],cursors[2]);
      }
      assert.match(await messages.first().textContent(),/开头.*中文/s);
      assert.match(await messages.first().textContent(),/结尾/);
      assert.equal(await messages.count(),1);
      assert.equal(await messages.locator('button[data-link]').getAttribute('data-link'),'http://127.0.0.1:8766/r/reportId');
      assert.equal((await messages.locator('code').innerText()).trim(),'const x = 42;');
      await page.getByRole('button',{name:'加载更早的消息'}).click();
      await messages.nth(1).waitFor();
      assert.match(await messages.first().textContent(),/旧消息/);
      assert.equal(await messages.count(),2);
      assert.deepEqual(errors,[]);
      await page.close();
      console.log('PASS complete message',mode);
    }
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
