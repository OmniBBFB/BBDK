'use strict';

async function activateLink(event,url){
  if(!event.shiftKey&&desktop.isOuttray(url)){
    try{await desktop.openOuttray(url)}
    catch{notice('无法打开 Outtray，请按住 Shift 点击复制链接')}
    return;
  }
  try{
    await desktop.writeText(url);
    notice('链接已复制');
  }catch{notice('系统剪贴板不可用')}
}

const renderMarkdown=(()=>{
  const markdown=markdownit({html:false,breaks:true});
  const {validateLink,normalizeLink,utils:{escapeHtml}}=markdown;
  markdown.normalizeLink=url=>url.startsWith('/')?url:normalizeLink(url);
  markdown.validateLink=url=>{
    if(!validateLink(url))return false;
    if(/^\/(?![\/\\])/.test(url))return true;
    if(!/^https?:\/\//i.test(url))return false;
    try{return !!new URL(url).hostname}catch{return false}
  };
  markdown.renderer.rules.image=(tokens,i)=>escapeHtml(tokens[i].content);
  markdown.renderer.rules.link_open=(tokens,i)=>{
    const href=tokens[i].attrGet('href');
    const url=escapeHtml(href);
    const action=desktop.isOuttray(href)?'在浏览器打开 Outtray，Shift+点击复制':'点击复制';
    return `<button type="button" data-link="${url}" title="${action} · ${url}">`;
  };
  markdown.renderer.rules.link_close=()=>'</button>';

  function followLink(e){
    const link=e.target.closest('button[data-link]');
    if(!link||!e.currentTarget.contains(link))return;
    activateLink(e,link.dataset.link);
  }
  return text=>{
    const el=document.createElement('div');
    el.className='markdown';
    el.innerHTML=markdown.render(text);
    el.onclick=followLink;
    return el;
  };
})();
