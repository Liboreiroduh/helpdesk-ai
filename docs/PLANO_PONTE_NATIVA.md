# Plano histórico de integração — WhatsApp Web (protótipo)

Documento histórico de investigação, sujeito a desatualização. O código depende de estruturas privadas do WhatsApp Web, não de uma API pública estável; não use estas observações como garantia de compatibilidade.

---

## 1. Observações de arquitetura no momento da investigação (não garantidas)

### 1.1 Como o Electron carrega o WhatsApp Web
- `main.js` cria `WebContentsView` com partição `persist:whatsapp` (`createWhatsAppView`), sandbox ativo, UA/Client-Hints de Chrome.
- O app injeta `wa/adapter.js` no mundo isolado para interagir com elementos visíveis e tenta usar `wa/internals.js` no contexto da página para leitura. As duas rotas dependem de detalhes internos/visuais sujeitos a mudança.
- Painel (`ui/`) fala com o main por IPC (`preload.js` contextBridge; handlers em `main.js` validam origem `isPanelSender`).
- Estado local: JsonStore (`userData/data.json`, no perfil local do Electron), com configuração Ghost, preferências, conversas exibidas e sugestões. Não compartilhe esse arquivo: pode conter credenciais e dados locais.

### 1.2 Detecção atual de mensagens/contatos (o ponto que quebra)
- A versão atual combina polling da interface e tentativa de leitura local; o método pode deixar de funcionar após mudanças do WhatsApp Web. A identificação exibida não é garantia de um ID permanente de conversa.
- Durante o desenvolvimento foram observadas mudanças de DOM que afetaram a leitura em uma build; essas observações podem estar desatualizadas.
- O fallback visual é instável por natureza, pois a interface pertence a um serviço de terceiros.

### 1.3 Botão "Apagar conversa" atual (auditoria)
- IPC `chats:reset` → adaptador DOM `deleteChat` (menu ⋮ → "Apagar conversa" → confirma "Apagar") + `ghost.resetChat` (memória IA) + reload da view (ressincronia).
- A ação mistura reset local de memória/corte e tentativa de exclusão da conversa no WhatsApp Web. É destrutiva e depende da interface atual; confirme o diálogo cuidadosamente.

### 1.4 Observações históricas de uma build durante o desenvolvimento
| Rota | Estado nesta build (out/2026) | Evidência |
|---|---|---|
| `window.webpackChunk…` (rota observada em ferramentas comunitárias) | indisponível na build testada naquele momento | pode variar por versão; não é interface pública |
| React fiber (`__reactFiber$` nos nós DOM) | encontrado parcialmente numa build específica | não é API pública; detalhes mudam entre releases |
| IndexedDB local do WhatsApp Web | observado em uma build durante o desenvolvimento; não é API pública nem compatibilidade garantida | os nomes e formatos dos stores podem mudar a qualquer momento |
| wa-js (estudo pendente) | Mecanismo histórico = push no `webpackChunk` (mesma rota morta aqui); confirmar versão atual | github search sem acesso direto; item aberto |

**Exemplo sintético do formato de registro (identificadores fictícios):**
```json
{"id":"true_<chatWid>_<messageId>","internalId":"<chatWid>_<messageId>_m",
 "rowId":123456,"type":"e2e_notification","subtype":"encrypt","t":1788993019,"from":"<senderId>"}
```

---

## 2. Modelo de dados observado na investigação (não é API pública)

Mapeamento aproximado observado em uma build; nomes e formatos podem mudar sem aviso:

| Contrato | Origem observada | Observação |
|---|---|---|
| `messageId` | `id` (serializado `true_/false_<wid>`) | id único e estável |
| `chatId` | parte do `id` após o prefixo (`<chatWid>_…`) | **NÃO usar telefone como id universal**; usar o wid real (LID ou jid). `lid-pn-mapping` disponível para exibição |
| `direction`/`fromMe` | prefixo `true_` = nosso envio; `false_` = cliente | |
| `body` | `body` (mensagens `type:"chat"`) | tipos de mídia: marcadores + metadados |
| `type` | `type` (`chat`, `image`, `ptt`…) | normalizar para {text,image,audio,system,other} |
| `timestamp` | `t` (unix seg) | |
| `rowId` | `rowId` | **watermark de sincronização** (cursor incremental) |

Exemplo de nomes de funções propostos durante o desenvolvimento (não implementados como API pública):
`getConnectionState() · getChats() · getChat(id) · getMessages(id, {after}) · getContact(id) · subscribeToMessages(cb) · sendText(id, text) · clearChatHistory(id) · deleteChat(id) · markChatRead(id)` — cada um devolve `{status, data|reason}` verificável. **Proibido:** atalhos por coordenada, texto de botão ou posição; escrever no IndexedDB; interceptar credenciais/criptografia.

---

## 3. Ideias históricas de desenvolvimento (não são roadmap confirmado)

Os itens abaixo registram hipóteses e planos antigos, não garantem que a funcionalidade exista nem que seja apropriado depender de APIs privadas.

**P0 — Adaptador de leitura via IndexedDB (`IdbAdapter v1`) — ideia da época**
1. `wa/bridge.js` (novo, main-world, junto ao internals): leitura somente-leitura dos stores `chat`, `contact`, `message`; cursor por `rowId` para watermark incremental; `subscribeToMessages` = poll 2–3 s do watermark (barato: cursor reverso até watermark).
2. Modo *backfill*: na primeira leitura de um chat, define watermark SEM disparar atendimento (mensagens antigas não geram resposta); idempotência por `messageId` (processados conhecidos em ring-buffer por chat).
3. `main.js` troca a recepção para a ponte (processBridgeItem já existe); leitura DOM **desligada** quando a ponte responde (não fica pulando conversa na tela).
4. **Critério P0:** mensagem nova → `nova-mensagem` com chatId real, sem depender da conversa aberta; reboot mantém; nenhum evento antigo recria memória (watermark + cutoffIds existentes).

**P1 — Ideia antiga de separação de operações**
1. `sessionEpoch` por conversa no store (contador monotônico); `ghost.resetChat` incrementa; eventos/mensagens com epoch menor são descartados (proteção anti-reidratação).
2. Painel: botões distintos — **A. "Reiniciar memória da IA"** (local, imediato, epoch++); **B. "Limpar histórico"** (programático, exige confirmação explícita; desabilitado com aviso até existir função interna comprovada); **C. "Excluir conversa"** (destrutivo, confirmação específica; idem B). A automação visual de exclusão atual é **removida** (não fica como fallback silencioso).
3. Humano assumiu: mensagem `fromMe` fora dos ecos da ponte → modo humano (já implementado; migrar para id real).
4. **Critério P1:** testes 3, 4 e 6 da seção 8 passando; nenhuma limpeza afeta outra conversa.

**P2 — Envio programático**
1. Continuar a caça aos módulos internos: varredura fiber a partir de nó de MENSAGEM real (props dos componentes carregam o modelo), `__reactContainer$` do body, portais; estudar wa-js atual (rota deles nesta build).
2. Se encontrado: `sendText` interno + confirmação pelo eco (`messageId` nosso); adaptador versionado `InternalSendAdapter v1`.
3. Até lá: envio permanece no composer DOM atual, **declarado como fallback provisório** (nada silencioso; painel mostra o modo em uso).
4. **Critério P2:** envio confirmado por estado interno (não por bolha na tela) em conversa não aberta.

**P3 — Estado de conexão e degradação explícita**
1. `getConnectionState` via stores (`wawc/user`, `conn`) + watchdog de saúde da ponte; mudança interna detectada → funcionalidade afetada **desabilitada com aviso claro** (nunca clique aleatório).
2. Teste 7 (mudança de módulos) monitorado por probe diário automatizado.
5. **Critérios finais (seção 9 da missão):** operação executada pela camada programática com status verificável; histórico certo limpo; outra conversa intacta; IA retoma sem contexto antigo (epoch); funciona após reiniciar o Electron.

---

## 4. Casos de teste sugeridos (não validados ao vivo)

| # | Teste | Como |
|---|---|---|
| 1 | Receber mensagem e identificar o chat | mock de registros IDB → bridge → chatId real |
| 2 | Remetente/direção/conteúdo/timestamp | mock com `true_/false_`, tipos variados |
| 3 | Reset de memória de UMA conversa | ghost.resetChat + epoch; outras intactas |
| 4 | Mensagens antigas não recriam histórico apagado | backfill + cutoffIds + epoch |
| 5 | Conexão viva após reset | bridge probe contínuo |
| 6 | Atendimento humano preservado | fromMe sem eco → modo humano |
| 7 | Mudança/indisponibilidade de módulo interno | probe de schema (stores/índices esperados) |
| 8 | Sem execução duplicada | idempotência por messageId + fila |

Mock primeiro (fixtures de stores), depois validação na sessão de teste **sem excluir conversas reais**.

## 5. Considerações de segurança e privacidade
- Sem execução de comandos vindos de mensagens; IPC só do painel autorizado (`isPanelSender`) com validação de argumentos; IDB **somente leitura**; sem logs de token/sessão; sem tocar em autenticação/criptografia; operações incompatíveis → desabilitadas com aviso.
