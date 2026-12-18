# Helpdesk AI — protótipo comunitário

**Status: protótipo experimental, compartilhado para estudo e colaboração. Não é um produto estável nem uma integração oficial do WhatsApp.**

Aplicativo desktop local feito com Electron que incorpora o WhatsApp Web e oferece um painel de atendimento assistido por IA (Ghost), incluindo modo Copiloto, modo Automático, prompt configurável e pausa global.

> Use por sua conta e risco. O WhatsApp Web é um serviço de terceiros e pode mudar sem aviso; a integração pode parar de funcionar. Automação pode contrariar regras do serviço ou levar a limitações/bloqueios de conta. Comece no modo Copiloto, supervisione cada sugestão e não use contas ou conversas de produção sem uma avaliação própria.

## O que está implementado

- Aplicativo desktop local para Windows usando Electron.
- WhatsApp Web em uma janela isolada, com sessão persistente local.
- Painel com abas Status, Conversas, Prompt e Config.
- Integração com API Ghost configurada pela pessoa que executa o app.
- Modos Copiloto e Automático, pausa global, modos por conversa e confirmação de envio.
- Instalador Windows NSIS com atalhos no Desktop e no Menu Iniciar.

## Estado e limitações

- É um protótipo comunitário; não há garantia de disponibilidade, segurança para uso comercial, suporte, atualização contínua ou compatibilidade com futuras versões do WhatsApp Web.
- Testes automatizados são offline. Eles não provam o funcionamento ao vivo com uma conta WhatsApp ou uma chave Ghost real. Consulte também [a nota para a comunidade](docs/PROTOTIPO_COMUNITARIO.md).
- A ponte e o adaptador dependem de estruturas internas e do DOM do WhatsApp Web, que podem mudar.
- Algumas funções ainda estão incompletas; Bitrix24 e fila SDR não estão implementados.
- A ação **Apagar conversa** pode excluir a conversa no próprio WhatsApp, além de limpar o corte/memória local da IA. Revise cuidadosamente a confirmação antes de usar.
- Não é um cliente WhatsApp independente: a interface e a sessão dependem do WhatsApp Web.

## Requisitos

- Windows 10/11 x64 para o instalador pronto.
- Para desenvolvimento: Node.js e npm compatíveis com as dependências Electron deste repositório.
- Acesso ao WhatsApp Web e uma chave Ghost própria para os recursos de IA.

## Executar em desenvolvimento

```sh
npm ci
npm test
npm start
```

Se o ambiente bloquear o script pós-instalação do Electron, permita o script do pacote conforme a política local e instale novamente as dependências. Não execute scripts de dependências sem revisar as configurações de segurança do seu ambiente.

## Construir o instalador Windows

Em Windows x64:

```sh
npm ci
npm test
npm run dist:win
```

O instalador será criado em `release-installer/Helpdesk-AI-Setup-0.2.0.exe`. A instalação é por usuário e cria atalhos no Desktop e no Menu Iniciar. O `.exe` distribuído como release pode não ter assinatura digital; o Windows pode exibir um aviso de editor desconhecido.

## Primeiro uso e dados locais

1. Instale e abra o app.
2. Conecte o WhatsApp pelo QR code. A sessão é mantida localmente entre execuções.
3. Na aba Config, forneça sua própria chave Ghost e teste a conexão.
4. Na aba Prompt, configure e salve seu prompt.
5. Comece no modo Copiloto e confira as sugestões antes de autorizar envios.

A chave, prompt, preferências e outros dados do app ficam no diretório `userData` do Electron no perfil local do Windows; a sessão do WhatsApp fica em armazenamento persistente local. Esses dados **não** estão dentro do instalador nem são enviados ao repositório. Não compartilhe a pasta de dados, arquivos de sessão, logs ou capturas de tela que possam conter conversas ou credenciais. Faça backup antes de desinstalar, trocar de versão ou migrar de computador.

## Testes

```sh
npm test
```

Os testes são de fumaça offline para regras do motor, adaptador, ponte e persistência. Eles não substituem validação supervisionada com contas de teste.

## Segurança e privacidade

- Nunca coloque chaves API, cookies, tokens, números de telefone, dados de clientes ou arquivos `userData` em issues, pull requests ou commits.
- Use contas e dados de teste; mantenha o modo Copiloto até concluir sua própria validação.
- O app lê a interface e usa mecanismos internos do WhatsApp Web para detectar mensagens. Entenda os riscos para privacidade, segurança e termos do serviço antes de executar.
- Para relatar vulnerabilidades, não publique segredos nem dados pessoais em uma issue pública; entre em contato com a pessoa mantenedora pelo perfil do GitHub.

## Como contribuir

Issues e pull requests são bem-vindos. Descreva versões do Windows/Electron, passos para reproduzir e logs sanitizados. Remova nomes, telefones, IDs de conversa, caminhos locais, chaves e qualquer conteúdo de cliente antes de compartilhar.

## Licença

Este projeto é disponibilizado sob a licença MIT. Consulte [LICENSE](LICENSE). Componentes de terceiros mantêm suas próprias licenças e termos. A licença do código deste protótipo não concede direitos sobre WhatsApp, Ghost ou outros serviços e marcas.
