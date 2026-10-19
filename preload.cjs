const {contextBridge,ipcRenderer}=require('electron');
const methods=Object.fromEntries(['state','login','collect','saveSettings','upload','openProblem','openCloud','reviewAction','batchReviewAction','saveReviewSettings'].map(name=>[name,(...args)=>ipcRenderer.invoke('tracker:'+name,...args)]));
methods.onSwitchTab=fn=>ipcRenderer.on('tracker:switchTab',(_,tab)=>fn(tab));
contextBridge.exposeInMainWorld('tracker',Object.freeze(methods));
