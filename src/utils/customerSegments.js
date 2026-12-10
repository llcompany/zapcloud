/**
 * Fonte única de verdade para "dias sem comprar".
 *
 * Regra: "dias sem comprar" = número de DIAS INTEIROS desde o último pedido
 *   dias = floor((agora - lastOrderAt) / 24h)
 * Todas as faixas são inclusivas e consecutivas, sem buracos nem sobreposição.
 * Dashboard e segmentação de campanha usam estas mesmas funções, então os
 * números das duas telas sempre batem.
 */

const DAY = 24 * 60 * 60 * 1000;

// Faixas exibidas no dashboard (dias inteiros, inclusivas)
const FAIXAS = [
  { key: 'ativos',  label: '0 – 7 dias',   min: null, max: 7 }, // min nulo: inclui datas "no futuro" por relógio dessincronizado
  { key: 'f8a15',   label: '8 – 15 dias',  min: 8,  max: 15 },
  { key: 'f16a30',  label: '16 – 30 dias', min: 16, max: 30 },
  { key: 'f31a60',  label: '31 – 60 dias', min: 31, max: 60 },
  { key: 'f61mais', label: '+60 dias',     min: 61, max: null },
];

/**
 * Filtro Prisma para lastOrderAt dado um intervalo de dias inteiros [min, max].
 * - min: "pelo menos min dias sem comprar"   → lastOrderAt <= agora - min dias
 * - max: "no máximo max dias sem comprar"    → lastOrderAt >  agora - (max+1) dias
 * Retorna null se nenhum limite foi informado. Clientes sem lastOrderAt (nulo)
 * nunca entram em um filtro de faixa.
 */
function lastOrderRange(min, max, now = Date.now()) {
  const lo = toInt(min);
  const hi = toInt(max);
  if (lo === null && hi === null) return null;
  const range = {};
  if (lo !== null) range.lte = new Date(now - lo * DAY);
  if (hi !== null) range.gt = new Date(now - (hi + 1) * DAY);
  return range;
}

function toInt(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Normaliza os campos de dias vindos do segmentFilter.
 * daysInactive é o nome antigo de minDaysInactive (campanhas já salvas).
 */
function readDaysFilter(segmentFilter = {}) {
  const min = toInt(segmentFilter.minDaysInactive) ?? toInt(segmentFilter.daysInactive);
  const max = toInt(segmentFilter.maxDaysInactive);
  return { min, max };
}

module.exports = { DAY, FAIXAS, lastOrderRange, readDaysFilter };
