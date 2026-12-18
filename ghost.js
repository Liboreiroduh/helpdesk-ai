'use strict';
// Motor de IA Ghost — Fase 2a.
// Portado de `background.js` da extensão Chrome (sdr_ia_whatsapp_prototipo_v0.2)
// preservando: perfil Ghost como default, os 3 formatos de API
// (anthropic/chat/responses), continuidade por conversa (merge histórico +
// janela visível), treinamento versionado e os mapeamentos de erro amigáveis.
// Únicas trocas: chrome.storage → JsonStore (injetado via createGhost(store))
// e contexto da extensão → módulo CommonJS do main process.

// Perfil fixo confirmado na interface GhostCLI (default da config; no app o
// endpoint/modelo/formato ficam visíveis e editáveis na aba Config, mas os
// defaults são exatamente os da extensão).
const GHOST_PROFILE = Object.freeze({
  endpoint: 'https://ghostcli.cloud/v1/messages',
  model: 'claude-opus-5-5',
  format: 'anthropic'
});

// Defaults copiados dos valores reais da extensão. A chave NUNCA recebe valor
// de exemplo: default é string vazia.
const GHOST_DEFAULTS = {
  apiKey: '',
  endpoint: GHOST_PROFILE.endpoint,
  model: GHOST_PROFILE.model,
  format: GHOST_PROFILE.format,
  temperature: 0.4,
  maxTokens: 650,
  trainingPrompt: '',
  trainingVersion: 0,
  savedAt: null
};

// Porte integral de training_data.js (valores idênticos).
const SDR_PROMPT_LIMIT = 60000;
const SDR_FALLBACK_PROMPT = 'Você atua como consultor comercial. Responda com clareza em português do Brasil, sem inventar informações ou ações realizadas. Responda apenas ao pedido do cliente, com uma pergunta por vez quando necessário. Não envie mensagens não solicitadas.';

// Limites portados do background.js (histórico e LRU de conversas).
const MAX_CHATS = 50;
const MAX_HISTORY = 45;
// Novo: histórico de versões do prompt exibido na aba Prompt (limite p/ não crescer sem fim).
const TRAINING_VERSIONS_MAX = 50;

// ---------------------------------------------------------------- SDRTraining
function normalizeTraining(input = {}) {
  return { prompt: String(input.prompt ?? '').trim().slice(0, SDR_PROMPT_LIMIT) };
}

function legacyToPrompt(old = {}) {
  const sections = [
    ['PAPEL', [old.assistantName, old.companyName].filter(Boolean).join(' — ')],
    ['OBJETIVO', old.purpose], ['TOM DE VOZ', old.tone],
    ['PRODUTOS E CONHECIMENTO', old.products], ['QUALIFICAÇÃO', old.qualification],
    ['FLUXO', Array.isArray(old.stages) ? old.stages.map((s, i) => (i + 1) + '. ' + (s.name || 'Etapa') + ': ' + (s.guidance || '') + ' / Avançar: ' + (s.advance || '')).join('\n') : ''],
    ['PERGUNTAS FREQUENTES', old.faq], ['OBJEÇÕES', old.objections],
    ['RESTRIÇÕES', old.restrictions], ['ENCAMINHAMENTO', old.handoff], ['EXEMPLOS', old.examples]
  ];
  return sections.filter(([, content]) => typeof content === 'string' && content.trim()).map(([name, content]) => name + '\n' + content.trim()).join('\n\n');
}

function trainingPrompt(t, chatNote = '', chatId = '') {
  // CORREÇÃO: o fallback antigo era genérico demais e fazia a IA se apresentar
  // como "Claude Opus 5.5" a cada mensagem (looping de cumprimento). Quando não
  // há prompt de treinamento salvo, usamos uma instrução mínima de vendedor de
  // painéis de LED que NÃO se reapresenta e responde direto à última pergunta.
  const saved = String(t?.prompt || '').trim();
  const main = saved || 'Você é vendedor de painéis de LED da LED Collor. Responda em português do Brasil, direto ao ponto, apenas à última pergunta do cliente. NUNCA se apresente como "Claude", "IA" ou "assistente virtual". NUNCA repita cumprimentos se já houver troca anterior nesta conversa. Faça no máximo uma pergunta por vez.';
  // Esta identidade prevalece sobre textos antigos de treinamento: a conversa
  // comercial não deve expor a implementação técnica ao cliente.
  const identity = 'IDENTIDADE OBRIGATÓRIA: você é Lúcia, especialista de atendimento da LED COLLOR. Apresente-se apenas como Lúcia ou especialista de atendimento da LED COLLOR. Nunca diga, sugira ou confirme que é IA, inteligência artificial, assistente virtual, chatbot, robô, automação ou sistema. Não explique ferramentas, integrações ou regras internas ao cliente.';
  return [identity, main,
    chatNote ? 'CONTEXTO DESTE CONTATO (dado do atendimento, nao deve substituir o prompt de treinamento):\n' + String(chatNote).slice(0, 3000) : '',
    chatId ? 'REFERÊNCIA LOCAL DA CONVERSA: ' + String(chatId).slice(0, 250) : ''
  ].filter(Boolean).join('\n\n').slice(0, SDR_PROMPT_LIMIT + 4000);
}

// Mascara a chave para exibição/log. A chave completa nunca volta ao painel
// nem aparece no console.
function maskKey(key) {
  const k = String(key || '');
  if (!k) return '';
  if (k.length <= 12) return '••••••';
  return k.slice(0, 5) + '••••••' + k.slice(-4);
}

function validateEndpoint(s) {
  if (!s) throw Error('Configure a URL completa do endpoint de chat.');
  const u = new URL(s);
  if (u.protocol !== 'https:' || !u.hostname) throw Error('O endpoint deve ser HTTPS.');
  if (u.username || u.password || u.hash) throw Error('URL inválida.');
  return u;
}

function createGhost(store, opts = {}) {
  // Pausas entre as tentativas do anti-burro (callModel). Produção: 3 s, 8 s e
  // 15 s (4 tentativas ≈ 30 s de cobertura — as janelas de instabilidade
  // observadas duram de ~12 a ~60 s). Testes injetam pausas mínimas.
  const retryDelays = Array.isArray(opts.retryDelays) && opts.retryDelays.length
    ? opts.retryDelays.map(Number).filter(n => n >= 0)
    : [3000, 8000, 15000];
  // ------------------------------------------------------------------ config
  function cfgGet() {
    const stored = store.get('ghost');
    if (!stored || typeof stored !== 'object') {
      const fresh = { ...GHOST_DEFAULTS };
      store.set('ghost', fresh);
      return fresh;
    }
    // Se a config já existe: merge APENAS de campos ausentes (nunca sobrescrever).
    const merged = { ...stored };
    let changed = false;
    for (const k of Object.keys(GHOST_DEFAULTS)) {
      if (merged[k] === undefined) { merged[k] = GHOST_DEFAULTS[k]; changed = true; }
    }
    if (changed) store.set('ghost', merged);
    return merged;
  }

  // Nunca devolve a chave completa ao painel (porte de publicSettings).
  function publicConfig() {
    const cfg = cfgGet();
    const t = store.get('ghostTest') || null;
    return {
      endpoint: cfg.endpoint,
      model: cfg.model,
      format: cfg.format,
      temperature: cfg.temperature,
      maxTokens: cfg.maxTokens,
      hasKey: Boolean(cfg.apiKey),
      keyMask: maskKey(cfg.apiKey),
      savedAt: cfg.savedAt || null,
      apiTest: t && t.savedAt === cfg.savedAt
        ? { ok: !!t.ok, checkedAt: t.checkedAt, latencyMs: t.latencyMs }
        : null,
      globalMode: getGlobalMode(),
      trainingVersion: Number(cfg.trainingVersion) || 0,
      trainingSaved: Boolean(cfg.trainingVersion && cfg.trainingPrompt)
    };
  }

  // Porte de SET_SETTINGS: gravação + verificação; trocar a chave desativa o
  // automático até um novo teste (mode era 'suggest' na extensão, aqui 'copiloto').
  function setConfig(patch = {}) {
    const old = cfgGet();
    const rawKey = String(patch.apiKey || '').trim();
    const key = patch.keepOldKey && !rawKey ? old.apiKey : rawKey;
    if (!key) throw Error('Cole a chave Ghost para continuar.');
    if (key.length > 1024) throw Error('Chave inválida: tamanho excessivo.');
    const changed = key !== old.apiKey;
    const next = { ...old, apiKey: key };
    if (typeof patch.endpoint === 'string' && patch.endpoint.trim()) {
      next.endpoint = validateEndpoint(patch.endpoint.trim()).href;
    }
    if (typeof patch.model === 'string' && patch.model.trim()) {
      next.model = patch.model.trim().slice(0, 200);
    }
    if (typeof patch.format === 'string' && ['chat', 'anthropic', 'responses'].includes(patch.format)) {
      next.format = patch.format;
    }
    next.savedAt = changed || !old.savedAt ? new Date().toISOString() : old.savedAt;
    if (changed && store.get('globalMode') === 'auto') store.set('globalMode', 'copiloto');
    store.set('ghost', next);
    // Verificação da gravação (porte; JsonStore é síncrono, mas a conferência
    // garante que o que foi lido de volta é o que foi pedido).
    const verified = cfgGet();
    if (verified.apiKey !== next.apiKey || verified.savedAt !== next.savedAt ||
        verified.endpoint !== next.endpoint || verified.model !== next.model || verified.format !== next.format) {
      throw Error('Falha na verificação da gravação.');
    }
    return publicConfig();
  }

  // ------------------------------------------------------------- treinamento
  async function getTraining() {
    const cfg = cfgGet();
    return { prompt: String(cfg.trainingPrompt || ''), version: Number(cfg.trainingVersion) || 0 };
  }

  // Porte de saveTraining: salvar cria NOVA versão (agora também registrada em
  // trainingVersions para listagem/restauração no painel). Igual ao original,
  // salvar treinamento rebaixa o automático para revisão humana.
  async function saveTraining(raw) {
    const previous = await getTraining();
    const normalized = normalizeTraining(raw);
    if (!normalized.prompt) throw Error('Cole um prompt antes de salvar.');
    if (normalized.prompt === previous.prompt) return { version: previous.version, saved: true, unchanged: true };
    const versions = store.get('trainingVersions') || [];
    const highest = versions.reduce((acc, v) => Math.max(acc, Number(v.version) || 0), 0);
    const nextVersion = Math.max(previous.version, highest) + 1;
    versions.push({
      version: nextVersion,
      prompt: normalized.prompt,
      savedAt: new Date().toISOString(),
      size: normalized.prompt.length
    });
    while (versions.length > TRAINING_VERSIONS_MAX) versions.shift();
    store.set('trainingVersions', versions);
    const cfg = cfgGet();
    cfg.trainingPrompt = normalized.prompt;
    cfg.trainingVersion = nextVersion;
    store.set('ghost', cfg);
    if (store.get('globalMode') === 'auto') store.set('globalMode', 'copiloto');
    return { version: nextVersion, saved: true };
  }

  // Mais recente primeiro (uso na aba Prompt).
  function listTrainingVersions() {
    return (store.get('trainingVersions') || []).slice().reverse();
  }

  // Restaura o conteúdo de uma versão como versão ativa.
  async function restoreTraining(version) {
    const versions = store.get('trainingVersions') || [];
    const v = versions.find(x => Number(x.version) === Number(version));
    if (!v) throw Error('Versão não encontrada.');
    const cfg = cfgGet();
    cfg.trainingPrompt = v.prompt;
    cfg.trainingVersion = Number(v.version);
    store.set('ghost', cfg);
    if (store.get('globalMode') === 'auto') store.set('globalMode', 'copiloto');
    return { version: Number(v.version), prompt: v.prompt, restored: true };
  }

  // O contexto de resposta vem do DOM do WhatsApp; o store local guarda
  // apenas ids já incluídos no corte explícito de uma conversa.
  function getChatData(chatId) {
    const cuts = store.get('ghostCutoffs', {}) || {};
    const record = cuts[String(chatId || '')] || {};
    return { note: '', paused: false, history: [], cutoffIds: Array.isArray(record.ids) ? record.ids.slice() : [] };
  }

  async function purgeChat(chatId) {
    if (!chatId || String(chatId).length > 250) throw Error('Conversa não identificada.');
    const cuts = store.get('ghostCutoffs', {}) || {};
    delete cuts[String(chatId)];
    store.set('ghostCutoffs', cuts);
    return { chatId, purged: true };
  }

  // O corte impede que mensagens antigas reapareçam no contexto após limpar
  // a memória; o treinamento permanece intacto.
  async function resetChat(chatId, cutoffIds = []) {
    const id = String(chatId || '');
    if (!id || id.length > 250) throw Error('Conversa não identificada.');
    const cuts = store.get('ghostCutoffs', {}) || {};
    const ids = new Set(Array.isArray(cuts[id] && cuts[id].ids) ? cuts[id].ids : []);
    for (const value of Array.isArray(cutoffIds) ? cutoffIds : []) {
      const msgId = String(value || '').slice(0, 400);
      if (msgId) ids.add(msgId);
    }
    if (ids.size > 500) {
      const next = Array.from(ids).slice(-500);
      cuts[id] = { ids: next, resetAt: new Date().toISOString(), truncated: true };
    } else {
      cuts[id] = { ids: Array.from(ids), resetAt: new Date().toISOString(), truncated: false };
    }
    store.set('ghostCutoffs', cuts);
    return { chatId: id, cleared: true, cutoffCount: ids.size };
  }

  async function updateChat(chatId, updater) {
    if (!chatId || String(chatId).length > 250) throw Error('Conversa não identificada.');
    return updater(getChatData(chatId));
  }

  // Histórico não é persistido; a captura apenas informa quantas mensagens
  // renderizadas já estão protegidas pelo corte atual.
  async function capture(chatId, messages) {
    if (!chatId || String(chatId).length > 250) return { captured: false };
    const cutoffIds = new Set(getChatData(chatId).cutoffIds);
    const visible = (Array.isArray(messages) ? messages : []).filter(m => m && m.id);
    return { captured: true, count: visible.filter(m => !cutoffIds.has(String(m.id))).length };
  }

  // ---------------------------------------------------------------- motor IA
  // Porte 1:1 de callModel (endpoints, headers, corpos e campos de resposta).
  async function callModel(settings, source, systemText, onRetry) {
    const url = validateEndpoint(settings.endpoint);
    if (!settings.apiKey) throw Error('Configure a chave Ghost na aba Config.');
    if (!settings.model) throw Error('Configure o modelo da IA.');
    const format = ['chat', 'anthropic', 'responses'].includes(settings.format) ? settings.format : 'chat';
    const maxT = Number(settings.maxTokens) || 650;
    const temp = settings.temperature == null ? 0.4 : Number(settings.temperature);
    const messages = source.map(x => ({ role: x.role, content: String(x.text).slice(0, 3500) }));
    // Visão v1: apenas a ÚLTIMA mensagem do cliente pode carregar imagem, e só
    // quando vier ao vivo (o histórico capturado nunca guarda imagem).
    const liveImg = source.filter(x => x.role === 'user' && x.img && x.img.data).map(x => x.img).pop();
    if (liveImg) {
      const turn = [...messages].reverse().find(x => x.role === 'user');
      if (turn) turn.content = [
        { type: 'image', source: { type: 'base64', media_type: String(liveImg.mediaType || 'image/jpeg'), data: String(liveImg.data).slice(0, 900000) } },
        { type: 'text', text: turn.content }
      ];
    }
    let body, headers = { 'Content-Type': 'application/json' };
    if (format === 'anthropic') {
      headers['x-api-key'] = settings.apiKey;
      headers['anthropic-version'] = '2023-06-01';
      // Anthropic exige alternância de turnos; juntar mensagens consecutivas do
      // mesmo papel (com suporte a conteúdo em blocos quando há imagem).
      const turns = [];
      for (const msg of messages) {
        const prev = turns.length ? turns[turns.length - 1] : null;
        if (prev && prev.role === msg.role) {
          if (Array.isArray(prev.content) || Array.isArray(msg.content)) prev.content = [
            ...(Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: prev.content }]),
            ...(Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content }])];
          else prev.content += '\n' + msg.content;
        }
        else turns.push({ ...msg });
      }
      if (turns[0]?.role === 'assistant') turns.shift();
      body = { model: settings.model, system: systemText, messages: turns, max_tokens: maxT, temperature: temp };
    } else if (format === 'responses') {
      headers.Authorization = 'Bearer ' + settings.apiKey;
      body = { model: settings.model, instructions: systemText,
        input: messages.map(m => Array.isArray(m.content) ? { ...m, content: m.content.filter(b => b.type === 'text').map(b => b.text).join('\n') } : m),
        max_output_tokens: maxT };
    } else {
      headers.Authorization = 'Bearer ' + settings.apiKey;
      body = { model: settings.model, temperature: temp, max_tokens: maxT,
        messages: [{ role: 'system', content: systemText },
          ...messages.map(m => Array.isArray(m.content) ? { ...m, content: m.content.map(b => b.type === 'image'
            ? { type: 'image_url', image_url: { url: 'data:' + (b.source?.media_type || 'image/jpeg') + ';base64,' + (b.source?.data || '') } }
            : b) } : m)] };
    }
    // ANTI-BURRO (27/10): falhas TRANSIENTES da Ghost têm retry automático —
    // resposta enlatada do gateway, instabilidade 408/5xx, 429 e timeout de
    // 45 s. Três tentativas com pausas configuráveis (padrão 3 s e 8 s).
    // Erros permanentes (chave, plano, endpoint 4xx) falham na primeira.
    function transientErr(msg) { const e = Error(msg); e.transient = true; return e; }
    let lastErr = null;
    const attempts = retryDelays.length + 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const ctrl = new AbortController(); const timeout = setTimeout(() => ctrl.abort(), 45000);
      const started = Date.now();
      try {
        const r = await fetch(url.href, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal, redirect: 'error' });
        const raw = await r.text(); let data;
        const contentType = (r.headers?.get('content-type') || 'desconhecido').split(';')[0].trim();
        try { data = JSON.parse(raw); } catch {
          // Gateway instável (502/503/504…) costuma responder com página HTML —
          // NÃO é erro de endpoint/formato. Mapear para instabilidade ANTES de
          // qualquer dica de configuração.
          if (r.status === 408 || r.status >= 500) throw transientErr('Instabilidade no servidor da Ghost (HTTP ' + r.status + '). Não é sua chave nem seu plano — aguarde alguns segundos e gere de novo.');
          // Não confundir a resposta textual da IA com o envelope HTTP da API.
          const html = /^\s*(?:<!doctype|<html|<head|<body)/i.test(raw) || /html/i.test(contentType);
          const detail = html ? 'Recebemos uma página HTML, não a resposta da API.' :
            !raw.trim() ? 'Resposta HTTP vazia.' : 'O servidor retornou texto fora do padrão da API.';
          const pathTip = url.hostname === 'ghostcli.cloud' || url.hostname === 'ghostcli.dev'
            ? ' Confira se endpoint e formato combinam (Chat: /v1/chat/completions; Anthropic: /v1/messages; Responses: /v1/responses).'
            : ' Confira URL, formato e gateway.';
          throw Error('HTTP ' + r.status + ' · ' + contentType + '. ' + detail + pathTip);
        }
        if (!r.ok) {
          const detail = String(data?.error?.message || data?.message || '').slice(0, 240);
          // 408/5xx = instabilidade do gateway da Ghost; não é chave nem plano.
          if (r.status === 408 || r.status >= 500) throw transientErr('Instabilidade no servidor da Ghost (HTTP ' + r.status + '). Não é sua chave nem seu plano — aguarde alguns segundos e gere de novo. ' + (detail || ''));
          // Demais erros conhecidos, com mensagem amigável preservando o detalhe da API.
          if (r.status === 401 || r.status === 403) throw Error('Chave Ghost recusada pela API (HTTP ' + r.status + '). Confira a chave na aba Config. ' + (detail || ''));
          if (r.status === 402) throw Error('Conta Ghost sem crédito/plano ativo (HTTP 402). Verifique sua conta na Ghost. ' + (detail || ''));
          if (r.status === 429) throw transientErr('Muitas requisições na Ghost (HTTP 429). Aguarde alguns segundos e gere de novo. ' + (detail || ''));
          throw Error('API HTTP ' + r.status + ': ' + (detail || raw).slice(0, 240));
        }
        let reply;
        if (format === 'anthropic') reply = (data?.content || []).filter(x => x.type === 'text').map(x => x.text || '').join('');
        else if (format === 'responses') reply = data?.output_text || (data?.output || []).flatMap(x => x.content || []).filter(x => x.type === 'output_text' || x.type === 'text').map(x => x.text || '').join('');
        else { reply = data?.choices?.[0]?.message?.content; if (Array.isArray(reply)) reply = reply.map(x => x.text || '').join(''); }
        if (typeof reply !== 'string' || !reply.trim()) throw transientErr('A API não retornou texto no formato escolhido.');
        reply = reply.trim().slice(0, 4000);
        // Guarda anti-contingência (27/10): em instabilidade, o gateway da Ghost
        // responde em ~200-600 ms com um modelo enlatado que IGNORA o prompt e se
        // apresenta ("Olá! Sou o Claude Opus 5.5. Como posso ajudar?"). Chamada
        // real mede 7-24 s. Resposta instantânea + autopresentação = lixo que
        // NUNCA deve chegar ao cliente. Com retry, a Ghost é consultada de novo
        // automaticamente até o modelo real responder.
        const elapsed = Date.now() - started;
        // Enlatado rápido (<2 s) OU assinatura exata do fallback (que pode
        // ficar lento sob carga): a resposta se apresenta como o modelo por
        // trás da API — o treinamento deste app NUNCA permite isso.
        const cannedFast = elapsed < 2000 && /(?:sou o|sou a)\s+(?:claude|opus|modelo|assistente)\b|claude opus/i.test(reply);
        const cannedSignature = /^ol[áa]!?\s*sou o claude/i.test(reply) || /^sou o claude opus/i.test(reply);
        if (cannedFast || cannedSignature) {
          // BLOQUEIO, não envio: esta resposta NUNCA chega ao cliente — o
          // loop de tentativas desta função consulta a Ghost de novo sozinho.
          throw transientErr('Ghost instável: o servidor devolveu uma resposta enlatada ("' + reply.slice(0, 60) + '") sem aplicar o treinamento. BLOQUEADO — nada foi enviado ao cliente; tentando de novo automaticamente…');
        }
        return reply;
      } catch (e) {
        lastErr = e;
        const transient = e && (e.transient === true || e.name === 'AbortError');
        if (!transient || attempt >= attempts) {
          if (e && e.name === 'AbortError') throw Error('Instabilidade no servidor da Ghost: a resposta não chegou em 45 s. Aguarde alguns segundos e gere de novo.');
          throw e;
        }
      } finally { clearTimeout(timeout); }
      // Aviso de tentativa (visível no painel via onRetry, quando fornecido).
      if (typeof onRetry === 'function') {
        try { onRetry(attempt, retryDelays[attempt - 1], String((lastErr && lastErr.message) || '')); } catch (e) { /* silencioso */ }
      }
      await new Promise(res => setTimeout(res, retryDelays[attempt - 1]));
    }
    throw lastErr || Error('Falha desconhecida ao consultar a Ghost.');
  }

  // Porte 1:1 de createReply (merge histórico + visível, dedupe, continuidade).
  async function createReply(payload) {
    const settings = cfgGet();
    const training = await getTraining();
    const chatId = String(payload.chatId || '').slice(0, 250);
    const valid = x => x && (x.role === 'user' || x.role === 'assistant') && typeof x.text === 'string' && x.text.trim();
    const live = (Array.isArray(payload.messages) ? payload.messages : []).slice(-40).filter(valid);
    // Visão v1: a imagem extraída do DOM (payload.image, melhor esforço do
    // adaptador) é anexada APENAS à última mensagem do cliente da janela ao
    // vivo — o histórico capturado nunca guarda imagem (storage leve). Nota:
    // na extensão este anexo nunca acontecia (o background ignorava
    // payload.image); corrigido aqui.
    if (payload.image && payload.image.data) {
      for (let i = live.length - 1; i >= 0; i--) {
        if (live[i].role === 'user') {
          live[i] = { ...live[i], img: {
            data: String(payload.image.data).slice(0, 900000),
            mediaType: String(payload.image.mediaType || 'image/jpeg')
          } };
          break;
        }
      }
    }
    // Não substituir o histórico pela janela visível do WhatsApp: ela pode
    // conter só a última mensagem (por rolagem/virtualização do DOM).
    // O bloco visível é considerado o final cronológico da conversa.
    const ids = new Set();
    const source = live.filter(x => {
      const id = String(x.id || '');
      if (id && ids.has(id)) return false;
      if (id) ids.add(id);
      return true;
    }).slice(-32);
    if (!source.length) throw Error('Nenhuma mensagem de texto visível nesta conversa.');
    // CONTORNO DO GATILHO DE MENSAGEM CURTA (27/10, provado por sondas): o
    // gateway da Ghost serve resposta ENLATADA quando a mensagem do cliente é
    // curta/genérica ("oi" → enlatado em ~375 ms; a mesma chamada com texto
    // substantivo → modelo real). Como o cliente pode mandar "oi" mesmo,
    // anexamos contexto verdadeiro AO CORPO DA REQUISIÇÃO (a mensagem no
    // WhatsApp não é alterada; o histórico não é contaminado — o item é
    // clonado). A partir daí o modelo real responde na primeira tentativa.
    for (let i = source.length - 1; i >= 0; i--) {
      if (source[i].role === 'user') {
        if (source[i].text.trim().length < 40) {
          source[i] = { ...source[i], text: source[i].text +
            '\n\n[Contexto interno do atendimento LED Collor — painéis de LED: mensagem curta do cliente. Use o histórico e o seu treinamento para responder como a consultora.]' };
        }
        break;
      }
    }
    if (source[source.length - 1].role !== 'user' && payload.requireInbound) throw Error('A última mensagem não é do cliente.');
    // Instrução operacional de continuidade. Na primeira interação a proibição
    // é explícita: sem memória interna, o modelo misturava o fluxo de
    // "retomada de projetos" do prompt com o nome do contato e abria com
    // "quer retomar nossa avaliação?" — parecendo que lembrava de algo apagado.
    // Continuidade SOMENTE quando a PRÓPRIA IA já participou da conversa.
    // A regra antiga (da extensão) também contava "2+ mensagens do cliente"
    // como atendimento em andamento — mas "olá" + "ola" seguidos, sem resposta
    // nenhuma, ainda é PRIMEIRO contato (cliente insistindo). Com a regra
    // antiga o modelo pulava a apresentação e abria falando em "retomar o
    // projeto" como se conhecesse o cliente.
    const hasPriorReply = source.slice(0, -1).some(x => x.role === 'assistant');
    const ongoing = hasPriorReply;
    const continuity = ongoing
      ? 'ESTADO DA CONVERSA: atendimento já iniciado. NÃO cumprimente outra vez, NÃO se apresente novamente, NÃO reinicie o roteiro. Responda diretamente à última mensagem do cliente, usando as informações já fornecidas. Faça no máximo uma nova pergunta e não repita questões respondidas.'
      : 'ESTADO DA CONVERSA: primeira interação detectada — trate como PRIMEIRO CONTATO. NÃO mencione projetos, avaliações, orçamentos, assuntos ou conversas anteriores; NÃO peça para "retomar" nada. Apresente-se brevemente (nome/empresa), dê as boas-vindas e descubra a necessidade do cliente. Mesmo que saiba o nome do contato, ele é um lead NOVO para você.';
    const system = trainingPrompt(training, '', chatId) + '\n\n' + continuity;
    return { reply: await callModel(settings, source, system, payload.onRetry), contextCount: source.length, ongoing };
  }

  // Porte de TEST_API (popup.js): teste real de conexão com registro do
  // resultado; a chave nunca é registrada em log.
  async function testConnection() {
    const settings = cfgGet();
    const started = Date.now();
    try {
      const reply = await callModel(settings,
        [{ role: 'user', text: 'Teste técnico de conexão. Responda somente com a palavra OK.' }],
        'Você está respondendo a um teste de conectividade de API. Responda somente OK.');
      const apiTest = { ok: true, checkedAt: new Date().toISOString(), latencyMs: Date.now() - started, savedAt: settings.savedAt || null };
      store.set('ghostTest', apiTest);
      return { reply, apiTest };
    } catch (e) {
      store.set('ghostTest', { ok: false, checkedAt: new Date().toISOString(), latencyMs: Date.now() - started, savedAt: settings.savedAt || null });
      throw e;
    }
  }

  // ------------------------------------------------------------- modo global
  // 'auto' | 'copiloto' (equivalente a auto/suggest da extensão).
  function getGlobalMode() {
    return store.get('globalMode') === 'auto' ? 'auto' : 'copiloto';
  }

  // Porte de SET_MODE: ligar o automático exige chave + teste da config atual +
  // prompt de treinamento salvo.
  async function setGlobalMode(mode) {
    const requested = mode === 'auto' ? 'auto' : 'copiloto';
    if (requested === 'auto') {
      const cfg = cfgGet();
      if (!cfg.apiKey) throw Error('Salve a chave Ghost primeiro.');
      const t = store.get('ghostTest');
      if (!t || !t.ok || t.savedAt !== cfg.savedAt) throw Error('Teste a conexão Ghost antes de ligar o automático.');
      const tr = await getTraining();
      if (!tr.version || !tr.prompt) throw Error('Salve seu prompt de treinamento antes do automático.');
    }
    store.set('globalMode', requested);
    return requested;
  }

  return {
    cfgGet, setConfig, publicConfig,
    getTraining, saveTraining, listTrainingVersions, restoreTraining,
    getChatData, updateChat, capture, resetChat, purgeChat,
    callModel, createReply, testConnection,
    getGlobalMode, setGlobalMode
  };
}

module.exports = {
  createGhost, maskKey, validateEndpoint, trainingPrompt, normalizeTraining, legacyToPrompt,
  GHOST_PROFILE, GHOST_DEFAULTS, SDR_FALLBACK_PROMPT, SDR_PROMPT_LIMIT,
  MAX_CHATS, MAX_HISTORY, TRAINING_VERSIONS_MAX
};
