'use strict';
// Adaptador do WhatsApp Web — Fase 2a.
// Porte de `content.js` da extensão para um script executado no MUNDO ISOLADO
// do WebContentsView (mesma semântica de um content script MV3: contexto
// isolado, DOM compartilhado). Este módulo apenas EXPORTA A STRING do script;
// quem injeta é o main process (webContents.executeJavaScriptInIsolatedWorld).
// Regras: NENHUMA referência a Node/require/chrome.* dentro do script; os
// métodos do objeto global retornam apenas dados JSON-serializáveis.

// worldId fixo para o mundo isolado do adaptador (não colide com worlds padrão).
const ADAPTER_WORLD = 47;

// NOTA: o script abaixo é uma única string. Dentro dele NÃO usar crases nem
// interpolação — apenas concatenação com '+'.
const ADAPTER_SCRIPT = `(function () {
  'use strict';
  // Reinjeção idempotente: se já existe, nada é redefinido.
  if (window.__SDR_ADAPTER__) { return; }

  var state = {
    chatId: '',
    seen: new Map(),            // chatId -> { inId, outId } (ids estáveis)
    sendingUntil: 0,            // proteção anti-loop durante envios
    ownDrafts: {},              // chatId -> rascunho escrito pela própria IA
    adapterOpenedChat: '',      // chat aberto pelo adaptador (elegível a 1ª resposta)
    lastHumanKeyAt: 0           // último evento de teclado REAL do humano (isTrusted)
  };

  // Atividade humana REAL: contamos apenas eventos isTrusted (teclado físico).
  // Os eventos sintéticos do próprio adaptador (insertText/paste/Enter) não
  // são trusted e não contam. IMPORTANTE: o WhatsApp Web foca o campo de
  // mensagem automaticamente ao abrir qualquer conversa — "campo focado" NÃO
  // significa humano digitando (causa real dos travamentos: o robô se
  // bloqueava após a própria navegação). Mouse, cliques e foco não barram.
  function watchHumanTyping() {
    var onKey = function (e) {
      try { if (e && e.isTrusted) state.lastHumanKeyAt = Date.now(); } catch (err) {}
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('input', onKey, true);
  }
  watchHumanTyping();

  function humanTypingRecently(ms) {
    return Date.now() - state.lastHumanKeyAt < (ms || 8000);
  }

  function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function normalizeMessage(text) { return String(text || '').replace(/\\s+/g, ' ').trim(); }
  function composerValue(input) { return normalizeMessage((input && (input.innerText || input.textContent)) || ''); }

  // ----------------------------------------------------------- leitura (porte)
  function chatName() {
    var main = document.querySelector('#main');
    if (!main) return '';
    var header = main.querySelector('header');
    if (!header) return '';
    var candidates = [
      header.querySelector('[data-testid="conversation-info-header-chat-title"]'),
      header.querySelector('[data-testid="conversation-info-header"] span[title]'),
      header.querySelector('span[title][dir="auto"]'),
      header.querySelector('span[title]'),
      header.querySelector('span[dir="auto"]')
    ];
    for (var i = 0; i < candidates.length; i++) {
      var node = candidates[i];
      if (!node) continue;
      var value = String(node.getAttribute('title') || node.textContent || '').trim();
      if (value) return value.slice(0, 250);
    }
    return '';
  }

  function getComposer() {
    var footer = document.querySelector('#main footer');
    if (!footer) return null;
    var selectors = [
      '[data-testid="conversation-compose-box-input"][contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"][data-tab]',
      '[contenteditable="true"]'
    ];
    for (var i = 0; i < selectors.length; i++) {
      var field = footer.querySelector(selectors[i]);
      if (field) return field;
    }
    return null;
  }

  // Localiza a LINHA da conversa que contém o marcador (a lista nova tirou
  // role="row" e mudou as testid; subir até o filho direto da lista resolve).
  function rowOfBadge(badge, sidebar) {
    var known = badge.closest('[role="row"], [role="listitem"], [data-testid="cell-frame-container"], [data-testid="chat-list-item"], [data-testid="chatlist-item"]');
    if (known && sidebar.contains(known)) return known;
    var node = badge;
    while (node && node.parentElement && node.parentElement !== sidebar) {
      var parent = node.parentElement;
      var pr = String((parent.getAttribute && parent.getAttribute('role')) || '');
      var pt = String((parent.getAttribute && parent.getAttribute('data-testid')) || '');
      if (pr === 'list' || pr === 'grid' || /chat-list|chatlist/i.test(pt)) return node;
      node = parent;
    }
    return node && node !== sidebar ? node : null;
  }

  function findFilterChip(pattern) {
    var sidebar = document.querySelector('#pane-side') || document.querySelector('[data-testid="chat-list"]');
    if (!sidebar) return null;
    var pane = document.querySelector('#side') || sidebar.parentElement || document.body;
    var nodes = pane.querySelectorAll('button,[role="button"],[role="tab"],[role="radio"],[tabindex="0"]');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (!node.getClientRects().length) continue;
      var label = String(node.getAttribute('aria-label') || node.textContent || '').replace(/\\s+/g, ' ').trim();
      if (pattern.test(label)) return node;
    }
    return null;
  }

  function sidebarEl() {
    return document.querySelector('#pane-side') || document.querySelector('[data-testid="chat-list"]');
  }

  function sidebarRows(sidebar) {
    var all = Array.prototype.slice.call(sidebar.querySelectorAll(
      '[role="row"], [role="listitem"], [data-testid="chat-list-item"], [data-testid="cell-frame-container"], [data-testid="chatlist-item"]'
    )).filter(function (n) { return n.getClientRects().length; });
    // Manter só a linha mais externa (as testid podem vir aninhadas).
    return all.filter(function (n) {
      return !all.some(function (o) { return o !== n && n.contains(o); });
    });
  }

  function rowName(row) {
    var t = row.querySelector('span[title]');
    if (t) return String(t.getAttribute('title') || '').trim();
    var d = row.querySelector('[dir="auto"]');
    return d ? String(d.textContent || '').trim().slice(0, 250) : '';
  }

  var UNREAD_BADGE_SELECTOR = [
    '[aria-label*="não lida" i]', '[aria-label*="Não lida"]',
    '[aria-label*="unread" i]', '[data-testid="unread-count"]',
    '[data-testid="icon-unread-count"]', '[data-icon="unread"]'
  ].join(', ');

  function rowUnread(row) {
    try { return !!row.querySelector(UNREAD_BADGE_SELECTOR); } catch (e) { return false; }
  }

  // Lista de conversas visíveis (id = nome exibido, igual ao chatId da extensão).
  function listChats() {
    var sidebar = sidebarEl();
    if (!sidebar) return [];
    return sidebarRows(sidebar).map(function (row) {
      var name = rowName(row);
      if (!name) return null;
      return { id: name, nome: name, unread: rowUnread(row) };
    }).filter(Boolean).slice(0, 60);
  }

  // Autoria da mensagem — porte 1:1 de getMessageRole.
  function getMessageRole(root, anchor, main) {
    var direction = root.closest('.message-in, .message-out') ||
      root.querySelector('.message-in, .message-out');
    if (direction && direction.classList.contains('message-in')) return 'user';
    if (direction && direction.classList.contains('message-out')) return 'assistant';
    var node = root.matches('[data-id]') ? root : root.closest('[data-id]') || root.querySelector('[data-id]');
    var dataId = String((node && node.getAttribute('data-id')) || '');
    if (/^false_/i.test(dataId)) return 'user';
    if (/^true_/i.test(dataId)) return 'assistant';
    var attrs = [root.getAttribute('data-testid'), root.getAttribute('data-message-direction'), root.getAttribute('data-direction')].join(' ').toLowerCase();
    if (/(?:message-in|incoming|received)/.test(attrs)) return 'user';
    if (/(?:message-out|outgoing|sent)/.test(attrs)) return 'assistant';
    // SINAL DEFINITIVO do novo UI (conv-msg): mensagens NOSSAS carregam o
    // tiquinho de entrega (✓/✓✓) na linha — mensagem do cliente NUNCA tem.
    // Resolve templates largos sem margens (ex.: avisos de empresas) em que
    // o alinhamento é ambíguo.
    try {
      if (root.querySelector('[data-icon="msg-check"], [data-icon="msg-dblcheck"], [data-icon="check"], [data-icon="msg-tick"], [data-icon="status-msg-dblcheck"]')) return 'assistant';
      if (root.querySelector('[data-icon="tick"], [data-icon="msg-tick"]')) return 'assistant';
    } catch (e0) { }
    // NOVO UI (containers [data-testid^="conv-msg-"]): SEM classes de direção
    // e com data-id SEM prefixo true_/false_. Direção pelo ALINHAMENTO
    // computado da linha: recebida encostada à ESQUERDA, enviada empurrada
    // para a DIREITA (margin-left automático). Gente real não muda isso.
    var rr = root.getBoundingClientRect();
    if (rr.width > 20) {
      var first = root.firstElementChild;
      if (first) {
        var cs = getComputedStyle(first);
        var ml = parseFloat(cs.marginLeft) || 0;
        var mr = parseFloat(cs.marginRight) || 0;
        if (ml > rr.width * 0.25 && mr < rr.width * 0.12) return 'assistant';
        if (mr > rr.width * 0.25 && ml < rr.width * 0.12) return 'user';
      }
      var descendants = root.querySelectorAll('div, span');
      var best = null;
      for (var di = 0; di < descendants.length; di++) {
        var child = descendants[di];
        if (!String(child.textContent || '').trim() || !child.getClientRects().length) continue;
        var cr = child.getBoundingClientRect();
        if (cr.width < 24 || cr.height < 10 || cr.width > rr.width * 0.94) continue;
        var score = cr.width * cr.height;
        if (!best || score > best.score) best = { rect: cr, score: score };
      }
      if (best) {
        var left = best.rect.left - rr.left;
        var right = rr.right - best.rect.right;
        if (left < rr.width * 0.18 && right > rr.width * 0.22) return 'user';
        if (right < rr.width * 0.18 && left > rr.width * 0.22) return 'assistant';
      }
      // Alinhamento pelo CONTEÚDO (onde o texto de fato está na linha) —
      // resolve o container de largura inteira, no qual o fallback de
      // "metade da tela" nunca decide.
      try {
        var rng = document.createRange();
        rng.selectNodeContents(root);
        var tr = rng.getBoundingClientRect();
        if (tr.width > 0 && tr.height > 0) {
          var leftGap = tr.left - rr.left;
          var rightGap = rr.right - tr.right;
          if (leftGap < rr.width * 0.2 && rightGap > rr.width * 0.3) return 'user';
          if (rightGap < rr.width * 0.2 && leftGap > rr.width * 0.3) return 'assistant';
        }
      } catch (err) { /* sem range: segue para o fallback visual */ }
    }
    // Fallback visual: classificar só quando a bolha estiver claramente
    // posicionada de um dos lados do chat. Meio da tela = autoria incerta.
    var bubble = root.matches('[data-pre-plain-text]') ? root :
      root.querySelector('[data-pre-plain-text]') || anchor;
    var m = main.getBoundingClientRect(), r = bubble.getBoundingClientRect();
    if (m.width > 0 && r.width > 0) {
      var mid = m.left + m.width / 2;
      if (r.right < mid - m.width * 0.04) return 'user';
      if (r.left > mid + m.width * 0.04) return 'assistant';
    }
    return null;
  }

  // "[HH:MM, DD/MM/AAAA]" (ou só "[HH:MM]") -> ISO local; '' se não parsear.
  function parseStamp(raw) {
    var m = /\\[?\\s*(\\d{1,2}):(\\d{2})(?:,\\s*(\\d{1,2})\\/(\\d{1,2})\\/(\\d{2,4}))?\\s*\\]?/.exec(String(raw || ''));
    if (!m) return '';
    var h = Number(m[1]), mi = Number(m[2]);
    if (!isFinite(h) || !isFinite(mi) || h > 23 || mi > 59) return '';
    var dt;
    if (m[3]) {
      var d = Number(m[3]), mo = Number(m[4]), y = Number(m[5]);
      if (y < 100) y += 2000;
      dt = new Date(y, mo - 1, d, h, mi, 0);
    } else {
      var now = new Date();
      dt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, mi, 0);
    }
    return isNaN(dt.getTime()) ? '' : dt.toISOString();
  }

  // Ruído da interface que aparece no meio da conversa e não é mensagem:
  // "visto por último…", "clique para mostrar os dados do contato", aviso de
  // criptografia, divisores de data, chamadas perdidas. Aplicado SOMENTE a
  // elementos sem data-id real (id fallback) — mensagem legítima tem data-id
  // e nunca é descartada por texto.
  var UI_NOISE_RE = /^(?:visto por [úu]ltimo|last seen|clique para mostrar os dados do contato|click to show contact info|mensagens e chamadas s[ãa]o protegidas|messages and calls are protected|as mensagens tempor[áa]rias (?:foram|s[ãa]o)|mensagens tempor[áa]rias|disappearing messages|mudar dura[çç][ãa]o|change duration|criptografia de ponta a ponta|end-to-end encrypted|chamada de (?:voz|v[íi]deo) perdida|missed (?:voice|video) call|hoje|ontem|today|yesterday|online|digitando\\.\\.\\.?|typing\\.\\.\\.?|gravando [áa]udio|recording|(?:seg|ter|qua|qui|sex|s[áa]b|dom)[a-z]+,?\\s*\\d{1,2}\\s+de\\s+[a-z]+(?:\\s+de\\s+\\d{4})?)\\b/i;

  // Leitura multi-estratégia — porte 1:1 de getMessages (+ timestamp crua).
  function getMessages() {
    var main = document.querySelector('#main');
    if (!main) return [];
    var footer = main.querySelector('footer');
    var anchorSelector = [
      '.message-in', '.message-out',
      '[data-testid^="conv-msg"]',
      '[data-testid="msg-container"]',
      '[data-id^="true_"], [data-id^="false_"]',
      '[data-pre-plain-text]',
      '[data-testid="selectable-text"]', '.selectable-text'
    ].join(', ');
    var containers = new Map();
    var nodes = main.querySelectorAll(anchorSelector);
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if ((footer && footer.contains(node)) || node.closest('#sdria-panel')) continue;
      // Encontrar o balão correspondente, não o container geral da lista.
      var root = node.closest('.message-in, .message-out') ||
        node.closest('[data-testid^="conv-msg"]') ||
        node.closest('[data-id^="true_"], [data-id^="false_"]') ||
        node.closest('[data-testid="msg-container"]') ||
        node.closest('[data-pre-plain-text]') || node;
      if (!containers.has(root)) containers.set(root, node);
    }
    var collected = [];
    containers.forEach(function (anchor, root) {
      var role = getMessageRole(root, anchor, main);
      if (!role) return; // Nunca atribuir autoria quando ela for incerta.
      var textNodes = Array.prototype.slice.call(root.querySelectorAll('[data-testid="selectable-text"], .selectable-text'));
      if (root.matches('[data-testid="selectable-text"], .selectable-text')) textNodes.unshift(root);
      // Não duplicar spans filhos de outro span já selecionado.
      textNodes = textNodes.filter(function (n) { return !(n.parentElement && n.parentElement.closest('[data-testid="selectable-text"], .selectable-text')); });
      var parts = textNodes.map(function (n) { return String(n.textContent || '').trim(); }).filter(Boolean);
      if (!parts.length) {
        var content = root.matches('[data-pre-plain-text]') ? root : root.querySelector('[data-pre-plain-text]');
        if (content) {
          var texts = Array.prototype.slice.call(content.querySelectorAll('span[dir="ltr"], span[dir="auto"], div[dir="auto"]'))
            .filter(function (n) { return !(n.parentElement && n.parentElement.closest('span[dir="ltr"], span[dir="auto"], div[dir="auto"]')); });
          parts = texts.map(function (n) { return String(n.textContent || '').trim(); }).filter(Boolean);
          if (!parts.length) parts = [String(content.innerText || content.textContent || '').trim()];
        }
      }
      var messageText = parts.join('\\n').trim().slice(0, 3500);
      // NOVO UI: o texto pode não usar selectable-text. No container conv-msg
      // o innerText É a mensagem (tira o horário da ponta).
      var tid0 = String(root.getAttribute('data-testid') || '');
      if (!messageText && /^conv-msg/.test(tid0)) {
        messageText = String(root.innerText || '').replace(/\\s+/g, ' ').trim()
          .replace(/^\\[[^\\]]*\\]\\s*/, '')
          .replace(/\\s*\\d{1,2}:\\d{2}\\s*$/, '')
          .trim();
      }
      // Aviso da Meta (conta comercial) vem como conv-msg com data-id — não é
      // fala de cliente nem nossa.
      if (/servi[çc]o seguro da meta/i.test(messageText)) return;
      // Mensagens de mídia (foto, sticker, localização): legenda vira texto;
      // sem legenda fica o marcador.
      var hasImage = !!root.querySelector('img[src^="blob:"], img[src^="data:"]');
      if (!messageText && hasImage) messageText = '[imagem]';
      // Áudio (ritmo humano: o tempo de OUVIR entra na resposta). Melhor
      // esforço: ícone de voz/áudio dentro do balão; duração pelo padrão M:SS
      // do próprio balão (ou estimativa).
      var ptt = root.querySelector('[data-icon="ptt"], [data-icon="audio"], [data-testid="audio-play"], button[aria-label*="áudio" i], button[aria-label*="audio" i], [aria-label*="mensagem de voz" i]');
      var hasAudio = !!ptt;
      var audioSeconds = 0;
      if (hasAudio) {
        var dm = /(\\d{1,2}):(\\d{2})/.exec(String(root.textContent || ''));
        audioSeconds = dm ? (Number(dm[1]) * 60 + Number(dm[2])) : 20;
        if (!messageText) messageText = '[áudio]';
      }
      if (!messageText) return;
      var identityNode = root.matches('[data-id]') ? root : root.closest('[data-id]') || root.querySelector('[data-id]');
      var dataId = String((identityNode && identityNode.getAttribute('data-id')) || '');
      // Descartar ruído da interface (visto por último, divisores de data…) —
      // apenas elementos SEM data-id real; mensagem verdadeira nunca cai aqui.
      if (!dataId && UI_NOISE_RE.test(messageText)) return;
      var stampNode = root.matches('[data-pre-plain-text]') ? root : root.querySelector('[data-pre-plain-text]');
      var stamp = stampNode ? String(stampNode.getAttribute('data-pre-plain-text') || '') : '';
      // IDs não dependem da posição na lista para evitar respostas duplicadas.
      var id = (dataId || [role, stamp || '', messageText.slice(0, 150), collected.length].join('|')).slice(0, 400);
      collected.push({ id: id, role: role, text: messageText, hasImage: hasImage, hasAudio: hasAudio, audioSeconds: audioSeconds, ts: parseStamp(stamp) });
    });
    // Descartar duplicatas exatas (balões aninhados); mensagens iguais com IDs
    // diferentes NÃO são tratadas como uma só.
    var ids = new Set();
    return collected.filter(function (m) { if (ids.has(m.id)) return false; ids.add(m.id); return true; }).slice(-60);
  }

  // Nova leitura com controles anti-loop — porte da parte de leitura de scan().
  async function getNewMessages() {
    var name = chatName();
    if (!name) {
      return { chatId: '', name: '', messages: [], firstRead: false, hasNewInbound: false, outboundChanged: false, sendingActive: false };
    }
    var msgs = getMessages();
    var lastInbound = null, lastOutbound = null;
    for (var i = msgs.length - 1; i >= 0; i--) {
      if (!lastInbound && msgs[i].role === 'user') lastInbound = msgs[i];
      if (!lastOutbound && msgs[i].role === 'assistant') lastOutbound = msgs[i];
      if (lastInbound && lastOutbound) break;
    }
    var latest = msgs[msgs.length - 1] || null;
    var old = state.seen.get(name);
    var firstRead = false, hasNewInbound = false, outboundChanged = false;
    if (!old) {
      // Primeira leitura deste chat: marca como visto e NÃO devolve histórico
      // (não responder ao histórico de um chat aberto manualmente), exceto se
      // o chat foi aberto agora pelo próprio adaptador (porte do unreadOpenedChat).
      state.seen.set(name, { inId: lastInbound ? lastInbound.id : '', outId: lastOutbound ? lastOutbound.id : '' });
      firstRead = true;
      if (state.adapterOpenedChat === name) {
        state.adapterOpenedChat = '';
        hasNewInbound = !!(latest && lastInbound && latest.role === 'user' && latest.id === lastInbound.id);
      }
    } else {
      outboundChanged = !!lastOutbound && old.outId !== lastOutbound.id;
      var inboundChanged = !!lastInbound && old.inId !== lastInbound.id;
      old.inId = lastInbound ? lastInbound.id : old.inId;
      old.outId = lastOutbound ? lastOutbound.id : old.outId;
      hasNewInbound = !!(inboundChanged && latest && lastInbound && latest.role === 'user' && latest.id === lastInbound.id);
    }
    return {
      chatId: name, name: name, messages: msgs,
      firstRead: firstRead, hasNewInbound: hasNewInbound,
      outboundChanged: outboundChanged,
      sendingActive: Date.now() < state.sendingUntil
    };
  }

  // ------------------------------------------------------------ interação DOM
  // Alguns builds registram o clique em pointer/mouse; um click() seco pode
  // ser ignorado. Reproduzir a sequência completa de eventos.
  function pressNode(node) {
    var r = node.getBoundingClientRect();
    var base = { bubbles: true, cancelable: true, composed: true, view: window,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    try { node.dispatchEvent(new PointerEvent('pointerdown', Object.assign({}, base, { pointerId: 1, pointerType: 'mouse', isPrimary: true }))); } catch (e) {}
    node.dispatchEvent(new MouseEvent('mousedown', base));
    try { node.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, base, { pointerId: 1, pointerType: 'mouse', isPrimary: true }))); } catch (e) {}
    node.dispatchEvent(new MouseEvent('mouseup', base));
    node.click();
  }

  function pasteText(input, text) {
    try {
      var dt = new DataTransfer();
      dt.setData('text/plain', text);
      input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt }));
      return true;
    } catch (e) { return false; }
  }

  function clearComposer(input) {
    input.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);
    return !composerValue(input);
  }

  // Porte de insertDraft: rascunho anterior da PRÓPRIA IA pode ser substituído;
  // rascunho humano nunca.
  async function insertDraft(text, allowSameDraft) {
    text = String(text || '').trim();
    if (!text || !state.chatId || chatName() !== state.chatId) return false;
    var input = getComposer(); if (!input) return false;
    var old = composerValue(input), desired = normalizeMessage(text);
    var own = !!old && normalizeMessage(state.ownDrafts[state.chatId] || '') === old;
    if (old === desired) return true;
    if (old && !own && !allowSameDraft) return false;
    if (old && !clearComposer(input)) return false;
    input.focus();
    // Um método por vez, com espera e verificação: aplicar paste E insertText
    // na mesma passada chegou a duplicar o texto dentro do campo.
    var methods = /\\n/.test(text) ? ['paste', 'insert'] : ['insert', 'paste'];
    for (var i = 0; i < methods.length; i++) {
      if (methods[i] === 'paste') pasteText(input, text);
      else document.execCommand('insertText', false, text);
      // O editor atualiza o DOM de forma assíncrona; conferir após um respiro.
      await delay(120);
      var value = composerValue(input);
      if (value === desired) { state.ownDrafts[state.chatId] = text; return true; }
      if (value) { clearComposer(input); return false; } // Não acumular texto errado.
    }
    return false;
  }

  // O WhatsApp pode recriar o botão de envio após a digitação. Localizá-lo
  // DEPOIS da atualização da interface; não clicar em um nó antigo.
  function findSendButton() {
    var main = document.querySelector('#main');
    if (!main) return null;
    var scopes = [main.querySelector('footer'), main].filter(Boolean);
    var selectors = [
      'button[data-testid="compose-btn-send"]',
      '[role="button"][data-testid="compose-btn-send"]',
      'button[aria-label="Enviar" i], button[aria-label="Send" i], button[aria-label="Enter" i]',
      '[role="button"][aria-label="Enviar" i], [role="button"][aria-label="Send" i], [role="button"][aria-label="Enter" i]',
      'button[title="Enviar" i], button[title="Send" i], button[title="Enter" i]',
      '[data-testid="send"]',
      '[data-icon="wds-ic-send-filled"], [data-icon="send"]',
      'button:has([data-icon="send"]), button:has([data-icon="wds-ic-send-filled"])'
    ];
    for (var s = 0; s < scopes.length; s++) {
      var scope = scopes[s];
      for (var i = 0; i < selectors.length; i++) {
        var nodes = scope.querySelectorAll(selectors[i]);
        for (var k = 0; k < nodes.length; k++) {
          var node = nodes[k];
          var button = node.matches('button,[role="button"]') ? node : node.closest('button,[role="button"]');
          if (!button || !main.contains(button)) continue;
          if (button.matches(':disabled,[disabled],[aria-disabled="true"]')) continue;
          if (!button.isConnected || !button.getClientRects().length) continue;
          // No escopo amplo, aceitar só o que pertence ao rodapé ou carrega o ícone de envio.
          if (scope === main && !button.closest('footer') &&
            !button.querySelector('[data-icon="wds-ic-send-filled"], [data-icon="send"]')) continue;
          return button;
        }
      }
    }
    return null;
  }

  // Só consideramos enviado quando uma NOVA mensagem de saída com o texto
  // esperado aparecer na conversa — e nunca pelo retorno do click().
  // O WhatsApp RENDERIZA formatação (*negrito*, _itálico_, ~riscado~) e remove
  // os marcadores do texto visível: comparar o texto cru com o renderizado
  // gerava falso negativo (mensagem enviada "não encontrada"). A conferência
  // ignora marcadores e caracteres invisíveis dos dois lados.
  function stripWaFormat(s) {
    return normalizeMessage(s)
      .replace(/[*_~]/g, '')
      .replace(/[\\u200b-\\u200d\\u2060\\ufeff\\ufe0f]/g, '');
  }

  async function confirmOutgoing(chatId, expected, beforeIds, timeoutMs) {
    var desired = stripWaFormat(expected);
    var deadline = Date.now() + (timeoutMs || 12000);
    var lastOutText = '';
    while (Date.now() < deadline) {
      if (chatName() !== chatId) return { sent: false, reason: 'Conversa alterada durante o envio. Confira o WhatsApp antes de tentar novamente.' };
      var outgoing = getMessages().filter(function (m) { return m.role === 'assistant'; });
      if (outgoing.length) lastOutText = stripWaFormat(outgoing[outgoing.length - 1].text).slice(0, 80);
      var added = outgoing.find(function (m) { return !beforeIds.has(m.id) && stripWaFormat(m.text) === desired; });
      if (added) return { sent: true, verified: 'historico' };
      // Sinal alternativo: ao ACEITAR o envio, o WhatsApp SEMPRE limpa o campo
      // de digitação. Campo vazio logo após o clique/Enter = mensagem aceita,
      // mesmo que a bolha ainda não tenha sido renderizada/legível para a
      // comparação de texto (fonte do falso negativo "campo mudou de estado").
      var comp = getComposer();
      if (comp && composerValue(comp) === '') return { sent: true, verified: 'campo-limpo' };
      await delay(200);
    }
    return { sent: false, reason: 'Nenhuma nova mensagem nossa apareceu no histórico em ' + Math.round((timeoutMs || 12000) / 1000) + ' s e o campo não esvaziou. Última bolha de saída visível: "' + (lastOutText || '(nenhuma)') + '". Confira o WhatsApp antes de tentar outra vez (para evitar duplicidade).' };
  }

  // Reserva: o editor do WhatsApp Web também envia ao receber a tecla Enter.
  function pressEnter(composer) {
    var init = { bubbles: true, cancelable: true, composed: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 };
    composer.focus();
    composer.dispatchEvent(new KeyboardEvent('keydown', init));
    composer.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  // Envio multi-estratégia — porte de sendText. O parâmetro "auto" habilita a
  // limpeza de rascunho preso (contrato do automático: o campo é do adaptador).
  async function sendText(chatId, text, auto) {
    var desired = String(text || '').trim();
    if (!desired || !chatId || chatName() !== chatId) return { sent: false, reason: 'Conversa alterada ou resposta vazia.' };
    // Não tomar o campo de digitação enquanto um humano digita AGORA (teclado
    // físico). O job volta à fila e tenta de novo em segundos — a resposta
    // nunca é perdida e o rascunho humano nunca é apagado no impulso.
    if (humanTypingRecently(8000)) {
      return { sent: false, reason: 'Humano digitando neste momento; envio adiado.' };
    }
    state.chatId = chatId;
    var target = normalizeMessage(desired);
    var beforeIds = new Set(getMessages().filter(function (m) { return m.role === 'assistant'; }).map(function (m) { return m.id; }));
    var inserted = await insertDraft(desired, true);
    if (!inserted && auto) {
      var occupied = getComposer();
      if (occupied && composerValue(occupied) && document.activeElement !== occupied) {
        clearComposer(occupied);
        inserted = await insertDraft(desired, false);
      }
    }
    if (!inserted) return { sent: false, reason: 'O campo de digitação não pôde ser preparado (rascunho presente ou editor recusou o texto).' };
    // RITMO HUMANO — simulação de digitação: com o rascunho no campo, o
    // WhatsApp exibe "digitando…" ao cliente. Esperar um tempo proporcional
    // ao tamanho do texto (com variação aleatória) antes de clicar. O padrão
    // rígido "colou → clicou" é bandeira de automação para o Meta; gente
    // digita — mensagem longa, mais tempo digitando.
    var typeMs = 3000 + Math.random() * 4000 + Math.min(desired.length, 600) * (35 + Math.random() * 45);
    var typeDeadline = Date.now() + Math.min(typeMs, 45000);
    while (Date.now() < typeDeadline) {
      if (chatName() !== chatId) return { sent: false, reason: 'Conversa alterada durante a digitação. Confira o WhatsApp antes de tentar novamente.' };
      var compCheck = getComposer();
      if (!compCheck) return { sent: false, reason: 'Campo de digitação desapareceu durante a digitação.' };
      var cvCheck = composerValue(compCheck);
      if (cvCheck && cvCheck !== target) return { sent: false, reason: 'O texto mudou durante a digitação; envio interrompido para proteger o rascunho.' };
      await delay(400);
    }
    // React/WhatsApp pode desmontar o editor e trocar o botão do microfone
    // pelo botão Enviar após um pequeno atraso.
    var deadline = Date.now() + 3000;
    var button = null, reinserted = false;
    while (Date.now() < deadline) {
      if (chatName() !== chatId) return { sent: false, reason: 'Conversa alterada durante a preparação.' };
      var composer = getComposer();
      if (!composer) return { sent: false, reason: 'Campo de digitação desapareceu.' };
      var current = composerValue(composer);
      if (current && current !== target) return { sent: false, reason: 'Outro texto apareceu no campo; envio interrompido para proteger o rascunho.' };
      if (!current && !reinserted) {
        reinserted = true;
        if (!(await insertDraft(desired, false))) return { sent: false, reason: 'O WhatsApp recriou o campo e não aceitou a mensagem.' };
      }
      button = findSendButton();
      if (button) break;
      button = null;
      await delay(110);
    }
    state.sendingUntil = Date.now() + 12000;
    var clicked = false;
    if (button) {
      // Revalidar imediatamente antes do clique; nenhum envio é repetido aqui.
      if (chatName() !== chatId || !button.isConnected || !getComposer())
        return { sent: false, reason: 'Botão ou conversa mudou antes do clique; envio cancelado.' };
      if (composerValue(getComposer()) !== target)
        return { sent: false, reason: 'O texto mudou antes do clique; envio cancelado.' };
      pressNode(button);
      clicked = true;
      var resultB = await confirmOutgoing(chatId, desired, beforeIds, 12000);
      if (resultB.sent) { delete state.ownDrafts[chatId]; return Object.assign({}, resultB, { method: 'button' }); }
    }
    // O texto ainda está no campo: tentar a tecla Enter antes de desistir.
    var composer2 = getComposer();
    if (chatName() === chatId && composer2 && composerValue(composer2) === target) {
      pressEnter(composer2);
      var resultE = await confirmOutgoing(chatId, desired, beforeIds, 14000);
      if (resultE.sent) { delete state.ownDrafts[chatId]; return Object.assign({}, resultE, { method: 'enter' }); }
      return { sent: false, reason: clicked ? resultE.reason :
        'A resposta está no campo, mas o botão Enviar não ficou disponível e o Enter não resultou em envio. Pode enviá-la manualmente.' };
    }
    if (clicked) return { sent: false, reason: 'O campo mudou de estado após o clique, mas não localizamos a nova mensagem no histórico. Confira o WhatsApp antes de tentar outra vez (para evitar duplicidade).' };
    return { sent: false, reason: 'A resposta está no campo, mas o botão Enviar não ficou disponível em 3 s. Pode enviá-la manualmente.' };
  }

  // Abrir conversa — porte de openUnreadChatIfSafe (proteções preservadas)
  // + variante com alvo específico (para envio autorizado).
  async function openChat(chatId, opts) {
    // Se a conversa alvo JÁ está aberta, nada a navegar — o envio segue direto
    // (o WhatsApp foca o campo ao abrir conversa; exigir "campo livre" aqui
    // travava o envio para a conversa que o operador estava apenas olhando).
    var current = chatName();
    if (chatId && current && current === chatId) {
      return { ok: true, chatId: current, alreadyOpen: true };
    }
    // Só adiar a navegação quando há digitação humana REAL (teclado físico nos
    // últimos segundos). Ações iniciadas pelo HUMANO no painel (ex.: exclusão)
    // passam force:true — não faz sentido o botão dele ser barrado.
    if (!(opts && opts.force) && humanTypingRecently(8000)) {
      return { ok: false, reason: 'Humano digitando; navegação automática adiada.' };
    }
    var sidebar = sidebarEl();
    if (!sidebar) return { ok: false, reason: 'Lista de conversas não visível.' };
    var before = chatName();
    var row = null;

    if (chatId) {
      // Alvo específico: procurar a linha pelo nome; se não estiver renderizada
      // (lista virtualizada), usar o filtro "Não lidas" para revelar.
      row = sidebarRows(sidebar).find(function (r) { return rowName(r) === chatId; }) || null;
      if (!row) {
        var chip = findFilterChip(/^(?:não lidas|nao lidas|unread)\\b/i);
        if (chip) {
          var pressed = String(chip.getAttribute('aria-pressed') || chip.getAttribute('aria-selected') || '');
          if (!/true/i.test(pressed)) { pressNode(chip); await delay(700); }
          var sidebar2 = sidebarEl();
          var rows2 = sidebar2 ? sidebarRows(sidebar2) : [];
          row = rows2.find(function (r) { return rowName(r) === chatId; }) || null;
          setTimeout(function () { var all = findFilterChip(/^(?:tudo|all)\\b/i); if (all) pressNode(all); }, 1200);
        }
      }
      if (!row) return { ok: false, reason: 'Conversa não encontrada na lista visível.' };
    } else {
      // Caminho 1: marcas semânticas de NÃO LIDAS na própria linha.
      var badges = Array.prototype.slice.call(sidebar.querySelectorAll(UNREAD_BADGE_SELECTOR));
      for (var i = 0; i < badges.length; i++) {
        var badge = badges[i];
        if (!badge.getClientRects().length) continue;
        var candidate = rowOfBadge(badge, sidebar);
        if (!candidate || !sidebar.contains(candidate)) continue;
        pressNode(candidate);
        var name1 = await waitChatChange(before, 4000);
        if (name1) { state.adapterOpenedChat = name1; return { ok: true, chatId: name1, fromUnread: true }; }
        return { ok: false, reason: 'Conversa não abriu após o clique.' };
      }
      // Caminho 2 (WhatsApp novo): filtro "Não lidas N". Só com contador >= 1.
      var chip2 = findFilterChip(/^(?:não lidas|nao lidas|unread)\\b/i);
      if (!chip2) return { ok: false, reason: 'Nenhuma conversa não lida visível.' };
      var label = String(chip2.getAttribute('aria-label') || chip2.textContent || '').replace(/\\s+/g, ' ').trim();
      var m = /(\\d+)\\s*$/.exec(label);
      if (!m || Number(m[1]) < 1) return { ok: false, reason: 'Nenhuma conversa não lida pendente.' };
      var pressed2 = String(chip2.getAttribute('aria-pressed') || chip2.getAttribute('aria-selected') || '');
      if (!/true/i.test(pressed2)) { pressNode(chip2); await delay(700); }
      var sidebar3 = sidebarEl();
      var rows3 = sidebar3 ? sidebarRows(sidebar3) : [];
      var row3 = rows3.find(function (r) { return rowName(r) !== before; }) || rows3[0];
      setTimeout(function () { var all = findFilterChip(/^(?:tudo|all)\\b/i); if (all) pressNode(all); }, 1200);
      if (!row3) return { ok: false, reason: 'Lista sem conversas após o filtro.' };
      pressNode(row3);
      var name2 = await waitChatChange(before, 4000);
      if (name2) { state.adapterOpenedChat = name2; return { ok: true, chatId: name2, fromUnread: true }; }
      return { ok: false, reason: 'Conversa não abriu após o clique.' };
    }

    pressNode(row);
    var name3 = await waitChatChange(before, 4000);
    if (name3) { state.adapterOpenedChat = name3; return { ok: true, chatId: name3 }; }
    return { ok: false, reason: 'Conversa não abriu após o clique.' };
  }

  // Visão v1 — porte de attachLatestImage (corrigido): procura a imagem na
  // mensagem mais recente do cliente que tenha imagem (até 8 mensagens do
  // cliente para trás — cobre "mandou a imagem e depois escreveu um texto"),
  // espera o download ficar disponível (naturalWidth) e reduz via canvas.
  // Melhor esforço: qualquer falha devolve null e a resposta segue só com o
  // texto/legenda.
  async function getLatestImage() {
    var msgs = getMessages();
    var users = [];
    for (var i = msgs.length - 1; i >= 0 && users.length < 8; i--) {
      if (msgs[i].role === 'user') users.push(msgs[i]);
    }
    var m = null;
    for (var j = 0; j < users.length; j++) {
      if (users[j].hasImage) { m = users[j]; break; }
    }
    if (!m) return null;
    var sel = '[data-id="' + (window.CSS && CSS.escape ? CSS.escape(m.id) : m.id.replace(/(["\\\\])/g, '\\\\$1')) + '"]';
    var bubble = document.querySelector(sel);
    if (!bubble) return null;
    var img = bubble.querySelector('img[src^="blob:"], img[src^="data:"]');
    if (!img) return null;
    // O WhatsApp pode ainda estar baixando a imagem em resolução plena.
    var deadline = Date.now() + 2500;
    while (!img.naturalWidth && Date.now() < deadline) {
      await delay(250);
      img = bubble.querySelector('img[src^="blob:"], img[src^="data:"]') || img;
    }
    if (!img || !img.naturalWidth) return null;
    var scale = Math.min(1, 896 / Math.max(img.naturalWidth, img.naturalHeight));
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    var ctx = canvas.getContext('2d');
    if (!ctx) return null;
    try { ctx.drawImage(img, 0, 0, canvas.width, canvas.height); } catch (e) { return null; }
    var dataUrl = '';
    try { dataUrl = canvas.toDataURL('image/jpeg', 0.8); } catch (e) { return null; }
    var prefix = 'data:image/jpeg;base64,';
    if (!dataUrl.startsWith(prefix) || dataUrl.length > 700000) return null;
    return { data: dataUrl.slice(prefix.length), mediaType: 'image/jpeg' };
  }

  async function waitChatChange(before, timeoutMs) {
    var deadline = Date.now() + (timeoutMs || 4000);
    while (Date.now() < deadline) {
      var name = chatName();
      if (name && name !== before) return name;
      await delay(250);
    }
    return '';
  }

  // Apagar a conversa no PRÓPRIO WhatsApp Web (sempre por pedido do operador
  // no painel — nunca automático). Fluxo conservador: abre a conversa, abre o
  // menu ⋮ do cabeçalho, clica em "Apagar conversa", confirma no diálogo e
  // verifica que a conversa fechou. Qualquer passo não encontrado → NADA é
  // apagado e o motivo volta ao painel. Regexes ancoradas para não confundir
  // com "Limpar mensagens" nem outros itens do menu.
  function escKey() {
    try {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
    } catch (e) {}
  }

  // O WhatsApp remove a LETRA "S" do texto renderizado (anti-automação): o
  // menu entrega "Apagar conver a", "li ta", "Pe qui ar". Comparação por texto
  // exato NUNCA casa. Normalizamos removendo espaços e tolerando o "s" ausente.
  // NOTA DE ESCAPE: este arquivo é uma STRING única injetada na página —
  // dentro dela, toda regex precisa de barra DUPLICADA (duas barras antes do
  // s/d/b/w/u). Com barra simples, o JavaScript do arquivo consome a barra e
  // a letra vira conteúdo: a classe de espaço virava a LETRA "s" e o
  // "removedor de espaços" apagava os "s" do texto ("Apagar conversa" virava
  // "Apagar conver a"). O teste de fumaça audita isto permanentemente.
  function fuzzLabel(n) {
    return String(n.getAttribute('aria-label') || n.textContent || '').toLowerCase().replace(/[\\s\\u00a0]+/g, '');
  }
  function isDeleteChatLabel(label) {
    var f = String(label || '').toLowerCase().replace(/[\\s\\u00a0]+/g, '');
    return /^apagarconvers?/.test(f) || /^deletethe?chat/.test(f) || /^deletechat/.test(f);
  }

  function findMenuItem() {
    var cands = document.querySelectorAll('li, [role="menuitem"], [role="option"], [role="listitem"]');
    for (var j = 0; j < cands.length; j++) {
      var it = cands[j];
      if (!it.getClientRects().length) continue;
      if (isDeleteChatLabel(it.getAttribute('aria-label')) || isDeleteChatLabel(fuzzLabel(it))) return it;
    }
    return null;
  }

  async function deleteChat(chatId) {
    if (!chatId) return { ok: false, reason: 'Conversa não especificada.' };
    // SEM a trava de "humano digitando": a exclusão é iniciada pelo próprio
    // humano no painel (com confirmação própria) — não é ação automática da
    // IA. A trava aqui barrava o botão sempre que alguém havia digitado no
    // WhatsApp nos últimos 8 s.
    var opened = await openChat(chatId, { force: true });
    if (!opened.ok) return { ok: false, reason: 'Não abriu a conversa: ' + opened.reason };
    await delay(500);
    var main = document.querySelector('#main');
    if (!main || chatName() !== chatId) return { ok: false, reason: 'Conversa não ficou aberta; nada foi apagado.' };
    var menuBtn = findHeaderMenuButton();
    if (!menuBtn) return { ok: false, reason: 'Menu do cabeçalho não encontrado; nada foi apagado.' };
    pressNode(menuBtn);
    var item = null;
    var deadline = Date.now() + 3000;
    while (!item && Date.now() < deadline) {
      await delay(200);
      item = findMenuItem();
    }
    if (!item) { escKey(); return { ok: false, reason: 'Item "Apagar conversa" não apareceu no menu; nada foi apagado.' }; }
    pressNode(item);
    var confirmBtn = null;
    deadline = Date.now() + 8000;
    while (!confirmBtn && Date.now() < deadline) {
      await delay(200);
      var dlg = document.querySelector('[role="dialog"], [data-animate-modal-popup]');
      if (!dlg) continue;
      var btns = dlg.querySelectorAll('button, [role="button"]');
      for (var m = 0; m < btns.length; m++) {
        var bt = btns[m];
        // O botão de confirmação REAL se chama apenas "Apagar" (o mapa
        // sonda-delete revelou; "Apagar conversa" é o item do menu). Aceitar
        // os dois, sempre dentro do diálogo de confirmação.
        var f = fuzzLabel(bt);
        if (f === 'apagar' || isDeleteChatLabel(bt.getAttribute('aria-label')) || isDeleteChatLabel(f)) { confirmBtn = bt; break; }
      }
    }
    if (!confirmBtn) { escKey(); return { ok: false, reason: 'Diálogo de confirmação não apareceu; nada foi apagado.' }; }
    pressNode(confirmBtn);
    await delay(1000);
    var gone = chatName() !== chatId;
    // A conversa foi apagada: limpar a memória "visto" dela. Se o cliente
    // escrever de novo, o chat recriado começa LIMPO (primeira leitura de
    // verdade), sem herdar os ids da conversa antiga.
    if (gone) state.seen.delete(chatId);
    return { ok: gone, reason: gone ? '' : 'Comando disparado, mas a conversa parece seguir aberta; confira no WhatsApp.' };
  }

  // Botão do menu ⋮ do cabeçalho — usado pela exclusão e pelo mapeador.
  function findHeaderMenuButton() {
    var main = document.querySelector('#main');
    if (!main) return null;
    var header = main.querySelector('header');
    if (!header) return null;
    var sels = [
      'span[data-icon="more-vertical"]', 'span[data-icon="chat-menu"]',
      'span[data-icon="menu"]', 'span[data-icon="more"]',
      '[aria-label*="menu" i]', '[title*="menu" i]',
      '[aria-label*="opç" i]'
    ];
    for (var i = 0; i < sels.length; i++) {
      var nodes = header.querySelectorAll(sels[i]);
      for (var k = 0; k < nodes.length; k++) {
        var b = nodes[k].closest('button,[role="button"],div[role="button"],span[role="button"]') || nodes[k];
        if (b && header.contains(b) && b.getClientRects().length) return b;
      }
    }
    // Último recurso: o botão mais à direita do cabeçalho costuma ser o menu.
    var btns = header.querySelectorAll('button,[role="button"],span[data-icon]');
    var last = null;
    for (var j = 0; j < btns.length; j++) {
      if (!btns[j].getClientRects().length) continue;
      var cand = btns[j].closest('button,[role="button"]') || btns[j];
      if (!last || cand.getBoundingClientRect().left > last.getBoundingClientRect().left) last = cand;
    }
    return last;
  }

  // MAPEADOR DE INTERFACE — enxerga o DOM REAL do WhatsApp embutido. Quando o
  // WhatsApp muda o código e alguma automação para, este mapa mostra exatamente
  // o que deixou de ser encontrado: botões do cabeçalho (ícones/aria reais),
  // itens do menu do cabeçalho (com openMenu: abre por um instante e fecha com
  // Escape), compositor, botão de envio, lista e marcadores de não lidas.
  function visibleLabel(n) {
    return String(n.getAttribute('aria-label') || n.textContent || '').replace(/[\\s]+/g, ' ').trim().slice(0, 60);
  }

  async function mapUI(openMenu) {
    // O menu ⋮ é por conversa: se nenhuma estiver aberta, abrir a primeira da
    // lista (mesma navegação que um humano faria) para o mapa ser completo.
    if (openMenu && !chatName()) {
      var sb0 = sidebarEl();
      var rows0 = sb0 ? sidebarRows(sb0) : [];
      if (rows0.length) {
        pressNode(rows0[0]);
        var dl0 = Date.now() + 5000;
        while (!chatName() && Date.now() < dl0) await delay(250);
      }
    }
    var main = document.querySelector('#main');
    var header = main ? main.querySelector('header') : null;
    var headerButtons = [];
    if (header) {
      var hs = header.querySelectorAll('button,[role="button"],span[role="button"],div[role="button"]');
      for (var i = 0; i < hs.length; i++) {
        if (!hs[i].getClientRects().length) continue;
        var icon = hs[i].querySelector('[data-icon]');
        headerButtons.push({
          icon: icon ? icon.getAttribute('data-icon') : '',
          aria: String(hs[i].getAttribute('aria-label') || ''),
          title: String(hs[i].getAttribute('title') || '')
        });
      }
    }
    var composer = getComposer();
    var sb = sidebarEl();
    var rows = sb ? sidebarRows(sb) : [];
    var names = [];
    for (var r = 0; r < rows.length && r < 5; r++) names.push(rowName(rows[r]));
    var sbtn = findSendButton();
    var sIcon = sbtn ? sbtn.querySelector('[data-icon]') : null;
    var result = {
      url: String(location.href || '').slice(0, 60),
      chatName: chatName(),
      headerButtons: headerButtons,
      composer: composer ? { found: true, testid: String(composer.getAttribute('data-testid') || '') } : { found: false },
      sendButton: sbtn ? { found: true, aria: String(sbtn.getAttribute('aria-label') || ''), icon: sIcon ? sIcon.getAttribute('data-icon') : '' } : { found: false },
      sidebar: sb ? { found: true, rows: rows.length, firstRows: names, unreadMarkers: sb.querySelectorAll(UNREAD_BADGE_SELECTOR).length } : { found: false },
      messagesAsAdapterSees: getMessages().slice(-6).map(function (m) {
        return { role: m.role, id: String(m.id).slice(0, 26), text: String(m.text).slice(0, 40), hasImage: !!m.hasImage, hasAudio: !!m.hasAudio };
      }),
      domProbe: (function () {
        var mm = document.querySelector('#main');
        if (!mm) return { mainFound: false };
        var one = mm.querySelector('[data-id]');
        var sel = mm.querySelector('[data-testid="selectable-text"], .selectable-text');
        function skel(n, depth) {
          var out = [];
          var cur = n;
          for (var d = 0; cur && d < (depth || 3); d++) {
            out.push(cur.tagName.toLowerCase() +
              (cur.getAttribute('data-id') ? '[data-id=' + String(cur.getAttribute('data-id')).slice(0, 24) + ']' : '') +
              (cur.getAttribute('data-testid') ? '[tid=' + cur.getAttribute('data-testid') + ']' : '') +
              (cur.className && typeof cur.className === 'string' ? '{' + cur.className.slice(0, 60) + '}' : ''));
            cur = cur.parentElement;
          }
          return out.join(' ^ ');
        }
        var mrect = mm.getBoundingClientRect();
        var convMsgs = [];
        var cn = mm.querySelectorAll('[data-testid^="conv-msg"]');
        for (var ci = Math.max(0, cn.length - 6); ci < cn.length; ci++) {
          var n = cn[ci];
          var f = n.firstElementChild;
          var cs = f ? getComputedStyle(f) : null;
          var rr2 = n.getBoundingClientRect();
          convMsgs.push({
            tid: String(n.getAttribute('data-testid') || '').slice(0, 34),
            text: String(n.innerText || '').slice(0, 70),
            childTag: f ? f.tagName.toLowerCase() : '',
            childCls: f ? String(f.className || '').slice(0, 46) : '',
            ml: cs ? Math.round(parseFloat(cs.marginLeft) || 0) : -1,
            mr: cs ? Math.round(parseFloat(cs.marginRight) || 0) : -1,
            rect: Math.round(rr2.left - mrect.left) + '+' + Math.round(rr2.width)
          });
        }
        return {
          mainFound: true,
          mainRect: Math.round(mrect.width) + 'x' + Math.round(mrect.height),
          bubbles: mm.querySelectorAll('.message-in, .message-out').length,
          dataIds: mm.querySelectorAll('[data-id]').length,
          convMsgCount: cn.length,
          convMsgs: convMsgs,
          dataIdValue: one ? String(one.getAttribute('data-id')).slice(0, 40) : '',
          selectable: mm.querySelectorAll('[data-testid="selectable-text"], .selectable-text').length,
          prePlainText: mm.querySelectorAll('[data-pre-plain-text]').length,
          skelDataId: one ? skel(one, 4) : '',
          skelSelectable: sel ? skel(sel, 4) : '',
          textSample: String(mm.innerText || '').replace(/\\s+/g, ' ').slice(0, 1200)
        };
      })(),
      menu: null
    };
    if (openMenu) {
      var menuBtn = findHeaderMenuButton();
      if (!menuBtn) {
        result.menu = { opened: false, reason: 'nenhum botão de menu encontrado no cabeçalho' };
        return result;
      }
      pressNode(menuBtn);
      var deadline = Date.now() + 2500;
      var items = [];
      while (Date.now() < deadline) {
        await delay(200);
        items = [];
        var cands = document.querySelectorAll('li,[role="menuitem"],[role="option"]');
        for (var c = 0; c < cands.length; c++) {
          if (!cands[c].getClientRects().length) continue;
          var lbl = visibleLabel(cands[c]);
          if (lbl && items.indexOf(lbl) < 0) items.push(lbl);
        }
        if (items.length >= 3) break; // menu aberto e lido
      }
      result.menu = { opened: items.length >= 3, items: items.slice(0, 12) };
      escKey();
      await delay(300);
      escKey();
    }
    return result;
  }

  // SONDA DA EXCLUSÃO — anda o caminho completo (abrir conversa → menu → item
  // "Apagar conversa" → diálogo de confirmação) e devolve a estrutura REAL de
  // cada passo para diagnóstico. NUNCA confirma: sai do diálogo com Escape.
  async function probeDelete() {
    var report = {};
    if (!chatName()) {
      var sb0 = sidebarEl();
      var rows0 = sb0 ? sidebarRows(sb0) : [];
      if (!rows0.length) { report.error = 'sem conversas na lista'; return report; }
      pressNode(rows0[0]);
      var dl0 = Date.now() + 5000;
      while (!chatName() && Date.now() < dl0) await delay(250);
    }
    report.chat = chatName();
    var menuBtn = findHeaderMenuButton();
    report.menuBtn = menuBtn ? visibleLabel(menuBtn) : null;
    if (!menuBtn) { report.error = 'menu do cabeçalho não encontrado'; return report; }
    pressNode(menuBtn);
    var item = null, deadline = Date.now() + 3500;
    var seen = [];
    while (!item && Date.now() < deadline) {
      await delay(200);
      seen = [];
      var cands = document.querySelectorAll('li, [role="menuitem"], [role="option"], [role="listitem"]');
      for (var i = 0; i < cands.length; i++) {
        var c = cands[i];
        if (!c.getClientRects().length) continue;
        var lbl = visibleLabel(c);
        if (lbl && seen.indexOf(lbl) < 0) seen.push(lbl);
        if (!item && (isDeleteChatLabel(c.getAttribute('aria-label')) || isDeleteChatLabel(fuzzLabel(c)))) item = c;
      }
    }
    report.menuItems = seen.slice(0, 20);
    report.deleteItemFound = !!item;
    report.deleteItemText = item ? visibleLabel(item) : null;
    if (!item) { escKey(); await delay(200); escKey(); return report; }
    pressNode(item);
    deadline = Date.now() + 8000;
    var dlg = null;
    while (!dlg && Date.now() < deadline) {
      await delay(200);
      dlg = document.querySelector('[role="dialog"], [data-animate-modal-popup]');
    }
    if (!dlg) {
      report.dialog = null;
      report.dialogAlt = [];
      var overlays = document.querySelectorAll('[data-animate-modal-backdrop], div[tabindex="-1"][class*="overlay"], span[data-testid]');
      for (var o = 0; o < overlays.length && o < 6; o++) report.dialogAlt.push(String(overlays[o].getAttribute('data-testid') || overlays[o].getAttribute('data-animate-modal-backdrop') || '').slice(0, 40));
      escKey(); await delay(200); escKey();
      return report;
    }
    var btns = dlg.querySelectorAll('button, [role="button"], div[role="button"], span[role="button"]');
    var out = [];
    for (var b = 0; b < btns.length; b++) {
      if (!btns[b].getClientRects().length) continue;
      out.push({
        aria: String(btns[b].getAttribute('aria-label') || ''),
        text: visibleLabel(btns[b]),
        fuzz: fuzzLabel(btns[b]).slice(0, 30)
      });
    }
    report.dialog = {
      role: dlg.getAttribute('role'),
      animate: String(dlg.getAttribute('data-animate-modal-popup') || ''),
      text: visibleLabel(dlg).slice(0, 140),
      buttons: out
    };
    escKey(); await delay(300); escKey();
    return report;
  }

  function probe() {
    return {
      ok: true,
      hasMain: !!document.querySelector('#main'),
      hasSidebar: !!sidebarEl(),
      chatId: chatName(),
      sendingUntil: state.sendingUntil,
      version: 'f2a'
    };
  }

  window.__SDR_ADAPTER__ = {
    probe: probe,
    listChats: listChats,
    getNewMessages: getNewMessages,
    getLatestImage: getLatestImage,
    openChat: openChat,
    sendText: sendText,
    deleteChat: deleteChat,
    mapUI: mapUI,
    probeDelete: probeDelete
  };
})();`;

module.exports = { ADAPTER_SCRIPT, ADAPTER_WORLD };
