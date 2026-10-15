const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('tracker',Object.freeze(Object.fromEntries(['state','login','collect','saveSettings','upload','openProblem','openCloud'].map(name=>[name,(...args)=>ipcRenderer.invoke('tracker:'+name,...args)]))));
