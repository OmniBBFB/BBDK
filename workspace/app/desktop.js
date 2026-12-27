'use strict';

// Keep saved panel IDs stable across launches. A PTY ID belongs to exactly one
// connection, so delayed output and acknowledgements cannot reach a reopened pane.
const desktop = (() => {
  const api = window.__TAURI__;
  const windows = /Win/.test(navigator.platform);
  const mac = /Mac/.test(navigator.platform);
  const linux = /Linux/.test(navigator.platform);
  let subscription, sequence = 0;
  const wsl = {wsl:'local', managed:'native', 'screen-codex':'codex', 'screen-shell':'shell'};

  function listen(receive) {
    if (!api) return;
    subscription = api.event.listen('workspace-message', event => receive(event.payload))
      .then(() => true, () => false);
  }
  async function send(message) {
    if (!(await subscription)) throw new Error('无法连接桌面组件');
    return api.core.invoke('helper_send', {message});
  }
  async function nativeAvailable() {
    if (!(windows || linux) || !(await subscription)) return null;
    return api.core.invoke('native_available').catch(() => null);
  }
  function nativeTerminal({id,kind,host,cwd,renderer},onError) {
    // A pane may be removed while its terminal is starting.
    let closed=false, started=false;
    const close=()=>api.core.invoke('native_close',{id}).catch(onError);
    return {
      async open() {
        await api.core.invoke('native_open',{id,renderer,target:{kind,host,cwd}});
        started=true;
        if(closed)await close();
      },
      close() {
        closed=true;
        if(started)close();
      }
    };
  }
  function terminal(session, term, onExit, onError) {
    const {kind, host, cwd} = session;
    const size = () => ({cols:term.cols, rows:term.rows});
    if (windows && Object.hasOwn(wsl,kind)) {
      const request = (op, fields = {}) => send({op, id:session.id, ...fields});
      const target = {kind:wsl[kind],host,cwd};
      if(kind==='managed' && session.resumeThread)target.resumeThread=session.resumeThread;
      return {
        open: () => request('open',{...target,...size()}),
        write: data => request('input',{data}).catch(onError),
        resize: () => request('resize',size()).catch(onError),
        close: () => request('close').catch(onError)
      };
    }
    const id = ++sequence;
    const target = {kind,host,cwd,session:session.id};
    const command = (op, fields = {}) => api.core.invoke(op,{id,...fields});
    let closed = false, started = false;
    return {
      async open() {
        if (!api) throw new Error('请在 Workspace 桌面应用中打开终端');
        const output = new api.core.Channel();
        output.onmessage = bytes => {
          if (closed) return;
          if (!bytes.byteLength) {
            closed = true;
            onExit();
            return;
          }
          term.write(new Uint8Array(bytes),() => {
            if (!closed) command('ack_pty').catch(onError);
          });
        };
        await command('open_pty',{target,...size(),output});
        started = true;
        if (closed) return command('close_pty');
      },
      write: data => command('input_pty',{data}).catch(onError),
      resize: () => command('resize_pty',size()).catch(onError),
      close() {
        closed = true;
        if (started) command('close_pty').catch(onError);
      }
    };
  }
  return {
    windows, mac, linux, listen, send, terminal, nativeAvailable, nativeTerminal,
    voiceResources: thread => api.core.invoke('voice_resources',{thread}),
    manageVoice: request => api.core.invoke('voice_manage',request),
    chatTitles: async args => api ? api.core.invoke('chat_titles',args) : null,
    chatOutcomes: async sessions => api ? api.core.invoke('chat_outcomes',{sessions}) : null,
    codexQuota: () => api ? api.core.invoke('codex_quota') : null,
    reverseTunnel: action => api.core.invoke('reverse_tunnel',{action}),
    nativeLayout: layout => api.core.invoke('native_layout',{layout}),
    isOuttray: url => windows && /^http:\/\/127\.0\.0\.1:(?:8766|28766)\//.test(url)
      && !/[\x00-\x1f\x7f-\x9f\\]/.test(url),
    openOuttray: url => api.core.invoke('open_outtray',{url}),
    writeText: text => api.core.invoke('clipboard_write',{text}),
    readText: () => api.core.invoke('clipboard_read')
  };
})();

// Some custom WebView origins expose getRandomValues but not randomUUID.
function requestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = bytes[6] & 15 | 64;
  bytes[8] = bytes[8] & 63 | 128;
  return Array.from(bytes,(x,i) => ([4,6,8,10].includes(i)?'-':'')+x.toString(16).padStart(2,'0')).join('');
}
