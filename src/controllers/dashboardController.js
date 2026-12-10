
const prisma = require('../utils/prisma');
const { DAY, FAIXAS, lastOrderRange } = require('../utils/customerSegments');

// Origens que representam pedidos reais. Clientes importados/manuais ficam de fora
// do dashboard (datas históricas importadas distorceriam as faixas).
const ORDER_SOURCES = ['multipedidos', 'brendi'];

const round2 = (n) => parseFloat((n || 0).toFixed(2));
const pct = (atual, anterior) => (anterior > 0 ? Math.round(((atual - anterior) / anterior) * 100) : null);

/**
 * GET /api/dashboard/metrics
 * Métricas do Dashboard. Regras:
 *  - Faixas de "dias sem comprar" vêm de utils/customerSegments (mesma função da campanha).
 *  - Pedidos/faturamento/ticket vêm da tabela CustomerOrder (valores reais).
 *    Se a tabela ainda não cobre a janela (conta nova ou antes do histórico de pedidos),
 *    cai para a estimativa por cliente e sinaliza em fontePedidos = 'clientes'.
 *  - A soma das faixas + sem pedido precisa ser igual ao total da base (conferencia.ok).
 */
async function getMetrics(req, res) {
  try {
    const requestedId = req.query.wabaAccountId;
    const wabaAccount = await prisma.wabaAccount.findFirst({
      where: requestedId
        ? { id: requestedId, userId: req.user.id }
        : { userId: req.user.id },
      orderBy: { createdAt: 'asc' },
    });

    if (!wabaAccount) {
      return res.json({ success: true, data: emptyMetrics() });
    }

    const wabaId = wabaAccount.id;
    const now    = Date.now();
    const d7     = new Date(now - 7  * DAY);
    const d14    = new Date(now - 14 * DAY);
    const d30    = new Date(now - 30 * DAY);
    const d90    = new Date(now - 90 * DAY);

    const baseWhere = { wabaAccountId: wabaId, isActive: true, source: { in: ORDER_SOURCES } };

    // ── Base de clientes e faixas (dias inteiros, sem buracos) ───
    const faixaCounts = await Promise.all(
      FAIXAS.map(f => prisma.crmCustomer.count({
        where: { ...baseWhere, lastOrderAt: lastOrderRange(f.min, f.max, now) },
      }))
    );
    const faixa = {};
    FAIXAS.forEach((f, i) => { faixa[f.key] = faixaCounts[i]; });

    const [total, semPedido, ativos30, novos30, perdidosNoMes, totalGastoAgg] = await Promise.all([
      prisma.crmCustomer.count({ where: baseWhere }),
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: null } }),
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: lastOrderRange(null, 30, now) } }),
      // Novos: primeiro pedido (ou cadastro, se não houver data do primeiro pedido) nos últimos 30 dias
      prisma.crmCustomer.count({
        where: {
          ...baseWhere,
          OR: [
            { firstOrderAt: { gt: d30 } },
            { firstOrderAt: null, createdAt: { gt: d30 } },
          ],
        },
      }),
      // Perdidos NO MÊS: passaram de 60 dias sem comprar nos últimos 30 dias (61 a 90 dias)
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: lastOrderRange(61, 90, now) } }),
      prisma.crmCustomer.aggregate({ where: baseWhere, _sum: { totalSpent: true, totalOrders: true } }),
    ]);

    const somaFaixas = faixaCounts.reduce((a, b) => a + b, 0) + semPedido;

    // ── Pedidos reais (CustomerOrder) ────────────────────────────
    const primeiroPedido = await prisma.customerOrder.findFirst({
      where: { wabaAccountId: wabaId },
      orderBy: { orderedAt: 'asc' },
      select: { orderedAt: true },
    });
    const cobertura = primeiroPedido?.orderedAt || null;
    const usaPedidos = !!cobertura && cobertura <= d7;     // cobre a semana atual
    const comparaSemanas = !!cobertura && cobertura <= d14; // cobre também a semana anterior

    let pedidosSemana, faturamentoSemana, pedidosSemanaPassada = 0, faturamentoSemanaPassada = 0;
    let pedidosNovosClientes = 0, ticketSemana = 0, ticket90 = 0, fontePedidos;

    if (usaPedidos) {
      fontePedidos = 'pedidos';
      const [semana, semanaPassada, novosPed, t90] = await Promise.all([
        prisma.customerOrder.aggregate({
          where: { wabaAccountId: wabaId, orderedAt: { gt: d7 } },
          _count: { _all: true }, _sum: { total: true },
        }),
        prisma.customerOrder.aggregate({
          where: { wabaAccountId: wabaId, orderedAt: { gt: d14, lte: d7 } },
          _count: { _all: true }, _sum: { total: true },
        }),
        prisma.customerOrder.count({
          where: {
            wabaAccountId: wabaId,
            orderedAt: { gt: d7 },
            crmCustomer: {
              OR: [
                { firstOrderAt: { gt: d7 } },
                { firstOrderAt: null, createdAt: { gt: d7 } },
              ],
            },
          },
        }),
        prisma.customerOrder.aggregate({
          where: { wabaAccountId: wabaId, orderedAt: { gt: d90 } },
          _avg: { total: true },
        }),
      ]);
      pedidosSemana           = semana._count._all;
      faturamentoSemana       = semana._sum.total || 0;
      pedidosSemanaPassada    = semanaPassada._count._all;
      faturamentoSemanaPassada = semanaPassada._sum.total || 0;
      pedidosNovosClientes    = novosPed;
      ticketSemana            = pedidosSemana > 0 ? faturamentoSemana / pedidosSemana : 0;
      ticket90                = t90._avg.total || 0;
    } else {
      // Fallback (sem histórico de pedidos suficiente): estimativa por cliente
      fontePedidos = 'clientes';
      const ativosWhere = { ...baseWhere, lastOrderAt: lastOrderRange(null, 7, now) };
      const [fatAgg, tkAgg, novosAtivos] = await Promise.all([
        prisma.crmCustomer.aggregate({ where: ativosWhere, _sum: { averageTicket: true } }),
        prisma.crmCustomer.aggregate({
          where: { ...baseWhere, lastOrderAt: lastOrderRange(null, 30, now) },
          _avg: { averageTicket: true },
        }),
        prisma.crmCustomer.count({
          where: {
            ...ativosWhere,
            OR: [
              { firstOrderAt: { gt: d7 } },
              { firstOrderAt: null, createdAt: { gt: d7 } },
            ],
          },
        }),
      ]);
      pedidosSemana        = faixa.ativos;
      faturamentoSemana    = fatAgg._sum.averageTicket || 0;
      pedidosNovosClientes = novosAtivos;
      ticketSemana         = tkAgg._avg.averageTicket || 0;
      ticket90             = ticketSemana;
    }

    // ── Campanhas ────────────────────────────────────────────────
    const [campanhasTotal, campanhasAtivas] = await Promise.all([
      prisma.campaign.count({ where: { wabaAccountId: wabaId } }),
      prisma.campaign.count({ where: { wabaAccountId: wabaId, status: 'RUNNING' } }),
    ]);

    // Origens que compõem o dashboard — os botões "Disparar" usam as mesmas na campanha
    const origensRows = await prisma.crmCustomer.findMany({
      where: { wabaAccountId: wabaId, source: { in: ORDER_SOURCES } },
      distinct: ['source'],
      select: { source: true },
    });
    const origens = origensRows.map(r => r.source);

    const totalInativos = faixa.f8a15 + faixa.f16a30 + faixa.f31a60 + faixa.f61mais;
    const ticketMedio   = ticketSemana > 0 ? ticketSemana : ticket90;

    res.json({
      success: true,
      data: {
        // Base
        totalClientes:  total,
        ativos7dias:    faixa.ativos,
        ativos30dias:   ativos30,
        totalGasto:     round2(totalGastoAgg._sum.totalSpent),
        // Pedidos / faturamento (reais quando fontePedidos = 'pedidos')
        fontePedidos,
        pedidosSemana,
        pedidosSemanaPassada,
        variacaoPedidos:          comparaSemanas && usaPedidos ? pct(pedidosSemana, pedidosSemanaPassada) : null,
        faturamentoSemana:        round2(faturamentoSemana),
        faturamentoSemanaPassada: round2(faturamentoSemanaPassada),
        variacaoFaturamento:      comparaSemanas && usaPedidos ? pct(faturamentoSemana, faturamentoSemanaPassada) : null,
        pedidosNovosClientes,
        pedidosClientesExistentes: Math.max(0, pedidosSemana - pedidosNovosClientes),
        ticketMedio:   round2(ticketMedio),
        ticketMedio90: round2(ticket90 > 0 ? ticket90 : ticketMedio),
        pedidosHoje:   pedidosSemana, // compatibilidade
        totalPedidos:  totalGastoAgg._sum.totalOrders || 0, // pedidos acumulados de todos os clientes
        // Clientes
        clientesNovos30dias:  novos30,
        perdidosNoMes,                // passaram de 60 dias sem comprar nos últimos 30 dias
        clientesPerdidos:     faixa.f61mais, // total acumulado com mais de 60 dias sem comprar
        inativos8a15:   faixa.f8a15,
        inativos16a30:  faixa.f16a30,
        inativos31a60:  faixa.f31a60,
        inativos60mais: faixa.f61mais,
        semPedido,
        totalInativos,
        origens,
        // Campanhas
        campanhasTotal,
        campanhasAtivas,
        // Conferência: a soma das faixas precisa fechar com a base
        conferencia: { somaFaixas, total, ok: somaFaixas === total },
      },
    });
  } catch (err) {
    console.error('[Dashboard] Erro:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

function emptyMetrics() {
  return {
    totalClientes: 0, ativos7dias: 0, ativos30dias: 0, totalGasto: 0,
    fontePedidos: 'pedidos',
    pedidosSemana: 0, pedidosSemanaPassada: 0, variacaoPedidos: null,
    faturamentoSemana: 0, faturamentoSemanaPassada: 0, variacaoFaturamento: null,
    pedidosNovosClientes: 0, pedidosClientesExistentes: 0,
    ticketMedio: 0, ticketMedio90: 0, pedidosHoje: 0, totalPedidos: 0,
    clientesNovos30dias: 0, perdidosNoMes: 0, clientesPerdidos: 0,
    inativos8a15: 0, inativos16a30: 0, inativos31a60: 0, inativos60mais: 0,
    semPedido: 0, totalInativos: 0, origens: [],
    campanhasTotal: 0, campanhasAtivas: 0,
    conferencia: { somaFaixas: 0, total: 0, ok: true },
  };
}

module.exports = { getMetrics };
