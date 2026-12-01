/**
 * PASSO 1 — Confere o relatório "Vendedor" do PDV de cada loja com a retaguarda.
 * Só leitura. Ver docs/RUNBOOK_CONFERENCIA_PDV.md.
 *
 *   npx tsx --conditions=react-server scripts/pdv/conferir-pdv.ts --inicio=2026-11-01 --fim=2026-11-30
 *   ... --filiais=000079,000055            # só essas lojas (CODIGO_FILIAL)
 *   ... --pdv=caminho/pdv.json              # compara com os números das prints
 *
 * pdv.json = { "000079": { "valor": 338620.34, "qtde": 738, "tickets": 489 }, ... }
 *   valor   = "Venda líquida" do "Total do relatório"
 *   qtde    = "Qtde. vendida" (bruta, antes da troca)
 *   tickets = "Tickets"
 *
 * Três números por loja:
 *  - ESPELHO PDV: soma dos cabeçalhos LOJA_VENDA não cancelados (VALOR_PAGO / QTDE_TOTAL /
 *    nº de tickets). É, por construção, o que o relatório do PDV imprime — conferido centavo a
 *    centavo em 15 lojas (nov/2026). NÃO é regra de faturamento; é só o espelho do relatório.
 *  - DASHBOARD: `fetchSalesTotals`, a função canônica de venda (regra "com trocas" do
 *    CLAUDE.md). Conta só ticket com peça líquida > 0, então pode dar 1–3 tickets a menos que
 *    o PDV (ticket só de troca) — isso é critério, não venda faltando.
 *  - BURACOS: números de ticket que faltam na sequência da loja no período. Ticket faltando
 *    = venda que não subiu. É o atalho para achar a divergência (passo 2).
 */
import { arg, brl, carregarEnv, codFilial, dataSql, diaSeguinteSql, fechar, lista, q } from './_comum';
import fs from 'node:fs';

async function main() {
  const inicio = arg('inicio');
  const fim = arg('fim');
  if (!inicio || !fim) throw new Error('Informe --inicio=AAAA-MM-DD --fim=AAAA-MM-DD');
  const ini = dataSql(inicio);
  const fimEx = diaSeguinteSql(fim);
  const filtro = lista('filiais').map(codFilial);
  const pdv: Record<string, { valor: number; qtde?: number; tickets?: number }> =
    arg('pdv') ? JSON.parse(fs.readFileSync(arg('pdv')!, 'utf8')) : {};

  carregarEnv();
  const { fetchSalesTotals } = await import('@/lib/services/salesTotals');
  const { normalizeRangeForQuery } = await import('@/lib/utils/date');
  const range = normalizeRangeForQuery({ start: inicio, end: fim });

  const whereFil = filtro.length ? `AND v.CODIGO_FILIAL IN (${filtro.map((f) => `'${f}'`).join(',')})` : '';
  const espelho = await q<{ cod: string; filial: string; valor: number; qtde: number; tickets: number }>(`
    SELECT v.CODIGO_FILIAL cod, RTRIM(MAX(f.FILIAL)) filial,
           SUM(v.VALOR_PAGO) valor, SUM(v.QTDE_TOTAL) qtde,
           -- Devolução pura (QTDE_TOTAL = 0, valor negativo) entra no VALOR mas o PDV não a
           -- conta como ticket (Higienópolis 2, nov/26: ticket 00030950 de -198,00).
           SUM(CASE WHEN v.QTDE_TOTAL > 0 THEN 1 ELSE 0 END) tickets
    FROM LOJA_VENDA v WITH (NOLOCK)
    LEFT JOIN FILIAIS f WITH (NOLOCK) ON f.COD_FILIAL = v.CODIGO_FILIAL
    WHERE v.DATA_VENDA >= '${ini}' AND v.DATA_VENDA < '${fimEx}'
      AND v.DATA_HORA_CANCELAMENTO IS NULL ${whereFil}
    GROUP BY v.CODIGO_FILIAL ORDER BY v.CODIGO_FILIAL`);

  // Buracos na numeração (tickets são sequenciais por loja; cancelados também ocupam número).
  const faixas = await q<{ cod: string; t: number }>(`
    SELECT v.CODIGO_FILIAL cod, CAST(v.TICKET AS BIGINT) t
    FROM LOJA_VENDA v WITH (NOLOCK)
    WHERE v.DATA_VENDA >= '${ini}' AND v.DATA_VENDA < '${fimEx}' AND ISNUMERIC(v.TICKET) = 1 ${whereFil}`);
  const porLoja = new Map<string, number[]>();
  for (const r of faixas) (porLoja.get(r.cod) ?? porLoja.set(r.cod, []).get(r.cod)!).push(Number(r.t));

  let somaPdv = 0, somaEsp = 0;
  console.log(`\nPeríodo ${inicio} a ${fim}\n`);
  for (const e of espelho) {
    const nums = (porLoja.get(e.cod) ?? []).sort((a, b) => a - b);
    const tem = new Set(nums);
    const buracos: number[] = [];
    // Alguns PDVs (ex.: NERD VILLA LOBOS) numeram por dia+hora ('01162452' = dia 01, 16:24:52),
    // não em sequência — aí "buraco" não significa nada. Faixa muito maior que a contagem = não sequencial.
    const sequencial = nums.length > 0 && nums[nums.length - 1] - nums[0] + 1 <= nums.length * 3;
    if (sequencial) for (let n = nums[0]; n <= nums[nums.length - 1]; n++) if (!tem.has(n)) buracos.push(n);

    const dash = await fetchSalesTotals({
      company: e.filial.startsWith('NERD') ? 'nerd' : 'scarfme',
      range,
      filiais: [e.filial],
    });

    const p = pdv[e.cod];
    let status = '';
    if (p) {
      const dif = Math.round((e.valor - p.valor) * 100) / 100;
      const ok = Math.abs(dif) < 0.06 && (p.qtde == null || p.qtde === e.qtde) && (p.tickets == null || p.tickets === e.tickets);
      status = ok ? '✅ bate com o PDV' : `❌ PDV ${brl(p.valor)} / ${p.qtde ?? '?'} pç / ${p.tickets ?? '?'} tk  →  dif ${brl(dif)}`;
      somaPdv += p.valor;
    }
    somaEsp += e.valor;
    console.log(`${e.cod} ${e.filial.padEnd(28)} espelho ${brl(e.valor).padStart(12)} ${String(e.qtde).padStart(5)} pç ${String(e.tickets).padStart(4)} tk | dashboard ${brl(dash.vendas).padStart(12)} ${String(dash.qtde).padStart(5)} pç líq ${String(dash.tickets).padStart(4)} tk ${status}`);
    if (!sequencial && nums.length) {
      console.log(`       ℹ️ numeração de ticket não sequencial nesta loja — buraco não se aplica; se divergir, use o diagnosticar-ticket (monitor/ETL).`);
    }
    if (buracos.length) {
      console.log(`       ⚠️ ticket(s) faltando na sequência: ${buracos.slice(0, 30).map((n) => String(n).padStart(8, '0')).join(', ')}${buracos.length > 30 ? ' …' : ''}`);
      console.log(`          → npx tsx --conditions=react-server scripts/pdv/diagnosticar-ticket.ts --filial=${e.cod} --inicio=${inicio} --fim=${fim}`);
    }
  }
  if (Object.keys(pdv).length) console.log(`\nTotal PDV ${brl(somaPdv)} × espelho ${brl(somaEsp)} (dif ${brl(somaEsp - somaPdv)})`);
}

main()
  .catch((e) => { console.error('ERRO:', e.message); process.exitCode = 1; })
  .finally(async () => { await fechar(); setTimeout(() => process.exit(), 100); });
