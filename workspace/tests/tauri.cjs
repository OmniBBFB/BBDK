// Install the Tauri surface only. Tests can reply through window.emit and
// stream PTY bytes through window.outputs.get(id).onmessage(arrayBuffer).
module.exports = function install(platform = 'Win32') {
  Object.defineProperty(navigator, 'platform', {value: platform});
  window.log = [];
  window.calls = [];
  window.outputs = new Map();
  window.__TAURI__ = {
    event: {
      async listen(event, fn) {
        if (event !== 'workspace-message') throw Error('unexpected subscription');
        await Promise.resolve();
        window.emit = payload => fn({payload});
      }
    },
    core: {
      Channel: class {},
      async invoke(op, {output, ...args} = {}) {
        calls.push({op, ...args});
        switch (op) {
          case 'native_available': return sessionStorage.getItem('native');
          case 'native_open':
            if (window.nativeError) throw Error(window.nativeError);
            break;
          case 'native_layout': case 'native_close': break;
          case 'chat_titles': return window.titleReply?.(args) ?? null;
          case 'chat_outcomes': return window.outcomeReply?.(args.sessions) ?? null;
          case 'codex_quota': return window.quotaReply?.() ?? null;
          case 'reverse_tunnel': return window.tunnelReply?.(args.action) ?? {state:'unconfigured'};
          case 'helper_send':
            if (!window.emit) throw Error('missing listener');
            log.push(args.message);
            return window.respond?.(args.message);
          case 'open_pty': outputs.set(args.id, output); break;
          case 'open_outtray': break;
          case 'clipboard_write': window.clip = args.text; break;
          case 'clipboard_read': return window.clip;
          case 'input_pty': case 'resize_pty': case 'ack_pty': case 'close_pty': break;
          default: throw Error('unexpected command ' + op);
        }
      }
    }
  };
};
