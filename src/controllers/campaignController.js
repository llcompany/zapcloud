
const axios = require('axios');
const prisma = require('../utils/prisma');
const {
  buildBodyParameters,
  renderTemplateBody,
  publicBaseUrl,
  trackingUrlFor,
} = require('../utils/templateVars');
const { DAY, lastOrderRange, readDaysFilter } = require('../utils/customerSegments');

const META_BASE_URL = process.env.META_BASE_URL || 'https://graph.facebook.com';
const META_API_VERSION = process.env.META_API_VERSION || 'v19.0';

// ─── Normalização de telefone (mesma regra do multipedidosController) ────────
function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('55')) return digits;
  if (digits.length === 11 || digits.length === 10) return '55' + digits;
  return digits;
}

/**
 * Registra em messages uma mensagem enviada pela plataforma (campanha ou teste),
 * para que apareça no histórico de Conversas.
 *
 * O contato é localizado pelo wa_id devolvido pela Meta no envio — o mesmo valor
 * que chega em msg.from no webhook quando o cliente responde. Para muitos celulares
 * BR o wa_id vem SEM o nono dígito (12 dígitos), enquanto o CRM guarda 13; usar o
 * telefone do CRM criaria um contato duplicado e separaria envio e resposta.
 *
 * Falha aqui só é logada: a mensagem já foi entregue à Meta e o disparo segue.
 */
async function recordOutboundMessage({ wabaAccountId, waId, contactName, waMessageId, type, content, sentAt }) {
  if (!waMessageId || !waId) return;
  try {
    const contact = await prisma.contact.upsert({
      where: { wabaAccountId_phone: { wabaAccountId, phone: waId } },
      update: { lastSeenAt: sentAt },
      create: { wabaAccountId, phone: waId, name: contactName || 'Cliente', lastSeenAt: sentAt },
    });
    await prisma.message.create({
      data: {
        wabaAccountId,
        contactId: contact.id,
        waMessageId,
        direction: 'OUTBOUND',
        type,
        status: 'SENT',
        content,
        sentAt,
        createdAt: sentAt,
      },
    });
  } catch (dbErr) {
    console.error('[Campaign] Falha ao registrar mensagem enviada em messages:', dbErr.message);
  }
}

/**
 * Monta o payload da Meta para um cliente.
 * Com template → type:'template' (único formato aceito fora da janela de 24h).
 * Sem template → type:'text' (legado; só funciona dentro da janela de 24h).
 */
function buildMetaPayload({ to, template, templateParams, customer, ctx, fallbackText }) {
  if (template) {
    const defs = Array.isArray(template.components) ? template.components : [];
    const components = [];

    // Header de imagem: a Meta exige o parâmetro em TODO envio — o handle usado
    // na criação é só o exemplo da aprovação; aqui vai a URL pública persistida.
    const headerDef = defs.find((c) => String(c.type).toUpperCase() === 'HEADER');
    if (headerDef && String(headerDef.format).toUpperCase() === 'IMAGE' && template.headerImageUrl) {
      components.push({ type: 'header', parameters: [{ type: 'image', image: { link: template.headerImageUrl } }] });
    }

    const parameters = buildBodyParameters(templateParams, customer || {}, ctx);
    if (parameters.length) components.push({ type: 'body', parameters });

    // Botão URL dinâmico ({{1}} no fim da URL) recebe o sufixo por envio —
    // o id da execução, permitindo rastrear clique do botão via /api/campaigns/r/:id
    const buttons = defs.find((c) => String(c.type).toUpperCase() === 'BUTTONS')?.buttons || [];
    buttons.forEach((btn, index) => {
      if (String(btn.type).toUpperCase() === 'URL' && /\{\{\s*1\s*\}\}/.test(btn.url || '')) {
        components.push({
          type: 'button',
          sub_type: 'url',
          index: String(index),
          parameters: [{ type: 'text', text: ctx?.buttonParam || 'promo' }],
        });
      }
    });

    return {
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: template.name,
        language: { code: template.language },
        components,
      },
    };
  }
  return { messaging_product: 'whatsapp', to, type: 'text', text: { body: fallbackText } };
}

/** Template exige imagem de header no envio mas não tem URL configurada? */
function missingHeaderImage(template) {
  const defs = Array.isArray(template?.components) ? template.components : [];
  const hasImageHeader = defs.some(
    (c) => String(c.type).toUpperCase() === 'HEADER' && String(c.format).toUpperCase() === 'IMAGE'
  );
  return hasImageHeader && !template.headerImageUrl;
}

function metaError(error) {
  return error?.response?.data?.error?.error_user_msg
    || error?.response?.data?.error?.message
    || error.message;
}

// ─── Substituir variáveis na mensagem ────────────────────────────────────────
function buildMessage(template, customer) {
  const favItems = Array.isArray(customer.favoriteItems) ? customer.favoriteItems : [];
  const favorite = favItems[0]?.name || favItems[0] || 'seu pedido favorito';
  const days = customer.daysSinceOrder || Math.floor((new Date() - new Date(customer.lastOrderAt)) / 86400000) || 0;

  return template
    .replace(/\{\{nome\}\}/gi, customer.name || 'cliente')
    .replace(/\{\{produto_favorito\}\}/gi, favorite)
    .replace(/\{\{dias_sem_comprar\}\}/gi, days)
    .replace(/\{\{total_pedidos\}\}/gi, customer.totalOrders || 0)
    .replace(/\{\{ticket_medio\}\}/gi, `R$ ${(customer.averageTicket || 0).toFixed(2)}`);
}

// ─── Aplicar filtros de segmento ──────────────────────────────────────────────
const MAX_SELECTED_IDS = 20000; // limite de parâmetros por consulta no Postgres

// ─── Proteções contra excesso de mensagens ────────────────────────────────────
// excludeRecentCampaignDays: não enviar a quem JÁ RECEBEU campanha nos últimos X dias
// excludeRecentOrderDays:    não enviar a quem COMPROU nos últimos X dias
// Vazio/0 = proteção desligada (campanhas antigas, sem esses campos, não mudam).
// "keep" = condição de quem continua na lista; "ignore" = condição de quem sai
// (usada só para contar os ignorados no preview).
const MAX_PROTECTION_DAYS = 365;
function readProtectionDays(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, MAX_PROTECTION_DAYS);
}
// DDDs escolhidos pelo cliente (ex: ['47','41']). Só aceita 2 dígitos (11–99); vazio = todos.
function readDddList(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(x => String(x).replace(/\D/g, '')).filter(x => /^[1-9][0-9]$/.test(x)))].slice(0, 30);
}

function protectionClauses(segmentFilter, currentCampaignId) {
  const sf = segmentFilter || {};
  const out = { keep: [], ignoreCampaign: null, ignoreOrder: null, ignoreDdd: null, campaignDays: 0, orderDays: 0, ddds: [] };

  const campaignDays = readProtectionDays(sf.excludeRecentCampaignDays);
  if (campaignDays) {
    // Só conta envio bem-sucedido. A própria campanha em execução fica de fora da regra:
    // o executeCampaign recalcula a lista a cada lote e quem já recebeu NESTA campanha
    // não pode sumir dela no meio do envio.
    const exec = {
      status: { in: ['SENT', 'DELIVERED'] },
      sentAt: { gte: new Date(Date.now() - campaignDays * DAY) },
      ...(currentCampaignId ? { campaignId: { not: currentCampaignId } } : {}),
    };
    out.keep.push({ campaignExecutions: { none: exec } });
    out.ignoreCampaign = { campaignExecutions: { some: exec } };
    out.campaignDays = campaignDays;
  }

  const orderDays = readProtectionDays(sf.excludeRecentOrderDays);
  if (orderDays) {
    // Mesma contagem de dias inteiros do dashboard: "comprou nos últimos 7 dias" = 0 a 6 dias
    // desde o último pedido. Quem nunca comprou (lastOrderAt nulo) continua na lista.
    const cutoff = new Date(Date.now() - orderDays * DAY);
    out.keep.push({ OR: [{ lastOrderAt: null }, { lastOrderAt: { lte: cutoff } }] });
    out.ignoreOrder = { lastOrderAt: { gt: cutoff } };
    out.orderDays = orderDays;
  }

  // "Apenas DDD": o telefone é guardado normalizado (55 + DDD + número). Vale também para
  // "Todos os clientes", para não gastar envio com números de outra região ou com DDD errado.
  const ddds = readDddList(sf.dddFilter);
  if (ddds.length) {
    const match = ddds.map(d => ({ phone: { startsWith: '55' + d } }));
    out.keep.push({ OR: match });
    out.ignoreDdd = { NOT: { OR: match } };
    out.ddds = ddds;
  }
  return out;
}

// opts.skipProtections: ignora as proteções (usado para contar quantos foram ignorados)
// opts.currentCampaignId: campanha em execução (não conta como "contato recente")
function buildFilter(wabaAccountId, segmentFilter, opts = {}) {
  const where = { wabaAccountId, isActive: true };
  const { allCustomers, sourceFilter, daysInactive, minDaysInactive, maxDaysInactive, minOrders, maxOrders, minTicket, maxTicket, favoriteItem, tag, tags, preferredDay, topItem, neighborhoods } = segmentFilter || {};

  // Origem se aplica antes do atalho de "todos": permite disparar para
  // toda a base de uma origem específica (ex: todos de fidelidade_10x).
  // Aceita string (legado) ou array (multi-select).
  if (sourceFilter) {
    let sf = sourceFilter;
    // Deserializa JSON string gravado no banco (ex: '["multipedidos","fidelidade"]')
    if (typeof sf === 'string' && sf.startsWith('[')) {
      try { sf = JSON.parse(sf); } catch(e) {}
    }
    if (Array.isArray(sf) && sf.length > 0) {
      where.source = sf.length === 1 ? sf[0] : { in: sf };
    } else if (typeof sf === 'string') {
      where.source = sf;
    }
  }

  // Seleção manual de destinatários (lista da tela de campanha). Vale mesmo com "todos os
  // clientes", por isso entra antes do atalho abaixo:
  //  - includedCustomerIds: SÓ estes (lista vazia = ninguém)
  //  - excludedCustomerIds: todos do filtro, EXCETO estes
  const included = Array.isArray(segmentFilter?.includedCustomerIds) ? segmentFilter.includedCustomerIds.map(String) : null;
  const excluded = Array.isArray(segmentFilter?.excludedCustomerIds) ? segmentFilter.excludedCustomerIds.map(String) : [];
  if ((included && included.length > MAX_SELECTED_IDS) || excluded.length > MAX_SELECTED_IDS) {
    throw new Error(`Seleção manual muito grande (máximo ${MAX_SELECTED_IDS} clientes). Ajuste os filtros em vez de marcar um a um.`);
  }
  if (included || excluded.length) {
    where.id = {};
    if (included) where.id.in = included;
    if (excluded.length) where.id.notIn = excluded;
  }

  // Proteções valem também para "Todos os clientes" (por isso vêm antes do atalho)
  if (!opts.skipProtections) {
    const { keep } = protectionClauses(segmentFilter, opts.currentCampaignId);
    if (keep.length) where.AND = [...(where.AND || []), ...keep];
  }

  // "Todos os clientes" descarta o restante da segmentação.
  // isActive permanece porque a tela de CRM também filtra por ele: assim
  // "todos" significa exatamente os clientes que o usuário vê listados.
  if (allCustomers) return where;

  // "Dias sem comprar" em dias inteiros, inclusivo nas duas pontas (de..até).
  // Mesma função do dashboard (utils/customerSegments): os números sempre batem.
  // daysInactive é o nome antigo de minDaysInactive (campanhas já salvas).
  const { min: minDays, max: maxDays } = readDaysFilter({ daysInactive, minDaysInactive, maxDaysInactive });
  const lastOrderFilter = lastOrderRange(minDays, maxDays);
  if (lastOrderFilter) where.lastOrderAt = lastOrderFilter;
  if (minOrders)       where.totalOrders    = { ...where.totalOrders, gte: parseInt(minOrders) };
  if (maxOrders)       where.totalOrders    = { ...where.totalOrders, lte: parseInt(maxOrders) };
  if (minTicket)       where.averageTicket  = { ...where.averageTicket, gte: parseFloat(minTicket) };
  if (maxTicket)       where.averageTicket  = { ...where.averageTicket, lte: parseFloat(maxTicket) };
  if (tag)             where.tags           = { has: tag };
  if (tags?.length)    where.tags           = { hasSome: tags };
  // 0 é domingo — checar por null/'' para não descartar o valor 0
  if (preferredDay !== undefined && preferredDay !== null && preferredDay !== '') {
    where.preferredDayOfWeek = parseInt(preferredDay);
  }
  if (topItem)         where.topItem        = { contains: topItem, mode: 'insensitive' };
  if (neighborhoods?.length) where.neighborhood = { in: neighborhoods };

  return where;
}

// ─── Listar campanhas ─────────────────────────────────────────────────────────
const listCampaigns = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const campaigns = await prisma.campaign.findMany({
      where: { wabaAccountId },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, data: campaigns });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao listar campanhas.', error: err.message });
  }
};

// ─── Criar campanha ───────────────────────────────────────────────────────────
const createCampaign = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { name, message, segmentFilter, templateId, templateParams, sourceFilter, recipientLimit } = req.body;
    const source = sourceFilter || segmentFilter?.sourceFilter || null;

    let template = null;
    let params = Array.isArray(templateParams) ? templateParams : [];

    if (templateId) {
      template = await prisma.template.findFirst({ where: { id: templateId, wabaAccountId } });
      if (!template) {
        return res.status(404).json({ success: false, message: 'Template não encontrado nesta conta.' });
      }
      if (params.length !== template.variableCount) {
        return res.status(400).json({
          success: false,
          message: `O template "${template.name}" tem ${template.variableCount} variável(is); foram mapeadas ${params.length}.`,
        });
      }
    } else {
      params = [];
      if (!message) {
        return res.status(400).json({ success: false, message: 'Escolha um template ou informe a mensagem.' });
      }
    }

    // Conta quantos clientes serão impactados
    const where = buildFilter(wabaAccountId, { ...(segmentFilter || {}), sourceFilter: source });
    const totalRecipientsRaw = await prisma.crmCustomer.count({ where });
    const effectiveTotal = recipientLimit ? Math.min(totalRecipientsRaw, parseInt(recipientLimit)) : totalRecipientsRaw;

    const campaign = await prisma.campaign.create({
      data: {
        wabaAccountId,
        name,
        // Com template, `message` guarda o corpo aprovado apenas como referência/histórico
        message: message || template?.bodyText || '',
        templateId: template?.id || null,
        templateParams: params,
        segmentFilter: segmentFilter || {},
        sourceFilter: Array.isArray(source) ? JSON.stringify(source) : source,
        recipientLimit: recipientLimit ? parseInt(recipientLimit) : null,
        totalRecipients: effectiveTotal,
      },
    });

    res.status(201).json({ success: true, data: campaign });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao criar campanha.', error: err.message });
  }
};

// ─── Preview: quantos clientes o segmento atinge ─────────────────────────────
const previewSegment = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { segmentFilter, sourceFilter } = req.body;

    const sf = { ...(segmentFilter || {}), sourceFilter: sourceFilter || segmentFilter?.sourceFilter || null };
    const where = buildFilter(wabaAccountId, sf);
    const [count, sample] = await Promise.all([
      prisma.crmCustomer.count({ where }),
      prisma.crmCustomer.findMany({ where, take: 5, orderBy: { lastOrderAt: 'desc' } }),
    ]);

    // Quantos o filtro pegaria SEM as proteções e quantos saíram por cada uma
    // (as duas contagens podem se sobrepor: quem comprou E recebeu campanha entra nas duas).
    let ignored = null;
    const prot = protectionClauses(sf);
    if (prot.keep.length) {
      const baseWhere = buildFilter(wabaAccountId, sf, { skipProtections: true });
      const [base, byCampaign, byOrder, byDdd] = await Promise.all([
        prisma.crmCustomer.count({ where: baseWhere }),
        prot.ignoreCampaign ? prisma.crmCustomer.count({ where: { AND: [baseWhere, prot.ignoreCampaign] } }) : 0,
        prot.ignoreOrder    ? prisma.crmCustomer.count({ where: { AND: [baseWhere, prot.ignoreOrder] } })    : 0,
        prot.ignoreDdd      ? prisma.crmCustomer.count({ where: { AND: [baseWhere, prot.ignoreDdd] } })      : 0,
      ]);
      ignored = {
        total: Math.max(0, base - count),
        byCampaign, byOrder, byDdd,
        campaignDays: prot.campaignDays, orderDays: prot.orderDays, ddds: prot.ddds,
      };
    }

    res.json({ success: true, data: { count, sample, ignored } });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao calcular segmento.', error: err.message });
  }
};

// ─── Lista de destinatários do segmento (nome, telefone, histórico) ──────────
// Mostra TODOS que o filtro atinge, sem aplicar a seleção manual: o frontend controla
// os checkboxes e envia depois includedCustomerIds / excludedCustomerIds.
const listRecipients = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { segmentFilter, sourceFilter, search } = req.body;
    const page  = Math.max(1, parseInt(req.body.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.body.limit) || 50));

    // Remove qualquer seleção manual vinda no filtro: a lista é sempre o segmento completo
    const { includedCustomerIds, excludedCustomerIds, ...cleanFilter } = segmentFilter || {};
    const where = buildFilter(wabaAccountId, { ...cleanFilter, sourceFilter: sourceFilter || cleanFilter.sourceFilter || null });

    const term = String(search || '').trim();
    if (term) {
      const digits = term.replace(/\D/g, '');
      const or = [{ name: { contains: term, mode: 'insensitive' } }];
      if (digits) or.push({ phone: { contains: digits } });
      where.AND = [...(where.AND || []), { OR: or }];
    }

    const [total, rows] = await Promise.all([
      prisma.crmCustomer.count({ where }),
      prisma.crmCustomer.findMany({
        where,
        orderBy: [{ name: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: { id: true, name: true, phone: true, lastOrderAt: true, totalOrders: true, averageTicket: true },
      }),
    ]);

    const now = Date.now();
    const items = rows.map(c => ({
      id: c.id,
      name: c.name || '',
      phone: c.phone,
      totalOrders: c.totalOrders,
      averageTicket: c.averageTicket,
      daysSinceOrder: c.lastOrderAt ? Math.floor((now - new Date(c.lastOrderAt).getTime()) / 86400000) : null,
    }));

    res.json({ success: true, data: { total, page, limit, items } });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao listar destinatários.', error: err.message });
  }
};

// ─── Opções de segmentação (origens e tags reais da base do tenant) ──────────
// O formulário de campanha monta os filtros a partir daqui — nunca de listas
// fixas no frontend, que vazariam nomes de segmentos de uma empresa para outra.
const getSegmentOptions = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;

    const [sourceRows, tagRows, neighborhoodRows, dddRows] = await Promise.all([
      prisma.crmCustomer.findMany({
        where: { wabaAccountId },
        select: { source: true },
        distinct: ['source'],
      }),
      prisma.crmCustomer.findMany({
        where: { wabaAccountId, tags: { isEmpty: false } },
        select: { tags: true },
      }),
      prisma.crmCustomer.findMany({
        where: { wabaAccountId, neighborhood: { not: null } },
        select: { neighborhood: true },
        distinct: ['neighborhood'],
      }),
      // DDDs mais comuns da base ativa (sugestões para o filtro "Apenas DDD")
      prisma.$queryRawUnsafe(
        `SELECT substr(phone, 3, 2) AS ddd, COUNT(*)::int AS qtd
         FROM zapcloud.crm_customers
         WHERE "wabaAccountId" = $1 AND "isActive" = true AND phone ~ '^55[0-9]{10,11}$'
         GROUP BY 1 ORDER BY 2 DESC LIMIT 12`,
        wabaAccountId
      ).catch(() => []),
    ]);

    const sources = sourceRows.map(r => r.source).filter(Boolean).sort();
    const tags = [...new Set(tagRows.flatMap(r => r.tags))].filter(Boolean).sort();
    const neighborhoods = neighborhoodRows.map(r => r.neighborhood).filter(Boolean).sort();

    const ddds = dddRows.map(r => ({ ddd: r.ddd, count: Number(r.qtd) }));

    res.json({ success: true, data: { sources, tags, neighborhoods, ddds } });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao buscar opções de segmentação.', error: err.message });
  }
};

// ─── Disparar campanha ────────────────────────────────────────────────────────
const executeCampaign = async (req, res) => {
  try {
    const { wabaAccountId, campaignId } = req.params;

    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, wabaAccountId },
      include: { template: true },
    });
    if (!campaign) return res.status(404).json({ success: false, message: 'Campanha não encontrada.' });
    // Pausada não é erro: o loop de lotes do frontend recebe paused=true e para.
    // Retomar exige POST /resume (PAUSED → RUNNING) antes de voltar a executar.
    if (campaign.status === 'PAUSED') {
      return res.json({ success: true, paused: true, done: false, message: 'Campanha pausada. Retome o disparo para continuar.' });
    }
    // Permite retomar RUNNING (disparo interrompido) e COMPLETED (redisparo explícito)
    if (!['DRAFT','RUNNING','COMPLETED','FAILED'].includes(campaign.status)) {
      return res.status(400).json({ success: false, message: `Não é possível disparar campanha com status ${campaign.status}.` });
    }

    const wabaAccount = await prisma.wabaAccount.findUnique({ where: { id: wabaAccountId } });
    if (!wabaAccount) return res.status(404).json({ success: false, message: 'Conta WABA não encontrada.' });

    // Disparo em massa atinge clientes fora da janela de 24h — a Meta só aceita
    // template aprovado nesse caso (erro 131047 para texto livre).
    const template = campaign.template;
    if (!template) {
      return res.status(400).json({
        success: false,
        message: 'Esta campanha não tem template. Selecione um template aprovado — a Meta bloqueia texto livre para clientes fora da janela de 24h.',
      });
    }
    if (template.status !== 'APPROVED') {
      return res.status(400).json({
        success: false,
        message: `O template "${template.name}" está com status ${template.status}. Só é possível disparar com template APPROVED.`,
      });
    }
    if (missingHeaderImage(template)) {
      return res.status(400).json({
        success: false,
        message: `O template "${template.name}" tem header de imagem, mas nenhuma imagem está configurada. Edite o template e envie a imagem novamente.`,
      });
    }

    // Busca clientes do segmento (a origem gravada na campanha entra no filtro)
    const where = buildFilter(wabaAccountId, { ...(campaign.segmentFilter || {}), sourceFilter: campaign.sourceFilter || campaign.segmentFilter?.sourceFilter || null }, { currentCampaignId: campaignId });
    const allCustomers = await prisma.crmCustomer.findMany({ where, orderBy: { id: "asc" } }); // ordem fixa: lotes e limite de envio não podem embaralhar entre chamadas
    const customers = campaign.recipientLimit ? allCustomers.slice(0, campaign.recipientLimit) : allCustomers;

    // Custo estimado a partir do preço por conversa do template
    const unitCost = template.costPerConversation || 0;
    const estimatedCost = unitCost ? Number((customers.length * unitCost).toFixed(2)) : null;

    // Link rastreado só é possível com uma base pública configurada
    const usesTracking = (campaign.templateParams || []).includes('link_rastreado');
    if (usesTracking && !publicBaseUrl()) {
      return res.status(400).json({
        success: false,
        message: 'A campanha usa link rastreado, mas PUBLIC_URL (ou APP_URL) não está configurada no servidor. Sem isso o link enviado ao cliente não funcionaria.',
      });
    }

    // ── Processamento em lotes ───────────────────────────────────────────────
    // Cada chamada processa no máximo BATCH_SIZE clientes e retorna.
    // O frontend chama execute repetidamente até done=true.
    // Isso garante que nenhuma requisição dura mais de ~15 segundos,
    // eliminando a dependência de processos background que podem ser mortos.
    const BATCH_SIZE = 25;
    const DELAY_MS   = 100; // 100ms entre envios dentro do lote

    // Clientes ainda não processados (unique constraint impede duplicatas)
    const executedIds = await prisma.campaignExecution.findMany({
      where: { campaignId },
      select: { crmCustomerId: true },
    });
    const executedSet = new Set(executedIds.map(e => e.crmCustomerId));
    const pending = customers.filter(c => !executedSet.has(c.id));
    const batch   = pending.slice(0, BATCH_SIZE);

    // Contadores acumulados do que já foi processado
    const [alreadySent, alreadyFailed] = await Promise.all([
      prisma.campaignExecution.count({ where: { campaignId, status: 'SENT' } }),
      prisma.campaignExecution.count({ where: { campaignId, status: 'FAILED' } }),
    ]);

    // Na primeira chamada zera contadores; nas demais preserva
    const isFirstBatch = executedSet.size === 0;
    await prisma.campaign.update({
      where: { id: campaignId },
      data: {
        status: 'RUNNING',
        startedAt: campaign.startedAt || new Date(),
        totalRecipients: customers.length,
        estimatedCost,
        ...(isFirstBatch ? { sentCount: 0, failedCount: 0, readCount: 0, clickCount: 0, totalCost: null } : {}),
      },
    });

    const params = Array.isArray(campaign.templateParams) ? campaign.templateParams : [];
    let sent = alreadySent, failed = alreadyFailed;

    // Pausa checada antes de CADA envio: o botão "Pausar disparo" muda o status
    // no banco e o lote em andamento para no próximo cliente, sem esperar o fim.
    let paused = false;
    let processedInBatch = 0;

    // Checagem de pausa: feita 1x antes do lote (não por mensagem),
    // eliminando N queries desnecessárias por lote.
    const currentStatus = await prisma.campaign.findUnique({
      where: { id: campaignId },
      select: { status: true },
    });
    if (currentStatus?.status === 'PAUSED') {
      paused = true;
    }

    for (const customer of batch) {
      if (paused) break;
      processedInBatch++;

      try {
        let execution;
        try {
          execution = await prisma.campaignExecution.create({
            data: { campaignId, crmCustomerId: customer.id, message: '' },
          });
        } catch (dupErr) {
          if (dupErr?.code === 'P2002') { continue; } // já processado por lote anterior
          throw dupErr;
        }

        const ctx = { trackingUrl: trackingUrlFor(execution.id), buttonParam: execution.id };
        const finalMessage = renderTemplateBody(template.bodyText, params, customer, ctx);
        const phone = normalizePhone(customer.phone);

        const response = await axios.post(
          `${META_BASE_URL}/${META_API_VERSION}/${wabaAccount.phoneNumberId}/messages`,
          buildMetaPayload({ to: phone, template, templateParams: params, customer, ctx }),
          { headers: { Authorization: `Bearer ${wabaAccount.accessToken}`, 'Content-Type': 'application/json' }, timeout: 15000 }
        );

        const waMessageId = response.data?.messages?.[0]?.id;
        const sentAt = new Date();
        await prisma.campaignExecution.update({
          where: { id: execution.id },
          data: { status: 'SENT', sentAt, waMessageId, message: finalMessage },
        });
        sent++;

        // Espelha o disparo em messages para aparecer no histórico de Conversas
        await recordOutboundMessage({
          wabaAccountId,
          waId: response.data?.contacts?.[0]?.wa_id || phone,
          contactName: customer.name,
          waMessageId,
          type: 'TEMPLATE',
          content: {
            templateName: template.name,
            templateBody: finalMessage,
            headerImageUrl: template.headerImageUrl || null,
            buttons: (Array.isArray(template.components)
              ? template.components.find(c=>String(c.type).toUpperCase()==='BUTTONS')?.buttons||[]
              : []).map(b=>({text:b.text,type:b.type,url:b.url})),
          },
          sentAt,
        });
      } catch (err) {
        failed++;
        console.error('[Campaign] Falha ao enviar para', customer.phone, '→', metaError(err));
        await prisma.campaignExecution.updateMany({
          where: { campaignId, crmCustomerId: customer.id },
          data: { status: 'FAILED', failedReason: metaError(err) },
        });
      }

      await new Promise(r => setTimeout(r, DELAY_MS));
    }

    // Pausou no meio do lote: os não processados continuam pendentes
    const remaining = pending.length - processedInBatch;
    const done = !paused && remaining === 0;

    await prisma.campaign.update({
      where: { id: campaignId },
      data: {
        sentCount: sent,
        failedCount: failed,
        ...(done ? {
          status: 'COMPLETED',
          completedAt: new Date(),
          totalCost: unitCost ? Number((sent * unitCost).toFixed(2)) : null,
        } : {}),
      },
    });

    res.json({
      success: true,
      done,
      paused,
      remaining,
      message: done
        ? `Disparo concluído! ${sent} enviadas, ${failed} falhas.`
        : paused
          ? `Disparo pausado: ${sent} enviadas até agora. Ainda ${remaining} restantes.`
          : `Lote processado: ${sent} enviadas até agora. Ainda ${remaining} restantes.`,
      data: { total: customers.length, sent, failed, remaining },
    });

  } catch (err) {
    await prisma.campaign.update({ where: { id: req.params.campaignId }, data: { status: 'FAILED' } }).catch(() => {});
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Erro ao executar campanha.', error: err.message });
  }
};

// ─── Status/detalhes da campanha ──────────────────────────────────────────────
const getCampaign = async (req, res) => {
  try {
    const { wabaAccountId, campaignId } = req.params;
    const campaign = await prisma.campaign.findFirst({
      where: { id: campaignId, wabaAccountId },
      include: {
        // bodyText/headerImageUrl/components alimentam o preview da mensagem no modal de relatório
        template: { select: { name: true, costPerConversation: true, linkUrl: true, bodyText: true, headerImageUrl: true, components: true } },
        executions: { include: { crmCustomer: true }, take: 20, orderBy: { createdAt: 'desc' } },
      },
    });
    if (!campaign) return res.status(404).json({ success: false, message: 'Campanha não encontrada.' });
    res.json({ success: true, data: campaign });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao buscar campanha.', error: err.message });
  }
};


// ─── Rastreamento de clique (rota pública, acessada pelo cliente no WhatsApp) ─
/** Só redireciona para http/https, para a rota não virar um open redirect. */
function safeRedirect(url) {
  try {
    const parsed = new URL(String(url));
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

const trackClick = async (req, res) => {
  const fallback = safeRedirect(publicBaseUrl()) || '/';
  try {
    const { executionId } = req.params;

    const execution = await prisma.campaignExecution.findUnique({
      where: { id: executionId },
      select: { id: true, clicked: true, campaignId: true, campaign: { select: { template: { select: { linkUrl: true } } } } },
    });

    // Link inválido/expirado: manda para a home em vez de mostrar erro ao cliente
    if (!execution) return res.redirect(302, fallback);

    // Conta apenas o primeiro clique de cada destinatário
    if (!execution.clicked) {
      const updated = await prisma.campaignExecution.updateMany({
        where: { id: execution.id, clicked: false },
        data: { clicked: true },
      });
      if (updated.count > 0) {
        await prisma.campaign.update({
          where: { id: execution.campaignId },
          data: { clickCount: { increment: 1 } },
        });
      }
    }

    const destination = safeRedirect(execution.campaign?.template?.linkUrl);
    return res.redirect(302, destination || fallback);
  } catch (err) {
    console.error('[Campaign] trackClick:', err);
    return res.redirect(302, fallback);
  }
};

// ─── Snapshot de mês fechado ──────────────────────────────────────────────────
// Retorna { year, month } quando o período pedido é exatamente um mês completo
// (YYYY-MM-01 até o último dia do mesmo mês) que já terminou há tempo suficiente
// para ser congelado; senão null.
// Usa UTC, mesma referência com que start/end são montados no relatório.
const closedMonthOf = (startDate, endDate) => {
  const re = /^(\d{4})-(\d{2})-(\d{2})$/;
  const s = re.exec(startDate || '');
  const e = re.exec(endDate || '');
  if (!s || !e) return null;

  const year  = Number(s[1]);
  const month = Number(s[2]);
  if (month < 1 || month > 12 || s[3] !== '01') return null;

  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (Number(e[1]) !== year || Number(e[2]) !== month || Number(e[3]) !== lastDay) return null;

  // Carência: só congela a partir do dia 2 do mês seguinte (00:00 UTC), para
  // não fixar o mês antes de chegarem pedidos atrasados das primeiras horas do dia 1.
  // Até lá o mês é calculado em tempo real, sem gravar snapshot.
  // Date.UTC(year, month, 2): `month` é 1-12, então aponta para o mês seguinte.
  const freezeFrom = Date.UTC(year, month, 2);
  if (Date.now() < freezeFrom) return null;

  return { year, month };
};

// ─── Relatório geral de campanhas ─────────────────────────────────────────────
const getCampaignReport = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { startDate, endDate } = req.query;

    const start = startDate ? new Date(startDate) : new Date(Date.now() - 30 * 86400000);
    const end   = endDate   ? new Date(new Date(endDate).setUTCHours(23, 59, 59, 999)) : new Date();

    // Mês fechado: devolve o snapshot congelado se existir (sem queries pesadas)
    const closed = closedMonthOf(startDate, endDate);
    if (closed) {
      const snap = await prisma.reportSnapshot.findUnique({
        where: { wabaAccountId_year_month: { wabaAccountId, ...closed } },
      });
      if (snap) {
        return res.json({
          success: true,
          data: {
            totalDisparos: snap.totalDisparos,
            totalGasto: snap.totalGasto,
            vendasNoMes: snap.vendasNoMes,
            receitaNoMes: snap.receitaNoMes,
            vendasCarryover: snap.vendasCarryover,
            receitaCarryover: snap.receitaCarryover,
            startDate: start,
            endDate: end,
            snapshot: true,
            snapshotAt: snap.createdAt,
          },
        });
      }
    }

    // Campanhas disparadas no período (startedAt ou createdAt dentro do range)
    const campaigns = await prisma.campaign.findMany({
      where: {
        wabaAccountId,
        status: { in: ['COMPLETED', 'RUNNING', 'PAUSED'] },
        OR: [
          { startedAt: { gte: start, lte: end } },
          { startedAt: null, createdAt: { gte: start, lte: end } },
        ],
      },
      select: {
        id: true, sentCount: true, totalCost: true,
        estimatedCost: true, totalRecipients: true,
        template: { select: { costPerConversation: true } },
      },
    });

    const totalDisparos = campaigns.reduce((s, c) => s + (c.sentCount || 0), 0);
    // Campanhas pausadas (ou concluídas sem custo gravado) ficam com totalCost null;
    // nesse caso o gasto é calculado na hora: sentCount x costPerConversation do
    // template, com fallback estimatedCost/totalRecipients (mesma derivação do
    // forceCompleteCampaign). Sem custo derivável, permanece null.
    const campaignCost = (c) => {
      if (c.totalCost != null) return c.totalCost;
      if (!c.sentCount) return null;
      const unitCost = c.template?.costPerConversation
        || (c.estimatedCost && c.totalRecipients ? c.estimatedCost / c.totalRecipients : 0);
      return unitCost ? Number((c.sentCount * unitCost).toFixed(2)) : null;
    };
    const costs      = campaigns.map(campaignCost);
    const hasAnyCost = costs.some(v => v != null);
    const totalGasto = hasAnyCost ? costs.reduce((s, v) => s + (v || 0), 0) : null;
    const campaignIds   = campaigns.map(c => c.id);

    let vendasGeradas = 0;
    let receitaGerada = 0;
    let vendasNoMes   = 0;
    let receitaNoMes  = 0;

    if (campaignIds.length > 0) {
      // Pedidos realizados por clientes que receberam alguma dessas campanhas,
      // dentro de 30 dias após o envio
      const idList = campaignIds.map(id => `'${id}'`).join(',');
      // DISTINCT deduplica pedidos antes do SUM (mesmo padrão do
      // getCampaignConversions): um pedido de cliente que recebeu mais de uma
      // campanha conta uma única vez no total do relatório — por isso o total
      // pode ficar abaixo da soma dos relatórios individuais por campanha.
      // As colunas *_no_mes restringem adicionalmente ao próprio período selecionado.
      const rows = await prisma.$queryRawUnsafe(`
        SELECT
          COUNT(*)::int                  AS total_vendas,
          COALESCE(SUM(total), 0)::float AS total_receita,
          COUNT(*) FILTER (WHERE "orderedAt" >= $1 AND "orderedAt" <= $2)::int AS vendas_no_mes,
          COALESCE(SUM(total) FILTER (WHERE "orderedAt" >= $1 AND "orderedAt" <= $2), 0)::float AS receita_no_mes
        FROM (
          SELECT DISTINCT co.id, co.total, co."orderedAt"
          FROM zapcloud.campaign_executions ce
          JOIN zapcloud.customer_orders co ON co."crmCustomerId" = ce."crmCustomerId"
          WHERE ce."campaignId" IN (${idList})
            AND ce.status = 'SENT'
            AND ce."sentAt" IS NOT NULL
            AND co."orderedAt" > ce."sentAt"
            AND co."orderedAt" < ce."sentAt" + INTERVAL '720 hours'
        ) AS distinct_orders
      `, start, end);
      vendasGeradas = Number(rows[0]?.total_vendas) || 0;
      receitaGerada = Number(rows[0]?.total_receita) || 0;
      vendasNoMes   = Number(rows[0]?.vendas_no_mes) || 0;
      receitaNoMes  = Number(rows[0]?.receita_no_mes) || 0;
    }

    // Carryover: campanhas enviadas ANTES do período cujos 30 dias de atribuição
    // ainda alcançam o período selecionado — compras feitas no período atual.
    let vendasCarryover = 0;
    let receitaCarryover = 0;
    const prevStart = new Date(start.getTime() - 30 * 86400000);
    const prevCampaigns = await prisma.campaign.findMany({
      where: {
        wabaAccountId,
        status: { in: ['COMPLETED', 'RUNNING', 'PAUSED'] },
        OR: [
          { startedAt: { gte: prevStart, lt: start } },
          { startedAt: null, createdAt: { gte: prevStart, lt: start } },
        ],
      },
      select: { id: true },
    });
    if (prevCampaigns.length > 0) {
      const prevIdList = prevCampaigns.map(c => `'${c.id}'`).join(',');
      // DISTINCT deduplica pedidos antes do SUM, como na query principal acima
      const coRows = await prisma.$queryRawUnsafe(`
        SELECT
          COUNT(*) FILTER (WHERE "orderedAt" >= $1 AND "orderedAt" <= $2)::int AS vendas_co,
          COALESCE(SUM(total) FILTER (WHERE "orderedAt" >= $1 AND "orderedAt" <= $2), 0)::float AS receita_co
        FROM (
          SELECT DISTINCT co.id, co.total, co."orderedAt"
          FROM zapcloud.campaign_executions ce
          JOIN zapcloud.customer_orders co ON co."crmCustomerId" = ce."crmCustomerId"
          WHERE ce."campaignId" IN (${prevIdList})
            AND ce.status = 'SENT'
            AND ce."sentAt" IS NOT NULL
            AND co."orderedAt" > ce."sentAt"
            AND co."orderedAt" < ce."sentAt" + INTERVAL '720 hours'
        ) AS distinct_orders
      `, start, end);
      vendasCarryover  = Number(coRows[0]?.vendas_co)  || 0;
      receitaCarryover = Number(coRows[0]?.receita_co) || 0;
    }

    // Mês fechado sem snapshot: congela o resultado calculado agora.
    // upsert com update vazio tolera duas requisições simultâneas — a segunda
    // não sobrescreve nem quebra na unique (wabaAccountId, year, month).
    if (closed) {
      await prisma.reportSnapshot.upsert({
        where: { wabaAccountId_year_month: { wabaAccountId, ...closed } },
        update: {},
        create: {
          wabaAccountId, ...closed,
          totalDisparos, totalGasto, vendasNoMes, receitaNoMes, vendasCarryover, receitaCarryover,
        },
      });
    }

    res.json({
      success: true,
      data: { totalDisparos, totalGasto, vendasGeradas, receitaGerada, vendasNoMes, receitaNoMes, vendasCarryover, receitaCarryover, startDate: start, endDate: end },
    });
  } catch (err) {
    console.error('[Campaign] Erro no relatório:', err.message);
    res.status(500).json({ success: false, message: 'Erro ao gerar relatório.' });
  }
};

// ─── Apagar snapshot (força recálculo na próxima consulta) ────────────────────
// Usado após importação retroativa de pedidos de um mês já fechado.
const deleteReportSnapshot = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const year  = Number(req.params.year);
    const month = Number(req.params.month);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({ success: false, message: 'Ano/mês inválido.' });
    }

    const { count } = await prisma.reportSnapshot.deleteMany({ where: { wabaAccountId, year, month } });
    res.json({ success: true, deleted: count });
  } catch (err) {
    console.error('[Campaign] Erro ao apagar snapshot do relatório:', err.message);
    res.status(500).json({ success: false, message: 'Erro ao apagar snapshot.' });
  }
};

// Campanhas consideradas pelos relatórios agregados — mesmo filtro do relatório geral
const findReportCampaignIds = async (wabaAccountId, startDate, endDate) => {
  const start = startDate ? new Date(startDate) : new Date(Date.now() - 30 * 86400000);
  const end   = endDate   ? new Date(new Date(endDate).setUTCHours(23, 59, 59, 999)) : new Date();
  const campaigns = await prisma.campaign.findMany({
    where: {
      wabaAccountId,
      status: { in: ['COMPLETED', 'RUNNING', 'PAUSED'] },
      OR: [
        { startedAt: { gte: start, lte: end } },
        { startedAt: null, createdAt: { gte: start, lte: end } },
      ],
    },
    select: { id: true },
  });
  return campaigns.map(c => c.id);
};

// ─── Velocidade de conversão ──────────────────────────────────────────────────
// Distribui as vendas atribuídas (janela de 30 dias) por tempo entre envio e pedido.
const getCampaignSpeedReport = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { startDate, endDate } = req.query;
    const campaignIds = await findReportCampaignIds(wabaAccountId, startDate, endDate);

    let rapidas = 0, medias = 0, lentas = 0;
    if (campaignIds.length > 0) {
      const idList = campaignIds.map(id => `'${id}'`).join(',');
      // Deduplica por pedido, como no relatório geral: um pedido atribuído a
      // mais de uma campanha conta uma única vez. Como o bucket depende do
      // sentAt, o GROUP BY co.id fixa um disparo por pedido — MAX(sentAt) =
      // o envio mais recente antes da compra, o gatilho mais plausível.
      const rows = await prisma.$queryRawUnsafe(`
        SELECT
          COUNT(*) FILTER (WHERE "orderedAt" < "sentAt" + INTERVAL '72 hours')::int  AS rapidas,
          COUNT(*) FILTER (WHERE "orderedAt" >= "sentAt" + INTERVAL '72 hours'
                             AND "orderedAt" < "sentAt" + INTERVAL '360 hours')::int AS medias,
          COUNT(*) FILTER (WHERE "orderedAt" >= "sentAt" + INTERVAL '360 hours')::int AS lentas
        FROM (
          SELECT co.id, co."orderedAt", MAX(ce."sentAt") AS "sentAt"
          FROM zapcloud.campaign_executions ce
          JOIN zapcloud.customer_orders co ON co."crmCustomerId" = ce."crmCustomerId"
          WHERE ce."campaignId" IN (${idList})
            AND ce.status = 'SENT'
            AND ce."sentAt" IS NOT NULL
            AND co."orderedAt" > ce."sentAt"
            AND co."orderedAt" < ce."sentAt" + INTERVAL '720 hours'
          GROUP BY co.id, co."orderedAt"
        ) AS distinct_orders
      `);
      rapidas = Number(rows[0]?.rapidas) || 0;
      medias  = Number(rows[0]?.medias)  || 0;
      lentas  = Number(rows[0]?.lentas)  || 0;
    }

    res.json({ success: true, data: { rapidas, medias, lentas } });
  } catch (err) {
    console.error('[Campaign] Erro no relatório de velocidade:', err.message);
    res.status(500).json({ success: false, message: 'Erro ao gerar relatório de velocidade.' });
  }
};

// ─── Recorrência pós-campanha ─────────────────────────────────────────────────
// Clientes que compraram na janela de 30 dias E voltaram a comprar depois dela.
const getCampaignRecurrenceReport = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { startDate, endDate } = req.query;
    const campaignIds = await findReportCampaignIds(wabaAccountId, startDate, endDate);

    let voltaram = 0;
    if (campaignIds.length > 0) {
      const idList = campaignIds.map(id => `'${id}'`).join(',');
      const rows = await prisma.$queryRawUnsafe(`
        SELECT COUNT(DISTINCT ce."crmCustomerId")::int AS voltaram
        FROM zapcloud.campaign_executions ce
        WHERE ce."campaignId" IN (${idList})
          AND ce.status = 'SENT'
          AND ce."sentAt" IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM zapcloud.customer_orders co
            WHERE co."crmCustomerId" = ce."crmCustomerId"
              AND co."orderedAt" > ce."sentAt"
              AND co."orderedAt" < ce."sentAt" + INTERVAL '720 hours'
          )
          AND EXISTS (
            SELECT 1 FROM zapcloud.customer_orders co2
            WHERE co2."crmCustomerId" = ce."crmCustomerId"
              AND co2."orderedAt" > (
                SELECT MIN(co3."orderedAt")
                FROM zapcloud.customer_orders co3
                WHERE co3."crmCustomerId" = ce."crmCustomerId"
                  AND co3."orderedAt" > ce."sentAt"
                  AND co3."orderedAt" < ce."sentAt" + INTERVAL '720 hours'
              )
          )
      `);
      voltaram = Number(rows[0]?.voltaram) || 0;
    }

    res.json({ success: true, data: { voltaram } });
  } catch (err) {
    console.error('[Campaign] Erro no relatório de recorrência:', err.message);
    res.status(500).json({ success: false, message: 'Erro ao gerar relatório de recorrência.' });
  }
};

// ─── Conversões da campanha ────────────────────────────────────────────────────
// Cruza execuções enviadas com pedidos realizados após o envio dentro de uma janela.
const getCampaignConversions = async (req, res) => {
  try {
    const { wabaAccountId, campaignId } = req.params;
    const windowHours = Math.min(parseInt(req.query.windowHours) || 48, 720);

    const campaign = await prisma.campaign.findFirst({ where: { id: campaignId, wabaAccountId } });
    if (!campaign) return res.status(404).json({ success: false, message: 'Campanha não encontrada.' });

    // windowHours já é inteiro validado (parseInt + Math.min), seguro embutir no SQL
    // DISTINCT no subquery deduplica pedidos antes do SUM; conversions conta
    // pedidos únicos realizados na janela, não clientes únicos
    const result = await prisma.$queryRawUnsafe(`
      SELECT
        COUNT(DISTINCT id)::int        AS conversions,
        COALESCE(SUM(total), 0)::float AS revenue
      FROM (
        SELECT DISTINCT co.id, co.total
        FROM zapcloud.campaign_executions ce
        JOIN zapcloud.customer_orders co ON co."crmCustomerId" = ce."crmCustomerId"
        WHERE ce."campaignId" = $1
          AND ce.status = 'SENT'
          AND ce."sentAt" IS NOT NULL
          AND co."orderedAt" > ce."sentAt"
          AND co."orderedAt" < ce."sentAt" + INTERVAL '${windowHours} hours'
      ) AS distinct_orders
    `, campaignId);

    const row = result[0] || {};
    const conversions = Number(row.conversions) || 0;
    const revenue = Number(row.revenue) || 0;
    const sent = campaign.sentCount || 0;

    res.json({
      success: true,
      data: {
        conversions,
        revenue,
        conversionRate: sent > 0 ? Math.round((conversions / sent) * 100) : 0,
        windowHours,
      },
    });
  } catch (err) {
    console.error('[Campaign] Erro ao buscar conversões:', err.message);
    res.status(500).json({ success: false, message: 'Erro ao buscar conversões.' });
  }
};

// ─── Envio de teste ───────────────────────────────────────────────────────────
const testSend = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { phone, message, templateId, templateParams } = req.body;

    if (!phone || (!message && !templateId)) {
      return res.status(400).json({ success: false, message: 'Telefone e template (ou mensagem) são obrigatórios.' });
    }

    const wabaAccount = await prisma.wabaAccount.findUnique({ where: { id: wabaAccountId } });
    if (!wabaAccount) return res.status(404).json({ success: false, message: 'Conta WABA não encontrada.' });

    let template = null;
    if (templateId) {
      template = await prisma.template.findFirst({ where: { id: templateId, wabaAccountId } });
      if (!template) return res.status(404).json({ success: false, message: 'Template não encontrado nesta conta.' });
      if (template.status !== 'APPROVED') {
        return res.status(400).json({
          success: false,
          message: `Template com status ${template.status}. Aguarde a aprovação da Meta para testar.`,
        });
      }
      if (missingHeaderImage(template)) {
        return res.status(400).json({
          success: false,
          message: 'O template tem header de imagem, mas nenhuma imagem está configurada. Edite o template e envie a imagem novamente.',
        });
      }
    }

    // Busca dados do cliente pelo telefone para substituir variáveis
    const normalized = normalizePhone(phone);
    const customer = await prisma.crmCustomer.findFirst({
      where: { wabaAccountId, phone: normalized },
    }) || {
      name: 'Cliente',
      favoriteItems: [],
      daysSinceOrder: 0,
      totalOrders: 0,
      averageTicket: 0,
    };

    const params = Array.isArray(templateParams) ? templateParams : [];
    // Para test send usamos a linkUrl do template (URL real do negócio) como
    // trackingUrl — evita enviar domínio desconhecido (Railway) que a Meta bloqueia.
    // buttonParam "teste" preenche o {{1}} de botão dinâmico sem gerar execução.
    const testCtx = template ? { trackingUrl: template.linkUrl || '', buttonParam: 'teste' } : undefined;
    const finalMessage = template
      ? renderTemplateBody(template.bodyText, params, customer, testCtx)
      : buildMessage(message, customer);

    const response = await axios.post(
      `${META_BASE_URL}/${META_API_VERSION}/${wabaAccount.phoneNumberId}/messages`,
      buildMetaPayload({ to: normalized, template, templateParams: params, customer, ctx: testCtx, fallbackText: finalMessage }),
      { headers: { Authorization: `Bearer ${wabaAccount.accessToken}`, 'Content-Type': 'application/json' } }
    );

    const waMessageId = response.data?.messages?.[0]?.id;

    // Grava o teste em messages: aparece em Conversas e o webhook de status
    // (processStatusUpdate) registra DELIVERED/READ/FAILED pelo waMessageId.
    await recordOutboundMessage({
      wabaAccountId,
      waId: response.data?.contacts?.[0]?.wa_id || normalized,
      contactName: customer.name,
      waMessageId,
      type: template ? 'TEMPLATE' : 'TEXT',
      content: template
        ? { test: true, templateName: template.name, templateBody: finalMessage }
        : { test: true, text: finalMessage },
      sentAt: new Date(),
    });

    console.log('[Campaign] Teste enviado para', normalized, '| msgId:', waMessageId);
    res.json({ success: true, message: 'Mensagem de teste enviada!', data: { phone: normalized, finalMessage, waMessageId } });
  } catch (err) {
    console.error('[Campaign] Erro no envio de teste:', err?.response?.data || err.message);
    res.status(500).json({ success: false, message: metaError(err) });
  }
};

// ─── Pausar disparo em andamento ──────────────────────────────────────────────
// O loop de envio checa o status antes de cada mensagem — o lote em andamento
// para no próximo cliente e os pendentes ficam aguardando o retomar.
const pauseCampaign = async (req, res) => {
  try {
    const { wabaAccountId, campaignId } = req.params;
    const campaign = await prisma.campaign.findFirst({ where: { id: campaignId, wabaAccountId } });
    if (!campaign) return res.status(404).json({ success: false, message: 'Campanha não encontrada.' });
    if (campaign.status !== 'RUNNING') {
      return res.status(400).json({ success: false, message: `Só é possível pausar campanha em disparo (status: ${campaign.status}).` });
    }

    const updated = await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: 'PAUSED' },
    });

    res.json({ success: true, message: 'Campanha pausada. O envio para no próximo cliente.', data: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao pausar campanha.', error: err.message });
  }
};

// ─── Retomar campanha pausada ─────────────────────────────────────────────────
// PAUSED → RUNNING. O frontend volta a chamar /execute em lotes na sequência;
// a unique constraint de campaign_executions garante que ninguém recebe duas vezes.
const resumeCampaign = async (req, res) => {
  try {
    const { wabaAccountId, campaignId } = req.params;
    const campaign = await prisma.campaign.findFirst({ where: { id: campaignId, wabaAccountId } });
    if (!campaign) return res.status(404).json({ success: false, message: 'Campanha não encontrada.' });
    if (campaign.status !== 'PAUSED') {
      return res.status(400).json({ success: false, message: `Só é possível retomar campanha pausada (status: ${campaign.status}).` });
    }

    const updated = await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: 'RUNNING' },
    });

    res.json({ success: true, message: 'Campanha retomada.', data: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao retomar campanha.', error: err.message });
  }
};

// ─── Força conclusão de campanha travada em RUNNING ──────────────────────────
const forceCompleteCampaign = async (req, res) => {
  try {
    const { wabaAccountId, campaignId } = req.params;
    const campaign = await prisma.campaign.findFirst({ where: { id: campaignId, wabaAccountId } });
    if (!campaign) return res.status(404).json({ success: false, message: 'Campanha não encontrada.' });
    if (campaign.status !== 'RUNNING') {
      return res.status(400).json({ success: false, message: `Campanha não está em RUNNING (status: ${campaign.status}).` });
    }

    // Conta execuções já processadas diretamente no banco
    const [sentResult, failedResult] = await Promise.all([
      prisma.campaignExecution.count({ where: { campaignId, status: 'SENT' } }),
      prisma.campaignExecution.count({ where: { campaignId, status: 'FAILED' } }),
    ]);

    const unitCost = campaign.estimatedCost && campaign.totalRecipients
      ? campaign.estimatedCost / campaign.totalRecipients
      : 0;

    await prisma.campaign.update({
      where: { id: campaignId },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        sentCount: sentResult,
        failedCount: failedResult,
        totalCost: unitCost ? Number((sentResult * unitCost).toFixed(2)) : null,
      },
    });

    res.json({ success: true, message: `Campanha marcada como concluída: ${sentResult} enviadas, ${failedResult} falhas.` });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao forçar conclusão.', error: err.message });
  }
};

// ─── Clientes convertidos da campanha ────────────────────────────────────────
// Lista quem comprou após receber o disparo, com pedidos e receita por cliente.
const getCampaignConverters = async (req, res) => {
  try {
    const { wabaAccountId, campaignId } = req.params;
    const windowHours = 720;

    const campaign = await prisma.campaign.findFirst({ where: { id: campaignId, wabaAccountId } });
    if (!campaign) return res.status(404).json({ success: false, message: 'Campanha não encontrada.' });

    const rows = await prisma.$queryRawUnsafe(`
      SELECT
        c.name,
        c.phone,
        COUNT(DISTINCT co.id)::int        AS pedidos,
        COALESCE(SUM(co.total), 0)::float AS receita,
        MAX(co."orderedAt")               AS ultimo_pedido
      FROM zapcloud.campaign_executions ce
      JOIN zapcloud.crm_customers c    ON c.id = ce."crmCustomerId"
      JOIN zapcloud.customer_orders co ON co."crmCustomerId" = ce."crmCustomerId"
      WHERE ce."campaignId" = $1
        AND ce.status = 'SENT' AND ce."sentAt" IS NOT NULL
        AND co."orderedAt" > ce."sentAt"
        AND co."orderedAt" < ce."sentAt" + INTERVAL '${windowHours} hours'
      GROUP BY c.id, c.name, c.phone
      ORDER BY receita DESC
    `, campaignId);

    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('[Campaign] Erro ao buscar convertidos:', err.message);
    res.status(500).json({ success: false, message: 'Erro ao buscar clientes convertidos.' });
  }
};

module.exports = { buildFilter, listRecipients, listCampaigns, createCampaign, previewSegment, getSegmentOptions, executeCampaign, getCampaign, testSend, trackClick, getCampaignConversions, getCampaignReport, getCampaignSpeedReport, getCampaignRecurrenceReport, pauseCampaign, resumeCampaign, forceCompleteCampaign, getCampaignConverters, deleteReportSnapshot };
