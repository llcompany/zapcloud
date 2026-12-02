const axios = require('axios');


const prisma = require('../utils/prisma');
const { resolveMetaMedia, downloadMetaMedia, archiveInboundMedia, readArchivedMedia } = require('../utils/whatsappMedia');

const META_BASE_URL = process.env.META_BASE_URL || 'https://graph.facebook.com';
const META_API_VERSION = process.env.META_API_VERSION || 'v19.0';

// ─── Helper: buscar conta WABA do usuário ─────────────────────────────────────

const getWabaAccount = async (userId, wabaAccountId) => {
  return prisma.wabaAccount.findFirst({
    where: { id: wabaAccountId, userId, isActive: true },
  });
};

// ─── Enviar mensagem de texto ─────────────────────────────────────────────────

const sendTextMessage = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { to, message } = req.body;

    const wabaAccount = await getWabaAccount(req.user.id, wabaAccountId);
    if (!wabaAccount) {
      return res.status(404).json({ success: false, message: 'Conta WABA não encontrada.' });
    }

    // Buscar ou criar contato
    let contact = await prisma.contact.upsert({
      where: { wabaAccountId_phone: { wabaAccountId, phone: to } },
      update: {},
      create: { wabaAccountId, phone: to },
    });

    // Registrar mensagem como PENDING
    const dbMessage = await prisma.message.create({
      data: {
        wabaAccountId,
        contactId: contact.id,
        userId: req.user.id,
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: 'PENDING',
        content: { text: message },
      },
    });

    // Enviar para a API da Meta
    const metaUrl = `${META_BASE_URL}/${META_API_VERSION}/${wabaAccount.phoneNumberId}/messages`;
    console.log(`[WhatsApp] sendTextMessage → to=${to} phoneNumberId=${wabaAccount.phoneNumberId} url=${metaUrl}`);
    const response = await axios.post(
      metaUrl,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { body: message },
      },
      {
        headers: {
          Authorization: `Bearer ${wabaAccount.accessToken}`,
          'Content-Type': 'application/json',
        },
      }
    );

    const waMessageId = response.data?.messages?.[0]?.id;
    console.log(`[WhatsApp] sendTextMessage → Meta OK waMessageId=${waMessageId}`);

    // Atualizar status para SENT
    await prisma.message.update({
      where: { id: dbMessage.id },
      data: { status: 'SENT', waMessageId, sentAt: new Date() },
    });

    return res.json({
      success: true,
      message: 'Mensagem enviada com sucesso.',
      data: { messageId: dbMessage.id, waMessageId },
    });
  } catch (error) {
    const errData = error?.response?.data;
    console.error('[WhatsApp] sendTextMessage ERRO:', JSON.stringify(errData || error.message));
    // Marcar mensagem como FAILED no banco
    try {
      await prisma.message.updateMany({
        where: { wabaAccountId, direction: 'OUTBOUND', status: 'PENDING' },
        data: { status: 'FAILED', errorMessage: errData?.error?.message || error.message },
      });
    } catch {}
    return res.status(500).json({
      success: false,
      message: 'Erro ao enviar mensagem.',
      error: errData,
    });
  }
};

// ─── Enviar mídia (imagem, áudio, vídeo, documento) ──────────────────────────

const FormData = require('form-data');

const sendMediaMessage = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { to, caption } = req.body;
    const file = req.file;

    if (!file || !to) {
      return res.status(400).json({ success: false, message: 'Arquivo e destinatário são obrigatórios.' });
    }

    const wabaAccount = await getWabaAccount(req.user.id, wabaAccountId);
    if (!wabaAccount) {
      return res.status(404).json({ success: false, message: 'Conta WABA não encontrada.' });
    }

    // Determinar tipo WhatsApp a partir do MIME
    const mime = file.mimetype || 'application/octet-stream';
    let waType;
    if (mime.startsWith('image/')) waType = 'image';
    else if (mime.startsWith('audio/')) waType = 'audio';
    else if (mime.startsWith('video/')) waType = 'video';
    else waType = 'document';

    // 1. Upload da mídia para a Meta
    const form = new FormData();
    form.append('file', file.buffer, { filename: file.originalname || 'media', contentType: mime });
    form.append('messaging_product', 'whatsapp');
    form.append('type', mime);

    const uploadRes = await axios.post(
      `${META_BASE_URL}/${META_API_VERSION}/${wabaAccount.phoneNumberId}/media`,
      form,
      { headers: { ...form.getHeaders(), Authorization: `Bearer ${wabaAccount.accessToken}` } }
    );
    const mediaId = uploadRes.data.id;
    if (!mediaId) throw new Error('Meta não retornou media_id');

    // 2. Enviar mensagem com a mídia
    const msgBody = { id: mediaId };
    if (caption && waType !== 'audio') msgBody.caption = caption;
    if (waType === 'document' && file.originalname) msgBody.filename = file.originalname;

    const sendRes = await axios.post(
      `${META_BASE_URL}/${META_API_VERSION}/${wabaAccount.phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: waType, [waType]: msgBody },
      { headers: { Authorization: `Bearer ${wabaAccount.accessToken}`, 'Content-Type': 'application/json' } }
    );
    const waMessageId = sendRes.data?.messages?.[0]?.id;

    // 3. Salvar no banco
    const contact = await prisma.contact.upsert({
      where: { wabaAccountId_phone: { wabaAccountId, phone: to } },
      update: { lastSeenAt: new Date() },
      create: { wabaAccountId, phone: to, lastSeenAt: new Date() },
    });
    await prisma.message.create({
      data: {
        wabaAccountId, contactId: contact.id, userId: req.user.id,
        direction: 'OUTBOUND', type: waType.toUpperCase(), status: 'SENT', waMessageId,
        content: { mediaId, caption: caption || null, filename: file.originalname || null },
      },
    });

    return res.json({ success: true, data: { waMessageId, mediaId } });
  } catch (error) {
    console.error('[WhatsApp] sendMediaMessage:', error?.response?.data || error.message);
    return res.status(500).json({ success: false, message: 'Erro ao enviar mídia.', error: error?.response?.data });
  }
};

// ─── Enviar template ──────────────────────────────────────────────────────────

const sendTemplate = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { to, templateName, language = 'pt_BR', components = [] } = req.body;

    const wabaAccount = await getWabaAccount(req.user.id, wabaAccountId);
    if (!wabaAccount) {
      return res.status(404).json({ success: false, message: 'Conta WABA não encontrada.' });
    }

    let contact = await prisma.contact.upsert({
      where: { wabaAccountId_phone: { wabaAccountId, phone: to } },
      update: {},
      create: { wabaAccountId, phone: to },
    });

    const dbMessage = await prisma.message.create({
      data: {
        wabaAccountId,
        contactId: contact.id,
        userId: req.user.id,
        direction: 'OUTBOUND',
        type: 'TEMPLATE',
        status: 'PENDING',
        content: { templateName, language, components },
      },
    });

    const response = await axios.post(
      `${META_BASE_URL}/${META_API_VERSION}/${wabaAccount.phoneNumberId}/messages`,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'template',
        template: { name: templateName, language: { code: language }, components },
      },
      {
        headers: {
          Authorization: `Bearer ${wabaAccount.accessToken}`,
          'Content-Type': 'application/json',
        },
      }
    );

    const waMessageId = response.data?.messages?.[0]?.id;

    await prisma.message.update({
      where: { id: dbMessage.id },
      data: { status: 'SENT', waMessageId, sentAt: new Date() },
    });

    return res.json({
      success: true,
      message: 'Template enviado com sucesso.',
      data: { messageId: dbMessage.id, waMessageId },
    });
  } catch (error) {
    console.error('[WhatsApp] sendTemplate:', error?.response?.data || error.message);
    return res.status(500).json({
      success: false,
      message: 'Erro ao enviar template.',
      error: error?.response?.data,
    });
  }
};

// ─── Webhook - Verificação ────────────────────────────────────────────────────

const webhookVerify = (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.META_VERIFY_TOKEN) {
    console.log('[Webhook] Verificado com sucesso.');
    return res.status(200).send(challenge);
  }

  return res.status(403).json({ success: false, message: 'Token de verificação inválido.' });
};

// ─── Webhook - Receber eventos ────────────────────────────────────────────────

const webhookReceive = async (req, res) => {
  try {
    // Responder imediatamente para a Meta
    res.status(200).send('EVENT_RECEIVED');
    console.log('[Webhook] POST recebido - Content-Type:', req.headers['content-type'], '| body type:', typeof req.body, '| isBuffer:', Buffer.isBuffer(req.body));

    // req.body pode ser Buffer (express.raw) ou objeto (express.json)
    const body = Buffer.isBuffer(req.body)
      ? JSON.parse(req.body.toString('utf8'))
      : typeof req.body === 'string'
        ? JSON.parse(req.body)
        : req.body;

    console.log('[Webhook] body.object:', body?.object);
    if (!body || body.object !== 'whatsapp_business_account') return;

    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value;
        if (!value) continue;

        // Mensagens recebidas
        if (value.messages) {
          for (const msg of value.messages) {
            await processInboundMessage(value, msg);
          }
        }

        // Atualizações de status
        if (value.statuses) {
          for (const status of value.statuses) {
            await processStatusUpdate(status);
          }
        }
      }
    }
  } catch (error) {
    console.error('[Webhook] Erro ao processar evento:', error);
  }
};

// ─── Auto-reply: redirecionar cliente para o WhatsApp de atendimento ─────────

const AUTO_REPLY_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24h

// contactId → timestamp do último auto-reply enviado
const autoReplyCache = new Map();

const sendAutoReply = async (wabaAccount, contact) => {
  try {
    // Texto configurado por conta; null/vazio = auto-reply desativado
    const autoReplyText = wabaAccount.autoReplyText?.trim();
    if (!autoReplyText) return;

    const lastSent = autoReplyCache.get(contact.id);
    if (lastSent && Date.now() - lastSent < AUTO_REPLY_COOLDOWN_MS) return;

    autoReplyCache.set(contact.id, Date.now());

    const response = await axios.post(
      `${META_BASE_URL}/${META_API_VERSION}/${wabaAccount.phoneNumberId}/messages`,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: contact.phone,
        type: 'text',
        text: { body: autoReplyText },
      },
      {
        headers: {
          Authorization: `Bearer ${wabaAccount.accessToken}`,
          'Content-Type': 'application/json',
        },
      }
    );

    const waMessageId = response.data?.messages?.[0]?.id;

    await prisma.message.create({
      data: {
        wabaAccountId: wabaAccount.id,
        contactId: contact.id,
        userId: wabaAccount.userId,
        waMessageId,
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: 'SENT',
        content: { text: autoReplyText },
        sentAt: new Date(),
      },
    });

    console.log(`[Webhook] Auto-reply enviado para ${contact.phone}`);
  } catch (error) {
    // Se o envio falhou, libera para tentar de novo na próxima mensagem
    autoReplyCache.delete(contact.id);
    console.error('[Webhook] sendAutoReply:', error?.response?.data || error.message);
  }
};

const processInboundMessage = async (value, msg) => {
  try {
    const wabaId = value.metadata?.phone_number_id;
    console.log(`[Webhook] processInboundMessage - phoneNumberId recebido: "${wabaId}"`);

    const wabaAccount = await prisma.wabaAccount.findUnique({
      where: { phoneNumberId: wabaId },
    });
    console.log(`[Webhook] wabaAccount encontrado: ${wabaAccount ? wabaAccount.id : 'NÃO ENCONTRADO'}`);
    if (!wabaAccount) {
      // Listar todos para debug
      const all = await prisma.wabaAccount.findMany({ select: { id: true, phoneNumberId: true, isActive: true } });
      console.log('[Webhook] Contas cadastradas:', JSON.stringify(all));
      return;
    }

    const phone = msg.from;

    const contact = await prisma.contact.upsert({
      where: { wabaAccountId_phone: { wabaAccountId: wabaAccount.id, phone } },
      update: { lastSeenAt: new Date() },
      create: {
        wabaAccountId: wabaAccount.id,
        phone,
        name: value.contacts?.[0]?.profile?.name,
        lastSeenAt: new Date(),
      },
    });

    // Montar conteúdo dependendo do tipo
    let type = 'TEXT';
    let content = {};

    if (msg.type === 'text') {
      content = { text: msg.text?.body };
    } else if (['image', 'audio', 'video', 'document'].includes(msg.type)) {
      type = msg.type.toUpperCase();
      const media = msg[msg.type] || {};
      // filename só vem em document; mimeType ajuda o frontend antes do download
      content = { mediaId: media.id, caption: media.caption, mimeType: media.mime_type, filename: media.filename };
    } else {
      content = msg[msg.type] || {};
    }

    const saved = await prisma.message.create({
      data: {
        wabaAccountId: wabaAccount.id,
        contactId: contact.id,
        waMessageId: msg.id,
        direction: 'INBOUND',
        type,
        status: 'DELIVERED',
        content,
        deliveredAt: new Date(),
      },
    });

    console.log(`[Webhook] Mensagem recebida de ${phone}`);

    // Arquiva a mídia no Supabase já agora: a Meta só guarda o arquivo por ~7 dias.
    // Sem await — um vídeo grande não pode atrasar as próximas mensagens do lote.
    if (content.mediaId) {
      archiveInboundMedia({
        messageId: saved.id,
        wabaAccountId: wabaAccount.id,
        accessToken: wabaAccount.accessToken,
        content,
      });
    }

    // Auto-reply, exceto se a mensagem vier do próprio número da conta (evitar loop)
    if (phone !== wabaAccount.phoneNumberId && phone !== value.metadata?.display_phone_number) {
      await sendAutoReply(wabaAccount, contact);
    }
  } catch (error) {
    console.error('[Webhook] processInboundMessage:', error);
  }
};

const processStatusUpdate = async (status) => {
  try {
    const { id: waMessageId, status: newStatus, timestamp } = status;

    const statusMap = {
      sent: 'SENT',
      delivered: 'DELIVERED',
      read: 'READ',
      failed: 'FAILED',
    };

    const mappedStatus = statusMap[newStatus];
    if (!mappedStatus) return;

    const updateData = { status: mappedStatus };
    if (newStatus === 'delivered') updateData.deliveredAt = new Date(Number(timestamp) * 1000);
    if (newStatus === 'read') updateData.readAt = new Date(Number(timestamp) * 1000);
    if (newStatus === 'failed') updateData.errorMessage = status.errors?.[0]?.message;

    await prisma.message.updateMany({
      where: { waMessageId },
      data: updateData,
    });

    // Mensagens de campanha vivem em campaign_executions, não em messages
    if (newStatus === 'read') {
      await markCampaignExecutionRead(waMessageId, updateData.readAt);
    }
  } catch (error) {
    console.error('[Webhook] processStatusUpdate:', error);
  }
};

/**
 * Marca a execução de campanha como lida e incrementa readCount na campanha.
 * A Meta reenvia o mesmo status em retries, então só conta a primeira vez.
 */
const markCampaignExecutionRead = async (waMessageId, readAt) => {
  try {
    if (!waMessageId) return;

    const execution = await prisma.campaignExecution.findFirst({
      where: { waMessageId, readAt: null },
      select: { id: true, campaignId: true },
    });
    if (!execution) return;

    // updateMany com readAt:null garante que só um webhook concorrente vence a corrida
    const updated = await prisma.campaignExecution.updateMany({
      where: { id: execution.id, readAt: null },
      data: { readAt: readAt || new Date() },
    });
    if (updated.count === 0) return;

    await prisma.campaign.update({
      where: { id: execution.campaignId },
      data: { readCount: { increment: 1 } },
    });

    console.log('[Webhook] Campanha', execution.campaignId, '- leitura registrada:', waMessageId);
  } catch (error) {
    console.error('[Webhook] markCampaignExecutionRead:', error);
  }
};

// ─── Listar mensagens de um contato ──────────────────────────────────────────

const getMessages = async (req, res) => {
  try {
    const { wabaAccountId, contactId } = req.params;
    const { page = 1, limit = 50 } = req.query;

    const wabaAccount = await getWabaAccount(req.user.id, wabaAccountId);
    if (!wabaAccount) {
      return res.status(404).json({ success: false, message: 'Conta WABA não encontrada.' });
    }

    const skip = (Number(page) - 1) * Number(limit);

    const [messages, total] = await Promise.all([
      prisma.message.findMany({
        where: { wabaAccountId, contactId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: Number(limit),
      }),
      prisma.message.count({ where: { wabaAccountId, contactId } }),
    ]);

    return res.json({
      success: true,
      data: { messages, pagination: { page: Number(page), limit: Number(limit), total } },
    });
  } catch (error) {
    console.error('[WhatsApp] getMessages:', error);
    return res.status(500).json({ success: false, message: 'Erro ao buscar mensagens.' });
  }
};

// ─── Proxy de mídia recebida (imagem, áudio, vídeo, documento) ───────────────
// O navegador não acessa a mídia da Meta: o download exige o token da conta e a
// URL devolvida pela Meta expira em minutos.
// 1) Mídia já arquivada (content.storagePath) → serve do Supabase (bucket privado).
// 2) Senão → resolve a URL na Meta e repassa em stream. O mediaId só vale enquanto
//    a Meta guarda a mídia (observado: ~7 dias); depois disso respondemos 404.

const getMedia = async (req, res) => {
  try {
    const { wabaAccountId, mediaId } = req.params;
    if (!/^\d{1,40}$/.test(mediaId)) {
      return res.status(400).json({ success: false, message: 'ID de mídia inválido.' });
    }

    const wabaAccount = await getWabaAccount(req.user.id, wabaAccountId);
    if (!wabaAccount) {
      return res.status(404).json({ success: false, message: 'Conta WABA não encontrada.' });
    }

    // A mídia precisa pertencer a uma mensagem desta conta — impede usar o
    // token da conta para baixar mídias arbitrárias
    const owned = await prisma.message.findFirst({
      where: { wabaAccountId, content: { path: ['mediaId'], equals: mediaId } },
      select: { id: true, content: true },
    });
    if (!owned) {
      return res.status(404).json({ success: false, message: 'Mídia não encontrada.' });
    }

    // 1) Cópia permanente no Supabase
    const { storagePath, mimeType } = owned.content || {};
    if (storagePath) {
      const buffer = await readArchivedMedia(storagePath);
      if (buffer) {
        res.set('Content-Type', mimeType || 'application/octet-stream');
        res.set('Content-Length', String(buffer.length));
        // Arquivo no Supabase não muda: cache mais longo no navegador
        res.set('Cache-Control', 'private, max-age=86400');
        return res.end(buffer);
      }
      // Falhou a leitura no Supabase: tenta a Meta abaixo como reserva
    }

    // Já confirmada como expirada (scripts/archive-old-media.js): nem consulta a Meta
    if (owned.content?.expired) {
      return res.status(404).json({ success: false, message: 'Mídia indisponível (expirou na Meta antes de ser arquivada).' });
    }

    // 2) Meta (enquanto ela ainda guardar o arquivo)
    let info;
    try {
      info = await resolveMetaMedia(mediaId, wabaAccount.accessToken);
    } catch (err) {
      if (err.unexpectedUrl) {
        console.error('[WhatsApp] getMedia:', err.message);
        return res.status(502).json({ success: false, message: 'Resposta inesperada da Meta ao buscar a mídia.' });
      }
      console.warn('[WhatsApp] getMedia: Meta não retornou a mídia', mediaId, '→', err.response?.data?.error?.message || err.message);
      return res.status(404).json({ success: false, message: 'Mídia indisponível (pode ter expirado na Meta).' });
    }

    const file = await downloadMetaMedia(info.url, wabaAccount.accessToken, 'stream');

    // Rede de segurança: se o arquivamento do webhook falhou, arquiva agora
    // (em paralelo, sem atrasar a resposta)
    if (!storagePath) {
      archiveInboundMedia({ messageId: owned.id, wabaAccountId, accessToken: wabaAccount.accessToken, content: owned.content });
    }

    res.set('Content-Type', info.mime_type || file.headers['content-type'] || 'application/octet-stream');
    if (file.headers['content-length']) res.set('Content-Length', file.headers['content-length']);
    // Cache de 1h no navegador: reabrir a conversa não baixa tudo de novo
    res.set('Cache-Control', 'private, max-age=3600');

    file.data.on('error', (err) => {
      console.error('[WhatsApp] getMedia: erro no stream da mídia', mediaId, '→', err.message);
      res.destroy(err);
    });
    file.data.pipe(res);
  } catch (error) {
    console.error('[WhatsApp] getMedia:', error.message);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Erro ao buscar mídia.' });
    }
  }
};

module.exports = { sendTextMessage, sendMediaMessage, sendTemplate, webhookVerify, webhookReceive, getMessages, getMedia };
