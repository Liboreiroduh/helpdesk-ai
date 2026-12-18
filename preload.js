'use strict';
// Ponte mínima e isolada: o painel local só enxerga esta API.
// Fase 2a: canais do motor Ghost, treinamento versionado, conversas/modos,
// sugestões de copiloto e pausa global — todos com erro genérico no main.
const { contextBridge, ipcRenderer } = require('electron');

// Desembrulha o padrão {ok,data}|{ok,error} usado nos canais da Fase 2a.
function unwrap(promise) {
  return promise.then(r => {
    if (!r || typeof r !== 'object' || !('ok' in r)) return r;
    if (!r.ok) throw new Error(r.error || 'Falha não especificada.');
    return r.data;
  });
}

contextBridge.exposeInMainWorld('ledcollor', {
  // ---- Fase 1 (mantidos)
  storeGet: (key, fallback) => ipcRenderer.invoke('store:get', key, fallback),
  storeSet: (key, value) => ipcRenderer.invoke('store:set', key, value),
  reloadWhatsApp: () => ipcRenderer.invoke('wa:reload'),
  refreshWaCache: () => ipcRenderer.invoke('wa:refreshCache'),
  openWhatsAppDevTools: () => ipcRenderer.invoke('wa:devtools'),
  mapWhatsAppUI: () => unwrap(ipcRenderer.invoke('wa:mapUI')),
  setAutoLaunch: (on) => ipcRenderer.invoke('app:setAutoLaunch', on),
  setPanelExpanded: (on) => ipcRenderer.invoke('app:setPanelExpanded', on),
  onWhatsAppStatus: (cb) => ipcRenderer.on('wa:status', (e, payload) => cb(payload)),
  // ---- Fase 2a (motor Ghost + atendimento)
  ghostGetConfig: () => unwrap(ipcRenderer.invoke('ghost:getConfig')),
  ghostSetConfig: (patch) => unwrap(ipcRenderer.invoke('ghost:setConfig', patch)),
  ghostTestConnection: () => unwrap(ipcRenderer.invoke('ghost:testConnection')),
  ghostSetMode: (mode) => unwrap(ipcRenderer.invoke('ghost:setMode', mode)),
  trainingGet: () => unwrap(ipcRenderer.invoke('training:get')),
  trainingSave: (training) => unwrap(ipcRenderer.invoke('training:save', training)),
  trainingList: () => unwrap(ipcRenderer.invoke('training:list')),
  trainingRestore: (version) => unwrap(ipcRenderer.invoke('training:restore', version)),
  chatsList: () => unwrap(ipcRenderer.invoke('chats:list')),
  chatsSetMode: (chatId, mode) => unwrap(ipcRenderer.invoke('chats:setMode', chatId, mode)),
  chatsReset: (chatId) => unwrap(ipcRenderer.invoke('chats:reset', chatId)),
  suggApprove: (chatId) => unwrap(ipcRenderer.invoke('sugg:approve', chatId)),
  suggDiscard: (chatId) => unwrap(ipcRenderer.invoke('sugg:discard', chatId)),
  pauseGlobal: (on) => unwrap(ipcRenderer.invoke('app:pauseGlobal', on)),
  waStatusNow: () => unwrap(ipcRenderer.invoke('wa:statusNow')),
  onPush: (cb) => ipcRenderer.on('push', (e, payload) => cb(payload))
});
