
const prisma = require('../utils/prisma');

/**
 * GET /api/dashboard/metrics
 * Retorna métricas reais para o Dashboard.
 */
async function getMetrics(req, res) {
  try {
    // Pega a WabaAccount do usuário logado (suporta multi-empresa via query param)
    const requestedId = req.query.wabaAccountId;
    const wabaAccount = await prisma.wabaAccount.findFirst({
      where: requestedId
        ? { id: requestedId, userId: req.user.id }
        : { userId: req.user.id },
      orderBy: { createdAt: 'asc' },
    });

    if (!wabaAccount) {
      return res.json({
        success: true,
        data: emptyMetrics(),
      });
    }

    const wabaId = wabaAccount.id;
    const now    = new Date();
    const d7     = new Date(now - 7  * 24 * 60 * 60 * 1000);
    const d8     = new Date(now - 8  * 24 * 60 * 60 * 1000);
    const d14    = new Date(now - 14 * 24 * 60 * 60 * 1000);
    const d15    = new Date(now - 15 * 24 * 60 * 60 * 1000);
    const d16    = new Date(now - 16 * 24 * 60 * 60 * 1000);
    const d30    = new Date(now - 30 * 24 * 60 * 60 * 1000);
    const d31    = new Date(now - 31 * 24 * 60 * 60 * 1000);
    const d60    = new Date(now - 60 * 24 * 60 * 60 * 1000);
    const d61    = new Date(now - 61 * 24 * 60 * 60 * 1000);
    const hoje   = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const ontem  = new Date(hoje - 1 * 24 * 60 * 60 * 1000);

    // Apenas clientes que vieram pelo Multipedidos (não importados)
    const baseWhere = { wabaAccountId: wabaId, source: 'multipedidos' };

    // ── Totais gerais ────────────────────────────────────────────
    const [
      total,
      ativos7,
      ativos30,
      pedidos48h,
      // Semana passada (d14 até d7) para cálculo de variação %
      ativosSemanaPassada,
      // Clientes novos nos últimos 30 dias (createdAt recente)
      clientesNovos30dias,
      // Inativos por faixa
      inativos8a15,
      inativos16a30,
      inativos31a60,
      // Inativos 60+ dias (reutilizado também como clientesPerdidos)
      inativos60mais,
      // Clientes novos que pediram esta semana (primeiro pedido recente)
      pedidosNovosClientes,
    ] = await Promise.all([
      prisma.crmCustomer.count({ where: baseWhere }),
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: { gte: d7  } } }),
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: { gte: d30 } } }),
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: { gte: ontem } } }),
      // Semana passada: lastOrderAt entre d14 e d7
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: { gte: d14, lt: d7 } } }),
      // Novos: createdAt nos últimos 30 dias
      prisma.crmCustomer.count({ where: { ...baseWhere, createdAt: { gte: d30 } } }),
      // Inativos 8-15 dias: lastOrderAt entre d15 e d8
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: { gte: d15, lt: d8 } } }),
      // Inativos 16-30 dias: lastOrderAt entre d30 e d16
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: { gte: d30, lt: d16 } } }),
      // Inativos 31-60 dias: lastOrderAt entre d60 e d31
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: { gte: d60, lt: d31 } } }),
      // Inativos 60+ dias (= clientes perdidos): lastOrderAt antes de d60
      prisma.crmCustomer.count({ where: { ...baseWhere, lastOrderAt: { lt: d60 } } }),
      // Clientes novos (criados nos últimos 7 dias) que já pediram esta semana
      prisma.crmCustomer.count({ where: { ...baseWhere, createdAt: { gte: d7 }, lastOrderAt: { gte: d7 } } }),
    ]);

    // ── Ticket médio e faturamento ───────────────────────────────
    const [ticketAgg, faturamentoSemana, faturamentoSemanaPassada] = await Promise.all([
      // Ticket médio geral (clientes ativos 30 dias)
      prisma.crmCustomer.aggregate({
        where: { ...baseWhere, lastOrderAt: { gte: d30 } },
        _avg:  { averageTicket: true },
        _sum:  { averageTicket: true, totalOrders: true },
      }),
      // Faturamento esta semana: soma do averageTicket dos clientes ativos nos últimos 7 dias
      prisma.crmCustomer.aggregate({
        where: { ...baseWhere, lastOrderAt: { gte: d7 } },
        _sum:  { averageTicket: true },
      }),
      // Faturamento semana passada: clientes ativos entre d14 e d7
      prisma.crmCustomer.aggregate({
        where: { ...baseWhere, lastOrderAt: { gte: d14, lt: d7 } },
        _sum:  { averageTicket: true },
      }),
    ]);

    const ticketMedio             = ticketAgg._avg.averageTicket || 0;
    const totalGasto              = ticketAgg._sum.averageTicket || 0;
    const totalPedidos            = ticketAgg._sum.totalOrders   || 0;
    const fatSemana               = faturamentoSemana._sum.averageTicket || 0;
    const fatSemanaPassada        = faturamentoSemanaPassada._sum.averageTicket || 0;
    const pedidosClientesExistentes = Math.max(0, ativos7 - pedidosNovosClientes);
    // inativos60mais reutilizado como clientesPerdidos (mesma query)
    const clientesPerdidos = inativos60mais;

    // Variação percentual vs semana passada
    const varPedidos     = ativosSemanaPassada > 0
      ? Math.round(((ativos7 - ativosSemanaPassada) / ativosSemanaPassada) * 100)
      : null;
    const varFaturamento = fatSemanaPassada > 0
      ? Math.round(((fatSemana - fatSemanaPassada) / fatSemanaPassada) * 100)
      : null;

    // ── Campanhas ────────────────────────────────────────────────
    const [campanhasTotal, campanhasAtivas] = await Promise.all([
      prisma.campaign.count({ where: { wabaAccountId: wabaId } }),
      prisma.campaign.count({ where: { wabaAccountId: wabaId, status: 'RUNNING' } }),
    ]);

    // ── Chart data — últimos 7 dias ──────────────────────────────
    const clientesRecentes = await prisma.crmCustomer.findMany({
      where: { ...baseWhere, lastOrderAt: { gte: d7 } },
      select: { lastOrderAt: true },
    }).catch(() => []);

    const contagemPorDia = {};
    clientesRecentes.forEach(c => {
      if (c.lastOrderAt) {
        const key = c.lastOrderAt.toISOString().split('T')[0];
        contagemPorDia[key] = (contagemPorDia[key] || 0) + 1;
      }
    });
    const clientesPorDia = Object.entries(contagemPorDia).map(([dia, total]) => ({ dia, total }));

    const dias = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
    const chartData = [];
    for (let i = 6; i >= 0; i--) {
      const d   = new Date(now - i * 24 * 60 * 60 * 1000);
      const key = d.toISOString().split('T')[0];
      const found = clientesPorDia.find(r => {
        const rKey = r.dia instanceof Date
          ? r.dia.toISOString().split('T')[0]
          : String(r.dia).split('T')[0];
        return rKey === key;
      });
      chartData.push({
        d: dias[d.getDay()],
        e: Number(found?.total || 0),
        r: Math.round(Number(found?.total || 0) * 0.6),
      });
    }

    res.json({
      success: true,
      data: {
        // Métricas existentes (compatibilidade)
        totalClientes:   total,
        ativos7dias:     ativos7,
        ativos30dias:    ativos30,
        pedidosHoje:     pedidos48h,
        ticketMedio:     parseFloat(ticketMedio.toFixed(2)),
        totalGasto:      parseFloat(totalGasto.toFixed(2)),
        totalPedidos,
        campanhasTotal,
        campanhasAtivas,
        chartData,
        // Novas métricas
        pedidosSemana:              ativos7,
        pedidosSemanaPassada:       ativosSemanaPassada,
        variacaoPedidos:            varPedidos,
        faturamentoSemana:          parseFloat(fatSemana.toFixed(2)),
        faturamentoSemanaPassada:   parseFloat(fatSemanaPassada.toFixed(2)),
        variacaoFaturamento:        varFaturamento,
        pedidosNovosClientes,
        pedidosClientesExistentes,
        clientesNovos30dias,
        clientesPerdidos,
        inativos8a15,
        inativos16a30,
        inativos31a60,
        inativos60mais,
        totalInativos: inativos8a15 + inativos16a30 + inativos31a60 + inativos60mais,
      },
    });
  } catch (err) {
    console.error('[Dashboard] Erro:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

function emptyMetrics() {
  const dias = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
  const now  = new Date();
  return {
    totalClientes: 0, ativos7dias: 0, ativos30dias: 0,
    pedidosHoje: 0, ticketMedio: 0, totalGasto: 0,
    totalPedidos: 0, campanhasTotal: 0, campanhasAtivas: 0,
    chartData: Array.from({length:7},(_,i)=>{
      const d=new Date(now-(6-i)*86400000);
      return {d:dias[d.getDay()],e:0,r:0};
    }),
    pedidosSemana: 0, pedidosSemanaPassada: 0, variacaoPedidos: null,
    faturamentoSemana: 0, faturamentoSemanaPassada: 0, variacaoFaturamento: null,
    pedidosNovosClientes: 0, pedidosClientesExistentes: 0,
    clientesNovos30dias: 0, clientesPerdidos: 0,
    inativos8a15: 0, inativos16a30: 0, inativos31a60: 0, inativos60mais: 0,
    totalInativos: 0,
  };
}

module.exports = { getMetrics };
