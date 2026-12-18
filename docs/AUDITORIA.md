# Auditoria histórica — protótipo Helpdesk AI

Este documento é um resumo de engenharia feito durante o desenvolvimento e pode não corresponder à versão atual. Não é certificação de segurança nem garantia de funcionamento. Consulte o [README](../README.md) para avisos atuais.

## Arquitetura resumida

- Electron hospeda um painel local e uma janela `WebContentsView` com WhatsApp Web.
- O painel usa `contextBridge`/IPC; o conteúdo web é isolado e não recebe acesso Node.
- A IA Ghost e as configurações são executadas/armazenadas localmente; as chaves e a sessão não devem ser compartilhadas.
- A integração depende de DOM e de estruturas internas do WhatsApp Web, não de uma API pública estável.

## Riscos observados

1. Mudanças no DOM ou no armazenamento interno do WhatsApp Web podem interromper leitura, navegação ou envio.
2. Sessão, configuração, prompt e dados de conversas ficam no perfil local do Electron; proteja esse diretório e faça backup por conta própria.
3. Uma falha de confirmação de envio pode deixar o resultado incerto. Confira no WhatsApp antes de tentar novamente para evitar duplicação.
4. O botão **Apagar conversa** combina limpeza local de memória/corte com uma tentativa de exclusão da conversa real no WhatsApp Web. Confirme cuidadosamente antes de usar.
5. Testes automatizados são offline e não substituem validação supervisionada com contas de teste.

## Registro histórico

Durante o desenvolvimento foram adicionados isolamento por sandbox, validação de origem dos IPCs, sessão persistente, recarga após falhas e atualização seletiva de cache. Esses registros descrevem decisões de implementação da época; não constituem auditoria independente nem promessa de que o WhatsApp Web seguirá compatível.
