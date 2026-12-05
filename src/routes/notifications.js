const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const { addClient, removeClient } = require('../utils/notifications');
const prisma = require('../utils/prisma');

/**
 * Autenticação JWT adaptada para SSE.
 * O browser usa EventSource, que não suporta headers customizados.
 * Aceita o token via Authorization: Bearer <token> (normal) OU ?token=<token> (SSE).
 */
async function authenticateSSE(req, res, next) {
  try {
    const headerToken = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.split(' ')[1]
      : null;
    const token = headerToken || req.query.token;

    if (!token) {
      return res.status(401).json({ success: false, message: 'Token não fornecido.' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(401).json({ success: false, message: 'Token inválido ou expirado.' });
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, name: true, email: true, role: true, isActive: true },
    });

    if (!user || !user.isActive) {
      return res.status(401).json({ success: false, message: 'Usuário inativo.' });
    }

    req.user = user;
    next();
  } catch (err) {
    console.error('[SSE Auth] Erro:', err.message);
    res.status(500).end();
  }
}

/**
 * GET /api/notifications/stream/:wabaAccountId?token=<jwt>
 *
 * Endpoint SSE (Server-Sent Events). O frontend abre uma conexão persistente
 * aqui e recebe eventos em tempo real (ex: new_sale) sem fazer polling.
 *
 * O token JWT pode vir no header Authorization ou no query ?token= (necessário
 * para EventSource, que não suporta headers customizados).
 */
router.get('/stream/:wabaAccountId', authenticateSSE, async (req, res) => {
  try {
    const { wabaAccountId } = req.params;

    // Verifica se a conta pertence ao usuário autenticado
    const account = await prisma.wabaAccount.findFirst({
      where: { id: wabaAccountId, userId: req.user.id },
    });
    if (!account) {
      return res.status(403).end();
    }

    // Cabeçalhos SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // desativa buffer do Nginx/Railway proxy
    res.flushHeaders();

    // Ping a cada 25s para manter a conexão viva (proxies cortam idle após ~30s)
    const pingInterval = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) {}
    }, 25000);

    addClient(wabaAccountId, res);

    req.on('close', () => {
      clearInterval(pingInterval);
      removeClient(wabaAccountId, res);
    });
  } catch (err) {
    console.error('[SSE] Erro ao abrir stream:', err.message);
    res.status(500).end();
  }
});

module.exports = router;
