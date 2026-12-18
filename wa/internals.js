'use strict';
// PONTE COM O CÓDIGO INTERNO DO WHATSAPP WEB (main world).
// Contrato do operador: automação por CÓDIGO, não por tela. O WhatsApp Web é
// um app React/webpack; capturamos o require interno, localizamos os Store
// (Chat/Msg/Contact), assinamos o evento de mensagem nova (nada de DOM/poll)
// e enviamos pela função interna de envio (sem clicar, sem composer).
// LEI DO ESCAPE: este arquivo é uma string única — proibido backtick,
// ${}, e regex com barra simples (use barra dupla).
const BRIDGE_SCRIPT = `(function () {
  'use strict';
  var store = null;
  var B = {
    status: 'starting', ready: false, canSend: false, sendVia: '',
    inbox: [], log: [], lastSendIds: {}, _busy: false
  };
  window.__LED_BRIDGE__ = B;

  function lg(m) {
    B.log.push('[' + new Date().toISOString().slice(11, 19) + '] ' + m);
    if (B.log.length > 60) B.log.shift();
    try { console.log('[led-bridge] ' + m); } catch (e) {}
  }

  function unwrap(mod) {
    return (mod && mod.exports && (mod.exports.default || mod.exports)) || null;
  }

  function mapMsg(m) {
    if (!m || !m.id) return null;
    try {
      var isImg = m.type === 'image' || m.type === 'sticker';
      var isAud = m.type === 'ptt' || m.type === 'audio';
      var text = String(m.body || '');
      if (!text && isImg) text = '[imagem]';
      if (!text && isAud) text = '[audio]';
      return {
        id: String(m.id._serialized || ''),
        chatId: String((m.id.remote && (m.id.remote._serialized || m.id.remote.user)) || ''),
        fromMe: !!m.id.fromMe,
        text: text.slice(0, 3500),
        type: String(m.type || ''),
        isImage: isImg, isAudio: isAud,
        audioDur: Number((m.mediaData && m.mediaData.duration) || 0),
        t: Number(m.t || 0),
        ts: (m.t ? new Date(m.t * 1000).toISOString() : '')
      };
    } catch (e) { return null; }
  }

  // ROTA 2 (out/2026): o WhatsApp REMOVEU o global webpackChunk. O React
  // fiber segue visível nos nós do DOM: varremos a árvore de componentes e
  // procuramos as coleções internas (objetos com .models cujos itens têm
  // id._serialized e .msgs — a coleção de conversas) dentro de stateNode /
  // memoizedState / memoizedProps. Descoberta apenas — o achado é logado.
  B._fiberScan = function () {
    try {
      // Raízes múltiplas: varrer a árvore completa a partir de vários pontos
      // reais da interface (a raiz "oficial" pode ser um contêiner pequeno).
      var seeds = [];
      var sel = ['#main', '#pane-side', '#side', '#app'];
      for (var s = 0; s < sel.length; s++) {
        var el = document.querySelector(sel[s]);
        if (!el) continue;
        var ks0 = Object.keys(el).filter(function (kk) { return kk.indexOf('__reactFiber$') === 0; });
        if (ks0.length) seeds.push({ tag: sel[s], f: el[ks0[0]] });
      }
      var msgNode = document.querySelector('[data-testid^="conv-msg"], [data-pre-plain-text], .message-in, .message-out');
      if (msgNode) {
        var ksm = Object.keys(msgNode).filter(function (kk) { return kk.indexOf('__reactFiber$') === 0; });
        if (ksm.length) seeds.push({ tag: 'msg-node', f: msgNode[ksm[0]] });
      }
      if (!seeds.length) { lg('fiber: nenhuma semente com fiber'); return; }
      var seen = 0, found = [], visited = 0;
      var roots = {};
      for (var si = 0; si < seeds.length; si++) {
        var top = seeds[si].f;
        var up = 0;
        while (top && top.return && up < 300) { top = top.return; up++; }
        var rk = (top && (top.key || (top.memoizedProps && top.memoizedProps.id) || 'r' + si)) + '';
        if (roots[rk]) continue;
        roots[rk] = 1;
        var stack = [top];
        var guard = 0;
        while (stack.length && guard < 60000) {
          guard++;
          var f = stack.pop();
          if (!f || typeof f !== 'object') continue;
          if (f.child) stack.push(f.child);
          if (f.sibling) stack.push(f.sibling);
          seen++;
          if (f.tag === 5 || !f.memoizedProps) continue; // pular hosts DOM (props são atributos)
          var cand = [f.stateNode, f.memoizedState, f.memoizedProps];
          for (var i = 0; i < cand.length; i++) {
            var o = cand[i];
            if (!o || typeof o !== 'object') continue;
            try {
              var ks = Object.keys(o).slice(0, 60);
              for (var q = 0; q < ks.length; q++) {
                var v = o[ks[q]];
                if (!v || typeof v !== 'object') continue;
                var hit = null;
                if (v.models && v.models.length && v.models[0] && v.models[0].id && v.models[0].id._serialized) hit = 'collection';
                else if (Array.isArray(v) && v.length && v[0] && v[0].id && v[0].id._serialized) hit = 'array';
                if (hit) found.push({ seed: seeds[si].tag, via: (i === 0 ? 'stateNode' : (i === 1 ? 'memoizedState' : 'props')), key: ks[q], kind: hit, n: v.length || v.models.length, sample: String((v.models ? v.models[0].id._serialized : v[0].id._serialized)).slice(0, 32), hostKeys: Object.keys(o).slice(0, 12).join('|') });
              }
            } catch (e1) { }
          }
          if (found.length >= 5) break;
        }
        if (found.length >= 5) break;
      }
      visited = Object.keys(roots).length;
      lg('fiber: ' + seen + ' nós (' + visited + ' raízes); candidatos: ' + JSON.stringify(found.slice(0, 5)));
    } catch (e) { lg('fiber erro: ' + (e && e.message)); }
  };

  // ROTA 3 — INDEXEDDB (out/2026): o WhatsApp persiste TUDO no IndexedDB
  // próprio. O webpack global foi removido e o texto de mensagens nem sempre
  // renderiza no DOM — mas o BANCO local tem a mensagem sempre. Descoberta:
  // listar bancos/stores e amostras (só leitura).
  // ROTA 4 — ADAPTADOR DE LEITURA VIA INDEXEDDB (P0 da Ponte Nativa).
  // O store 'message' do 'model-storage' é JSON ABERTO e tem TODAS as
  // mensagens (id serializado true_/false_<wid>, rowId, type, t, from).
  // Somente leitura; watermark de backfill (registros existentes no boot NÃO
  // viram atendimento); idempotência por messageId; drain incremental.
  B.idbReady = false;
  B._idbDb = null;
  B._idbSeen = {};
  B._idbSeenCount = 0;
  B._idbBootT = 0;

  function normRec(r) {
    if (!r) return null;
    var id = String(r.id || '');
    if (!id) return null;
    // Formato REAL do id serializado (amostra do banco): "true_<chatWid>_<msgId>"
    // ex.: true_<chatWid>_<msgId>. O chat é a parte
    // ENTRE o prefixo e o ÚLTIMO sublinhado — colar o sufixo quebrava o
    // casamento com o store de conversas.
    var fromMe = false, chatId = id;
    var rest = id;
    if (id.indexOf('true_') === 0) { fromMe = true; rest = id.slice(5); }
    else if (id.indexOf('false_') === 0) { fromMe = false; rest = id.slice(6); }
    var cut = rest.lastIndexOf('_');
    chatId = cut > 0 ? rest.slice(0, cut) : rest;
    if (chatId.indexOf('status@broadcast') >= 0 || chatId.indexOf('@newsletter') >= 0 || chatId.indexOf('@broadcast') >= 0) return null;
    var ty = String(r.type || 'chat');
    var kind = 'other';
    if (ty === 'chat' || ty === 'text') kind = 'text';
    else if (ty === 'image' || ty === 'sticker') kind = 'image';
    else if (ty === 'ptt' || ty === 'audio') kind = 'audio';
    var body = String(r.body || '');
    if (kind === 'other' && !body) kind = 'system';
    if (kind === 'image' && !body) body = '[imagem]';
    if (kind === 'audio' && !body) body = '[audio]';
    var dur = 0;
    try { if (r.mediaData && r.mediaData.duration) dur = Number(r.mediaData.duration) || 0; } catch (e9) { }
    return { messageId: id, chatId: chatId, fromMe: fromMe, kind: kind, type: ty, body: body.slice(0, 3500), t: Number(r.t || 0), rowId: r.rowId, audioDur: dur };
  }

  B.idbInit = function () {
    try {
      var rq = indexedDB.open('model-storage');
      rq.onsuccess = function () {
        B._idbDb = rq.result;
        B.idbReady = true;
        B.ready = true; // leitura nativa disponível — a ponte está pronta
        B.status = 'ready-idb';
        lg('idb: adaptador de leitura ATIVO (model-storage, somente leitura)');
        B.idbAll(function (recs) {
          var maxT = 0;
          for (var i = 0; i < recs.length; i++) { var n = normRec(recs[i]); if (n && n.t > maxT) maxT = n.t; }
          // Watermark SOMENTE pelo relógio do próprio WhatsApp (maior t
          // existente no banco). NUNCA misturar com Date.now() local: se o
          // relógio da máquina estiver adiantado (mesmo 2 s), toda mensagem
          // nova nasce com t <= watermark e é descartada para sempre —
          // exatamente o "recebeu e não fez nada" de 28/10.
          B._idbBootT = maxT;
          B._wmDropped = 0;
          lg('idb: watermark de backfill t=' + B._idbBootT + ' (relógio do WhatsApp; ' + recs.length + ' registros existentes não geram atendimento)');
        });
      };
      rq.onerror = function () { lg('idb: falha ao abrir model-storage'); };
      rq.onblocked = function () { lg('idb: abertura bloqueada por outra conexão'); };
    } catch (e) { lg('idb init erro: ' + (e && e.message)); }
  };

  B.idbAll = function (cb) {
    if (!B._idbDb) { cb([]); return; }
    try {
      var tx = B._idbDb.transaction(['message'], 'readonly');
      var rq = tx.objectStore('message').getAll();
      rq.onsuccess = function () { cb(rq.result || []); };
      rq.onerror = function () { cb([]); };
    } catch (e) { lg('idb leitura erro: ' + (e && e.message)); cb([]); }
  };

  B.idbDrain = function () {
    return new Promise(function (resolve) {
      if (!B.idbReady) { resolve([]); return; }
      B.idbAll(function (recs) {
        var fresh = [];
        for (var i = 0; i < recs.length; i++) {
          var n = normRec(recs[i]);
          if (!n) continue;
          if (B._idbSeen[n.messageId]) continue;
          // TOMBSTONE: mensagem de texto registrada SEM corpo. O WhatsApp
          // DESCARTA corpos de mensagens antigas (normal no histórico). Para
          // mensagens NOVAS (t > watermark): esperar o corpo INDEFINIDAMENTE
          // (não marcar vista; entrega quando o corpo materializar — pode
          // levar minutos após exclusões/reloads). NUNCA recarregar a view
          // por isso: reload reinicia o watermark e ENTERRA a mensagem.
          if (n.kind === 'text' && !n.body && n.t > B._idbBootT) {
            B._tomb = B._tomb || {};
            B._tomb[n.messageId] = 1;
            continue;
          }
          B._idbSeen[n.messageId] = 1; B._idbSeenCount++;
          fresh.push(n);
        }
        if (B._idbSeenCount > 5000) { B._idbSeen = {}; B._idbSeenCount = 0; lg('idb: cache de vistos renovado'); }
        var out = [];
        for (var j = 0; j < fresh.length; j++) {
          var m = fresh[j];
          if (m.kind === 'system' || (m.kind === 'other' && !m.body)) continue;
          if (m.t <= B._idbBootT) { B._wmDropped = (B._wmDropped || 0) + 1; continue; } // backfill
          out.push(m);
        }
        B._drainN = (B._drainN || 0) + 1;
        if (B._drainN === 1 || B._drainN % 40 === 0) {
          var nt = 0;
          for (var q2 in (B._tomb || {})) nt++;
          try { lg('idb[drain] n=' + B._drainN + ': total=' + recs.length + ' fresh=' + fresh.length + ' out=' + out.length + ' tombstones=' + nt + ' stuck=' + (B._tombStuck ? 'SIM' : 'não')); } catch (e11) { }
        }
        resolve(out);
      });
    });
  };

  // Watermark autoritativo: o MAIN persiste o t da última mensagem ENTREGUE
  // e o empurra para a ponte em cada carregamento — reinício/reload nunca
  // mais engole mensagem não entregue (o default local, maxExistingT, só
  // vale para instalação zerada).
  B.setBootT = function (t) {
    var n = Number(t) || 0;
    if (n > 0) {
      B._idbBootT = n;
      lg('idb: watermark ajustado pelo main (última entrega t=' + n + ')');
    }
    return B._idbBootT;
  };

  B.getMessages = function (chatId, n) {
    return new Promise(function (resolve) {
      if (!B.idbReady) { resolve([]); return; }
      B.idbAll(function (recs) {
        var arr = [];
        for (var i = 0; i < recs.length; i++) {
          var m = normRec(recs[i]);
          if (m && m.chatId === String(chatId)) arr.push(m);
        }
        arr.sort(function (a, b) { return a.t - b.t; });
        resolve(arr.slice(-(n || 30)));
      });
    });
  };

  // Mesmo contrato que o main já consumia (recent/chatInfo/chats) — agora
  // alimentado pelo IndexedDB (id real da conversa, sem depender da tela).
  B.recent = function (chatId, n) {
    return B.getMessages(chatId, n).then(function (arr) {
      return arr.map(function (m) {
        return { id: m.messageId, fromMe: m.fromMe, text: m.body, isImage: m.kind === 'image', isAudio: m.kind === 'audio', audioDur: m.audioDur, t: m.t };
      });
    });
  };

  B.idbChats = function () {
    return new Promise(function (resolve) {
      if (!B._idbDb) { lg('idb[chat]: sem conexão'); resolve([]); return; }
      try {
        var tx = B._idbDb.transaction(['chat', 'contact'], 'readonly');
        var rqC = tx.objectStore('chat').getAll();
        var rqN = tx.objectStore('contact').getAll();
        var done = 0, recs = null, contacts = null;
        function join() {
          if (!recs || !contacts) return;
          var names = {};
          for (var ci = 0; ci < contacts.length; ci++) {
            var cr = contacts[ci];
            var cid = '';
            try { cid = String((cr.id && (cr.id._serialized || cr.id)) || ''); } catch (e9) { }
            var cname = String(cr.name || cr.pushname || cr.displayName || (cr.verifyName) || '');
            if (cid && cname) names[cid] = cname;
          }
          var out = [];
          if (recs.length && !B._chatsSchemaLogged) { B._chatsSchemaLogged = 1; try { lg('idb[chat] schema: ' + JSON.stringify(recs[0]).slice(0, 160)); } catch (e7) { } }
          for (var i = 0; i < recs.length; i++) {
            var r = recs[i];
            var id = String(r.id || '');
            var name = String(r.name || names[id] || r.formattedTitle || r.displayName || '');
            if (!id) continue;
            out.push({ id: id, name: name || id, unread: Number(r.unreadCount || r.unsafeUnreadCount || 0) });
          }
          resolve(out.slice(0, 60));
        }
        rqC.onsuccess = function () { recs = rqC.result || []; done++; join(); };
        rqN.onsuccess = function () { contacts = rqN.result || []; done++; join(); };
        rqC.onerror = function () { recs = []; contacts = contacts || []; join(); };
        rqN.onerror = function () { contacts = []; if (recs) join(); };
        if (!B._contactLogged) { B._contactLogged = 1; try { tx.objectStore('contact').getAll().onsuccess = function () { }; } catch (e10) { } }
      } catch (e) { lg('idb[chat]: exceção: ' + (e && e.message)); resolve([]); }
    });
  };
  B.chats = function () { return B.idbChats(); };

  B.chatInfo = function (chatId) {
    return B.idbChats().then(function (list) {
      for (var i = 0; i < list.length; i++) { if (list[i].id === String(chatId)) return { id: chatId, name: list[i].name }; }
      return null;
    });
  };

  // drain combinado: ecos do envio interno (quando houver) + novos do IDB.
  B.drain = function () {
    var out = B.inbox.splice(0, B.inbox.length);
    return B.idbDrain().then(function (arr) { return out.concat(arr); });
  };

  B.idbScan = function () {
    try {
      if (!indexedDB.databases) { lg('idb: browsers() indisponível'); return; }
      indexedDB.databases().then(function (dbs) {
        var names = (dbs || []).map(function (x) { return x.name; }).filter(Boolean);
        lg('idb: bancos: ' + names.join(', '));
        var interesting = names.filter(function (n) { return /model|wawc|whatsapp|chat|msg/i.test(n); }).slice(0, 2);
        interesting.forEach(function (n) {
          var rq = indexedDB.open(n);
          rq.onsuccess = function () {
            var db = rq.result;
            try {
              var stores = Array.prototype.slice.call(db.objectStoreNames);
              lg('idb[' + n + ']: stores(' + stores.length + '): ' + stores.join(', '));
              // Amostra dos stores centrais para a ponte (nomes exatos).
              var cand = stores.filter(function (s) { return ['message', 'message-history', 'chat', 'contact'].indexOf(s) >= 0; });
              cand.forEach(function (st) {
                try {
                  var tx = db.transaction(st, 'readonly');
                  var os = tx.objectStore(st);
                  var cnt = os.count();
                  cnt.onsuccess = function () {
                    lg('idb[' + n + '/' + st + ']: ' + cnt.result + ' registros; chavesIndex: ' + (os.indexNames.length ? Array.prototype.slice.call(os.indexNames).slice(0, 6).join(',') : 'nenhuma'));
                    var cur = os.openCursor(null, 'prev');
                    var shown = 0;
                    cur.onsuccess = function () {
                      var c = cur.result;
                      if (!c || shown >= 2) { return; }
                      shown++;
                      try { lg('idb[' + n + '/' + st + '] amostra: ' + JSON.stringify(c.value).slice(0, 200)); } catch (e5) { }
                      c.continue();
                    };
                  };
                } catch (e4) { }
              });
              setTimeout(function () { try { db.close(); } catch (e6) { } }, 3000);
            } catch (e3) { }
          };
          rq.onerror = function () { lg('idb[' + n + ']: falha ao abrir'); };
        });
      }).catch(function (e) { lg('idb databases() erro: ' + (e && e.message)); });
    } catch (e) { lg('idb erro: ' + (e && e.message)); }
  };

  B._start = function () {
    if (B._busy || B.ready) return;
    B._busy = true;
    try {
      var chunkName = '';
      for (var k in window) { if (/^webpackChunk/.test(k)) { chunkName = k; break; } }
      if (!chunkName) {
        var packs = [];
        try {
          var own = Object.getOwnPropertyNames(window);
          for (var j = 0; j < own.length; j++) { if (/pack|chunk/i.test(own[j])) packs.push(own[j]); }
        } catch (e2) { }
        var fiber = '';
        try {
          var appEl = document.querySelector('#app') || document.querySelector('#main') || document.body;
          var fk = Object.keys(appEl).filter(function (kk) { return kk.indexOf('__react') === 0; });
          fiber = fk.length ? ('sim(' + fk[0].slice(0, 24) + '…)') : 'não';
        } catch (e3) { }
      B.status = 'no-webpack';
      lg('webpack chunk não visto; globals pack/chunk: ' + (packs.join(', ') || 'nenhuma') + ' | typeof webpackChunkwhatsapp_web_client=' + (typeof window.webpackChunkwhatsapp_web_client) + ' | react fiber visível: ' + fiber);
      if (fiber.indexOf('sim') === 0) B._fiberScan();
      B.idbScan();
      B._busy = false; return;
      }
      B.status = 'pushing';
      window[chunkName].push([['led-bridge-probe'], {}, function (req) {
        try {
          var cache = req.c || {};
          var keys = Object.keys(cache);
          lg('require capturado; ' + keys.length + ' módulos no cache');
          for (var i = 0; i < keys.length; i++) {
            var ex = unwrap(cache[keys[i]]);
            if (ex && ex.Msg && ex.Chat && ex.Contact) { store = ex; break; }
          }
          if (!store) { B.status = 'store-nao-encontrado'; lg('Store (Chat/Msg/Contact) não encontrado no cache'); B._busy = false; return; }
          B.status = 'store-ok';
          lg('Store interno encontrado (Chat: ' + (store.Chat && store.Chat.length) + ', Msg ok)');
          // Envio: o modelo do Chat historicamente expõe sendMessage(text).
          var probeChat = (store.Chat.models && store.Chat.models[0]) || (store.Chat.get && store.Chat.get(store.Chat.models[0] && store.Chat.models[0].id));
          if (probeChat && typeof probeChat.sendMessage === 'function') {
            B.canSend = true; B.sendVia = 'chat.sendMessage';
            lg('envio interno disponível: chat.sendMessage(text)');
          } else {
            B.canSend = false;
            var names = [];
            if (probeChat) { for (var pn in probeChat) { if (typeof probeChat[pn] === 'function' && pn.toLowerCase().indexOf('send') >= 0) names.push(pn); } }
            lg('chat.sendMessage AUSENTE; funções com send: ' + (names.join(', ') || 'nenhuma'));
          }
          // Evento de mensagem nova: fim do polling de leitura.
          if (store.Msg && typeof store.Msg.on === 'function') {
            store.Msg.on('add', function (m) {
              try {
                if (m && m.isStatus) return;
                if (m && m.id && m.id.id === 'status@broadcast') return;
                var it = mapMsg(m);
                if (!it || !it.chatId || (!it.text && !it.isImage && !it.isAudio)) return;
                if (it.chatId.indexOf('status@broadcast') >= 0) return;
                B.inbox.push(it);
                if (B.inbox.length > 200) B.inbox.shift();
              } catch (e) { }
            });
            lg('assinado: Store.Msg.on(add) — mensagens novas chegam por evento');
          } else {
            lg('Store.Msg sem .on — recepção por evento indisponível');
          }
          B.ready = true;
          B.status = 'ready';
          lg('PONTE PRONTA (código interno; imune a redesign visual)');
        } catch (e) {
          B.status = 'erro-scan';
          lg('erro no scan: ' + (e && e.message));
        }
        B._busy = false;
      }]);
    } catch (e) {
      B.status = 'erro-push';
      lg('erro ao capturar require: ' + (e && e.message));
      B._busy = false;
    }
  };

  B.probe = function () {
    if (!B.ready) B._start();
    if (B.idbReady && !B._idbChatsLogged) {
      B._idbChatsLogged = true;
      B.idbChats().then(function (list) {
        lg('idb: chats lidos: ' + list.length + (list[0] ? ' | ex: ' + JSON.stringify(list[0]).slice(0, 140) : ''));
      });
    }
    return { ready: B.ready, status: B.status, canSend: B.canSend, sendVia: B.sendVia, inbox: B.inbox.length, idb: B.idbReady, wm: B._idbBootT, wmDropped: B._wmDropped || 0 };
  };

  // (O antigo B.drain síncrono — que devolvia só a caixa de ecos e SOMBRAVA
  // o drain do IndexedDB, deixando a recepção morta — foi REMOVIDO. O B.drain
  // válido é o da camada IDB, definido antes.)

  // NOTA: recent/chatInfo/chats são os da camada IndexedDB (definidos acima).
  // As versões antigas baseadas no Store webpack foram REMOVIDAS — nesta
  // build o store interno nunca é encontrado e elas devolviam vazio,
  // sobrescrevendo as implementações IDB (bug das "conversas lidas: 0").

  B.markOurs = function (msgId) { B.lastSendIds[msgId] = Date.now(); };

  B.sendText = function (chatId, text) {
    if (!B.ready || !store) return { ok: false, reason: 'ponte não ativa' };
    if (!B.canSend) return { ok: false, reason: 'função interna de envio não localizada' };
    try {
      var c = store.Chat.get(chatId);
      if (!c) return { ok: false, reason: 'conversa não encontrada internamente' };
      var p = c.sendMessage(String(text || ''));
      var pid = (p && typeof p.then === 'function') ? p : Promise.resolve(p);
      return pid.then(function (r) {
        try { if (r && r.id && r.id._serialized) B.markOurs(r.id._serialized); } catch (e) { }
        return { ok: true, via: B.sendVia };
      }).catch(function (e) {
        return { ok: false, reason: 'envio interno falhou: ' + (e && e.message) };
      });
    } catch (e) {
      return { ok: false, reason: 'exceção no envio interno: ' + (e && e.message) };
    }
  };

  B.idbInit();
  B._start();
  lg('script da ponte injetado (main world)');
})();`;

module.exports = { BRIDGE_SCRIPT };
