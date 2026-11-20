/* window.tracker 适配层：把 QWebChannel 桥伪装成 Electron preload 的同名接口，
   渲染层 renderer.js 零改动。运行时由 app.py 注入（前置 qwebchannel.js 源码）。 */
(() => {
  const callbacks = new Map();
  const pending = new Map();
  const STRIP = /^Error invoking remote method '[^']+': Error: /;
  let bridge;
  let requestId = 0;
  let readyResolve;
  const ready = new Promise(resolve => { readyResolve = resolve; });

  const METHODS = ['state', 'login', 'collect', 'saveSettings', 'upload', 'openProblem',
    'openCloud', 'reviewAction', 'batchReviewAction', 'saveReviewSettings'];

  const tracker = { onSwitchTab(fn) { callbacks.set('switch_tab', tab => fn(tab)); } };
  for (const name of METHODS) {
    tracker[name] = (...args) => ready.then(() => new Promise((resolve, reject) => {
      const id = ++requestId;
      pending.set(id, { resolve, reject });
      try {
        bridge.call(name, JSON.stringify(args), id);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    }));
  }
  window.tracker = Object.freeze(tracker);

  new QWebChannel(qt.webChannelTransport, channel => {
    bridge = channel.objects.backend;
    bridge.resultReady.connect((id, json) => {
      const request = pending.get(id);
      if (!request) return;
      pending.delete(id);
      try {
        const response = JSON.parse(json);
        if (response.ok) request.resolve(response.value);
        else request.reject(new Error(String(response.error || '操作失败').replace(STRIP, '')));
      } catch (error) { request.reject(error); }
    });
    bridge.eventReady.connect((name, json) => {
      const fn = callbacks.get(name);
      if (!fn) return;
      try { fn(...JSON.parse(json)); } catch (error) { console.error(error); }
    });
    readyResolve();
  });
})();
