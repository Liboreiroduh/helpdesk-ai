# Plano de desenvolvimento — Helpdesk AI (protótipo comunitário)

Documento histórico de desenvolvimento; pode não refletir todas as mudanças posteriores. Consulte o README para o estado público atual do protótipo.

## 1. Fase 1 — Base do aplicativo (CONCLUÍDA)

Já existe código funcional neste repositório:

- **Electron** (exatamente 45.0.0) — execução local, sem VPS.
- **WhatsApp Web** em `WebContentsView` isolado (`contextIsolation`, `sandbox`, sem Node).
- **Sessão persistente** na partição `persist:whatsapp` — QR só na primeira vez.
- **Disfarce de navegador**: UA de Chrome + Client Hints (ver seção 2).
- **Retry de carga** automático em `did-fail-load` (até 5 tentativas) e recarga em `render-process-gone`.
- **Bandeja do sistema**: fechar minimiza; "Sair" encerra de verdade.
- **Auto-launch** opcional ("Iniciar com o Windows") persistido.
- **JsonStore atômico** (temp + rename) em `userData/data.json` no perfil local do Electron, exposto ao painel via IPC.
- **Painel local** (`ui/`) com status ao vivo, recarregar WhatsApp, limpar cache e DevTools de diagnóstico.
- **Instância única** (`requestSingleInstanceLock`).

## 2. Correção do aviso do navegador (aplicada em 26/10/2026)

O WhatsApp Web detecta o navegador por três vias — header `User-Agent`, Client Hints HTTP (`Sec-CH-UA*`) e JavaScript (`navigator.userAgentData`). As três camadas estão cobertas:

1. **UA global** — `app.userAgentFallback = chromeUA()` no arranque, antes de `whenReady()` (cobre service workers e qualquer request).
2. **Client Hints HTTP** — na sessão `persist:whatsapp`: `setUserAgent(chromeUA())` + `webRequest.onBeforeSendHeaders` em `*://*.whatsapp.com/*` sobrescrevendo `User-Agent`, `Sec-CH-UA` (brands GREASE no formato oficial, derivadas da versão do Chromium embutido), `Sec-CH-UA-Mobile: ?0` e `Sec-CH-UA-Platform: "Windows"`.
3. **Client Hints JS** — script idempotente no main world (aplicado em `dom-ready` e `did-finish-load`) que define `navigator.userAgentData` (brands, `mobile:false`, `platform:'Windows'`, `getHighEntropyValues`) e reforça `navigator.userAgent`/`appVersion`.

**Botão "Atualizar cache do WhatsApp (mantém sessão)"** (IPC `wa:refreshCache`): executa `clearCache()` + `clearStorageData({ serviceworkers, cachestorage, shadercache })` na sessão e recarrega a view — **nunca** toca em `cookies`, `localstorage` ou `indexdb`, portanto não desloga. Serve para eliminar service worker/cache de execuções antigas que possam ter gravado o UA antigo.

## 3. Fase 2 — Migrar módulos da extensão (CONCLUÍDA no código)

A extensão Chrome (`sdr_ia_whatsapp_prototipo_v0.2`, v1.3.0) permanece intocada como referência funcional. O que existe no repositório:

- **Motor IA** — `ghost.js` (módulo Node no main process, sem CORS): `callModel`/`createReply` portados 1:1 (3 formatos de API, continuidade, merge histórico+janela visível, erros amigáveis 401/402/403/408/429/5xx/timeout 45 s), `chrome.storage` → JsonStore, chave nunca exposta ao painel (máscara `gcli_••••`) nem em logs.
- **Camada WhatsApp** — `wa/adapter.js`: porte de `content.js` como script injetado no MUNDO ISOLADO do `WebContentsView` (reinjeção idempotente em `dom-ready`/`did-navigate`/`did-finish-load`): leitura multi-estratégia, envio multi-estratégia (insert/paste → botão → Enter → confirmação por histórico, nunca reenvio cego), navegação receptiva por não lidas (marcador + filtro), fila serial com cooldown 35 s no main.
- **Painel** — abas Status | Conversas | Prompt | Config: teste de conexão real, treinamento versionado com restauração, modos por conversa (IA/Humano/Copiloto + global), sugestões de copiloto com autorização humana, pausa global.
- **Visão v1 (imagens)** — `getLatestImage()` no adaptador (canvas 896 px, JPEG 0.8, ≤700 KB, melhor esforço) + anexo à última mensagem do cliente no `createReply`. Correção de um bug da própria extensão: lá o `background.js` ignorava o `payload.image` (a imagem era extraída e descartada); no app ela chega ao modelo.
- **Guarda pós-geração (porte do `generate` automático)** — se outra mensagem chegar durante a geração, o envio automático é cancelado e a resposta vira sugestão pendente com aviso amarelo para revisão humana.

Importação das configurações reais (chave e prompt): pelas abas Config e Prompt, uma única vez — ficam salvas no JsonStore local. Endpoint/modelo/formato já nascem com o perfil real da extensão; a chave nunca recebe valor de exemplo. Nada é sobrescrito automaticamente.

Testes (26/10/2026): `node tests/smoke_ghost.js` — 17/17 offline (defaults, validações, máscara da chave, versionamento, dedupe, anexo de imagem no corpo anthropic, continuidade, requireInbound, gating do modo auto, teste de conexão) + sintaxe do script injetado. Boot real: sem exceções, adaptador injetado, polling estável. **Pendente de validação ao vivo pelo usuário** (com WhatsApp logado e chave real): resposta automática, copiloto, visão de imagens e persistência dos modos entre reinicializações.

## 4. Fase 3 — Modos IA / Humano / Copiloto por conversa

Parcialmente entregue junto com a Fase 2: `modoPorConversa ∈ {auto, humano, copiloto}` já existe, persiste no store, isolar conversas (troca de modo não afeta outras), assumir "humano" cancela geração pendente e descarta envios automáticos daquela conversa, e envio humano manual rebaixa a conversa para "humano" automaticamente.

Pendente da Fase 3: **identificação robusta da conversa** — hoje o id ainda é o nome exibido (como na extensão); migrar para identificador estável interno do WhatsApp e validar em produção os três modos com conversas simultâneas.

## 5. Fase 4 — Integração Bitrix24

Pesquisa concluída (webhook de entrada, `crm.deal.update`/`crm.item.update`, `findbycomm`, `timeline.comment.add`). O Electron elimina a questão de CORS (chamadas via Node no main process).

## 6. Fase 5 — Fila de atendimento, resumos e transferências

Novo (nada existe na extensão).

## Estado público do protótipo

Este documento registra decisões tomadas durante o desenvolvimento e pode não refletir o código atual. O instalador Windows é configurado por electron-builder (`npm run dist:win`), mas cada distribuição precisa de testes próprios. Os testes automatizados são offline; respostas, sessão, integração ao vivo, suporte e compatibilidade futura não são garantidos.

Consulte o [README](../README.md) para instruções atuais, limitações e avisos de segurança.

Fase 1 (base):

- [ ] App abre com painel + WhatsApp Web carregado (validar visualmente).
- [ ] Login via QR uma única vez; reabrir sem QR (sessão persistida).
- [ ] Fechar para bandeja e reabrir pelo ícone.
- [ ] "Iniciar com o Windows" persiste.
- [ ] Falha de rede recupera com recarga automática (testar desligando a internet).

Correção do navegador (desta versão v2):

- [ ] WhatsApp Web não exibe aviso de "atualize seu navegador/Chrome".
- [ ] DevTools (diagnóstico): `navigator.userAgent` sem "Electron"; `navigator.userAgentData.brands` anuncia Chrome.
- [ ] "Atualizar cache do WhatsApp (mantém sessão)" limpa cache sem deslogar.

Fase 2 (migração da IA — validação ao vivo):

- [ ] Chave Ghost colada uma vez na aba Config persiste entre reinicializações; teste de conexão OK.
- [ ] Prompt de treinamento colado/salvo na aba Prompt; salvar cria versão e permite restaurar.
- [ ] No modo automático, mensagem nova de cliente recebe resposta da IA confirmada no histórico (sem duplicar).
- [ ] No modo copiloto, a resposta aparece como sugestão e só sai após "Autorizar envio".
- [ ] Imagem enviada pelo cliente influencia a resposta (visão v1).
- [ ] Assumir "Humano" numa conversa suspende a IA somente nela; o restante continua.
- [ ] `node tests/smoke_ghost.js` passa 17/17.
