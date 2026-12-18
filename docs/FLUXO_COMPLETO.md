# FLUXO COMPLETO — Helpdesk AI (protótipo comunitário)

Mapa integral do programa Electron, ponta a ponta, com os defeitos encontrados na revisão total (e seus estados). Este documento é a referência para qualquer mudança futura.

---

## 1. ARRANQUE
1. `main.js` — lock de instância única → `app.whenReady` → JsonStore (`userData/data.json`, no perfil local do Electron) → `createGhost(store)` (motor IA: config/prompt/histórico/cutoff) → `createWindow()` (painel `ui/panel.html` + preload `contextBridge`) → `createWhatsAppView()` (WebContentsView, partição `persist:whatsapp`, sandbox) → tray → `setInterval(pollTick, 2500)`.
2. Na view do WhatsApp são injetados um adaptador DOM isolado (`wa/adapter.js`) e uma ponte de leitura (`wa/internals.js`). Esses mecanismos dependem de detalhes internos do WhatsApp Web e podem parar de funcionar quando o serviço mudar.
3. Logs da página (`[led-bridge]`) chegam ao `logs/app.out.log` via `console-message`.

## 2. RECEPÇÃO (prioridade: ponte; DOM é fallback)
- **Ponte de leitura (protótipo):** tenta observar novos registros do armazenamento local usado pelo WhatsApp Web; esse formato é interno, não documentado como API pública e pode mudar. O app usa um watermark e deduplicação em memória para reduzir reprocessamentos; não é uma garantia contra perda ou repetição de mensagens.
- **Fallback DOM:** leitura da conversa aberta + navegação por não lidas (dormante quando a ponte responde).
- `processBridgeItem(it)` → registra conversa → evento `nova-mensagem` → debounce para agrupar mensagens próximas antes de gerar uma resposta.

## 3. GERAÇÃO (Ghost)
- `scheduleReply(chatId, expectedId, triggerMsg)` após silêncio + **tempo de leitura humana** (texto 12–34 ms/char; áudio = duração real; imagem +6–13 s; variação aleatória em tudo).
- Semáforo: máx 3 gerações simultâneas (fila para os demais clientes).
- `ghost.createReply`: merge histórico+janela viva (cutoff filtrado), continuidade (só é "em andamento" se a IA JÁ respondeu antes), **mensagem curta <40 chars ganha contexto anexado** (contorno do enlatado do gateway), anti-enlatado (resposta instantânea + autopresentação = bloqueada), retry 4× (3/8/15 s) em falhas transitórias, **persistência universal**: falha final transitória regenera a cada 30 s para sempre.
- **Guarda pós-geração:** a última mensagem **COM TEXTO** do cliente deve continuar sendo a que disparou (`expectedId`). Registros de sistema (protocolo/e2e, sem texto) NÃO contam como mudança — [defeito B, corrigido].
- Se a conversa mudou → resposta vira sugestão para revisão humana (nunca enviada às cegas).

## 4. ENVIO (fila serial justa)
- `enqueueSend` → fila: primeiro job **pronto** (cooldown 35 s POR cliente não bloqueia os outros), gap global 3–8 s, **simulação de digitação** (3–7 s + 35–80 ms/char; o cliente vê "digitando…").
- **Envio interno (quando descoberto):** `bridge.sendText` — retorno da função = confirmação. Hoje: `canSend=false` (webpack removido pelo WhatsApp; caça continua).
- **Envio DOM (fallback ativo):** tradução **id real → nome exibido** → abrir conversa → inserir rascunho → tempo de digitação → clicar/Enter → confirmação por histórico OU **campo esvaziado** (o WhatsApp sempre limpa o composer quando aceita) — nunca reenvia às cegas.
- `lastSentAt`/`lastMsg` registrados no **id real**.

## 5. ECO DE SAÍDA (a peça que matava o sistema — defeito A, corrigido)
Toda mensagem enviada (nossa) volta pelo banco como `fromMe`. Regras:
1. `lastSendIds` (envio interno) → eco nosso.
2. **corpo == lastMsg E envio confirmado há <3 min → eco nosso.**
3. Só o que sobra é **envio humano real** → conversa vira modo `humano` (IA suspensa NAQUELA conversa).
> Antes da correção, a PRÓPRIA RESPOSTA DA IA era lida como "humano assumiu" → a conversa morria após a primeira resposta ("funcionava no começo e parava").

## 6. MODOS / OPERAÇÕES
- Por conversa: `auto | humano | copiloto | (global)`; global exige chave testada + prompt salvo. Pausa global no tray/painel.
- **Botão "Apagar conversa"** combina a limpeza/corte local da IA com uma tentativa de excluir a conversa no WhatsApp Web. É uma ação destrutiva, iniciada manualmente, e depende dos seletores e diálogos atuais do serviço; valide a confirmação na interface antes de usar.
- Históricos antigos por NOME ficam órfãos (memória preservada, sem uso); conversas novas usam id real.

## 7. PAINEL / DIAGNÓSTICO
- Abas Status/Conversas/Prompt/Config; card **Atividade da IA** (pipeline auditável); **Mapear interface** (DOM + sonda da exclusão + mensagens que o adaptador vê); heartbeat da ponte no log a cada ~1 min (`chatsLidos`, `direto`, `wmDropped`).

---

## Histórico de defeitos encontrados durante o desenvolvimento (28/10)
| # | Defeito | Efeito | Estado |
|---|---|---|---|
| A | Eco da própria resposta lido como envio humano | IA suspensa na conversa após a 1ª resposta — "funcionava e parou" | **CORRIGIDO** |
| B | Guarda pós-geração estragava com registros de sistema sem texto | Resposta certa descartada ("conversa mudou") | **CORRIGIDO** |
| C | Watermark usava relógio LOCAL (adiantado) | Mensagem nova engolida para sempre ("recebeu e não fez nada") | **CORRIGIDO** |
| D | Apagar conversa enviava id real ao caminho DOM (que usa nome) | Exclusão sempre falhava com ponte ativa | **CORRIGIDO** |
| E | Definições duplicadas no script da ponte (webpack velho sombreava IDB) | chats()/recent() sempre vazio | **CORRIGIDO** (28/10 manhã) |
| F | Envio interno indisponível (webpack removido pelo WhatsApp out/2026) | Envio usa composer (fallback declarado) | ABERTO — P2 (caça módulos/wa-js) |
| G | Visão (imagem para a IA) no modo ponte | Imagem não anexada (DOM extrator exige conversa aberta) | ABERTO — P2/P3 |

## Testes automatizados
`npm test` — verificações offline do motor Ghost, adaptador, ponte, persistência local e invariantes de reset. Isso não substitui validação supervisionada com uma conta de teste do WhatsApp.
