'use strict';

// Older workstations identify a split only via the cursor and continuation ID.
function legacyPart(item,next,previous,size){
  let start=0, id=previous?.id;
  if(next?.startsWith('ad-part:')){
    const c=JSON.parse(next.slice('ad-part:'.length));
    if(!c.ID||!Number.isSafeInteger(c.End)||c.End<=0)throw 'incomplete';
    start=c.End;
    id=c.ID;
  }else if(!previous)return;
  const end=start+size;
  if(item.message_id!==(previous?id+':part:'+end:id))throw 'incomplete';
  return {id,start,end,total:previous?.total??end};
}

// History is newest first. Only publish a complete page of logical messages,
// so Markdown (including links and fenced blocks) is parsed exactly once.
async function completeHistoryPage(read,cursor,checkpoint){
  const seen=new Set(), items=[], chunks=[], encoder=new TextEncoder();
  let previous, tail;
  do{
    const key=cursor;
    seen.add(key);
    const page=checkpoint.get(key)??await read(key);
    cursor=page.next_cursor;
    if((cursor&&seen.has(cursor))||(previous&&!page.items.length))throw 'incomplete';
    for(const [index,item] of page.items.entries()){
      if(item.truncated)throw 'old_station';
      const last=index===page.items.length-1;
      if(!previous&&!item.part&&!(last&&cursor?.startsWith('ad-part:'))){
        items.push(item);
        continue;
      }
      const size=encoder.encode(item.text).length;
      const part=item.part??legacyPart(item,last?cursor:null,previous,size);
      const {id,start,end,total,version}=part;
      if(!id||!Number.isSafeInteger(start)||start<0||!size||end-start!==size||
         !Number.isSafeInteger(total)||end>total||
         (item.part&&!version)||(start&&(!last||!cursor)))throw 'incomplete';
      if(previous){
        if(index!==0||tail.role!==item.role||previous.id!==id||previous.start!==end||
           previous.version!==version||previous.total!==total)throw 'incomplete';
      }else{
        if(end!==total||item.message_id!==id)throw 'incomplete';
        tail=item;
      }
      chunks.push(item.text);
      previous=part;
      if(start===0){
        items.push({role:tail.role,message_id:id,text:chunks.reverse().join('')});
        chunks.length=0;
        previous=null;
      }
    }
    // A versioned cursor detects a concurrent edit on resume. Legacy cursors
    // lack that guarantee, so restart legacy reads after a prolonged outage.
    if(previous?.version)checkpoint.set(key,page);
  }while(previous||(!items.length&&cursor));
  return {items,next_cursor:cursor};
}

async function readHistory(read,cursor,checkpoint){
  const transient=code=>['connection','offline','timeout','rate_limited'].includes(code);
  async function readWithRetry(key){
    try{return await read(key)}
    catch(code){
      if(!transient(code))throw code;
      if(code==='rate_limited')await new Promise(resolve=>setTimeout(resolve,1100));
      return read(key);
    }
  }
  try{
    const page=await completeHistoryPage(readWithRetry,cursor,checkpoint);
    checkpoint.clear();
    return page;
  }catch(code){
    if(!transient(code))checkpoint.clear();
    throw code;
  }
}
