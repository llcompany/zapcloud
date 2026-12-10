// Conferência de números: dashboard x campanha x contagem direta no banco.
// Rodar na pasta ZAP FOOD:
//   node conferir-dashboard.js              → confere TODAS as contas
//   node conferir-dashboard.js forest       → só contas cujo nome contém "forest"
//
// Para cada conta verifica:
//   1) A soma das faixas + "sem pedido" fecha com o total da base (sem buracos).
//   2) Cada faixa do dashboard = alcance da campanha com o mesmo de/até (mesma origem).
//   3) Cada faixa do dashboard = contagem independente em SQL puro (dias inteiros).
//   4) Cobertura da tabela de pedidos (de onde vem pedidos/faturamento da semana).
// Só LÊ o banco, não altera nada.
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const { getMetrics } = require('./src/controllers/dashboardController');
const { buildFilter } = require('./src/controllers/campaignController');
const { FAIXAS } = require('./src/utils/customerSegments');

const KEY = { ativos: 'ativos7dias', f8a15: 'inativos8a15', f16a30: 'inativos16a30', f31a60: 'inativos31a60', f61mais: 'inativos60mais' };

function callDashboard(account) {
  return new Promise((resolve, reject) => {
    const req = { query: { wabaAccountId: account.id }, user: { id: account.userId } };
    const res = { json: (d) => resolve(d), status: () => ({ json: (d) => reject(new Error(d.message)) }) };
    getMetrics(req, res).catch(reject);
  });
}

async function sqlBucket(account, origens) {
  // Contagem independente: dias inteiros calculados no próprio Postgres
  const rows = await prisma.$queryRawUnsafe(`
    SELECT
      CASE
        WHEN "lastOrderAt" IS NULL THEN 'sem_pedido'
        WHEN FLOOR(EXTRACT(EPOCH FROM (NOW() - "lastOrderAt")) / 86400) <= 7  THEN 'ativos'
        WHEN FLOOR(EXTRACT(EPOCH FROM (NOW() - "lastOrderAt")) / 86400) <= 15 THEN 'f8a15'
        WHEN FLOOR(EXTRACT(EPOCH FROM (NOW() - "lastOrderAt")) / 86400) <= 30 THEN 'f16a30'
        WHEN FLOOR(EXTRACT(EPOCH FROM (NOW() - "lastOrderAt")) / 86400) <= 60 THEN 'f31a60'
        ELSE 'f61mais'
      END AS faixa,
      COUNT(*)::int AS n
    FROM zapcloud.crm_customers
    WHERE "wabaAccountId" = $1 AND "isActive" = true AND source = ANY($2::text[])
    GROUP BY 1
  `, account.id, origens);
  const out = {};
  rows.forEach(r => { out[r.faixa] = r.n; });
  return out;
}

async function main() {
  const filtro = (process.argv[2] || '').toLowerCase();
  let contas = await prisma.wabaAccount.findMany({ orderBy: { createdAt: 'asc' } });
  if (filtro) contas = contas.filter(c => (c.displayName || '').toLowerCase().includes(filtro));
  if (!contas.length) { console.log('Nenhuma conta encontrada.'); return; }

  let falhas = 0;
  for (const conta of contas) {
    console.log(`\n══════ ${conta.displayName} (${conta.id}) ${conta.isActive ? '' : '[conta inativa]'} ══════`);
    let m;
    try { m = (await callDashboard(conta)).data; }
    catch (e) { console.log('  ❌ Erro ao calcular o dashboard:', e.message); falhas++; continue; }

    const origens = m.origens || [];
    if (!origens.length) { console.log('  (sem clientes de Multipedidos/Brendi — nada a conferir)'); continue; }

    // 1) Soma das faixas fecha com a base
    const c = m.conferencia;
    console.log(`  1) Soma das faixas + sem pedido = ${c.somaFaixas} | Total da base = ${c.total} → ${c.ok ? '✅' : '❌ NÃO FECHA'}`);
    if (!c.ok) falhas++;

    // 2) Dashboard x campanha | 3) Dashboard x SQL independente
    const sql = await sqlBucket(conta, origens);
    for (const f of FAIXAS) {
      const dash = m[KEY[f.key]];
      const camp = await prisma.crmCustomer.count({
        where: buildFilter(conta.id, {
          minDaysInactive: f.min === null ? undefined : f.min,
          maxDaysInactive: f.max === null ? undefined : f.max,
          sourceFilter: origens,
        }),
      });
      const direto = sql[f.key] || 0;
      // "ativos" (0–7 dias) na campanha precisa de "até 7" sem mínimo — mesmo caso do dashboard
      const ok = dash === camp && dash === direto;
      if (!ok) falhas++;
      console.log(`  ${ok ? '✅' : '❌'} ${f.label.padEnd(13)} dashboard=${String(dash).padStart(5)} | campanha=${String(camp).padStart(5)} | SQL direto=${String(direto).padStart(5)}`);
    }
    console.log(`     sem pedido: dashboard=${m.semPedido} | SQL=${sql.sem_pedido || 0}`);
    if (m.semPedido !== (sql.sem_pedido || 0)) { falhas++; console.log('  ❌ "sem pedido" diverge'); }

    // 4) Cobertura da tabela de pedidos
    const primeiro = await prisma.customerOrder.findFirst({ where: { wabaAccountId: conta.id }, orderBy: { orderedAt: 'asc' }, select: { orderedAt: true } });
    const nPedidos = await prisma.customerOrder.count({ where: { wabaAccountId: conta.id } });
    console.log(`  4) Pedidos registrados: ${nPedidos}${primeiro ? ` (primeiro em ${primeiro.orderedAt.toISOString().slice(0, 10)})` : ''}`);
    console.log(`     Fonte dos números da semana: ${m.fontePedidos === 'pedidos' ? 'pedidos reais ✅' : 'ESTIMATIVA por cliente (histórico de pedidos insuficiente)'}`);
    console.log(`     Semana: ${m.pedidosSemana} pedidos | R$ ${m.faturamentoSemana} | ticket R$ ${m.ticketMedio} | variação pedidos: ${m.variacaoPedidos ?? 'n/d'}`);
  }

  console.log(falhas === 0 ? '\n✅ TUDO CONFERE em todas as contas.' : `\n❌ ${falhas} divergência(s) encontrada(s). Não publicar sem investigar.`);
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
