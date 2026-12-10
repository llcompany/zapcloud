const axios = require('axios');


const prisma = require('../utils/prisma');

const META_BASE_URL = process.env.META_BASE_URL || 'https://graph.facebook.com';
const META_API_VERSION = process.env.META_API_VERSION || 'v19.0';

/**
 * EMBEDDED SIGNUP - Fluxo OAuth 2.0 da Meta
 *
 * 1. Frontend abre o popup do Facebook com a URL gerada aqui
 * 2. Usuário faz login e concede permissões
 * 3. Meta redireciona para META_REDIRECT_URI com ?code=...
 * 4. Backend troca o code por um access_token
 * 5. Backend busca o WABA e número de telefone vinculados
 * 6. Salva tudo no banco e retorna ao frontend
 */

// ─── Step 1: Gerar URL de autorização ────────────────────────────────────────

const getAuthUrl = (req, res) => {
  const params = new URLSearchParams({
    client_id: process.env.META_APP_ID,
    redirect_uri: process.env.META_REDIRECT_URI,
    scope: [
      'whatsapp_business_management',
      'whatsapp_business_messaging',
      'business_management',
    ].join(','),
    response_type: 'code',
    state: req.user.id, // passamos o userId como state para segurança
  });

  const authUrl = `https://www.facebook.com/dialog/oauth?${params.toString()}`;

  return res.json({ success: true, data: { authUrl } });
};

// ─── Step 2: Callback - trocar code por token ─────────────────────────────────

const handleCallback = async (req, res) => {
  try {
    const { code, state: userId, error, error_description } = req.query;

    if (error) {
      console.error('[Meta Callback] Erro da Meta:', error, error_description);
      return res.status(400).json({
        success: false,
        message: `Erro no fluxo de autorização: ${error_description || error}`,
      });
    }

    if (!code || !userId) {
      return res.status(400).json({ success: false, message: 'Parâmetros inválidos.' });
    }

    // Verificar que o user existe
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ success: false, message: 'Usuário não encontrado.' });
    }

    // Trocar code por access_token
    const tokenResponse = await axios.get(`${META_BASE_URL}/oauth/access_token`, {
      params: {
        client_id: process.env.META_APP_ID,
        client_secret: process.env.META_APP_SECRET,
        redirect_uri: process.env.META_REDIRECT_URI,
        code,
      },
    });

    const shortLivedToken = tokenResponse.data.access_token;

    // Obter token de longa duração (60 dias)
    const longLivedResponse = await axios.get(
      `${META_BASE_URL}/oauth/access_token`,
      {
        params: {
          grant_type: 'fb_exchange_token',
          client_id: process.env.META_APP_ID,
          client_secret: process.env.META_APP_SECRET,
          fb_exchange_token: shortLivedToken,
        },
      }
    );

    const accessToken = longLivedResponse.data.access_token;

    // Buscar WABAs vinculados ao usuário
    const wabasResponse = await axios.get(
      `${META_BASE_URL}/${META_API_VERSION}/me/businesses`,
      { params: { access_token: accessToken, fields: 'id,name,whatsapp_business_accounts' } }
    );

    const businesses = wabasResponse.data.data || [];

    const savedAccounts = [];

    for (const business of businesses) {
      const wabaList = business.whatsapp_business_accounts?.data || [];

      for (const waba of wabaList) {
        // Buscar números de telefone vinculados ao WABA
        const phonesResponse = await axios.get(
          `${META_BASE_URL}/${META_API_VERSION}/${waba.id}/phone_numbers`,
          { params: { access_token: accessToken } }
        );

        const phones = phonesResponse.data.data || [];

        for (const phone of phones) {
          const account = await prisma.wabaAccount.upsert({
            where: { wabaId: waba.id },
            update: {
              accessToken,
              phoneNumberId: phone.id,
              displayName: phone.display_phone_number || phone.verified_name,
              isActive: true,
            },
            create: {
              userId: user.id,
              wabaId: waba.id,
              phoneNumberId: phone.id,
              displayName: phone.display_phone_number || phone.verified_name,
              accessToken,
            },
          });

          savedAccounts.push(account);
        }
      }
    }

    return res.json({
      success: true,
      message: 'Conta WhatsApp Business vinculada com sucesso.',
      data: { accounts: savedAccounts },
    });
  } catch (error) {
    console.error('[Meta Callback] Erro:', error?.response?.data || error.message);
    return res.status(500).json({
      success: false,
      message: 'Erro ao processar autorização da Meta.',
      error: error?.response?.data,
    });
  }
};

// ─── Listar contas WABA do usuário ────────────────────────────────────────────

const listWabaAccounts = async (req, res) => {
  try {
    const accounts = await prisma.wabaAccount.findMany({
      where: { userId: req.user.id, isActive: true },
      select: {
        id: true,
        wabaId: true,
        phoneNumberId: true,
        displayName: true,
        webhookVerified: true,
        isActive: true,
        createdAt: true,
      },
    });

    return res.json({ success: true, data: accounts });
  } catch (error) {
    console.error('[Meta] listWabaAccounts:', error);
    return res.status(500).json({ success: false, message: 'Erro ao listar contas.' });
  }
};

// ─── Desconectar conta WABA ───────────────────────────────────────────────────

const disconnectWabaAccount = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;

    const account = await prisma.wabaAccount.findFirst({
      where: { id: wabaAccountId, userId: req.user.id },
    });

    if (!account) {
      return res.status(404).json({ success: false, message: 'Conta não encontrada.' });
    }

    await prisma.wabaAccount.update({
      where: { id: wabaAccountId },
      data: { isActive: false },
    });

    return res.json({ success: true, message: 'Conta desconectada com sucesso.' });
  } catch (error) {
    console.error('[Meta] disconnectWabaAccount:', error);
    return res.status(500).json({ success: false, message: 'Erro ao desconectar conta.' });
  }
};

// ─── Atualizar token de acesso da conta WABA ─────────────────────────────────

const updateWabaToken = async (req, res) => {
  try {
    const { wabaAccountId } = req.params;
    const { accessToken } = req.body;

    if (!accessToken) {
      return res.status(400).json({ success: false, message: 'accessToken é obrigatório.' });
    }

    const account = await prisma.wabaAccount.findFirst({
      where: { id: wabaAccountId, userId: req.user.id },
    });

    if (!account) {
      return res.status(404).json({ success: false, message: 'Conta não encontrada.' });
    }

    const updated = await prisma.wabaAccount.update({
      where: { id: wabaAccountId },
      data: { accessToken, updatedAt: new Date() },
      select: { id: true, phoneNumberId: true, displayName: true, updatedAt: true },
    });

    return res.json({ success: true, message: 'Token atualizado com sucesso.', data: updated });
  } catch (error) {
    console.error('[Meta] updateWabaToken:', error);
    return res.status(500).json({ success: false, message: 'Erro ao atualizar token.' });
  }
};

// ─── Embedded Signup (JS SDK flow) ───────────────────────────────────────────
// Recebe o `code` gerado pelo FB.login() no frontend e faz a troca por token.
// redirect_uri DEVE ser 'https://www.facebook.com/connect/login_success.html'
// quando o código vem do JS SDK (diferente do fluxo de redirect server-side).

// Troca o code do Embedded Signup por access_token.
// Códigos de Business Integration (config_id) trocam sem redirect_uri;
// códigos do FB.login clássico exigem redirect_uri login_success.html — tenta os dois.
const exchangeSignupCode = async (code) => {
  const base = {
    client_id: process.env.META_APP_ID,
    client_secret: process.env.META_APP_SECRET,
    code,
  };
  let tokenRes;
  try {
    tokenRes = await axios.get(`${META_BASE_URL}/oauth/access_token`, { params: base });
  } catch (e) {
    tokenRes = await axios.get(`${META_BASE_URL}/oauth/access_token`, {
      params: { ...base, redirect_uri: 'https://www.facebook.com/connect/login_success.html' },
    });
  }
  return tokenRes.data.access_token;
};

// Tenta estender para token de longa duração (60 dias); tokens de Business
// Integration já nascem longos e a troca pode falhar — nesse caso mantém o original.
const toLongLivedToken = async (token) => {
  try {
    const llRes = await axios.get(`${META_BASE_URL}/oauth/access_token`, {
      params: {
        grant_type: 'fb_exchange_token',
        client_id: process.env.META_APP_ID,
        client_secret: process.env.META_APP_SECRET,
        fb_exchange_token: token,
      },
    });
    return llRes.data.access_token || token;
  } catch (e) {
    console.warn('[Embedded Signup] Troca por long-lived falhou, mantendo token original:', e.response?.data?.error?.message || e.message);
    return token;
  }
};

// Valida o token contra o número e retorna os dados do telefone (ou null)
const fetchPhoneInfo = async (phoneNumberId, accessToken) => {
  try {
    const r = await axios.get(`${META_BASE_URL}/${META_API_VERSION}/${phoneNumberId}`, {
      params: { fields: 'display_phone_number,verified_name,status', access_token: accessToken },
    });
    return r.data;
  } catch (e) {
    console.warn('[Embedded Signup] Token sem acesso ao número', phoneNumberId, ':', e.response?.data?.error?.message || e.message);
    return null;
  }
};

const subscribeAppToWaba = async (wabaId, accessToken) => {
  try {
    await axios.post(
      `${META_BASE_URL}/${META_API_VERSION}/${wabaId}/subscribed_apps`,
      null,
      { params: { access_token: accessToken } }
    );
    console.log('[Embedded Signup] App inscrito no WABA:', wabaId);
    return true;
  } catch (e) {
    console.warn('[Embedded Signup] Subscribe falhou:', e.response?.data || e.message);
    return false;
  }
};

// Registra o número na Cloud API (sai de "Pendente" para "Conectado").
// Best-effort: falha aqui não derruba o cadastro, só é logada.
// PIN de 6 dígitos (verificação em duas etapas); configurável via WHATSAPP_REGISTER_PIN.
const registerPhoneNumber = async (phoneNumberId, accessToken, currentStatus) => {
  if (currentStatus === 'CONNECTED') return true;
  try {
    await axios.post(
      `${META_BASE_URL}/${META_API_VERSION}/${phoneNumberId}/register`,
      { messaging_product: 'whatsapp', pin: process.env.WHATSAPP_REGISTER_PIN || '123456' },
      { params: { access_token: accessToken } }
    );
    console.log('[Embedded Signup] Número registrado na Cloud API:', phoneNumberId);
    return true;
  } catch (e) {
    console.warn('[Embedded Signup] Register falhou:', phoneNumberId, e.response?.data?.error?.message || e.message);
    return false;
  }
};

const embeddedSignup = async (req, res) => {
  try {
    const { code, accessToken: rawToken, phoneNumberId, wabaId, replaceAccountId } = req.body;

    // Caso sessionInfoVersion:2 — phone_number_id e waba_id vêm do frontend,
    // idealmente acompanhados do `code` para gerar um token próprio da conta.
    if (phoneNumberId && wabaId) {
      // 1. Resolver um token válido: code > accessToken bruto > token já salvo no banco > env
      let accessToken = null;
      if (code) {
        accessToken = await toLongLivedToken(await exchangeSignupCode(code));
      } else if (rawToken) {
        accessToken = await toLongLivedToken(rawToken);
      } else {
        const existing =
          (await prisma.wabaAccount.findUnique({ where: { phoneNumberId } })) ||
          (await prisma.wabaAccount.findUnique({ where: { wabaId } }));
        accessToken = existing?.accessToken || process.env.WHATSAPP_TOKEN || null;
        if (accessToken) console.warn('[Embedded Signup] Sem code na requisição — reaproveitando token', existing ? 'da conta existente.' : 'do env WHATSAPP_TOKEN.');
      }
      if (!accessToken) {
        return res.status(422).json({ success: false, message: 'Nenhum token disponível. Refaça a conexão (code ausente).' });
      }

      // 2. Validar o token contra o número (evita salvar conta com token morto)
      const phoneInfo = await fetchPhoneInfo(phoneNumberId, accessToken);
      if (!phoneInfo) {
        return res.status(422).json({
          success: false,
          message: 'Token sem acesso ao número informado. Refaça a conexão com o WhatsApp.',
        });
      }

      // 3. Salvar — procura por phoneNumberId e também por wabaId (número pode ter migrado)
      const data = {
        wabaId,
        phoneNumberId,
        phoneNumber: phoneInfo.display_phone_number,
        displayName: phoneInfo.verified_name || phoneInfo.display_phone_number || 'WhatsApp Business',
        accessToken,
        isActive: true,
      };
      let account = null;

      // Troca de número: mantém a MESMA conta (CRM, campanhas, histórico e URL do
      // webhook do Multipedidos), só atualiza número, WABA e token.
      if (replaceAccountId) {
        account = await prisma.wabaAccount.findFirst({
          where: { id: replaceAccountId, userId: req.user.id },
        });
        if (!account) {
          return res.status(404).json({ success: false, message: 'Conta a substituir não encontrada para este usuário.' });
        }
        // Evita colidir com outra conta que já usa o novo número/WABA
        const conflict =
          (await prisma.wabaAccount.findUnique({ where: { phoneNumberId } })) ||
          (await prisma.wabaAccount.findUnique({ where: { wabaId } }));
        if (conflict && conflict.id !== account.id) {
          return res.status(409).json({ success: false, message: 'Esse número ou WABA já está vinculado a outra conta do ZapFood.' });
        }
      } else {
        account =
          (await prisma.wabaAccount.findUnique({ where: { phoneNumberId } })) ||
          (await prisma.wabaAccount.findUnique({ where: { wabaId } }));
      }
      if (account) {
        account = await prisma.wabaAccount.update({ where: { id: account.id }, data });
      } else {
        account = await prisma.wabaAccount.create({ data: { userId: req.user.id, ...data } });
      }

      // 4. Registrar o número na Cloud API (evita ficar "Pendente")
      // (skipRegister: usar em números que já estão em uso — nunca re-registrar)
      if (!req.body.skipRegister) {
        await registerPhoneNumber(phoneNumberId, accessToken, phoneInfo.status);
      }

      // 5. Inscrever o app no WABA para receber webhooks
      const subscribed = await subscribeAppToWaba(wabaId, accessToken);
      if (subscribed !== account.webhookVerified) {
        account = await prisma.wabaAccount.update({
          where: { id: account.id },
          data: { webhookVerified: subscribed },
        });
      }

      return res.json({ success: true, data: { accounts: [account] } });
    }

    if (!code && !rawToken) return res.status(400).json({ success: false, message: 'code ou accessToken é obrigatório.' });

    const shortLivedToken = code ? await exchangeSignupCode(code) : rawToken;

    // Trocar por token de longa duração (60 dias)
    const accessToken = await toLongLivedToken(shortLivedToken);

    // 3. Buscar negócios e WABAs vinculados
    const wabasRes = await axios.get(`${META_BASE_URL}/${META_API_VERSION}/me/businesses`, {
      params: { access_token: accessToken, fields: 'id,name,whatsapp_business_accounts' },
    });
    const businesses = wabasRes.data.data || [];

    const savedAccounts = [];
    for (const business of businesses) {
      const wabaList = business.whatsapp_business_accounts?.data || [];
      for (const waba of wabaList) {
        // 4. Buscar números de telefone
        const phonesRes = await axios.get(
          `${META_BASE_URL}/${META_API_VERSION}/${waba.id}/phone_numbers`,
          { params: { access_token: accessToken } }
        );
        const phones = phonesRes.data.data || [];

        for (const phone of phones) {
          const account = await prisma.wabaAccount.upsert({
            where: { phoneNumberId: phone.id },
            update: {
              wabaId:      waba.id,
              phoneNumber: phone.display_phone_number,
              displayName: phone.verified_name || phone.display_phone_number,
              accessToken,
              isActive:    true,
            },
            create: {
              userId:        req.user.id,
              wabaId:        waba.id,
              phoneNumberId: phone.id,
              phoneNumber:   phone.display_phone_number,
              displayName:   phone.verified_name || phone.display_phone_number,
              accessToken,
            },
          });
          savedAccounts.push(account);

          // Registrar o número na Cloud API (evita ficar "Pendente")
          await registerPhoneNumber(phone.id, accessToken, phone.status);

          // 5. Inscrever app para receber eventos deste WABA
          await subscribeAppToWaba(waba.id, accessToken);
        }
      }
    }

    if (savedAccounts.length === 0) {
      return res.status(422).json({
        success: false,
        message: 'Nenhuma conta WhatsApp Business encontrada. Verifique se você tem um WABA com número registrado.',
      });
    }

    return res.json({ success: true, data: { accounts: savedAccounts } });
  } catch (err) {
    console.error('[Embedded Signup]', err?.response?.data || err.message);
    return res.status(500).json({
      success: false,
      message: 'Erro ao processar Embedded Signup.',
      error:   err?.response?.data,
    });
  }
};

module.exports = { getAuthUrl, handleCallback, listWabaAccounts, disconnectWabaAccount, updateWabaToken, embeddedSignup };
