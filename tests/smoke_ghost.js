'use strict';
// Teste de fumaça da Fase 2 — roda 100% offline (fetch substituído por falso).
// Uso: node tests/smoke_ghost.js   (na raiz do led_collor_desk)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createGhost, GHOST_PROFILE } = require('../ghost');
const { ADAPTER_SCRIPT } = require('../wa/adapter');

// Store em memória com a MESMA interface get/set do JsonStore.
function fakeStore() {
  const data = {};
  return {
    get: (k, f) => Object.prototype.hasOwnProperty.call(data, k) ? data[k] : f,
    set: (k, v) => { data[k] = v; },
    _data: data
  };
}

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.error('FAIL  ' + name + ' :: ' + e.message); }
}
async function atest(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.error('FAIL  ' + name + ' :: ' + e.message); }
}
function syncThrows(re, fn) {
  try { fn(); } catch (e) {
    assert.ok(re.test(e.message), 'mensagem inesperada: ' + e.message);
    return;
  }
  throw new Error('não lançou o erro esperado');
}

(async () => {
  console.log('== Fase 2: smoke test (offline) ==');

  // ---- Sintaxe do script do adaptador (a string injetada no WhatsApp)
  const tmp = path.join(os.tmpdir(), 'ledcollor_adapter_check.js');
  fs.writeFileSync(tmp, ADAPTER_SCRIPT);
  test('adapter: script injetado tem sintaxe válida', () => {
    execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
  });
  test('adapter: expõe getLatestImage (Visão v1)', () => /getLatestImage\s*:/.test(ADAPTER_SCRIPT));
  test('adapter: sem referência a chrome.*/require', () =>
    !/\bchrome\.\w|\brequire\s*\(/.test(ADAPTER_SCRIPT.replace(/\/\/[^\n]*/g, '')));
  test('adapter: digitação humana só conta com evento isTrusted (teclado físico)', () =>
    /isTrusted/.test(ADAPTER_SCRIPT) && !/document\.activeElement\s*===/.test(ADAPTER_SCRIPT));
  test('adapter: openChat não navega quando a conversa alvo já está aberta', () =>
    /alreadyOpen/.test(ADAPTER_SCRIPT));
  test('adapter: confirmação de envio ignora formatação do WhatsApp (* _ ~)', () =>
    /stripWaFormat/.test(ADAPTER_SCRIPT) && /\[\*_\~\]/.test(ADAPTER_SCRIPT.replace(/\\\\/g, '\\')));
  test('adapter: confirmação alternativa por campo de digitação esvaziado (anti falso-negativo)', () =>
    /campo-limpo/.test(ADAPTER_SCRIPT) && /composerValue\(comp\) === ''/.test(ADAPTER_SCRIPT));
  test('adapter: falha de confirmação inclui diagnóstico da última bolha de saída', () =>
    /lastOutText/.test(ADAPTER_SCRIPT));
  test('adapter: extrator de imagem procura nas últimas mensagens do cliente', () =>
    /users\.length < 8/.test(ADAPTER_SCRIPT));
  test('adapter: deleteChat existe, é iniciado por humano (sem trava de digitação) e conservador', () => {
    assert.ok(/deleteChat\s*:/.test(ADAPTER_SCRIPT));
    assert.ok(/nada foi apagado/.test(ADAPTER_SCRIPT));
    const body = ADAPTER_SCRIPT.slice(ADAPTER_SCRIPT.indexOf('async function deleteChat'));
    assert.ok(!/humanTypingRecently/.test(body), 'exclusão é ação humana no painel: sem trava de digitação');
    assert.ok(/Diálogo de confirmação não apareceu/.test(body), 'deve abortar sem diálogo de confirmação');
  });
  test('adapter: mapUI existe (mapeador da interface real p/ diagnóstico)', () => {
    assert.ok(/mapUI\s*:/.test(ADAPTER_SCRIPT));
    assert.ok(/headerButtons/.test(ADAPTER_SCRIPT));
  });
  test('adapter: classifica bolhas conv-msg por descendente alinhado', () => {
    assert.ok(/querySelectorAll\('div, span'\)/.test(ADAPTER_SCRIPT));
    assert.ok(/best\.rect\.left/.test(ADAPTER_SCRIPT));
  });
  // ---- Ponte com o código interno (wa/internals.js)
  const { BRIDGE_SCRIPT } = require('../wa/internals');
  const tmpB = path.join(os.tmpdir(), 'ledcollor_bridge_check.js');
  fs.writeFileSync(tmpB, BRIDGE_SCRIPT);
  test('bridge: script da ponte tem sintaxe válida', () => {
    execFileSync(process.execPath, ['--check', tmpB], { stdio: 'pipe' });
  });
  test('bridge: captura webpack, assina Store.Msg e envia via função interna (não DOM)', () => {
    assert.ok(/webpackChunk/.test(BRIDGE_SCRIPT));
    assert.ok(/__LED_BRIDGE__/.test(BRIDGE_SCRIPT));
    assert.ok(/on\('add'/.test(BRIDGE_SCRIPT));
    assert.ok(/sendMessage/.test(BRIDGE_SCRIPT));
    // Lei do escape no script em string: nenhuma regex com barra simples.
    const srcB = fs.readFileSync(path.join(__dirname, '..', 'wa', 'internals.js'), 'utf8');
    const startB = srcB.indexOf('const BRIDGE_SCRIPT');
    const badB = (srcB.slice(startB).match(/(?<!\\)\\[sdwbu]/g) || []);
    assert.deepStrictEqual(badB, [], 'escapes simples na ponte: ' + JSON.stringify(badB));
  });
  test('adapter: comparação de menu tolera variação de texto (fuzzLabel + isDeleteChatLabel)', () => {
    assert.ok(/fuzzLabel/.test(ADAPTER_SCRIPT));
    assert.ok(/apagarconvers\?/.test(ADAPTER_SCRIPT.replace(/\\\\/g, '\\')));
  });
  test('adapter: botão de confirmação aceita "Apagar" simples (texto real do diálogo)', () => {
    assert.ok(/f === 'apagar'/.test(ADAPTER_SCRIPT));
  });
  test('adapter: ritmo humano — áudio detectado (ícone ptt + duração) para tempo de escuta', () => {
    assert.ok(/hasAudio/.test(ADAPTER_SCRIPT) && /audioSeconds/.test(ADAPTER_SCRIPT));
    assert.ok(/\[data-icon="ptt"\]/.test(ADAPTER_SCRIPT));
  });
  test('main: áudio oferece texto ou ligação sem ir para a Ghost', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(/last\.hasAudio/.test(mainSrc));
    assert.ok(/AUDIO_FALLBACK_TEXT/.test(mainSrc));
    assert.ok(/wantsPhoneCall/.test(mainSrc));
  });
  test('main: chegada pela ponte dispara o fluxo, mas contexto segue no front', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(/await bridgeCall\('drain\(\)'\)/.test(mainSrc));
    assert.ok(/processBridgeItem\(item\)/.test(mainSrc));
    assert.ok(/wa\.webContents\.on\('did-finish-load', injectBridge\)/.test(mainSrc));
    assert.ok(/messages: fresh\.messages \|\| \[\]/.test(mainSrc));
  });
  test('main: reset invalida debounce e jobs automáticos antigos', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(/generationEpoch\.set\(id, \(generationEpoch\.get\(id\) \|\| 0\) \+ 1\)/.test(mainSrc));
    assert.ok(/epoch !== \(generationEpoch\.get\(chatId\) \|\| 0\)/.test(mainSrc));
    assert.ok(/job\.epoch != null && job\.epoch !== \(generationEpoch\.get\(job\.chatId\) \|\| 0\)/.test(mainSrc));
    assert.ok(/if \(msgId && cut\.includes\(msgId\)\) return/.test(mainSrc));
  });
  test('main: geração concorrente por conversa é serializada', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(/const generatingChats = new Set\(\)/.test(mainSrc));
    assert.ok(/generatingChats\.add\(chatId\)/.test(mainSrc));
    assert.ok(/generatingChats\.delete\(chatId\)/.test(mainSrc));
  });
  test('adapter: ritmo humano — simulação de digitação (rascunho fica no campo antes de enviar)', () => {
    assert.ok(/typeDeadline/.test(ADAPTER_SCRIPT) && /RITMO HUMANO/.test(ADAPTER_SCRIPT));
  });
  test('adapter: fonte sem escapes simples de barra (\\s no arquivo viraria letra s no script!)', () => {
    // O script é uma string: `\s` com barra simples some (vira 's'), trocando
    // letras por espaços e quebrando toda regex. Só vale barra dupla (\\s).
    const src = fs.readFileSync(path.join(__dirname, '..', 'wa', 'adapter.js'), 'utf8');
    const start = src.indexOf('const ADAPTER_SCRIPT');
    const bad = (src.slice(start).match(/(?<!\\)\\[sdwbu]/g) || []);
    assert.deepStrictEqual(bad, [], 'escapes simples encontrados: ' + JSON.stringify(bad));
  });

  // ---- Persistência local: não transformar corrupção em store vazio
  const { JsonStore } = require('../storage');
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledcollor-store-'));
  const storeFile = path.join(storeDir, 'nested', 'data.json');
  await atest('store: diretório novo é criado e dados persistem', async () => {
    const local = new JsonStore(storeFile);
    local.set('value', 'persisted');
    assert.strictEqual(new JsonStore(storeFile).get('value'), 'persisted');
  });
  await atest('store: JSON inválido falha sem sobrescrever o arquivo', async () => {
    fs.writeFileSync(storeFile, '{invalid');
    assert.throws(() => new JsonStore(storeFile), /armazenamento local com segurança/);
    assert.strictEqual(fs.readFileSync(storeFile, 'utf8'), '{invalid');
  });

  // ---- Defaults e configuração
  const store = fakeStore();
  const ghost = createGhost(store);
  test('ghost: defaults = perfil da extensão, sem chave de exemplo', () => {
    const cfg = ghost.cfgGet();
    assert.strictEqual(cfg.apiKey, '');
    assert.strictEqual(cfg.endpoint, GHOST_PROFILE.endpoint);
    assert.strictEqual(cfg.model, GHOST_PROFILE.model);
    assert.strictEqual(cfg.format, 'anthropic');
    assert.strictEqual(cfg.temperature, 0.4);
    assert.strictEqual(cfg.maxTokens, 650);
  });
  test('ghost: setConfig sem chave recusa', () =>
    syncThrows(/Cole a chave Ghost/, () => ghost.setConfig({})));
  test('ghost: endpoint HTTP recusado', () =>
    syncThrows(/HTTPS/, () => ghost.setConfig({ apiKey: 'gcli_valida_000000000000', endpoint: 'http://ghostcli.cloud/v1/messages' })));

  // ---- Motor com fetch falso (captura o request e responde anthropic)
  const store2 = fakeStore();
  const ghost2 = createGhost(store2, { retryDelays: [5, 5] });
  let captured = null;
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    captured = { url: String(url), headers: init.headers, body: JSON.parse(init.body) };
    return {
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ content: [{ type: 'text', text: '  RESPOSTA-TESTE  ' }] })
    };
  };
  try {
    const pub = ghost2.setConfig({ apiKey: 'gcli_valida_000000000000' });
    test('ghost: chave mascarada no retorno público', () => {
      assert.strictEqual(pub.hasKey, true);
      assert.ok(!JSON.stringify(pub).includes('gcli_valida'));
      assert.ok(pub.keyMask.includes('••••'));
    });
    const savedAt = pub.savedAt;

    await atest('ghost: salvar treinamento cria v1 e nova v2', async () => {
      const v1 = await ghost2.saveTraining({ prompt: 'PROMPT TESTE A' });
      assert.strictEqual(v1.version, 1);
      const v2 = await ghost2.saveTraining({ prompt: 'PROMPT TESTE B' });
      assert.strictEqual(v2.version, 2);
      const t = await ghost2.getTraining();
      assert.strictEqual(t.prompt, 'PROMPT TESTE B');
      const versoes = ghost2.listTrainingVersions();
      assert.strictEqual(versoes.length, 2);
      assert.strictEqual(versoes[0].version, 2); // mais recente primeiro
    });
    await atest('ghost: restaurar versão 1 reativa o prompt antigo', async () => {
      const r = await ghost2.restoreTraining(1);
      assert.strictEqual(r.prompt, 'PROMPT TESTE A');
      assert.strictEqual((await ghost2.getTraining()).prompt, 'PROMPT TESTE A');
      await ghost2.restoreTraining(2); // volta para o B (estado original do teste)
    });

    const msgs = [
      { id: 'm1', role: 'user', text: 'oi, vi o anúncio' },
      { id: 'm2', role: 'assistant', text: 'olá! como posso ajudar?' },
      { id: 'm3', role: 'user', text: 'quanto custa o painel?', hasImage: true }
    ];
    await atest('ghost: contexto não é persistido, corte é persistido por conversa', async () => {
      await ghost2.capture('Teste Chat', msgs);
      await ghost2.capture('Teste Chat', msgs);
      const chat = ghost2.getChatData('Teste Chat');
      assert.strictEqual(chat.history.length, 0);
      assert.strictEqual(store2.get('ghostHistory'), undefined);
      assert.deepStrictEqual(chat.cutoffIds, []);
    });
    await atest('ghost: createReply anexa a imagem à última msg do cliente (Visão v1)', async () => {
      const r = await ghost2.createReply({
        chatId: 'Teste Chat', messages: msgs, requireInbound: true,
        image: { data: 'UVVCSg==', mediaType: 'image/jpeg' }
      });
      assert.strictEqual(r.reply, 'RESPOSTA-TESTE'); // trim aplicado
      assert.ok(captured.url.startsWith('https://ghostcli.cloud/v1/messages'));
      assert.strictEqual(captured.headers['x-api-key'], 'gcli_valida_000000000000');
      const lastUser = [...captured.body.messages].reverse().find(m => m.role === 'user');
      assert.ok(Array.isArray(lastUser.content), 'conteúdo em blocos esperado');
      assert.strictEqual(lastUser.content[0].type, 'image');
      assert.strictEqual(lastUser.content[0].source.data, 'UVVCSg==');
      assert.strictEqual(lastUser.content[1].type, 'text');
    });
    test('ghost: continuidade "atendimento já iniciado" quando há resposta prévia', () => {
      assert.ok(captured.body.system.includes('atendimento já iniciado'));
      assert.ok(captured.body.system.includes('PROMPT TESTE B'));
    });
    test('ghost: identidade obrigatória não expõe atendimento virtual', () => {
      assert.ok(captured.body.system.includes('Lúcia, especialista de atendimento da LED COLLOR'));
      assert.ok(captured.body.system.includes('Nunca diga, sugira ou confirme que é IA'));
    });
    await atest('ghost: duas mensagens do cliente SEM resposta da IA ainda é primeiro contato', async () => {
      await ghost2.createReply({
        chatId: 'Duplo',
        messages: [{ id: 'd1', role: 'user', text: 'olá' }, { id: 'd2', role: 'user', text: 'ola' }]
      });
      assert.ok(captured.body.system.includes('primeira interação'), 'deve tratar como primeiro contato');
      assert.ok(!captured.body.system.includes('atendimento já iniciado'));
    });
    await atest('ghost: primeira interação sem histórico prévio', async () => {
      await ghost2.createReply({ chatId: 'Novo Chat', messages: [{ id: 'n1', role: 'user', text: 'bom dia' }] });
      assert.ok(captured.body.system.includes('primeira interação'));
    });
    await atest('ghost: requireInbound recusa quando a última é da IA', async () => {
      await assert.rejects(
        () => ghost2.createReply({ chatId: 'Outro', messages: [{ id: 'z1', role: 'assistant', text: 'oi' }], requireInbound: true }),
        /A última mensagem não é do cliente/);
    });
    test('ghost: modo global default é copiloto', () => assert.strictEqual(ghost2.getGlobalMode(), 'copiloto'));
    await atest('ghost: ligar auto exige teste de conexão da config atual', async () => {
      await assert.rejects(() => ghost2.setGlobalMode('auto'), /Teste a conexão/);
      store2.set('ghostTest', { ok: true, checkedAt: new Date().toISOString(), latencyMs: 12, savedAt });
      const mode = await ghost2.setGlobalMode('auto');
      assert.strictEqual(mode, 'auto');
    });
    await atest('ghost: teste de conexão registra resultado', async () => {
      const r = await ghost2.testConnection();
      assert.ok(r.apiTest.ok);
      assert.ok(r.apiTest.latencyMs >= 0);
      assert.ok(store2.get('ghostTest').ok);
    });
    await atest('ghost: 502 com corpo HTML vira "Instabilidade" (não dica de endpoint)', async () => {
      const realText = global.fetch;
      global.fetch = async () => ({ ok: false, status: 502, headers: { get: () => 'text/html' }, text: async () => '<html>Bad Gateway</html>' });
      try {
        await assert.rejects(
          () => ghost2.createReply({ chatId: 'X502', messages: [{ id: 'a', role: 'user', text: 'oi' }] }),
          /Instabilidade no servidor da Ghost/);
      } finally { global.fetch = realText; }
    });
    await atest('ghost: resposta enlatada do gateway (rápida + autopresentação) é bloqueada', async () => {
      const realText = global.fetch;
      global.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ content: [{ type: 'text', text: 'Olá! Sou o Claude Opus 5.5. Como posso ajudar?' }] }) });
      try {
        await assert.rejects(
          () => ghost2.createReply({ chatId: 'XLat', messages: [{ id: 'b', role: 'user', text: 'ola' }] }),
          /resposta enlatada/);
      } finally { global.fetch = realText; }
    });
    await atest('ghost: resposta rápida LEGÍTIMA não é bloqueada pela guarda', async () => {
      const realText = global.fetch;
      global.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ content: [{ type: 'text', text: 'Olá! Aqui é da LED COLLOR, tudo bem?' }] }) });
      try {
        const r = await ghost2.createReply({ chatId: 'XOk', messages: [{ id: 'c', role: 'user', text: 'ola' }] });
        assert.ok(r.reply.includes('LED COLLOR'));
      } finally { global.fetch = realText; }
    });
    await atest('ghost: ANTI-BURRO — 502 duas vezes e depois sucesso: resolve com 3 chamadas', async () => {
      const realText = global.fetch;
      let calls = 0;
      global.fetch = async () => {
        calls++;
        if (calls <= 2) return { ok: false, status: 502, headers: { get: () => 'text/html' }, text: async () => '<html>Bad Gateway</html>' };
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ content: [{ type: 'text', text: 'Agora foi!' }] }) };
      };
      try {
        const r = await ghost2.createReply({ chatId: 'XRetry', messages: [{ id: 'r9', role: 'user', text: 'ola' }] });
        assert.strictEqual(r.reply, 'Agora foi!');
        assert.strictEqual(calls, 3);
      } finally { global.fetch = realText; }
    });
    await atest('ghost: ANTI-BURRO — resposta enlatada duas vezes e depois modelo real: resolve', async () => {
      const realText = global.fetch;
      let calls = 0;
      const retries = [];
      global.fetch = async () => {
        calls++;
        if (calls <= 2) return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ content: [{ type: 'text', text: 'Olá! Sou o Claude Opus 5.5. Como posso ajudar?' }] }) };
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ content: [{ type: 'text', text: 'Olá! Aqui é da LED COLLOR.' }] }) };
      };
      try {
        const r = await ghost2.createReply({
          chatId: 'XLat2', messages: [{ id: 'l2', role: 'user', text: 'ola' }],
          onRetry: (n, delayMs) => retries.push({ n, delayMs })
        });
        assert.ok(r.reply.includes('LED COLLOR'));
        assert.strictEqual(calls, 3);
        assert.strictEqual(retries.length, 2, 'onRetry deve disparar a cada tentativa descartada');
        assert.strictEqual(retries[0].n, 1);
      } finally { global.fetch = realText; }
    });
    await atest('ghost: erro PERMANENTE (401) não tem retry — 1 chamada só', async () => {
      const realText = global.fetch;
      let calls = 0;
      global.fetch = async () => {
        calls++;
        return { ok: false, status: 401, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ error: { message: 'bad key' } }) };
      };
      try {
        await assert.rejects(() => ghost2.createReply({ chatId: 'X401', messages: [{ id: 'k1', role: 'user', text: 'ola' }] }), /Chave Ghost recusada/);
        assert.strictEqual(calls, 1);
      } finally { global.fetch = realText; }
    });
    await atest('ghost: mensagens curtas do cliente ganham contexto anexado (contorno do enlatado)', async () => {
      const msgsS = [{ id: 's1', role: 'user', text: 'oi' }];
      await ghost2.capture('Curta', msgsS); // como o app faz antes de gerar
      await ghost2.createReply({ chatId: 'Curta', messages: msgsS });
      const lastUser = [...captured.body.messages].reverse().find(m => m.role === 'user');
      const txt = Array.isArray(lastUser.content) ? lastUser.content.map(b => b.text || '').join('') : String(lastUser.content);
      assert.ok(txt.includes('Contexto interno do atendimento'), 'mensagem curta deve carregar contexto anexado');
      assert.ok(/\boi\b/.test(txt), 'texto original preservado');
      // Não existe histórico local que possa ser contaminado pelo anexo:
      const hist = ghost2.getChatData('Curta').history;
      assert.strictEqual(hist.length, 0, 'contexto não é persistido localmente');
    });
    await atest('ghost: contexto é somente a conversa carregada', async () => {
      const msgsR = [
        { id: 'r1', role: 'user', text: 'cliente antigo chato' },
        { id: 'r2', role: 'assistant', text: 'resposta antiga' }
      ];
      await ghost2.capture('Reset Chat', msgsR);
      const r = await ghost2.resetChat('Reset Chat', ['r1', 'r2']);
      assert.strictEqual(r.cleared, true);
      assert.strictEqual(r.cutoffCount, 2);
      assert.strictEqual(ghost2.getChatData('Reset Chat').history.length, 0);
      assert.deepStrictEqual(ghost2.getChatData('Reset Chat').cutoffIds, ['r1', 'r2']);
      const capturedAfterReset = await ghost2.capture('Reset Chat', [...msgsR, { id: 'r3', role: 'user', text: 'nova' }]);
      assert.strictEqual(capturedAfterReset.count, 1, 'corte protege mensagens antigas e aceita a nova');
      // Somente as mensagens passadas pelo DOM atual entram na requisição.
      const novo = [{ id: 'r3', role: 'user', text: 'bom dia, quero um orçamento' }];
      await ghost2.createReply({ chatId: 'Reset Chat', messages: novo });
      const lastUser = [...captured.body.messages].reverse().find(m => m.role === 'user');
      assert.ok(String(lastUser.content).includes('orçamento') || (Array.isArray(lastUser.content) && lastUser.content.some(b => (b.text || '').includes('orçamento'))));
      const sysOk = captured.body.messages.filter(m => m.role === 'user').some(m => JSON.stringify(m).includes('cliente antigo chato'));
      assert.strictEqual(sysOk, false, 'mensagem fora do DOM não deve chegar ao modelo');
    });
  } finally {
    global.fetch = realFetch;
  }

  fs.rmSync(storeDir, { recursive: true, force: true });
  console.log('\nResultado: ' + passed + ' ok, ' + failed + ' falha(s)');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('ERRO FATAL:', e); process.exit(1); });
