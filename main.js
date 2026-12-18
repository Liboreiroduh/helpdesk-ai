'use strict';
// Helpdesk AI — aplicativo local
// Janela principal: painel lateral local + WhatsApp Web em WebContentsView.
// A sessão do WhatsApp persiste em partition "persist:whatsapp" (sem QR a cada abertura).
// Fase 2a: motor Ghost (ghost.js) no main process + adaptador de leitura/envio
// (wa/adapter.js) injetado no mundo isolado da view + fila serial de envio.
const { app, BrowserWindow, WebContentsView, session, Tray, Menu, ipcMain, nativeImage, shell } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const { JsonStore } = require('./storage');
const { createGhost } = require('./ghost');
const { ADAPTER_SCRIPT, ADAPTER_WORLD } = require('./wa/adapter');
const { BRIDGE_SCRIPT } = require('./wa/internals');

const WHATSAPP_URL = 'https://web.whatsapp.com/';
const PANEL_WIDTH_EXPANDED = 340;
const PANEL_WIDTH_COLLAPSED = 340;
let sidebarWidth = PANEL_WIDTH_EXPANDED;
// Cooldown padrão portado da extensão (DEFAULTS.cooldownSeconds = 35).
const COOLDOWN_MS = 35000;
// Intervalo do polling do adaptador (leitura receptiva; sem disparo em massa).
const POLL_MS = 2500;
let win = null, wa = null, tray = null, store = null, ghost = null;
let waRetryCount = 0, quitting = false;
// Estado Fase 2a
let adapterReady = false, injectBusy = false, autoMapDone = false;
let pausedGlobal = false;      // pausa global (store 'paused' + memória)
let pollBusy = false;
const sendQueue = [];          // fila serial de envios
let pumping = false;
const pendingTimers = new Map(); // chatId -> timer de resposta agendada (cancelável)
const generationEpoch = new Map(); // invalida respostas iniciadas antes de reset/pausa humana
const generatingChats = new Set(); // evita gerações concorrentes para o mesmo chat
const navFailLogged = new Set(); // chats com falha de abertura já registrada (evita spam)
const emptyDomReads = new Map(); // chatId -> leituras consecutivas de DOM vazio (guarda do reset)
const regenCount = new Map();    // chatId|msgId -> tentativas de regeração (anti-burro, máx 2)
const mirrorMiss = new Map();    // chatId -> leituras consecutivas sem a conversa no banco do WhatsApp
let hwPushed = false;            // watermark persistido já empurrado à ponte neste carregamento

// Ponte com o código interno do WhatsApp (wa/internals.js). Quando ativa:
// recepção por EVENTO (Store.Msg add), envio por FUNÇÃO INTERNA, id real do
// chat — o adaptador DOM vira fallback.
let bridgeState = { ready: false, canSend: false };
let bridgeHb = 0;
async function bridgeCall(expr) {
  if (!wa || wa.webContents.isDestroyed()) return null;
  try {
    return await wa.webContents.executeJavaScript('window.__LED_BRIDGE__ ? (window.__LED_BRIDGE__.' + expr + ') : null');
  } catch (e) { return null; }
}
async function bridgeProbe() {
  const p = await bridgeCall('probe()');
  if (p) bridgeState = p;
  return p;
}
const bridgeOn = () => !!(bridgeState && bridgeState.ready);

// Processa mensagem vinda da PONTE (formato normalizado; id real do chat).
async function processBridgeItem(it) {
  const chatId = String(it.chatId || '');
  if (!chatId) return;
  const msgId = String(it.id || it.messageId || '');
  const text = String(it.text || it.body || '');
  const cut = ghost.getChatData(chatId).cutoffIds || [];
  if (msgId && cut.includes(msgId)) return;
  const inboundEpoch = generationEpoch.get(chatId) || 0;
  const isImage = !!(it.isImage || it.kind === 'image');
  const isAudio = !!(it.isAudio || it.kind === 'audio');
  const audioDur = Number(it.audioDur || it.audioSeconds || 0);
  if (it.fromMe) {
    // Eco de mensagem ENVIADA por nós. Duas fontes: (1) envio interno futuro
    // (lastSendIds); (2) envio pelo composer DOM — reconhecido comparando o
    // corpo com a última resposta nossa registrada num envio confirmado
    // recente. SEM isto, a própria resposta da IA voltava pelo banco como
    // "envio humano" e suspendia a IA naquela conversa PARA SEMPRE — a causa
    // real de "funcionava no começo e depois a IA não respondia mais".
    try {
      const ours = await bridgeCall('lastSendIds[' + JSON.stringify(msgId) + ']');
      if (ours) return; // eco do envio interno: já contabilizado
    } catch (e) { /* segue */ }
    const recEcho = chatRecord(chatId);
    const sentRecently = recEcho.lastSentAt && (Date.now() - recEcho.lastSentAt) < 180000;
    if (sentRecently && text && recEcho.lastMsg === text) {
      return; // eco do nosso envio DOM confirmado: nada a fazer
    }
    if (effectiveMode(chatId) === 'auto') {
      const rec = chatRecord(chatId);
      rec.mode = 'humano';
      cancelPendingFor(chatId);
      pipeline(chatId, 'humano-assumiu', 'envio humano detectado (via código interno); IA suspensa nesta conversa');
      notifyPanel('chats');
    }
    return;
  }
  // Mensagem do CLIENTE — A CAMPAINHA TOCOU (contrato do operador): o banco
  // interno serve APENAS para saber que chegou mensagem. O CONTEXTO virá do
  // histórico REAL renderizado no front da conversa (scheduleReply abre e
  // lê). Se o front não renderiza, não há contexto — aceita-se o histórico
  // real da ferramenta; nenhuma dependência do banco para contexto.
  const info = await bridgeCall('chatInfo(' + JSON.stringify(chatId) + ')');
  const rec = chatRecord(chatId);
  if (info && info.name && rec.nome === chatId) rec.nome = info.name;
  // Watermark persistido (entregas): reinício/reload nunca reengole mensagem.
  const hw = Number(it.t) || 0;
  if (hw > Number(store.get('bridgeHW', 0)) || !store.get('bridgeHW')) store.set('bridgeHW', hw);
  rec.lastMsg = text;
  rec.lastRole = 'user';
  if (msgId) rec.lastInboundId = msgId;
  rec.unread = false;
  rec.lastActivity = new Date().toISOString();
  rec.pendingSdr = true;
  saveChats();
  pipeline(chatId, 'nova-mensagem', text.slice(0, 80));
  // Mesma esteira do fluxo DOM: debounce de silêncio com variação + leitura
  // humana + geração + fila (scheduleReply revalida via ponte quando ativa).
  const existing = inboundSilenceTimers.get(chatId);
  if (existing) clearTimeout(existing.timer);
  const silence = INBOUND_SILENCE_MS + Math.floor(Math.random() * 3000);
  const timer = setTimeout(() => {
    inboundSilenceTimers.delete(chatId);
    if (inboundEpoch !== (generationEpoch.get(chatId) || 0)) return;
    scheduleReply(chatId, msgId, { text, hasImage: isImage, hasAudio: isAudio, audioSeconds: audioDur });
  }, silence);
  inboundSilenceTimers.set(chatId, { timer, triggerId: msgId });
  notifyPanel('chats');
}

// Semáforo de geração: com N clientes chegando juntos, no máximo GEN_MAX
// consultas simultâneas à Ghost — as demais esperam sua vez (fila justa).
// Evita martelar o gateway e colher 429 em série; ninguém perde a vez, só
// espera a ordem.
const GEN_MAX = 3;
let genRunning = 0;
const genWaiters = [];
function acquireGenSlot() {
  if (genRunning < GEN_MAX) { genRunning++; return Promise.resolve(); }
  return new Promise(res => genWaiters.push(res));
}
function releaseGenSlot() {
  const next = genWaiters.shift();
  if (next) next(); else genRunning--;
}
// Debounce humano: espera o cliente terminar de digitar/enviar áudios/imagens
// antes de agendar a resposta. Se chegar nova mensagem dentro da janela, o
// timer reinicia. Isso evita responder "Olá" quando o cliente ainda está
// mandando "Olá, tudo bem? Preciso de um orçamento...".
const INBOUND_SILENCE_MS = 9000; // 9s de silêncio = cliente terminou
const inboundSilenceTimers = new Map(); // chatId -> { timer, triggerId }
const AUDIO_FALLBACK_TEXT = 'Olá! Aqui é a Lúcia, especialista de atendimento da LED COLLOR. Como usamos um sistema externo ao WhatsApp, não consigo ouvir áudios por aqui. Você prefere continuar por mensagem ou prefere que liguemos para você?';

function wantsPhoneCall(text) {
  const value = String(text || '').toLowerCase();
  return /\b(?:ligar|ligue|ligação|telefone|telefonar|me chama|pode me chamar)\b/.test(value) ||
    /prefiro.{0,30}\bliga/.test(value);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); }

function waSession() { return session.fromPartition('persist:whatsapp'); }

// UA de Chrome real (o Chromium embutido é compatível); evita aviso de navegador
// não suportado que o Electron costuma disparar.
function chromeUA() {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;
}

// Versão principal do Chrome embutido — usada nas brands de Client Hints.
const CHROME_MAJOR = process.versions.chrome.split('.')[0];

// Brands GREASE no formato oficial do header Sec-CH-UA.
function chromeBrands() {
  return `"Not_A Brand";v="8", "Chromium";v="${CHROME_MAJOR}", "Google Chrome";v="${CHROME_MAJOR}"`;
}

// Camada 1 do disfarce: UA de Chrome puro para service workers e qualquer
// request, definido globalmente antes do whenReady.
app.userAgentFallback = chromeUA();

// Origem exata do painel local — usada para validar IPCs sensíveis.
const PANEL_URL = pathToFileURL(path.join(__dirname, 'ui', 'panel.html')).href;

function isPanelSender(event) {
  try { return !!event.senderFrame && event.senderFrame.url === PANEL_URL; }
  catch { return false; }
}

// Erros curtinhos para o console do main — NUNCA incluem a chave Ghost.
function shortErr(e) {
  return String((e && e.message) || e).replace(/gcli_[A-Za-z0-9_\-]+/g, 'gcli_•••').slice(0, 300);
}

// Camada 3 do disfarce: script (main world) que alinha navigator.userAgent e
// navigator.userAgentData com um Chrome real. Idempotente e silencioso.
function patchClientHintsScript() {
  const uaJson = JSON.stringify(chromeUA());
  const fullJson = JSON.stringify(process.versions.chrome);
  const majorJson = JSON.stringify(CHROME_MAJOR);
  return `(function () {
  try {
    if (window.__uaPatched) return;
    window.__uaPatched = true;
    var UA = ${uaJson};
    var FULL = ${fullJson};
    var MAJOR = ${majorJson};
    try {
      Object.defineProperty(navigator, 'userAgent', { get: function () { return UA; }, configurable: true });
    } catch (e) {}
    try {
      Object.defineProperty(navigator, 'appVersion', { get: function () { return UA.replace(/^Mozilla\\//, ''); }, configurable: true });
    } catch (e) {}
    var uaData = {
      brands: [
        { brand: 'Not_A Brand', version: '8' },
        { brand: 'Chromium', version: MAJOR },
        { brand: 'Google Chrome', version: MAJOR }
      ],
      mobile: false,
      platform: 'Windows',
      toJSON: function () { return this; },
      getHighEntropyValues: async (hints) => ({
        platform: 'Windows',
        platformVersion: '15.0.0',
        architecture: 'x86',
        bitness: '64',
        model: '',
        uaFullVersion: FULL,
        fullVersionList: [
          { brand: 'Not_A Brand', version: '8' },
          { brand: 'Chromium', version: MAJOR },
          { brand: 'Google Chrome', version: FULL }
        ]
      })
    };
    try {
      Object.defineProperty(navigator, 'userAgentData', { get: function () { return uaData; }, configurable: true });
    } catch (e) {}
  } catch (e) { /* silencioso */ }
})();`;
}

function layout() {
  if (!win || !wa) return;
  const { width, height } = win.getContentBounds();
  wa.setBounds({ x: sidebarWidth, y: 0, width: Math.max(50, width - sidebarWidth), height });
}

function sendStatus(status, detail) {
  if (win && !win.isDestroyed()) {
    win.webContents.send('wa:status', { status, detail: detail || '', at: new Date().toISOString(), adapter: adapterReady });
  }
}

// Notifica o painel para reconsultar dados (sugestões/conversas/pausa).
function notifyPanel(topic) {
  if (win && !win.isDestroyed()) win.webContents.send('push', { topic, at: new Date().toISOString() });
}

// Eventos do pipeline da IA (visibilidade): sem isto, falhas de detecção,
// geração ou envio ficam apenas no console — invisíveis ao operador. A lista
// é limitada (60) e cada entrada é curta; nada de conteúdo além do trecho
// já visível na própria conversa.
function pipeline(chatId, stage, detail) {
  const evts = store.get('aiEvents', []) || [];
  evts.push({
    at: new Date().toISOString(),
    chatId: String(chatId || '').slice(0, 80),
    stage: String(stage || '').slice(0, 40),
    detail: String(detail || '').slice(0, 200)
  });
  while (evts.length > 60) evts.shift();
  store.set('aiEvents', evts);
  notifyPanel('aiev');
}

function loadWhatsApp() {
  if (!wa) return;
  adapterReady = false;
  sendStatus('loading', 'Carregando WhatsApp Web…');
  wa.webContents.loadURL(WHATSAPP_URL).catch(err => sendStatus('error', String(err && err.message || err)));
}

// ------------------------------------------------------- Fase 2a: adaptador
// Executa uma expressão no mundo isolado (deve retornar JSON-serializável).
async function adapterCall(expr) {
  if (!wa || wa.webContents.isDestroyed() || !adapterReady) throw Error('Adaptador do WhatsApp não está ativo.');
  const r = await wa.webContents.executeJavaScriptInIsolatedWorld(
    ADAPTER_WORLD, [{ code: 'window.__SDR_ADAPTER__.' + expr }], false);
  return r;
}

// A conversa é montada em etapas pelo WhatsApp. Só seguimos para o prompt
// quando o histórico visível já contém mensagens.
async function readRenderedChat(expectedChatId, attempts = 4) {
  let fresh = null;
  for (let i = 0; i < attempts; i++) {
    await new Promise(resolve => setTimeout(resolve, 700));
    fresh = await adapterCall('getNewMessages()');
    if (!fresh || (expectedChatId && fresh.chatId !== expectedChatId)) continue;
    if (Array.isArray(fresh.messages) && fresh.messages.length) return fresh;
  }
  return fresh;
}

// Injeção idempotente do adaptador, com probe de verificação e retry curto.
async function injectAdapter() {
  if (!wa || wa.webContents.isDestroyed() || injectBusy) return;
  injectBusy = true;
  try {
    await wa.webContents.executeJavaScriptInIsolatedWorld(ADAPTER_WORLD, [{ code: ADAPTER_SCRIPT }], false);
    const probe = await wa.webContents.executeJavaScriptInIsolatedWorld(
      ADAPTER_WORLD,
      [{ code: 'window.__SDR_ADAPTER__ ? window.__SDR_ADAPTER__.probe() : null' }], false);
      if (probe && probe.ok) {
      if (!adapterReady) {
        adapterReady = true;
        console.log('[wa] adaptador injetado no mundo isolado (main=' + probe.hasMain + ').');
        sendStatus('loaded', 'WhatsApp Web carregado. Adaptador de leitura/envio ativo.');
        // Diagnóstico sob demanda: LEDC_AUTOMAP=1 grava o mapa da interface
        // assim que o adaptador sobe (para consertar seletores com dado real).
        if (process.env.LEDC_AUTOMAP && !autoMapDone) {
          autoMapDone = true;
          setTimeout(() => {
            runMapUI()
              .then(({ file }) => console.log('[wa] mapeamento da interface gravado em ' + file))
              .catch(err => console.warn('[wa] mapeamento automático falhou:', shortErr(err)));
          }, 5000);
        }
      }
    } else {
      throw Error('probe sem resposta do mundo isolado');
    }
  } catch (err) {
    console.warn('[wa] falha ao injetar adaptador:', shortErr(err));
    adapterReady = false;
  } finally {
    injectBusy = false;
  }
}

// Agenda tentativas curtas (página pode ainda estar montando o DOM).
function scheduleInject(tries) {
  const attempt = async () => {
    await injectAdapter();
    if (!adapterReady && tries > 0) setTimeout(() => scheduleInject(tries - 1), 900);
  };
  attempt().catch(() => {});
}

// ------------------------------------------------------- Fase 2a: conversas
function chatsMap() { return store.get('chats', {}) || {}; }

function chatRecord(chatId) {
  const m = chatsMap();
  if (!m[chatId]) {
    m[chatId] = {
      id: chatId, nome: chatId, unread: false,
      lastMsg: '', lastRole: '', lastActivity: new Date().toISOString(),
      mode: '', pendingSdr: false, lastSentAt: 0, lastInboundId: ''
    };
  }
  return m[chatId];
}

function saveChats(m) { store.set('chats', m || chatsMap()); }

// Modo efetivo = por conversa OU o global (porte: settings.mode da extensão).
function effectiveMode(chatId) {
  const rec = chatsMap()[chatId];
  return (rec && rec.mode) || (ghost ? ghost.getGlobalMode() : 'copiloto');
}

function cooldownRemaining(chatId) {
  const rec = chatsMap()[chatId];
  const last = (rec && rec.lastSentAt) || 0;
  return Math.max(0, COOLDOWN_MS - (Date.now() - last));
}

// Limpa pendências de um chat (usado ao assumir modo humano / pausar).
function cancelPendingFor(chatId) {
  const t = pendingTimers.get(chatId);
  if (t) { clearTimeout(t); pendingTimers.delete(chatId); }
  for (const job of sendQueue) if (job.chatId === chatId && (!job.authorized || job.suggestion)) job.cancelled = true;
  const inbound = inboundSilenceTimers.get(chatId);
  if (inbound && inbound.timer) clearTimeout(inbound.timer);
  inboundSilenceTimers.delete(chatId);
  generationEpoch.set(chatId, (generationEpoch.get(chatId) || 0) + 1);
}

// Atualiza a lista de conversas a partir do adapter (nome/não lida).
// CORREÇÃO REVISADA: O WhatsApp Web virtualiza a lista (só renderiza ~20-30 visíveis).
// Não podemos remover conversas só porque não estão no `list` atual.
// Estratégia: marcar lastSeenAt quando a conversa aparece na lista visível.
// Remover apenas conversas que não foram vistas há muito tempo E não têm atividade recente.
// Isso permite que conversas excluídas sumam gradualmente, mas conversas antigas fora do scroll permaneçam.
function upsertSeenChats(list) {
  const m = chatsMap();
  const before = JSON.stringify(m);
  const visibleIds = new Set((list || []).map(c => c.id));
  const now = Date.now();

  for (const c of list || []) {
    const rec = m[c.id] || {
      id: c.id, nome: c.nome || c.id, unread: false,
      lastMsg: '', lastRole: '', lastActivity: new Date().toISOString(),
      mode: '', pendingSdr: false, lastSentAt: 0, lastInboundId: '',
      lastSeenAt: now
    };
    rec.nome = c.nome || rec.nome || c.id;
    rec.unread = !!c.unread;
    rec.lastSeenAt = now; // Marca como vista agora
    m[c.id] = rec;
  }

  // CORREÇÃO: Remover conversas que não estão na lista visível do WhatsApp.
  // Quando o usuário apaga uma conversa no WhatsApp, ela some da lista imediatamente.
  // O sistema deve refletir isso rapidamente no painel lateral.
  // AJUSTE FINAL: Remover baseado apenas no tempo sem ser vista (2 min).
  // Se o usuário apagou a conversa, ela some da lista imediatamente e nunca mais
  // aparece. Se estiver apenas fora do scroll, ela reaparece quando o usuário rola
  // (e o lastSeenAt é atualizado no próximo poll). Isso resolve o bug de conversas
  // apagadas recentemente ficarem presas no painel.
  const REMOVE_THRESHOLD_MS = 2 * 60 * 1000; // 2 minutos sem ser vista

  for (const k of Object.keys(m)) {
    if (!visibleIds.has(k)) {
      const rec = m[k];
      const lastSeen = rec.lastSeenAt || 0;
      const notSeenRecently = (now - lastSeen) > REMOVE_THRESHOLD_MS;
      if (notSeenRecently) {
        delete m[k];
        // IMPORTANTE: sair do painel NÃO limpa a memória da IA. A lista do
        // WhatsApp é virtualizada (~20-30 linhas renderizadas): conversa fora
        // do scroll por 2 min não é conversa apagada. O resetChat aqui apagava
        // o contexto de atendimentos ativos e a IA voltava a se apresentar
        // ("Olá…") na próxima mensagem. Memória só é limpa pelo "Nova
        // conversa" (com corte) ou pelo reset de DOM vazio (com confirmação).
        console.log('[chats] conversa fora da lista há 2 min (memória preservada):', k);
      }
    }
  }

  // Limite LRU para memória (mantém as 200 mais recentes ativas)
  const keys = Object.keys(m);
  if (keys.length > 200) {
    keys.sort((a, b) => String(m[b].lastActivity || '').localeCompare(String(m[a].lastActivity || '')));
    for (const k of keys.slice(200)) delete m[k];
  }
  if (JSON.stringify(m) !== before) saveChats(m);
}

// Processa a leitura de um chat aberto: histórico, registro e disparo.
async function processMessages(fresh) {
  const chatId = resolveChatKey(String(fresh.chatId || ''));
  if (!chatId) return;
  const msgs = Array.isArray(fresh.messages) ? fresh.messages : [];
  const last = msgs[msgs.length - 1] || null;
  const rec = chatRecord(chatId);
  // Histórico da IA sempre atualizado (dedupe por id dentro do ghost).
  if (last) {
    if (rec.lastMsg !== last.text) rec.lastMsg = last.text;
    if (rec.lastRole !== last.role) rec.lastRole = last.role;
    if (last.role === 'user' && last.id) rec.lastInboundId = last.id;
  }
  rec.unread = false;
  rec.lastActivity = new Date().toISOString();
  rec.pendingSdr = rec.lastRole === 'user';
  // Porte: envio humano detectado fora da janela de envio → IA para no chat.
  if (fresh.outboundChanged && !fresh.sendingActive && effectiveMode(chatId) === 'auto') {
    rec.mode = 'humano';
    cancelPendingFor(chatId);
    pipeline(chatId, 'humano-assumiu', 'envio humano detectado; IA suspensa nesta conversa');
    sendStatus('loaded', 'Envio humano detectado: IA pausada em "' + chatId + '".');
    notifyPanel('chats');
  }
  saveChats();
  // Porte de queueAutoReply: só reagir a mensagem NOVA do cliente (guardando
  // o id disparador para o guarda pós-geração).
  // DEBOUNCE HUMANO: ao invés de agendar imediatamente, esperamos INBOUND_SILENCE_MS
  // (9s) sem novas mensagens antes de gerar a resposta. Se chegar outra mensagem
  // dentro da janela, o timer reinicia — isso evita responder "Olá" quando o
  // cliente ainda está mandando "Olá, tudo bem? Preciso de um orçamento...".
  if (fresh.hasNewInbound && last && last.role === 'user' && last.hasAudio) {
    rec.pendingSdr = true;
    rec.audioAwaitingChoice = true;
    saveChats();
    if (!pausedGlobal && effectiveMode(chatId) === 'auto') {
      enqueueSend(chatId, AUDIO_FALLBACK_TEXT, { auto: true });
      pipeline(chatId, 'audio-opcoes', 'áudio recebido; enviada opção de continuar por texto ou pedir ligação');
    } else {
      saveSuggestion(chatId, { reply: AUDIO_FALLBACK_TEXT, contextCount: 0, ongoing: false }, { origin: 'audio' });
      pipeline(chatId, 'audio-opcoes', 'áudio recebido; opção guardada para autorização humana');
    }
    notifyPanel('chats');
    return;
  }
  if (fresh.hasNewInbound && last && last.role === 'user' && rec.audioAwaitingChoice && wantsPhoneCall(last.text)) {
    rec.audioAwaitingChoice = false;
    rec.mode = 'humano';
    rec.pendingSdr = true;
    saveChats();
    cancelPendingFor(chatId);
    pipeline(chatId, 'ligar-cliente', 'cliente pediu ligação após o áudio; ligar para o cliente');
    notifyPanel('chats');
    return;
  }
  if (fresh.hasNewInbound && last && last.role === 'user' && rec.audioAwaitingChoice) {
    rec.audioAwaitingChoice = false;
    saveChats();
  }
  if (fresh.hasNewInbound && last && last.role === 'user') {
    const inboundEpoch = generationEpoch.get(chatId) || 0;
    pipeline(chatId, 'nova-mensagem', (last.text || '').slice(0, 80));
    const existing = inboundSilenceTimers.get(chatId);
    if (existing) clearTimeout(existing.timer);
    // Silêncio com variação: 9–12 s. Tempo fixo de "9 em 9" também é padrão
    // rígido; gente demora diferente a cada mensagem.
    const silence = INBOUND_SILENCE_MS + Math.floor(Math.random() * 3000);
    const timer = setTimeout(() => {
      inboundSilenceTimers.delete(chatId);
      if (inboundEpoch !== (generationEpoch.get(chatId) || 0)) return;
      scheduleReply(chatId, last.id, last);
    }, silence);
    inboundSilenceTimers.set(chatId, { timer, triggerId: last.id });
  }
  // CORREÇÃO CRÍTICA (fonte da verdade = WhatsApp): se o DOM do WhatsApp está
  // vazio nesta conversa de forma PERSISTENTE (histórico realmente apagado),
  // o contexto interno é zerado. GUARDA: uma única leitura vazia NÃO limpa —
  // ao trocar de conversa o WhatsApp renderiza vazio por alguns instantes, e
  // apagar a memória nesse intervalo reiniciava atendimentos ativos ("Olá…"
  // de novo). Exige 3 leituras vazias consecutivas (~7,5 s no polling).
  const visibleCount = Array.isArray(fresh.messages) ? fresh.messages.length : 0;
  if (visibleCount === 0) {
    const reads = (emptyDomReads.get(chatId) || 0) + 1;
    emptyDomReads.set(chatId, reads);
    if (reads >= 3) {
      try {
        const chatData = await ghost.getChatData(chatId);
        if (chatData && Array.isArray(chatData.history) && chatData.history.length > 0) {
          await ghost.resetChat(chatId, []);
          pipeline(chatId, 'reset', 'WhatsApp vazio detectado (3 leituras) — memória interna limpa');
        }
        emptyDomReads.set(chatId, 0);
      } catch (e) { /* silencioso */ }
    }
  } else {
    emptyDomReads.delete(chatId);
  }
  notifyPanel('chats');
}

// Guarda uma sugestão pendente — usada pelo copiloto e também quando o envio
// automático é cancelado por segurança (a resposta fica para revisão humana).
function saveSuggestion(chatId, r, extra = {}) {
  const sugg = store.get('suggestions', {}) || {};
  sugg[chatId] = {
    chatId, text: r.reply, createdAt: new Date().toISOString(),
    contextCount: r.contextCount || 0, ongoing: !!r.ongoing, status: 'pending',
    origin: extra.origin || 'copiloto', note: extra.note || ''
  };
  store.set('suggestions', sugg);
  notifyPanel('suggestions');
}

// RITMO HUMANO — tempo de LEITURA antes de gerar (além do silêncio do
// debounce). Um humano leva tempo diferente conforme o que recebeu: texto
// longo lê mais, áudio ouve (duração real do áudio), imagem interpreta.
// Tudo com variação aleatória — padrão rígido é bandeira de automação para o
// Meta. A soma natural (silêncio 9–12 s + leitura + geração 7–24 s) coloca a
// resposta na faixa dos ~30 s que um humano leva.
function humanReadDelayMs(msg) {
  if (!msg) return 800 + Math.floor(Math.random() * 2500); // regeneração: já esperou o ciclo
  let ms = 4000 + Math.floor(Math.random() * 9000);        // leitura base 4–13 s
  if (msg.hasAudio) ms += Math.min(Number(msg.audioSeconds) || 20, 90) * 1000 * (0.9 + Math.random() * 0.25);
  if (msg.hasImage) ms += 6000 + Math.floor(Math.random() * 7000);      // interpretar imagem
  if (msg.text && !msg.hasAudio) ms += Math.min(msg.text.length, 400) * (12 + Math.floor(Math.random() * 22));
  return Math.min(ms, 120000);
}

// Aguarda o intervalo de segurança (porte de queueAutoReply) + leitura humana
// e gera resposta conforme o modo efetivo do chat.
// CONTEXTO = HISTÓRICO REAL DA CONVERSA NO FRONT (contrato do operador):
// abre a conversa e lê o que o WhatsApp renderiza — o banco interno é só
// campainha. Se o front não renderiza, não há o que responder.
function scheduleReply(chatId, expectedId, triggerMsg) {
  if (generatingChats.has(chatId)) return;
  const t = pendingTimers.get(chatId);
  if (t) clearTimeout(t);
  const wait = cooldownRemaining(chatId) + humanReadDelayMs(triggerMsg);
  const epoch = generationEpoch.get(chatId) || 0;
  const timer = setTimeout(async () => {
    pendingTimers.delete(chatId);
    if (pausedGlobal || epoch !== (generationEpoch.get(chatId) || 0)) return;
    if (generatingChats.has(chatId)) {
      const retry = setTimeout(() => scheduleReply(chatId, expectedId, triggerMsg), 1000);
      pendingTimers.set(chatId, retry);
      return;
    }
    generatingChats.add(chatId);
    const mode = effectiveMode(chatId);
    if (mode === 'humano') { generatingChats.delete(chatId); return; } // humano assumiu: nada a fazer
    try {
      // 1) Abrir a conversa (traduzindo id real → nome exibido; early-return
      // se já estiver aberta; respeita humano digitando de verdade).
      const recN = chatsMap()[chatId];
      const dispName = (recN && recN.nome && recN.nome !== chatId) ? recN.nome : chatId;
      if (!adapterReady) {
        pipeline(chatId, 'erro-abrir', 'adaptador inativo (view do WhatsApp não carregou)');
        return;
      }
      const opened = await adapterCall('openChat(' + JSON.stringify(dispName) + ')');
      if (!opened || !opened.ok) {
        const reason = (opened && opened.reason) || 'conversa não abriu';
        if (/humano digitando/i.test(reason)) {
          pipeline(chatId, 'envio-adiado', 'humano digitando; leitura da conversa em 5 s');
          const retryEpoch = generationEpoch.get(chatId) || 0;
          const t5 = setTimeout(() => {
            if (retryEpoch === (generationEpoch.get(chatId) || 0)) scheduleReply(chatId, expectedId, null);
          }, 5000);
          pendingTimers.set(chatId, t5);
          return;
        }
        pipeline(chatId, 'erro-abrir', reason);
        return;
      }
      // 2) Ler o histórico REAL renderizado — isto É o contexto.
      const fresh = await readRenderedChat(dispName);
      if (!fresh || (fresh.chatId !== dispName && fresh.chatId !== chatId)) {
        pipeline(chatId, 'descartada', 'conversa mudou/fechou antes de gerar');
        return;
      }
      const withTxt = (fresh.messages || []).filter(m => (m.text || '').trim());
      if (!withTxt.length) {
        pipeline(chatId, 'sem-contexto', 'front da conversa sem mensagens renderizadas — nada a responder (histórico real da ferramenta)');
        return;
      }
      // Gatilho real (id do DOM) para o guarda pós-geração.
      const trig = [...withTxt].reverse().find(m => m.role === 'user');
      const trigId = trig ? trig.id : expectedId;
      // Visão v1: extrai a imagem da última mensagem do cliente (a conversa
      // está aberta agora — o extrator funciona).
      let image = null;
      try { image = await adapterCall('getLatestImage()'); } catch (e) { image = null; }
      if (mode === 'auto') {
        if (effectiveMode(chatId) !== 'auto' || pausedGlobal) {
          pipeline(chatId, 'descartada', 'modo/pausa mudou antes de gerar');
          return;
        }
        pipeline(chatId, 'gerando', 'aguardando a Ghost responder…');
        await acquireGenSlot();
        let r;
        try {
          r = await ghost.createReply({
            chatId, messages: fresh.messages || [], requireInbound: true, automatic: true, image: image || undefined,
            onRetry: (n, delayMs) => pipeline(chatId, 'retry-geracao', 'resposta lixo da Ghost BLOQUEADA (nada foi enviado); nova tentativa em ' + Math.round((delayMs || 0) / 1000) + ' s (' + n + ')')
          });
        } finally { releaseGenSlot(); }
        if (epoch !== (generationEpoch.get(chatId) || 0)) {
          pipeline(chatId, 'descartada', 'conversa reiniciada durante a geração');
          return;
        }
        if (effectiveMode(chatId) !== 'auto' || pausedGlobal) { // pode ter mudado durante a geração
          pipeline(chatId, 'descartada', 'modo/pausa mudou durante a geração');
          return;
        }
        // Porte do guarda do generate automático: se chegou outra mensagem ou
        // houve atividade, o envio automático é cancelado e a resposta fica
        // como sugestão pendente para revisão humana (nunca enviada às cegas).
        // Releitura do FRONT (histórico real) para o guarda.
        const after = await adapterCall('getNewMessages()');
        // GUARDA: a última mensagem COM TEXTO DO CLIENTE renderizada deve
        // continuar sendo o gatilho. Se o cliente escreveu de novo durante a
        // geração: modo automático DESCARTA e REGENERA para a última
        // (convergência); só vira sugestão se o modo/pausa mudou.
        const withText = (after && Array.isArray(after.messages) ? after.messages : []).filter(x => x.text && String(x.text).trim() && x.role === 'user');
        const lastUserAfter = withText.length ? withText[withText.length - 1] : null;
        const guardOk = lastUserAfter && lastUserAfter.id === trigId;
        if (!after || (after.chatId !== dispName && after.chatId !== chatId) || !guardOk) {
          if (effectiveMode(chatId) !== 'auto' || pausedGlobal) {
            saveSuggestion(chatId, r, {
              origin: 'auto-revisao',
              note: 'Chegou outra mensagem ou houve atividade durante a geração. O envio automático foi cancelado — revise antes de autorizar.'
            });
            pipeline(chatId, 'revisao', 'última mensagem mudou durante a geração; resposta guardada como sugestão');
            return;
          }
          pipeline(chatId, 'convergindo',
            'cliente escreveu de novo durante a geração; resposta anterior descartada e regerando para a última [esperado=' +
            String(trigId).slice(0, 26) + ' atual=' + (lastUserAfter ? (String(lastUserAfter.id).slice(0, 26) + ' "' + String(lastUserAfter.text).slice(0, 30) + '"') : 'nenhuma') + ']');
          if (lastUserAfter && lastUserAfter.id && lastUserAfter.id !== trigId) {
            scheduleReply(chatId, lastUserAfter.id, { text: lastUserAfter.text });
          }
          return;
        }
        pipeline(chatId, 'fila-envio', 'resposta pronta; entrando na fila de envio');
        enqueueSend(chatId, r.reply, { auto: true, epoch });
      } else if (mode === 'copiloto') {
        if (effectiveMode(chatId) !== 'copiloto' || pausedGlobal) {
          pipeline(chatId, 'descartada', 'modo/pausa mudou antes de gerar');
          return;
        }
        pipeline(chatId, 'gerando', 'sugestão para revisão humana…');
        await acquireGenSlot();
        let r;
        try {
          r = await ghost.createReply({
            chatId, messages: fresh.messages || [], requireInbound: true, image: image || undefined,
            onRetry: (n, delayMs) => pipeline(chatId, 'retry-geracao', 'resposta lixo da Ghost BLOQUEADA; nova tentativa em ' + Math.round((delayMs || 0) / 1000) + ' s (' + n + ')')
          });
        } finally { releaseGenSlot(); }
        if (epoch !== (generationEpoch.get(chatId) || 0)) {
          pipeline(chatId, 'descartada', 'conversa reiniciada durante a geração');
          return;
        }
        saveSuggestion(chatId, r, { origin: 'copiloto' });
        pipeline(chatId, 'sugestao', 'resposta guardada para autorização humana');
      }
      // modo 'humano': não fazer nada.
    } catch (e) {
      pipeline(chatId, 'erro-geracao', shortErr(e));
      console.warn('[ghost] geração falhou ("' + chatId + '"):', shortErr(e));
      // ANTI-BURRO, camada 2 — REGRA UNIVERSAL DE PERSISTÊNCIA (contrato do
      // operador): em TODA mensagem, enquanto a Ghost falhar com erro
      // TRANSIENTE (instabilidade/enlatado/timeout/429), regenera a cada 30 s,
      // PARA SEMPRE, até a resposta sair. O sistema não desiste de chamar —
      // nem na primeira mensagem, nem em nenhuma outra. Erro permanente
      // (chave/plano) não regenera. Se o cliente mandar outra mensagem no
      // meio-tempo, ela assume a persistência com o contexto atualizado
      // (pendingTimers dedupe) — o sistema sempre converge para a última
      // pergunta sem resposta.
      const msg = String((e && e.message) || '');
      if (mode === 'auto' && /Instabilidade|enlatada|45 s|Muitas requisições/i.test(msg)) {
        const key = chatId + '|' + expectedId;
        const cur = regenCount.get(key) || { n: 0 };
        cur.n += 1;
        regenCount.set(key, cur);
        const retryEpoch = generationEpoch.get(chatId) || 0;
        const t = setTimeout(() => {
          pendingTimers.delete(chatId);
          if (retryEpoch !== (generationEpoch.get(chatId) || 0) || pausedGlobal || effectiveMode(chatId) !== 'auto') return;
          pipeline(chatId, 'regerando', 'persistência total: tentativa ' + cur.n + ' — repete a cada 30 s até a resposta sair (não desiste)');
          scheduleReply(chatId, expectedId, null);
        }, 30000);
        pendingTimers.set(chatId, t);
      }
    } finally {
      generatingChats.delete(chatId);
    }
  }, 2400 + wait);
  pendingTimers.set(chatId, timer);
}

// --------------------------------------------------------- Fila serial
// Um envio por vez. ESCALONAMENTO JUSTO (vários clientes ao mesmo tempo): o
// pumpQueue escolhe SEMPRE o primeiro job PRONTO da fila — se o cliente A
// ainda está no cooldown dele, o cliente B (sem cooldown) envia na hora em
// vez de ficar preso atrás de A (cabeça-de-fila). Além do cooldown POR
// CLIENTE, há um ritmo global mínimo entre QUALQUER dois envios
// (MIN_SEND_GAP_MS): 10 atendimentos não viram 10 mensagens em 5 segundos.
// Envio NUNCA é repetido por conta própria: falha de confirmação volta como
// aviso para o operador.
const MIN_SEND_GAP_MS = 4000; // base do ritmo global (o valor usado é 3–8 s aleatório por envio)
let lastAnySendAt = 0;

function enqueueSend(chatId, text, opts = {}) {
  sendQueue.push({ chatId, text, epoch: opts.epoch, authorized: !!opts.authorized, auto: !!opts.auto, suggestion: !!opts.suggestion, cancelled: false });
  pumpQueue();
}

async function pumpQueue() {
  if (pumping) return;
  pumping = true;
  try {
    while (sendQueue.length) {
      // Primeiro job pronto: cooldown do próprio chat zerado e sem atraso próprio.
      let idx = -1, minWait = Infinity;
      for (let i = 0; i < sendQueue.length; i++) {
        const job = sendQueue[i];
        const wait = Math.max(cooldownRemaining(job.chatId), (job.delayUntil || 0) - Date.now());
        if (wait <= 0) { idx = i; break; }
        if (wait < minWait) minWait = wait;
      }
      if (idx === -1) {
        // Ninguém pronto ainda: espera o tempo do próximo a liberar (limitado
        // para reavaliar cedo — novos jobs podem entrar nesse meio-tempo).
        await new Promise(r => setTimeout(r, Math.max(250, Math.min(minWait === Infinity ? 2500 : minWait, 2500))));
        continue;
      }
      const job = sendQueue.splice(idx, 1)[0];
      if (job.cancelled) continue;
      if (job.epoch != null && job.epoch !== (generationEpoch.get(job.chatId) || 0) && !job.authorized) {
        pipeline(job.chatId, 'descartada', 'conversa reiniciada antes do envio');
        continue;
      }
      // Jobs automáticos são descartados se o modo/pausa mudou antes de executar.
      if (!job.authorized && (pausedGlobal || effectiveMode(job.chatId) !== 'auto')) {
        console.log('[wa] envio automático descartado (modo/pausa mudou) para "' + job.chatId + '".');
        pipeline(job.chatId, 'descartada', 'modo/pausa mudou antes do envio');
        continue;
      }
      // Ritmo global entre envios (qualquer cliente) — com variação: 3–8 s.
      // Padrão fixo "4 em 4" também seria reconhecível; gente espaça diferente.
      const gapWait = (lastAnySendAt + 3000 + Math.floor(Math.random() * 5000)) - Date.now();
      if (gapWait > 0) await new Promise(r => setTimeout(r, gapWait));
      lastAnySendAt = Date.now();
      await performSend(job);
    }
  } finally { pumping = false; }
}

// "Humano digitando AGORA" (teclado físico real) não descarta a resposta: o
// job volta para a fila e tenta de novo a cada 5 s (até ~75 s). Se o humano
// ENVIAR a própria mensagem, o chat vira modo humano e o guarda do pumpQueue
// descarta o job — nunca conflita com o humano. Olhar/clicar na conversa não
// dispara isto; apenas digitação real.
const SEND_RETRY_MS = 5000;
const SEND_RETRY_MAX = 15;

function requeueOrPark(job, reason) {
  if (!/humano digitando/i.test(String(reason || ''))) return false;
  job.tries = (job.tries || 0) + 1;
  if (job.tries <= SEND_RETRY_MAX && !job.cancelled) {
    job.delayUntil = Date.now() + SEND_RETRY_MS;
    sendQueue.unshift(job);
    if (job.tries === 1) pipeline(job.chatId, 'envio-adiado', 'humano digitando agora; nova tentativa em 5 s');
    return true;
  }
  if (!job.authorized) {
    // Excedeu as tentativas: guardar para autorização manual (nunca descartar silenciosamente).
    saveSuggestion(job.chatId, { reply: job.text, contextCount: 0, ongoing: false }, {
      origin: 'auto-revisao',
      note: 'O envio automático foi adiado várias vezes (humano digitando). Autorize manualmente se a resposta ainda fizer sentido.'
    });
    pipeline(job.chatId, 'revisao', 'envio adiado repetidamente; resposta guardada como sugestão');
    return true;
  }
  return false; // envio autorizado que não conseguiu: reportar como erro
}

async function performSend(job) {
  // PONTE ATIVA: envio pela FUNÇÃO INTERNA do WhatsApp (chat.sendMessage) —
  // sem navegar, sem composer, sem clique. O retorno da função É a
  // confirmação (mesmo caminho de código que o botão enviar dispara).
  if (bridgeOn() && bridgeState.canSend) {
    try {
      // Ritmo humano de digitação (sem composer, mantemos o TEMPO de quem
      // digita antes de enviar — padrão rígido é bandeira de automação).
      const typeMs = 3000 + Math.floor(Math.random() * 4000) + Math.min(job.text.length, 600) * (35 + Math.floor(Math.random() * 45));
      pipeline(job.chatId, 'digitando', 'digitando… (ritmo humano, ' + Math.round(typeMs / 1000) + ' s)');
      await new Promise(r => setTimeout(r, Math.min(typeMs, 45000)));
      const res = await bridgeCall('sendText(' + JSON.stringify(job.chatId) + ',' + JSON.stringify(job.text) + ')');
      const rec = chatRecord(job.chatId);
      if (res && res.ok) {
        rec.lastSentAt = Date.now();
        rec.lastMsg = job.text;
        rec.lastRole = 'assistant';
        rec.lastActivity = new Date().toISOString();
        rec.pendingSdr = false;
        saveChats();
        pipeline(job.chatId, 'enviada', 'confirmada via código interno (' + (res.via || 'sendMessage') + ') — sem tocar na tela');
        if (job.suggestion) {
          const sugg = store.get('suggestions', {}) || {};
          delete sugg[job.chatId];
          store.set('suggestions', sugg);
        }
        console.log('[wa-bridge] mensagem enviada via função interna ("' + job.chatId + '").');
      } else {
        const reason = (res && res.reason) || 'sem detalhe';
        if (requeueOrPark(job, reason)) return;
        pipeline(job.chatId, 'erro-envio', 'interno: ' + reason);
        console.warn('[wa-bridge] envio interno falhou ("' + job.chatId + '"):', reason);
      }
      notifyPanel('chats');
      return;
    } catch (e) {
      pipeline(job.chatId, 'erro-envio', shortErr(e));
      console.warn('[wa-bridge] falha no envio interno:', shortErr(e));
      return;
    }
  }
  // ---- Fallback DOM ----
  if (!adapterReady) {
    pipeline(job.chatId, 'erro-envio', 'adaptador do WhatsApp inativo');
    console.warn('[wa] envio abortado: adaptador inativo.');
    return;
  }
  // Conversas da ponte usam id REAL (wid); o caminho DOM trabalha com o nome
  // exibido. Traduzir aqui — os efeitos continuam registrados no id real.
  const recDom = chatRecord(job.chatId);
  const domChatId = (recDom && recDom.nome && recDom.nome !== job.chatId) ? recDom.nome : job.chatId;
  try {
    // Garantir a conversa aberta (o envio sempre acontece na conversa certa).
    const opened = await adapterCall('openChat(' + JSON.stringify(domChatId) + ')');
    if (!opened || !opened.ok) {
      const reason = opened && opened.reason ? opened.reason : 'sem detalhe';
      if (requeueOrPark(job, reason)) return;
      pipeline(job.chatId, 'erro-envio', 'abrir conversa: ' + reason);
      console.warn('[wa] não foi possível abrir "' + domChatId + '" para envio:', reason);
      return; // NÃO reenviar por conta própria.
    }
    const res = await adapterCall('sendText(' + JSON.stringify(domChatId) + ',' + JSON.stringify(job.text) + ',' + (job.auto ? 'true' : 'false') + ')');
    const rec = chatRecord(job.chatId);
    if (res && res.sent) {
      rec.lastSentAt = Date.now();
      rec.lastMsg = job.text;
      rec.lastRole = 'assistant';
      rec.lastActivity = new Date().toISOString();
      rec.pendingSdr = false;
      saveChats();
      pipeline(job.chatId, 'enviada', 'confirmada (' + (res.verified || 'historico') + ') via ' + (res.method || 'button'));
      if (job.suggestion) {
        const sugg = store.get('suggestions', {}) || {};
        delete sugg[job.chatId];
        store.set('suggestions', sugg);
      }
      console.log('[wa] mensagem confirmada no histórico ("' + job.chatId + '", via ' + (res.method || 'button') + ').');
    } else {
      // Falso negativo possível: avisar e NUNCA reenviar por conta própria.
      const reason = res && res.reason ? res.reason : 'sem razão';
      if (requeueOrPark(job, reason)) return;
      pipeline(job.chatId, 'erro-envio', reason);
      console.warn('[wa] envio não confirmado ("' + job.chatId + '"):', reason);
      if (job.suggestion) {
        const sugg = store.get('suggestions', {}) || {};
        if (sugg[job.chatId]) { sugg[job.chatId].status = 'pending'; store.set('suggestions', sugg); }
      }
    }
    notifyPanel('chats');
  } catch (e) {
    pipeline(job.chatId, 'erro-envio', shortErr(e));
    console.warn('[wa] falha de envio ("' + job.chatId + '"):', shortErr(e));
  }
}

// ----------------------------------------------------------- Polling (main)
// ~2,5 s. PRIORIDADE: PONTE COM O CÓDIGO INTERNO (recepção por evento, envio
// por função interna, sem mexer na tela). O caminho DOM (adaptador isolado)
// só roda quando a ponte não está disponível — é fallback.
// Identidade única: o front trabalha com NOME exibido; o banco com id real.
// Resolver nome → id real do registro existente (quando houver) para os dois
// lados compartilharem o mesmo registro/modo/memória.
function resolveChatKey(displayName) {
  const m = chatsMap();
  const direct = m[displayName];
  if (direct) return displayName; // já é chave válida (id real ou nome)
  for (const k of Object.keys(m)) {
    if (m[k].nome === displayName) return k;
  }
  return displayName;
}

// ----------------------------------------------------------- Polling (main)
// ~2,5 s. CONTRATO DO OPERADOR: o aplicativo WhatsApp carrega no front o
// histórico de cada conversa — trabalhamos APENAS com o que aparece no
// front. Detecção = patrulha de conversas não lidas na lista; contexto =
// histórico renderizado da conversa aberta (scheduleReply). NADA de banco
// interno: nenhuma leitura, espelho, watermark ou campainha de banco.
const unreadOpenAt = new Map(); // chat -> última abertura por não lida (throttle 60 s)

async function pollTick() {
  if (!ghost || !wa || wa.webContents.isDestroyed()) return;
  if (pollBusy) return;
  pollBusy = true;
  try {
    if (!adapterReady) return;
    // Sinal de chegada: a ponte só entrega o gatilho. O contexto continua
    // sendo lido abaixo, diretamente das mensagens renderizadas no front.
    // Isso cobre conversas que o WhatsApp ainda não marcou visualmente como
    // não lidas no instante do polling.
    await bridgeProbe();
    if (bridgeOn()) {
      const arrived = await bridgeCall('drain()');
      if (Array.isArray(arrived)) {
        for (const item of arrived) {
          try { await processBridgeItem(item); }
          catch (err) { console.warn('[wa-bridge] item recebido ignorado:', shortErr(err)); }
        }
      }
    }
    // 1) Lista de conversas do front (nomes exibidos + não lidas).
    const list = await adapterCall('listChats()');
    upsertSeenChats(list);
    // 2) Conversa aberta no momento (o operador pode ter aberto manualmente).
    const open = await adapterCall('getNewMessages()');
    if (open && open.chatId) await processMessages(open);
    // 3) Patrulha receptiva: primeira conversa não lida com modo de IA ativo.
    //    Throttle curto (8 s) para permitir reabertura rápida após exclusão +
    //    nova mensagem; o marcador de não lida some quando abrimos, então não
    //    há risco de loop. O throttle antigo de 60 s bloqueava o fluxo quando
    //    o usuário apagava e reenviava dentro desse intervalo.
    if (!pausedGlobal && !pumping) {
      const target = (list || []).find(c =>
        c.unread && effectiveMode(resolveChatKey(c.id)) !== 'humano' && c.id !== (open && open.chatId));
      if (target && (Date.now() - (unreadOpenAt.get(target.id) || 0)) > 8000) {
        unreadOpenAt.set(target.id, Date.now());
        const opened = await adapterCall('openChat()');
        if (opened && opened.ok && opened.chatId) {
          navFailLogged.delete(target.id);
          pipeline(resolveChatKey(opened.chatId), 'aberta', 'conversa não lida aberta para leitura (patrulha do front)');
          // Pequena espera para o DOM renderizar o histórico antes de ler.
          const fresh = await readRenderedChat(opened.chatId);
          if (fresh && fresh.chatId) await processMessages(fresh);
        } else if (!navFailLogged.has(target.id)) {
          navFailLogged.add(target.id);
          pipeline(resolveChatKey(target.id), 'erro-abrir', opened && opened.reason ? opened.reason : 'conversa não abriu');
        }
      }
    }
  } catch (e) {
    console.warn('[wa] ciclo de leitura falhou:', shortErr(e));
  } finally {
    pollBusy = false;
  }
}

// ---------------------------------------------------------- Pausa global
function setPausedGlobal(on) {
  pausedGlobal = !!on;
  store.set('paused', pausedGlobal);
  updateTrayMenu();
  notifyPanel('paused');
  sendStatus('loaded', pausedGlobal ? 'IA pausada (global). O WhatsApp continua sendo lido.' : 'IA ativa novamente.');
}

function createWhatsAppView() {
  wa = new WebContentsView({
    webPreferences: {
      partition: 'persist:whatsapp',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false // atendimento pode rodar com janela minimizada
    }
  });
  win.contentView.addChildView(wa);
  const ses = waSession();
  ses.setUserAgent(chromeUA());
  // Camada 2 do disfarce: Client Hints HTTP (Sec-CH-UA*) em todo request ao
  // domínio do WhatsApp — substitui se existir, adiciona se não existir.
  ses.webRequest.onBeforeSendHeaders({ urls: ['*://*.whatsapp.com/*'] }, (details, callback) => {
    const h = details.requestHeaders;
    h['User-Agent'] = chromeUA();
    h['Sec-CH-UA'] = chromeBrands();
    h['Sec-CH-UA-Mobile'] = '?0';
    h['Sec-CH-UA-Platform'] = '"Windows"';
    callback({ requestHeaders: h });
  });
  // Sem chamadas de voz/vídeo na Fase 1; notificações do site são aceitas.
  ses.setPermissionRequestHandler((wc, permission, cb) => cb(permission === 'notifications'));
  wa.setBackgroundColor('#0b0f14');

  // Aplica o patch de Client Hints JS na página (idempotente).
  const patchScript = patchClientHintsScript();
  const applyPatch = () => { if (wa) wa.webContents.executeJavaScript(patchScript).catch(() => {}); };
  wa.webContents.on('dom-ready', applyPatch);
  wa.webContents.on('did-finish-load', applyPatch);

  // PONTE COM O CÓDIGO INTERNO (main world): captura o webpack require,
  // localiza os Store e assina o evento de mensagens novas. Caminhos de
  // injeção: (a) executeJavaScript; (b) se a ponte não vir os globals da
  // página, Runtime.evaluate via protocolo DevTools — roda GARANTIDAMENTE
  // no contexto principal da página.
  let bridgeTries = 0;
  let debuggerInjected = false;
  async function injectBridgeViaDebugger() {
    try {
      const dbg = wa.webContents.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      await dbg.sendCommand('Runtime.evaluate', { expression: BRIDGE_SCRIPT, userGesture: true });
      debuggerInjected = true;
      console.log('[wa-bridge] ponte injetada via protocolo DevTools (contexto principal).');
    } catch (e) {
      console.warn('[wa-bridge] injeção via DevTools falhou:', shortErr(e));
    }
  }
  const injectBridge = () => {
    if (!wa || wa.webContents.isDestroyed()) return;
    bridgeTries = 0;
    debuggerInjected = false;
    hwPushed = false; // novo carregamento da ponte: empurrar watermark de novo
    const attempt = async () => {
      if (!wa || wa.webContents.isDestroyed()) return;
      try { await wa.webContents.executeJavaScript(BRIDGE_SCRIPT); } catch (e) { /* página ainda sem bundle */ }
      try {
        const p = await wa.webContents.executeJavaScript('window.__LED_BRIDGE__ ? window.__LED_BRIDGE__.probe() : null');
        if (p && p.ready) { bridgeState = p; return; }
        // Sem globals da página visíveis → injetar pelo DevTools no mundo real.
        if (!debuggerInjected && p && /no-webpack/.test(String(p.status || ''))) await injectBridgeViaDebugger();
      } catch (e) { /* segue */ }
      if (bridgeTries < 12) { bridgeTries++; setTimeout(attempt, 5000); }
    };
    attempt();
  };
  // A ponte apenas acorda o fluxo quando chega uma mensagem. Ela NÃO fornece
  // contexto à Ghost: scheduleReply abre a conversa e usa exclusivamente as
  // bolhas renderizadas no WhatsApp. Sem este sinal, uma conversa nova podia
  // ficar invisível para o polling do front e o atendimento não iniciava.
  wa.webContents.on('did-finish-load', injectBridge);
  wa.webContents.on('dom-ready', injectBridge);
  // Logs da página vindos da ponte → log do app (arquivo).
  wa.webContents.on('console-message', (e, level, message) => {
    const m = String(message || '');
    if (m.startsWith('[led-bridge]')) console.log('[wa-bridge]' + m.slice('[led-bridge]'.length));
  });

  // Fase 2a: injeta o adaptador no MUNDO ISOLADO nos três eventos de carregamento
  // (reinjeção idempotente + retry curto dentro de scheduleInject).
  const injectOn = () => { adapterReady = false; scheduleInject(4); };
  wa.webContents.on('dom-ready', injectOn);
  wa.webContents.on('did-navigate', injectOn);
  wa.webContents.on('did-finish-load', injectOn);

  wa.webContents.on('did-finish-load', () => { waRetryCount = 0; if (!adapterReady) sendStatus('loaded', 'WhatsApp Web carregado. Aguardando adaptador…'); });
  wa.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return; // -3 = aborted (navegação trocada)
    sendStatus('error', `Falha ao carregar (${code} ${desc}).`);
    if (waRetryCount < 5) { waRetryCount++; setTimeout(loadWhatsApp, 5000); }
  });
  wa.webContents.on('render-process-gone', () => {
    adapterReady = false;
    sendStatus('error', 'Processo do WhatsApp reiniciado.');
    setTimeout(loadWhatsApp, 2000);
  });
  wa.webContents.on('unresponsive', () => sendStatus('error', 'WhatsApp travou momentaneamente.'));
  wa.webContents.on('responsive', () => sendStatus('loaded', 'WhatsApp respondeu novamente.'));
  // Links externos abrem no navegador padrão; nada de popups dentro do app.
  wa.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });

  loadWhatsApp();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 920, minWidth: 1100, minHeight: 680,
    backgroundColor: '#0b0f14',
    title: 'Helpdesk AI',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true // o preload só usa contextBridge/ipcRenderer — compatível
    }
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'ui', 'panel.html'));
  win.once('ready-to-show', () => win.show());
  win.on('resize', layout);
  win.on('close', (e) => {
    // Fechar = minimizar na bandeja (padrão). "Sair" no menu da bandeja encerra.
    if (!quitting && store && store.get('closeToTray', true)) { e.preventDefault(); win.hide(); }
  });
  win.on('closed', () => { win = null; });
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir', click: () => { if (win) { win.show(); win.focus(); } } },
    { type: 'separator' },
    {
      label: pausedGlobal ? 'Retomar IA (global)' : 'Pausar IA (global)',
      click: () => setPausedGlobal(!pausedGlobal)
    },
    { type: 'separator' },
    { label: 'Sair', click: () => { quitting = true; app.quit(); } }
  ]));
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png'));
  tray = new Tray(icon);
  tray.setToolTip('Helpdesk AI');
  updateTrayMenu();
  tray.on('double-click', () => { if (win) { win.show(); win.focus(); } });
}

// Fase 1: armazenamento local via IPC (interface única; SQLite entra adiante
// por trás da mesma API, sem mexer nos módulos que a consomem).
ipcMain.handle('store:get', (e, key, fallback) => {
  if (!isPanelSender(e)) throw new Error('Origem não autorizada');
  // Chave Ghost nunca trafega para o painel por este canal genérico.
  if (key === 'ghost' || key === 'ghostTest') return null;
  return store.get(key, fallback);
});
ipcMain.handle('store:set', (e, key, value) => {
  if (!isPanelSender(e)) throw new Error('Origem não autorizada');
  // Config sensível só via ghost:setConfig (validada, nunca expõe a chave).
  if (key === 'ghost' || key === 'ghostTest') throw new Error('Origem não autorizada');
  store.set(key, value);
  return true;
});
ipcMain.handle('wa:reload', (e) => {
  if (!isPanelSender(e)) throw new Error('Origem não autorizada');
  loadWhatsApp();
  return true;
});
ipcMain.handle('wa:devtools', (e) => {
  if (!isPanelSender(e)) throw new Error('Origem não autorizada');
  if (wa) wa.webContents.openDevTools({ mode: 'detach' });
  return true;
});
// MAPEADOR DE INTERFACE — roda o diagnóstico do DOM real do WhatsApp embutido
// (cabeçalho, menu, compositor, envio, lista) e grava em wa-map.json no
// userData. É a base para consertar qualquer automação quando o WhatsApp
// muda o próprio código.
async function runMapUI() {
  const map = await adapterCall('mapUI(true)');
  try { map.deleteProbe = await adapterCall('probeDelete()'); }
  catch (err) { map.deleteProbe = { error: shortErr(err) }; }
  const file = path.join(app.getPath('userData'), 'wa-map.json');
  require('fs').writeFileSync(file, JSON.stringify(map, null, 1));
  return { map, file };
}
ipcMain.handle('wa:mapUI', async (e) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    const { map, file } = await runMapUI();
    pipeline('(diagnóstico)', 'mapeamento', 'cabeçalho: ' + map.headerButtons.length + ' botões; menu: ' +
      (map.menu && map.menu.opened ? map.menu.items.length + ' itens' : 'não abriu') +
      '; compositor: ' + (map.composer.found ? 'ok' : 'ausente') + '; lista: ' + (map.sidebar.found ? map.sidebar.rows + ' linhas' : 'ausente'));
    return ok({ map, file });
  } catch (err) { return fail(err); }
});
// Limpa cache/service workers obsoletos da sessão do WhatsApp SEM tocar em
// cookies, localStorage ou IndexedDB (a sessão/QR nunca é derrubada).
ipcMain.handle('wa:refreshCache', async (e) => {
  if (!isPanelSender(e)) throw new Error('Origem não autorizada');
  try {
    const ses = waSession();
    await ses.clearCache();
    await ses.clearStorageData({ storages: ['serviceworkers', 'cachestorage', 'shadercache'] });
    loadWhatsApp();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});
ipcMain.handle('app:setAutoLaunch', (e, on) => {
  if (!isPanelSender(e)) throw new Error('Origem não autorizada');
  store.set('autoLaunch', !!on);
  app.setLoginItemSettings({ openAsHidden: true, openAtLogin: !!on });
  return true;
});
ipcMain.handle('app:setPanelExpanded', (e, expanded) => {
  if (!isPanelSender(e)) throw new Error('Origem não autorizada');
  const next = !!expanded;
  sidebarWidth = PANEL_WIDTH_EXPANDED;
  store.set('panelExpanded', next);
  layout();
  return { expanded: next };
});

// ------------------------------------------------ Fase 2a: IPC do motor/painel
// Padrão {ok,data}|{ok,error} (porte do respond ok/error do background.js).
const ok = data => ({ ok: true, data });
const fail = err => ({ ok: false, error: String((err && err.message) || err) });

ipcMain.handle('ghost:getConfig', (e) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try { return ok(ghost.publicConfig()); } catch (err) { return fail(err); }
});
ipcMain.handle('ghost:setConfig', (e, patch) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    const cfg = ghost.setConfig(patch || {});
    console.log('[ghost] config gravada (chave: ' + (cfg.hasKey ? cfg.keyMask : 'ausente') + ').');
    return ok(cfg);
  } catch (err) { return fail(err); }
});
ipcMain.handle('ghost:testConnection', async (e) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    const r = await ghost.testConnection();
    console.log('[ghost] teste de conexão OK (' + r.apiTest.latencyMs + ' ms).');
    return ok({ reply: String(r.reply).slice(0, 180), apiTest: r.apiTest });
  } catch (err) {
    console.warn('[ghost] teste de conexão falhou:', shortErr(err));
    return fail(err);
  }
});
ipcMain.handle('ghost:setMode', async (e, mode) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    const nextMode = await ghost.setGlobalMode(mode);
    // O seletor global é a única fonte de modo: ao alternar, removemos toda
    // exceção anterior para cada conversa seguir imediatamente o padrão novo.
    const chats = chatsMap();
    for (const id of Object.keys(chats)) {
      chats[id].mode = '';
      cancelPendingFor(id);
    }
    saveChats(chats);
    notifyPanel('chats');
    return ok({ mode: nextMode, reset: true });
  } catch (err) { return fail(err); }
});

ipcMain.handle('training:get', (e) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  return ghost.getTraining().then(ok, fail);
});
ipcMain.handle('training:save', (e, training) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  return ghost.saveTraining(training || {}).then(ok, fail);
});
ipcMain.handle('training:list', (e) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    const cfg = ghost.cfgGet();
    return ok({ versions: ghost.listTrainingVersions(), activeVersion: Number(cfg.trainingVersion) || 0 });
  } catch (err) { return fail(err); }
});
ipcMain.handle('training:restore', (e, version) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  return ghost.restoreTraining(version).then(ok, fail);
});

ipcMain.handle('chats:list', (e) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    const m = chatsMap();
    const sugg = store.get('suggestions', {}) || {};
    const arr = Object.values(m).map(r => ({
      id: r.id, nome: r.nome || r.id,
      lastMsg: r.lastMsg || '', lastRole: r.lastRole || '',
      lastActivity: r.lastActivity || '', unread: !!r.unread,
      mode: r.mode || '', pendingSdr: !!r.pendingSdr,
      hasSuggestion: !!(sugg[r.id] && sugg[r.id].status === 'pending')
    }));
    arr.sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')));
    const suggestions = Object.values(sugg)
      .filter(s => s && s.status === 'pending')
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return ok({
      chats: arr,
      suggestions,
      paused: pausedGlobal,
      globalMode: ghost ? ghost.getGlobalMode() : 'copiloto',
      adapter: adapterReady,
      aiev: (store.get('aiEvents', []) || []).slice(-14).reverse()
    });
  } catch (err) { return fail(err); }
});
ipcMain.handle('chats:setMode', (e, chatId, mode) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    const id = String(chatId || '').slice(0, 250);
    if (!id) throw Error('Conversa não identificada.');
    if (!['auto', 'humano', 'copiloto', ''].includes(mode)) throw Error('Modo inválido.');
    const rec = chatRecord(id);
    rec.mode = mode;
    // Ao assumir humano: cancelar geração pendente e descartar envios automáticos
    // daquele chat que ainda estejam na fila (checagem antes de executar).
    if (mode === 'humano') cancelPendingFor(id);
    saveChats();
    notifyPanel('chats');
    return ok({ chatId: id, mode: rec.mode || '(global)' });
  } catch (err) { return fail(err); }
});

// BOTÃO ÚNICO "Apagar conversa" (sempre por ação humana no painel).
// Contrato de duas ocasiões: conversa ativa no WhatsApp = a IA CONTINUA de
// onde parou (nada aqui roda sozinho); operador apagou/limpou = tudo do zero.
// Este handler apaga a conversa no PRÓPRIO WhatsApp Web (via adaptador,
// conservador) e zera a memória da IA — sem botões duplicados.
ipcMain.handle('chats:reset', async (e, chatId) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    const id = String(chatId || '').slice(0, 250);
    if (!id) throw Error('Conversa não identificada.');
    cancelPendingFor(id);
    emptyDomReads.delete(id);
    generatingChats.delete(id);
    // 0) CORTE PELO BANCO (antes de qualquer coisa): mesmo que a exclusão no
    // WhatsApp saia, as linhas antigas PODEM continuar no store interno — e
    // reidratavam o contexto pela janela viva. Marcar TODOS os ids atuais
    // da conversa como cutoff para o motor nunca mais vê-los.
    let cutoffIds = [];
    try {
      if (bridgeOn()) {
        const recCut = await bridgeCall('recent(' + JSON.stringify(id) + ', 60)');
        cutoffIds = (recCut || []).map(m => String(m.id || '')).filter(Boolean);
      } else {
        const freshCut = await adapterCall('getNewMessages()');
        if (freshCut && freshCut.chatId === id && Array.isArray(freshCut.messages)) {
          cutoffIds = freshCut.messages.map(m => String(m.id || '')).filter(Boolean);
        }
      }
    } catch (err) { /* sem leitura: segue só com o reset simples */ }
    // Nenhuma geração iniciada antes deste ponto pode terminar com ação útil.
    generationEpoch.set(id, (generationEpoch.get(id) || 0) + 1);
    // 1) Apagar no WhatsApp (melhor esforço; qualquer passo não encontrado
    // aborta sem apagar nada e o motivo volta ao painel). A exclusão é
    // visual/DOM (ainda não há função interna comprovada): traduzir o id
    // REAL da conversa para o NOME exibido antes de tocar na tela.
    let del = null;
    try {
      const recDel = chatsMap()[id];
      const delTarget = (recDel && recDel.nome && recDel.nome !== id) ? recDel.nome : id;
      del = await adapterCall('deleteChat(' + JSON.stringify(delTarget) + ')');
    } catch (err) { del = { ok: false, reason: shortErr(err) }; }
    // 2) Memória da IA: zerar SEMPRE, com o corte do banco (coletado acima).
    const r = await ghost.resetChat(id, cutoffIds);
    // 3) Some do painel; se o cliente escrever de novo, volta como novidade.
    const m = chatsMap();
    delete m[id];
    saveChats(m);
    const sugg = store.get('suggestions', {}) || {};
    delete sugg[id];
    store.set('suggestions', sugg);
    pipeline(id, 'reset', (del && del.ok
      ? 'conversa apagada no WhatsApp; '
      : 'WhatsApp NÃO apagado (' + ((del && del.reason) || 'sem detalhe') + '); ') + 'memória da IA zerada');
    // NOTA: NÃO recarregamos mais a view ao apagar. A recepção é pelo banco
    // interno (ponte) — a view pode até ficar visualmente desatualizada
    // para essa conversa, e tanto faz: recarregar reiniciava o contexto da
    // ponte e o novo watermark ENTERRAVA mensagens que chegassem na hora.
    // O espelho do banco conclui a limpeza quando a conversa sumir de lá.
    notifyPanel('chats');
    return ok({ chatId: id, waDeleted: !!(del && del.ok), waReason: (del && del.reason) || '', cutoffCount: r.cutoffCount });
  } catch (err) { return fail(err); }
});

ipcMain.handle('sugg:approve', (e, chatId) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    const id = String(chatId || '').slice(0, 250);
    const sugg = store.get('suggestions', {}) || {};
    const s = sugg[id];
    if (!s || s.status !== 'pending') throw Error('Nenhuma sugestão pendente para esta conversa.');
    s.status = 'sending';
    store.set('suggestions', sugg);
    // Envio AUTORIZADO pelo humano: usa a mesma fila serial e confirmação.
    enqueueSend(id, s.text, { authorized: true, suggestion: true, epoch: generationEpoch.get(id) || 0 });
    return ok({ chatId: id });
  } catch (err) { return fail(err); }
});
ipcMain.handle('sugg:discard', (e, chatId) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    const id = String(chatId || '').slice(0, 250);
    const sugg = store.get('suggestions', {}) || {};
    delete sugg[id];
    store.set('suggestions', sugg);
    notifyPanel('chats');
    return ok({ chatId: id });
  } catch (err) { return fail(err); }
});

ipcMain.handle('app:pauseGlobal', (e, on) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  try {
    setPausedGlobal(typeof on === 'boolean' ? on : !pausedGlobal);
    return ok({ paused: pausedGlobal });
  } catch (err) { return fail(err); }
});
ipcMain.handle('wa:statusNow', (e) => {
  if (!isPanelSender(e)) return fail(new Error('Origem não autorizada'));
  return ok({ adapter: adapterReady, paused: pausedGlobal });
});

if (!gotLock) { /* segunda instância sai */ } else {
  app.whenReady().then(() => {
    store = new JsonStore(path.join(app.getPath('userData'), 'data.json'));
    ghost = createGhost(store);
    // Sempre iniciar aberto: evita prender o operador no modo estreito caso a
    // preferência anterior tenha sido salva enquanto o painel ainda carregava.
    sidebarWidth = PANEL_WIDTH_EXPANDED;
    pausedGlobal = !!store.get('paused', false);
    if (store.get('autoLaunch', false)) app.setLoginItemSettings({ openAsHidden: true, openAtLogin: true });
    createWindow();
    createWhatsAppView();
    layout();
    createTray();
    // Polling único do adaptador (leitura receptiva; a fila serial controla envios).
    setInterval(() => { pollTick().catch(() => {}); }, POLL_MS);
    app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
    app.on('activate', () => { if (win) win.show(); });
  });
}

app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { /* fica na bandeja; sai só pelo menu */ });
