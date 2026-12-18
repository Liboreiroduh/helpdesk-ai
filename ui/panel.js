'use strict';
// Painel local — Fase 2a: abas Status | Conversas | Prompt | Config.
// Sem scripts inline (CSP preservada); toda a comunicação passa pela ponte
// window.ledcollor (contextBridge) e os textos são pt-BR.
const $ = id => document.getElementById(id);

// ------------------------------------------------------------------ utilitários
function esc(s) { return String(s == null ? '' : s); }

function timeAgo(iso) {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (!isFinite(t)) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 45) return 'agora';
  if (s < 3600) return Math.round(s / 60) + ' min';
  if (s < 86400) return Math.round(s / 3600) + ' h';
  return Math.round(s / 86400) + ' d';
}

function prettyDate(v) {
  if (!v) return 'Sem gravação anterior';
  try { return new Date(v).toLocaleString('pt-BR'); } catch { return 'Data não disponível'; }
}

const MODE_LABEL = { auto: 'Automático', humano: 'Humano', copiloto: 'Copiloto' };

// O painel é uma extensão recolhível do WhatsApp. Recolhido, mostra somente
// a marca e o atalho para abrir; expandido, abre direto nas conversas.
async function applyPanelState(expanded, persist) {
  // Painel operacional sempre visível: esconder a área inteira fez Prompt e
  // Fluxo parecerem indisponíveis. A logo fica apenas como marca visual.
  const open = true;
  document.body.classList.toggle('collapsed', !open);
  const toggle = $('btn-panel-toggle');
  toggle.textContent = open ? '‹' : '›';
  toggle.title = open ? 'Recolher painel' : 'Abrir painel';
  toggle.setAttribute('aria-label', toggle.title);
  const brand = $('brand-toggle');
  if (brand) {
    const label = 'Painel operacional';
    brand.title = label;
    brand.setAttribute('aria-label', label);
  }
  if (persist) await window.ledcollor.setPanelExpanded(open);
  if (open) refreshChats();
}

$('btn-panel-toggle').addEventListener('click', async () => {
  try { await applyPanelState(document.body.classList.contains('collapsed'), true); }
  catch (e) { console.warn('Não foi possível alterar o painel:', e); }
});

$('brand-toggle').addEventListener('click', async () => {
  try { await applyPanelState(document.body.classList.contains('collapsed'), true); }
  catch (e) { console.warn('NÃ£o foi possÃ­vel alterar o painel:', e); }
});
$('brand-toggle').addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('brand-toggle').click(); }
});

function configureOperationalLayout() {
  // Conversas ficam na primeira tela; o acompanhamento do atendimento vai
  // para "Fluxo", sem mexer no motor que roda em segundo plano.
  const activityCard = $('aiev-list').closest('.card');
  const flow = $('tab-status');
  if (activityCard && flow) flow.insertBefore(activityCard, flow.firstChild);
  ['btn-reload', 'btn-cache', 'btn-devtools', 'btn-map'].forEach(id => {
    const el = $(id);
    const actions = el && el.closest('.actions');
    if (actions) actions.classList.add('diagnostic-only');
  });
  const system = $('chk-tray').closest('.card');
  if (system) system.classList.add('system-only');
}

// Etapas do pipeline da IA exibidas no card "Atividade da IA".
const AIEV_LABEL = {
  'nova-mensagem': '📄 nova mensagem do cliente',
  'aberta': '👁 conversa não lida aberta para leitura',
  'gerando': '⏳ consultando a Ghost…',
  'retry-geracao': '🛡 resposta lixo da Ghost BLOQUEADA (nada foi enviado) — tentando de novo',
  'regerando': '🔁 Ghost instável — tentando de novo automaticamente',
  'desistiu': '⛔ Ghost segue instável; será gerada na próxima mensagem',
  'sugestao': '✍ sugestão guardada para autorização',
  'revisao': '⚠ resposta guardada para revisão',
  'fila-envio': '➡ resposta pronta, entrando na fila',
  'digitando': '⌨ digitando… (ritmo humano)',
  'enviada': '✅ mensagem enviada e confirmada',
  'envio-adiado': '⏸ envio adiado — humano no campo de digitação',
  'humano-assumiu': '🙋 humano assumiu — IA suspensa aqui',
  'audio-opcoes': '🎙 áudio recebido — opção de texto ou ligação enviada',
  'ligar-cliente': '📞 ligar para o cliente — atendimento humano assumiu',
  'sem-contexto': '👁 front da conversa sem mensagens renderizadas — nada a responder',
  'reset': '🔄 memória da conversa limpa — próximo contato como novo',
  'descartada': '✖ resposta descartada',
  'erro-geracao': '✖ ERRO ao gerar resposta',
  'erro-envio': '✖ ERRO no envio',
  'erro-abrir': '✖ ERRO ao abrir conversa'
};

function aievNode(ev) {
  const row = document.createElement('div');
  row.className = 'aiev' + (String(ev.stage || '').startsWith('erro') ? ' err' : '');
  const hora = document.createElement('span');
  hora.className = 'aiev-hora';
  try { hora.textContent = new Date(ev.at).toLocaleTimeString('pt-BR'); } catch { hora.textContent = ''; }
  const txt = document.createElement('span');
  const label = AIEV_LABEL[ev.stage] || ev.stage;
  txt.textContent = label + (ev.chatId ? ' · ' + ev.chatId : '') + (ev.detail ? ' — ' + ev.detail : '');
  row.append(hora, txt);
  return row;
}

// -------------------------------------------------------------------- abas
document.querySelectorAll('#tabs .tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#tabs .tab').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tabpage').forEach(p => { p.hidden = p.id !== 'tab-' + btn.dataset.tab; });
    document.querySelector('main').scrollTop = 0;
    if (btn.dataset.tab === 'chats') refreshChats();
    if (btn.dataset.tab === 'prompt') loadTraining();
    if (btn.dataset.tab === 'config') loadConfig();
    if (btn.dataset.tab === 'status') { refreshStatusCard(); refreshPause(); }
  });
});

// ------------------------------------------------------------- aba: Status
function setStatus(status, detail, at, adapter) {
  const pill = $('wa-status');
  pill.className = 'pill ' + (status === 'loaded' ? 'loaded' : status === 'error' ? 'error' : 'loading');
  pill.textContent = status === 'loaded' ? 'conectado' : status === 'error' ? 'falha' : 'carregando…';
  $('wa-detail').textContent = detail || '—';
  $('wa-time').textContent = at ? new Date(at).toLocaleTimeString('pt-BR') : '';
  $('ai-adapter').textContent = adapter ? 'ativo' : 'inativo';
  $('ai-adapter').style.color = adapter ? '#4ade80' : '#f87171';
}

window.ledcollor.onWhatsAppStatus(({ status, detail, at, adapter }) => setStatus(status, detail, at, adapter));

async function refreshStatusCard() {
  try {
    const cfg = await window.ledcollor.ghostGetConfig();
    $('ai-mode').textContent = cfg.globalMode === 'auto' ? 'Automático' : 'Copiloto';
    $('ai-training').textContent = cfg.trainingSaved
      ? 'salvo (v' + cfg.trainingVersion + ')'
      : 'não salvo (obrigatório p/ automático)';
    if (!cfg.hasKey) { $('ai-apitest').textContent = 'chave ausente'; }
    else if (!cfg.apiTest) { $('ai-apitest').textContent = 'teste pendente'; }
    else if (cfg.apiTest.ok) { $('ai-apitest').textContent = 'OK · ' + cfg.apiTest.latencyMs + ' ms'; }
    else { $('ai-apitest').textContent = 'falhou · ' + prettyDate(cfg.apiTest.checkedAt); }
    $('ai-key').textContent = cfg.hasKey ? ('salva (' + cfg.keyMask + ')') : 'não configurada';
  } catch (e) {
    $('ai-training').textContent = 'erro: ' + e.message;
  }
}

// Botão Pausar IA (global) — estado reflete o store.
async function refreshPause() {
  try {
    const st = await window.ledcollor.waStatusNow();
    applyPaused(st.paused);
  } catch { /* silencioso */ }
}

function applyPaused(paused) {
  const btn = $('btn-pause');
  btn.textContent = paused ? 'Retomar IA (global)' : 'Pausar IA (global)';
  btn.classList.toggle('on', !!paused);
  $('pause-note').hidden = !paused;
  $('global-pause-banner').hidden = !paused;
}

$('btn-pause').addEventListener('click', async () => {
  try { const r = await window.ledcollor.pauseGlobal(); applyPaused(r.paused); }
  catch (e) { $('pause-note').hidden = false; $('pause-note').textContent = 'Erro: ' + e.message; }
});

$('btn-reload').addEventListener('click', () => window.ledcollor.reloadWhatsApp());
$('btn-devtools').addEventListener('click', () => window.ledcollor.openWhatsAppDevTools());

// Mapeador de interface: enxerga o DOM real do WhatsApp embutido e mostra o
// que cada automação usa (cabeçalho, menu, compositor, envio, lista).
$('btn-map').addEventListener('click', async () => {
  const btn = $('btn-map');
  const out = $('map-out');
  btn.disabled = true;
  out.hidden = false;
  out.textContent = 'Mapeando a interface do WhatsApp…';
  try {
    const { map } = await window.ledcollor.mapWhatsAppUI();
    const dp = map.deleteProbe || {};
    const linhas = [
      'Conversa aberta: ' + (map.chatName || '(nenhuma)'),
      'Cabeçalho (' + map.headerButtons.length + ' botões): ' +
        map.headerButtons.map(b => (b.aria || b.title || b.icon || '?')).join(' | '),
      'Menu do cabeçalho: ' + (map.menu && map.menu.opened
        ? map.menu.items.join(' · ')
        : ((map.menu && map.menu.reason) || 'não testado')),
      'Sonda da exclusão: ' + (dp.error ? ('ERRO: ' + dp.error)
        : ('item "Apagar conversa": ' + (dp.deleteItemFound ? 'ENCONTRADO' : 'NÃO achou') +
           (dp.dialog ? (' · diálogo: ' + (dp.dialog.buttons || []).map(b => b.text || b.aria || b.fuzz).join(' | ')) : ' · diálogo NÃO apareceu'))),
      'Campo de digitação: ' + (map.composer.found ? 'ok' : 'NÃO encontrado'),
      'Botão de envio: ' + (map.sendButton.found ? 'ok (' + (map.sendButton.aria || map.sendButton.icon) + ')' : 'NÃO encontrado (normal sem texto digitado)'),
      'Lista de conversas: ' + (map.sidebar.found ? map.sidebar.rows + ' linhas · não lidas: ' + map.sidebar.unreadMarkers : 'NÃO encontrada')
    ];
    out.textContent = linhas.join('\n');
  } catch (e) {
    out.textContent = 'Erro ao mapear: ' + e.message + ' (o WhatsApp está carregado?)';
  } finally {
    btn.disabled = false;
  }
});

// Limpa cache/service workers do WhatsApp sem deslogar (cookies ficam).
$('btn-cache').addEventListener('click', async () => {
  const btn = $('btn-cache');
  const fb = $('cache-feedback');
  btn.disabled = true;
  fb.hidden = false;
  fb.textContent = 'Limpando cache…';
  try {
    const res = await window.ledcollor.refreshWaCache();
    fb.textContent = res && res.ok ? 'Cache limpo com sucesso' : 'Erro ao limpar cache' + (res && res.error ? ': ' + res.error : '');
  } catch (e) {
    fb.textContent = 'Erro ao limpar cache';
  } finally {
    btn.disabled = false;
  }
});

// ------------------------------------------------------------ aba: Conversas
function chatItemNode(c, suggestion) {
  const item = document.createElement('div');
  item.className = 'chat-item';

  const head = document.createElement('div');
  head.className = 'chat-head';
  const nome = document.createElement('span');
  nome.className = 'chat-nome';
  nome.textContent = esc(c.nome || c.id);
  const idCurto = document.createElement('span');
  idCurto.className = 'chat-id';
  idCurto.textContent = 'id: ' + esc(String(c.id).slice(0, 18)) + (String(c.id).length > 18 ? '…' : '');
  head.append(nome);
  if (c.unread) {
    const b = document.createElement('span'); b.className = 'badge unread'; b.textContent = 'não lida'; head.append(b);
  }
  if (c.pendingSdr) {
    const b = document.createElement('span'); b.className = 'badge pend'; b.title = 'Última mensagem é do cliente; aguardando atendimento'; b.textContent = 'pendente SDR'; head.append(b);
  }
  if (suggestion) {
    const b = document.createElement('span'); b.className = 'badge sugg'; b.textContent = 'sugestão'; head.append(b);
  }
  item.append(head);

  const prev = document.createElement('div');
  prev.className = 'chat-prev';
  if (c.lastMsg) {
    if (c.lastRole === 'assistant') {
      const vo = document.createElement('span'); vo.className = 'voce'; vo.textContent = 'Você: ';
      prev.append(vo);
    }
    prev.append(document.createTextNode(esc(c.lastMsg).slice(0, 220)));
  } else prev.textContent = '—';
  item.append(prev);

  const meta = document.createElement('div');
  meta.className = 'chat-meta';
  const quando = document.createElement('span');
  quando.className = 'chat-quando';
  quando.textContent = c.lastActivity ? ('atividade há ' + timeAgo(c.lastActivity)) : '';
  const modos = document.createElement('div');
  modos.className = 'chat-modos';
  const lbl = document.createElement('label');
  lbl.textContent = 'Modo:';
  const sel = document.createElement('select');
  [['', 'Padrão'], ['auto', 'IA responde'], ['humano', 'Assumir'], ['copiloto', 'Revisar antes']].forEach(([v, t]) => {
    const o = document.createElement('option'); o.value = v; o.textContent = t; sel.append(o);
  });
  sel.value = c.mode || '';
  sel.addEventListener('change', async () => {
    try { await window.ledcollor.chatsSetMode(c.id, sel.value); refreshChats(); }
    catch (e) { sel.value = c.mode || ''; alert('Não foi possível alterar o modo: ' + e.message); }
  });
  // BOTÃO ÚNICO: apaga a conversa no WhatsApp E zera a memória da IA.
  // Conversa ativa e sem clique = a IA continua de onde parou (nenhum reset
  // automático toca na memória de conversa ativa).
  const delBtn = document.createElement('button');
  delBtn.className = 'mini danger';
  delBtn.textContent = 'Apagar conversa';
  delBtn.title = 'Apaga a conversa NO WHATSAPP (as mensagens somem para você e para o cliente) e zera a memória da IA. A próxima mensagem vira um primeiro contato, do zero.';
  delBtn.addEventListener('click', async () => {
    if (!confirm('Apagar a conversa com "' + (c.nome || c.id) + '"?\n\n• As mensagens serão APAGADAS no WhatsApp (para os dois lados).\n• A IA esquece tudo e a próxima mensagem será tratada como primeiro contato.\n\nEsta ação não pode ser desfeita.')) return;
    delBtn.disabled = true;
    delBtn.textContent = 'Apagando…';
    try {
      const r = await window.ledcollor.chatsReset(c.id);
      if (r && !r.waDeleted) {
        alert('A memória da IA foi zerada (' + (r.cutoffCount || 0) + ' mensagens no corte), mas o WhatsApp não deixou apagar a conversa: ' + (r.waReason || 'motivo desconhecido') + '\n\nSe necessário, apague manualmente no WhatsApp.');
      }
      refreshChats();
    } catch (e) {
      alert('Não foi possível apagar: ' + e.message);
      delBtn.textContent = 'Apagar conversa';
      delBtn.disabled = false;
    }
  });
  modos.append(delBtn);
  meta.append(quando, modos);
  item.append(meta);
  if (suggestion) item.append(suggCardNode(suggestion, true));
  return item;
}

function suggCardNode(s, inline) {
  const card = document.createElement('div');
  card.className = 'sugg-card';
  const head = document.createElement('div');
  head.className = 'sugg-head';
  const nome = document.createElement('span');
  nome.className = 'chat-nome';
  nome.textContent = esc(s.chatId);
  const b = document.createElement('span');
  b.className = 'badge sugg';
  b.textContent = (s.origin === 'auto-revisao' ? 'revisão · ' : 'copiloto · ') + 'há ' + timeAgo(s.createdAt);
  head.append(nome, b);
  if (!inline) card.append(head);
  else { head.removeChild(nome); card.append(head); }
  if (s.note) {
    const note = document.createElement('div');
    note.className = 'detail';
    note.style.color = '#f7c948';
    note.textContent = esc(s.note);
    card.append(note);
  }
  const txt = document.createElement('div');
  txt.className = 'sugg-text';
  txt.textContent = esc(s.text);
  const actions = document.createElement('div');
  actions.className = 'sugg-actions';
  const okBtn = document.createElement('button');
  okBtn.className = 'ok';
  okBtn.textContent = 'Autorizar envio';
  okBtn.addEventListener('click', async () => {
    okBtn.disabled = true;
    try { await window.ledcollor.suggApprove(s.chatId); } catch (e) { alert('Não foi possível autorizar: ' + e.message); }
    refreshChats();
  });
  const noBtn = document.createElement('button');
  noBtn.className = 'no ghost';
  noBtn.textContent = 'Descartar';
  noBtn.addEventListener('click', async () => {
    noBtn.disabled = true;
    try { await window.ledcollor.suggDiscard(s.chatId); } catch (e) { alert('Não foi possível descartar: ' + e.message); }
    refreshChats();
  });
  actions.append(okBtn, noBtn);
  card.append(txt, actions);
  return card;
}

function renderChats(data) {
  const aiev = $('aiev-list');
  aiev.textContent = '';
  if (!data.aiev || !data.aiev.length) {
    const e = document.createElement('div'); e.className = 'empty';
    e.textContent = 'Nenhuma atividade registrada ainda.';
    aiev.append(e);
  } else {
    for (const ev of data.aiev) aiev.append(aievNode(ev));
  }
  const list = $('chat-list');
  list.textContent = '';
  const pendingByChat = new Map((data.suggestions || []).map(s => [String(s.chatId), s]));
  if (!data.chats.length) {
    const e = document.createElement('div'); e.className = 'empty';
    e.textContent = 'Nenhuma conversa registrada ainda. Abra uma conversa no WhatsApp ao lado.';
    list.append(e);
  } else {
    for (const c of data.chats) list.append(chatItemNode(c, pendingByChat.get(String(c.id))));
  }
  const suggs = $('sugg-list');
  suggs.textContent = '';
  if (!data.suggestions.length) {
    const e = document.createElement('div'); e.className = 'empty';
    e.textContent = 'Nenhuma sugestão pendente.';
    suggs.append(e);
  } else {
    for (const s of data.suggestions) suggs.append(suggCardNode(s));
  }
  $('global-pause-banner').hidden = !data.paused;
  applyPaused(data.paused);
}

let chatsRefreshing = false;
async function refreshChats() {
  if (chatsRefreshing) return;
  chatsRefreshing = true;
  try {
    const data = await window.ledcollor.chatsList();
    renderChats(data);
  } catch (e) {
    const list = $('chat-list');
    list.textContent = '';
    const err = document.createElement('div');
    err.className = 'empty';
    err.textContent = 'Erro ao carregar conversas: ' + e.message;
    list.append(err);
  } finally { chatsRefreshing = false; }
}

$('btn-chats-refresh').addEventListener('click', () => refreshChats());

// -------------------------------------------------------------- aba: Prompt
// Porte do editor da extensão (training.js): contador, bloqueio de save sem
// mudança e versionamento (aqui com histórico restaurável).
let trSavedPrompt = '', trVersion = 0, trBusy = false;

function trainingUpdate() {
  const prompt = $('tr-prompt').value;
  $('tr-count').textContent = prompt.length.toLocaleString('pt-BR') + ' / 60.000 caracteres';
  const dirty = prompt.trim() !== trSavedPrompt;
  $('tr-save').disabled = trBusy || !prompt.trim() || !dirty;
  $('tr-prompt').classList.toggle('dirty', dirty);
  $('tr-version').textContent = String(trVersion || 0);
  if (dirty && !trBusy) $('tr-status').textContent = 'Alterações não salvas. Salvar criará a versão ' + (Math.max(trVersion, trMaxVersion()) + 1) + '.';
}

function trMaxVersion() {
  return window.__trMaxVersion || 0;
}

async function loadTrainingList() {
  try {
    const { versions, activeVersion } = await window.ledcollor.trainingList();
    window.__trMaxVersion = versions.reduce((a, v) => Math.max(a, Number(v.version) || 0), 0);
    const box = $('tr-versions');
    box.textContent = '';
    if (!versions.length) {
      const e = document.createElement('div'); e.className = 'empty';
      e.textContent = 'Nenhuma versão salva ainda.';
      box.append(e);
      return;
    }
    for (const v of versions) {
      const row = document.createElement('div');
      row.className = 'version-row' + (Number(v.version) === Number(activeVersion) ? ' active' : '');
      const info = document.createElement('div');
      info.className = 'version-info';
      const b = document.createElement('b');
      b.textContent = 'v' + v.version + (Number(v.version) === Number(activeVersion) ? ' · ativa' : '');
      const span = document.createElement('span');
      span.textContent = prettyDate(v.savedAt) + ' · ' + (Number(v.size) || 0).toLocaleString('pt-BR') + ' caracteres';
      info.append(b, span);
      const btn = document.createElement('button');
      btn.className = 'ghost';
      btn.textContent = 'Restaurar';
      btn.disabled = Number(v.version) === Number(activeVersion);
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const r = await window.ledcollor.trainingRestore(v.version);
          trVersion = r.version;
          trSavedPrompt = r.prompt;
          $('tr-prompt').value = r.prompt;
          $('tr-status').textContent = 'Versão ' + r.version + ' restaurada e ativa.';
          $('tr-status').className = 'detail';
          await loadTrainingList();
          trainingUpdate();
        } catch (e) {
          $('tr-status').textContent = 'Erro: ' + e.message;
          $('tr-status').className = 'detail';
          btn.disabled = false;
        }
      });
      row.append(info, btn);
      box.append(row);
    }
  } catch (e) {
    const box = $('tr-versions');
    box.textContent = '';
    const err = document.createElement('div');
    err.className = 'empty';
    err.textContent = 'Erro ao listar versões: ' + e.message;
    box.append(err);
  }
}

async function loadTraining() {
  try {
    const t = await window.ledcollor.trainingGet();
    trVersion = Number(t.version) || 0;
    trSavedPrompt = String(t.prompt || '');
    $('tr-prompt').value = trSavedPrompt;
    $('tr-status').textContent = trVersion
      ? 'Prompt carregado. Você pode editar e salvar.'
      : 'Cole aqui o prompt que preparou. O padrão interno é usado enquanto nada for salvo.';
    await loadTrainingList();
    trainingUpdate();
  } catch (e) {
    $('tr-status').textContent = 'Não foi possível carregar: ' + e.message;
  }
}

$('tr-prompt').addEventListener('input', trainingUpdate);

$('tr-save').addEventListener('click', async () => {
  const prompt = $('tr-prompt').value.trim();
  if (!prompt || trBusy || prompt === trSavedPrompt) return;
  trBusy = true;
  trainingUpdate();
  $('tr-status').textContent = 'Salvando…';
  try {
    const r = await window.ledcollor.trainingSave({ prompt });
    trVersion = Number(r.version) || trVersion + 1;
    trSavedPrompt = prompt;
    $('tr-status').textContent = r.unchanged
      ? 'O prompt já estava salvo nesta versão.'
      : 'Prompt salvo como versão ' + trVersion + '.';
    await loadTrainingList();
    refreshStatusCard();
  } catch (e) {
    $('tr-status').textContent = 'Erro: ' + e.message;
  } finally {
    trBusy = false;
    trainingUpdate();
  }
});

// -------------------------------------------------------------- aba: Config
async function loadConfig() {
  try {
    const cfg = await window.ledcollor.ghostGetConfig();
    $('cfg-endpoint').value = cfg.endpoint || '';
    $('cfg-model').value = cfg.model || '';
    $('cfg-format').value = ['chat', 'anthropic', 'responses'].includes(cfg.format) ? cfg.format : 'anthropic';
    $('cfg-mode').value = cfg.globalMode === 'auto' ? 'auto' : 'copiloto';
    $('cfg-key').value = '';
    $('cfg-key').placeholder = cfg.hasKey ? '••••••••  (deixe vazio para manter)' : 'Cole sua chave gcli_...';
    $('cfg-key-state').textContent = cfg.hasKey
      ? '✓ Chave salva (' + cfg.keyMask + ') · última gravação: ' + prettyDate(cfg.savedAt)
      : 'Nenhuma chave Ghost salva';
    if (!cfg.hasKey) { $('cfg-test-out').textContent = 'Conexão: chave ausente'; }
    else if (!cfg.apiTest) { $('cfg-test-out').textContent = 'Conexão: teste pendente'; }
    else if (cfg.apiTest.ok) { $('cfg-test-out').textContent = '✓ Ghost respondeu · ' + cfg.apiTest.latencyMs + ' ms (' + prettyDate(cfg.apiTest.checkedAt) + ')'; }
    else { $('cfg-test-out').textContent = '⚠ Último teste falhou · ' + prettyDate(cfg.apiTest.checkedAt); }
    $('cfg-mode-out').textContent = cfg.globalMode === 'auto'
      ? 'Automático ligado (exige teste OK e prompt salvo).'
      : 'Copiloto: a IA gera sugestões para autorização humana.';
  } catch (e) {
    $('cfg-test-out').textContent = 'Erro ao carregar configuração: ' + e.message;
  }
}

// Porte do submit do popup.js: grava (mantendo a chave antiga se vazia) e
// em seguida testa a conexão automaticamente.
$('cfg-save').addEventListener('click', async () => {
  const btn = $('cfg-save');
  btn.disabled = true;
  try {
    const cfg = await window.ledcollor.ghostGetConfig();
    const key = $('cfg-key').value.trim();
    if (!key && !cfg.hasKey) throw Error('Informe a chave da API Ghost.');
    $('cfg-test-out').textContent = 'Gravando e conferindo a chave…';
    const result = await window.ledcollor.ghostSetConfig({
      apiKey: key,
      keepOldKey: !key,
      endpoint: $('cfg-endpoint').value.trim(),
      model: $('cfg-model').value.trim(),
      format: $('cfg-format').value
    });
    if (!result || !result.hasKey) throw Error('A gravação não foi confirmada.');
    $('cfg-key').value = '';
    $('cfg-key-state').textContent = '✓ Chave salva (' + result.keyMask + ') · última gravação: ' + prettyDate(result.savedAt);
    $('cfg-test-out').textContent = 'Chave gravada. Testando a conexão…';
    await testConnection();
    refreshStatusCard();
  } catch (e) {
    $('cfg-test-out').textContent = 'Erro: ' + e.message;
  } finally {
    btn.disabled = false;
  }
});

async function testConnection() {
  const btn = $('cfg-test');
  btn.disabled = true;
  $('cfg-test-out').textContent = 'Testando Ghost com uma mensagem real…';
  try {
    const r = await window.ledcollor.ghostTestConnection();
    $('cfg-test-out').textContent = '✓ Ghost conectada · ' + r.apiTest.latencyMs + ' ms · Resposta: ' + String(r.reply).slice(0, 180);
    await loadConfig();
    refreshStatusCard();
  } catch (e) {
    $('cfg-test-out').textContent = 'Erro de conexão: ' + e.message;
    await loadConfig().catch(() => {});
  } finally {
    btn.disabled = false;
  }
}
$('cfg-test').addEventListener('click', () => testConnection());

// Modo global (porte de SET_MODE: auto exige chave + teste + prompt salvo).
$('cfg-mode').addEventListener('change', async () => {
  const target = $('cfg-mode').value;
  try {
    const r = await window.ledcollor.ghostSetMode(target);
    $('cfg-mode-out').textContent = r.mode === 'auto'
      ? 'Automático ATIVADO (receptivo: responde apenas a quem escreveu primeiro, com fila e intervalo de segurança).'
      : 'Copiloto ativo: a IA gera sugestões que só saem com autorização humana.';
    refreshStatusCard();
  } catch (e) {
    $('cfg-mode-out').textContent = 'Não foi possível alterar o modo: ' + e.message;
    $('cfg-mode').value = target === 'auto' ? 'copiloto' : 'auto';
  }
});

// ------------------------------------------------------------------ sistema
(async () => {
  $('chk-tray').checked = await window.ledcollor.storeGet('closeToTray', true);
  const al = !!await window.ledcollor.storeGet('autoLaunch', false);
  $('chk-autolaunch').checked = al;
  $('chk-autolaunch-cfg').checked = al;
})();
$('chk-tray').addEventListener('change', e => window.ledcollor.storeSet('closeToTray', e.target.checked));
function syncAutoLaunch(on) { $('chk-autolaunch').checked = on; $('chk-autolaunch-cfg').checked = on; }
$('chk-autolaunch').addEventListener('change', e => { window.ledcollor.setAutoLaunch(e.target.checked); syncAutoLaunch(e.target.checked); });
$('chk-autolaunch-cfg').addEventListener('change', e => { window.ledcollor.setAutoLaunch(e.target.checked); syncAutoLaunch(e.target.checked); });

// ------------------------------------------------------- atualização ao vivo
// Eventos "push" do main + polling leve (3 s) enquanto a aba Conversas está visível.
window.ledcollor.onPush(({ topic }) => {
  if (topic === 'paused') refreshPause();
  if (topic === 'chats' || topic === 'suggestions' || topic === 'aiev') {
    if (!$('tab-chats').hidden || !$('tab-status').hidden) refreshChats();
  }
});
setInterval(() => { if (!$('tab-chats').hidden || !$('tab-status').hidden) refreshChats(); }, 3000);
setInterval(() => { refreshPause(); }, 8000);

// ------------------------------------------------------------------ arranque
setStatus('loading', 'Aguardando WhatsApp…', new Date().toISOString(), false);
(async () => {
  // Prompt e ajustes são carregados somente ao abrir suas abas.
  // Abrir sempre a primeira tela completa; o atalho de recolher continua
  // disponível depois que a interface já está visível.
  await applyPanelState(true, false);
})();
