# Pendências do ZapFood

## 1. Renovação automática de token (não depender de refazer a cada 60 dias)

**Problema:** nas contas conectadas manualmente (token gerado no Graph Explorer e trocado por token longo no `embeddedSignup`), o token dura cerca de 60 dias. Quando expira, os envios falham com erro de token e alguém precisa colocar um novo à mão.

**Contas afetadas (conectadas manualmente):**
- Alex Furtado (Grano & Afecto) — conectado em dez/2026
- Roda Pizza Araldi — a conectar
- Forest Burger (troca para o +55 47 9134-5493, WABA 452853627911827) — trocado em 10/12/2026; token vence por volta de 08/02/2027

**Ideias para resolver (escolher uma):**
1. Usar token de **usuário do sistema** (Gerenciador de Negócios → Configurações do negócio → Usuários do sistema), gerado **sem expiração**, com acesso à WABA do cliente. Nenhuma renovação necessária. Exige ser administrador do negócio.
2. Aviso automático no ZapFood quando o token estiver perto de vencer (ex.: checar `debug_token` da Meta e mostrar alerta no dashboard 7 dias antes).
3. Botão "Atualizar token" na tela Conectar WhatsApp, usando a rota `updateWabaToken` que já existe no `metaController.js` (conferir se já há botão na interface).
4. Corrigir o popup do Embedded Signup (FB.login) para o cadastro automático voltar a funcionar e gerar o token de negócio.

**Sintoma quando vencer:** erro (#190) / "token expirado" no envio de teste ou de campanha.

## 1b. Coexistência (número no app do celular + ZapFood ao mesmo tempo)

**Contexto:** a maioria dos restaurantes usa o número do dia a dia só no aplicativo WhatsApp Business. Registrar via `/register` tira o número do app, então não serve. Caso Forest (+55 47 9134-5493): envio de teste deu erro #133010 (número não registrado na Cloud API); conta já trocada no ZapFood, mas **não disparar** até resolver.

**O que precisa ser desenvolvido:**
1. Embedded Signup com `featureType: whatsapp_business_app_onboarding` (cliente escaneia QR no celular). Exige o popup FB.login funcionando e a configuração de Embedded Signup no app Meta.
2. Webhook `smb_message_echoes` (mensagens enviadas pelo celular depois do cadastro) e `smb_app_state_sync` / histórico de contatos, tratados no `webhookController`, para a aba Conversas mostrar tudo.
3. Nunca chamar `/register` em número de coexistência; manter o número ativo no app.

**A verificar com a Meta:** disponibilidade no Brasil, requisitos de Tech Provider / revisão do app, e se um número que já está numa WABA pode entrar em coexistência ou precisa ser removido antes.

**Decisão (10/12/2026) para a Forest:** não misturar. Eles vão usar um **chip novo** só para o ZapFood (API oficial) e manter o +55 47 9134-5493 no aplicativo. Quando o chip novo estiver pronto: pegar Phone Number ID e WABA ID e refazer a troca com `replaceAccountId: c94357c6-e97f-423b-83e0-127bb028bf32` (mantém histórico). Até lá, a conta da Forest no ZapFood aponta para o +55 47 9134-5493, que NÃO envia pela API: não disparar.

## 2. Aviso na campanha sobre origem dos contatos
O alcance de "dias sem comprar" inclui clientes de todas as origens (importados + Multipedidos), enquanto o dashboard conta só Multipedidos. Avaliar um aviso "inclui clientes de todas as origens" na tela de campanha.

## 3. Faturamento parado no dashboard
Aguardando validar com os clientes quantos dias sem comprar devem contar como "parado" (sugestão: 16 a 60 dias), com ticket médio dos últimos 90 dias.

## 4. Faturamento semanal — RESOLVIDO (aguardando deploy e conferência)
Dashboard agora usa a tabela `CustomerOrder` (pedidos reais). Se a conta não tiver histórico de pedidos cobrindo os últimos 7 dias, cai para estimativa por cliente e sinaliza `fontePedidos: 'clientes'`. Faixas de dias, dashboard, campanhas e CRM usam a mesma regra (`src/utils/customerSegments.js`). Conferir com `node conferir-dashboard.js` depois do deploy.

## 5. Templates por WABA
Ao trocar de número para outra WABA (caso Forest), os templates da conta antiga não existem na nova. É preciso recriar e aprovar. Avaliar um recurso para reenviar os templates existentes para a WABA nova.

## 6. Varios numeros no mesmo WABA (12/12/2026)
- `wabaId` deixou de ser unico (schema + indice no banco de producao, projeto Supabase `segajnmtdlayrkzuvexc`, schema `zapcloud`).
- Roda Araldi (+55 47 6429-4671, phoneNumberId 1504940342695405) compartilha o WABA 1115333537712264 com a Araldi Pizzaria - Delivery. Conectada em 12/12/2026 via chamada manual. Token de ~60 dias: renovar por volta de 10/02/2027.
- Pendente: colar o webhook da Roda no painel do Multipedidos e testar envio.
- Alterar o banco: sempre no projeto `segajnmtdlayrkzuvexc` (o outro projeto Supabase `wkrhvhzifaqevdhijkwv` e antigo, nao e o de producao).

## 7. Conta duplicada "Forest Burger" (login do Murilo)
- Era recriada a cada deploy por um bloco de correcao no server.js (removido). Apagar a conta vazia "Forest Burger" (phoneNumberId 1274171199105136) no banco depois do deploy, confirmando antes que esta sem dados.
- [PENDENTE, BAIXA PRIORIDADE] Revogar o token antigo do Forest (numero antigo 1274171199105136): ele esta escrito no historico do git (commits antigos do server.js). Decidido em 12/12/2026 nao revogar agora; revogar se o repositorio for aberto a mais pessoas ou se houver suspeita de vazamento. Como: Facebook > Configuracoes > Integracoes comerciais > remover o app ZAP CLOUD (cuidado: invalida os tokens de todas as contas; renovar o token de cada uma depois).
- Senha do banco trocada e DATABASE_URL atualizada no Railway (12/12/2026). Conta duplicada "Forest Burger" apagada.

## 8. Automacoes (reativacao automatica etc.) - FAZER DEPOIS
Ideia vinda de um video sobre automacoes do iFood (fluxo "Recuperacao de carrinho": entrada -> filtro telefone -> cliente comprou? -> loja aberta? (se nao, esperar) -> enviar WhatsApp).
- Conceito: campanhas automaticas disparadas por evento, com condicoes e espera (nao precisa apertar "Disparar").
- Carrinho abandonado: depende do cardapio (Multipedidos/Brendi) enviar esse evento. NAO confirmado. Verificar antes.
- Automacoes possiveis com os dados atuais: reativacao automatica (X dias sem comprar), pos-compra (1-2 dias depois), segundo pedido (1 pedido ha 7-10 dias), boas-vindas ao primeiro pedido.
- Backend (etapa 1): tabelas `automations` (gatilho, condicoes e passos em JSON) e `automation_runs` (cliente, passo, proxima execucao); agendador a cada minuto; reaproveitar envio de template das campanhas e `src/utils/customerSegments.js`.
- Frontend (etapa 2): nova aba "Automacoes" no menu (entre Campanhas e Relatorio), cards com liga/desliga, enviadas, clientes que voltaram, receita recuperada, e config (dias, template, horario, limite de frequencia). No Dashboard, botao "Automatizar" ao lado de "Disparar" em Clientes dormindo/Acoes sugeridas, ja preenchido com a faixa.
- Fase 2 (depois): editor visual de blocos como o do video.
- Cuidados: sao mensagens de marketing (template aprovado + custo); limite de frequencia por cliente; opt-out; enviar so em horario comercial.

## 9. Forest Burger: troca para o numero novo (22/12/2026) - CONCLUIDA
- Conta ZapFood `c94357c6-e97f-423b-83e0-127bb028bf32` (login Murilo) agora usa o numero +55 47 6429-6085 (Phone Number ID 1509769925552562), WABA 1881870949514838, portfolio "Forest Burger" (id 585036468511801). Status Conectado.
- Forma de pagamento cadastrada na WABA (Mastercard final 2722, BRL). Verificacao da empresa em analise na Meta; limite de 250 clientes/24h por portfolio.
- Token de ~60 dias: gerado em 22/12/2026, renovar por volta de 20/02/2027.
- FALTA: (1) recriar e aprovar os templates na WABA nova; (2) teste de envio; (3) primeiro disparo limitado a 250/dia (usar "Limitar envio"; a protecao de 7 dias faz o dia seguinte pegar os proximos).
- Numero antigo +55 47 9134-5493 (WABA 452853627911827, portfolio antigo) fica so no app do celular, fora do ZapFood.

## 10. Forest Burger: webhooks da WABA nova nao chegavam ao ZapFood (22/12/2026) - RESOLVIDO
- Sintoma: envio funcionava, mas nenhum webhook chegava (mensagens recebidas e status).
- CAUSA: o portfolio Forest tem DUAS contas de mensagens: "Forest Burger" (WABA 1881870949514838, a que o ZapFood usa) e "Forest Burger - LL Company" (29522934584066891, criada pelo cadastro). O numero 1509769925552562 (+55 47 6429-6085) estava vinculado a segunda, e nela o `subscribed_apps` estava VAZIO. Os eventos iam para la e se perdiam.
- SOLUCAO: dar acesso ao usuario de sistema ZapFood e inscrever o app nessa segunda conta: `POST 29522934584066891/subscribed_apps?override_callback_uri=<url do webhook>&verify_token=<META_VERIFY_TOKEN>`. Teste do "oi" OK (mensagem recebida, auto-reply enviado, status chegando).
- Aprendizado: depois de um cadastro (embedded signup), conferir se o numero aparece em mais de uma conta de mensagens ("Contas de mensagens" > aba WhatsApp accounts) e inscrever o app em TODAS. O health_status do numero (`GET <phone_id>?fields=health_status`) lista as WABAs ligadas a ele: foi isso que revelou a segunda.
- Ideia futura: no embedded signup, listar as WABAs ligadas ao numero e inscrever o app em todas automaticamente.
- Criado usuario de sistema "ZapFood" (portfolio Forest Burger, token que nunca expira). Opcional: usar esse token na conta Forest do ZapFood para acabar com a renovacao de 60 dias.
- Auto-reply do Forest: wa.me/5547991345493 e o WhatsApp oficial da hamburgueria (numero antigo, so no celular). Esta correto, nada a fazer.
- [PENDENTE, BAIXA PRIORIDADE] Trocar o token da conta Forest no ZapFood pelo token PERMANENTE do usuario de sistema "ZapFood" (hoje a conta usa token de usuario de ~60 dias, gerado em 22/12/2026, renovar ate ~20/02/2027). Como: mesmo comando do embedded signup manual com `replaceAccountId` = c94357c6-e97f-423b-83e0-127bb028bf32, token so no console, nunca no chat. Vale fazer o mesmo para Roda Araldi (token expira ~10/02/2027) e La Casa.
- Status Forest (22/12/2026): templates novos criados na WABA nova, aguardando aprovacao; ao aprovar, fazer teste e primeiro disparo limitado a 250 ("Limitar envio").
