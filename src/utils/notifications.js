/**
 * notifications.js — SSE (Server-Sent Events) store para notificações em tempo real.
 *
 * Uso:
 *   const { addClient, removeClient, broadcast } = require('./notifications');
 *
 *   // Na rota SSE:
 *   addClient(wabaAccountId, res);
 *
 *   // Em qualquer controller, após detectar uma conversão:
 *   broadcast(wabaAccountId, { type: 'new_sale', ... });
 */

// Map<wabaAccountId, Set<res>> — cada wabaAccountId pode ter N abas abertas.
const clients = new Map();

/**
 * Registra um cliente SSE (uma aba do navegador conectada).
 * @param {string} wabaAccountId
 * @param {import('express').Response} res
 */
function addClient(wabaAccountId, res) {
  if (!clients.has(wabaAccountId)) {
    clients.set(wabaAccountId, new Set());
  }
  clients.get(wabaAccountId).add(res);
  console.log(`[SSE] Cliente conectado (${wabaAccountId}) — total: ${clients.get(wabaAccountId).size}`);
}

/**
 * Remove um cliente SSE quando a conexão fecha.
 * @param {string} wabaAccountId
 * @param {import('express').Response} res
 */
function removeClient(wabaAccountId, res) {
  const set = clients.get(wabaAccountId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) clients.delete(wabaAccountId);
  console.log(`[SSE] Cliente desconectado (${wabaAccountId})`);
}

/**
 * Envia um evento SSE para todos os clientes de uma conta.
 * @param {string} wabaAccountId
 * @param {object} payload — será serializado como JSON no campo `data:`
 */
function broadcast(wabaAccountId, payload) {
  const set = clients.get(wabaAccountId);
  if (!set || set.size === 0) return;
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) {
    try {
      res.write(data);
    } catch (err) {
      console.error('[SSE] Erro ao escrever para cliente:', err.message);
      set.delete(res);
    }
  }
}

module.exports = { addClient, removeClient, broadcast };
