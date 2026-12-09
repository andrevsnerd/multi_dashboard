import "server-only";

import sql from "mssql";
import { withRequest } from "@/lib/db/connection";
import type { RequestLike } from "@/lib/db/proxy";
import { PADROES, type EmpresaFat } from "@/lib/faturamento-ecommerce/config";
import type {
  PedidoLinxCancelamentoInput,
  PedidoLinxDetalhe,
  PedidoLinxInput,
  PedidoLinxItem,
  PedidoLinxResumo,
  PedidoLinxStatus,
} from "@/lib/faturamento-ecommerce/types";
import { cancelarPorPedidoLinx, sincronizarItensPorPedidoLinx, type PedidoItem } from "@/lib/repositories/corporativoStore";
import { filiaisNotaDaEmpresa } from "./filiais-nota";

/**
 * Pedido de venda do Linx (form 080201SPK "Pedido de Venda") — VENDAS + VENDAS_PRODUTO.
 *
 * Gravado como o form grava (medido nos pedidos digitados na Matriz em 12/2026, ex. 94468/94287):
 *  - nº de SEQUENCIAIS 'VENDAS.PEDIDO' (o mesmo do "NF SEM PEDIDO");
 *  - TIPO 'VENDA ATACADO', COLECAO '62', APROVACAO 'A', CONFERIDO 1, CTRL_MULT_ENTREGAS 1,
 *    TIPO_CAIXA '01', ACEITA_PECAS 100/100, COBRAR_MOEDA_PADRAO 1;
 *  - APROVADO_POR/CONFERIDO_POR = "<USUÁRIO LINX> / <ESTAÇÃO>" (aqui a estação é DASHBOARD);
 *  - linha do pedido = produto × cor × ENTREGA × ITEM_PEDIDO; as novas com ENTREGA 01/01/1990,
 *    LIMITE_ENTREGA 31/12/2099, ITEM_PEDIDO '0000', STATUS_VENDA_ATUAL '1', grade em VO (pedido) e
 *    VE (a entregar), % de rateio com 5 casas e a sobra no 1º item.
 *
 * Pedido aberto não move estoque nem gera NF: VENDAS_PRODUTO não tem trigger de INSERT e os de
 * VENDAS só conferem chaves. Quem baixa o saldo é a NF (notas.ts, `pedidoLinx`), como o form do
 * faturamento faz — nenhum trigger do Linx mexe em entregue/a entregar.
 *
 * Por tamanho, o que está "travado" numa linha é VO − VE: o já faturado mais o cancelado. A edição
 * nunca deixa o pedido abaixo disso; cancelar tira do VE e grava VENDAS_CANC_PROD (pedido 02772).
 */

const COLECAO_PEDIDO = "62";
const NF_SEM_PEDIDO = "NF SEM PEDIDO";
/** Pedido do e-commerce corporativo: tem espelho no Neon, que acompanha edição e exclusão. */
const PEDIDO_CORPORATIVO = "CORP WEB";
const ENTREGA_PADRAO = "1990-01-01T00:00:00";
const ITEM_PADRAO = "0000";
const LIMITE_ENTREGA = "2099-12-31T00:00:00";
const MAX_GRADE = 48;
const MAX_LISTA = 300;
/** Motivos do cancelamento de saldo (VENDAS_TIPO_CANC). */
const TIPOS_CANCELAMENTO = ["DESISTENCIA", "DIVERGENCIA"];
const GRADE = Array.from({ length: MAX_GRADE }, (_, i) => i + 1);

type Req = sql.Request;

const trim = (s: unknown) => String(s ?? "").trim();
const round2 = (n: number) => {
  const x = Number(n);
  return (x < 0 ? -1 : 1) * (Math.round(Number((Math.abs(x) * 100).toPrecision(15))) / 100);
};
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
/** Literal T-SQL seguro para texto (itens vão inline para não estourar parâmetros). */
const lit = (s: unknown) => (s === null || s === undefined ? "NULL" : `'${String(s).replace(/'/g, "''")}'`);
const num = (n: unknown, casas = 2) => {
  const v = Number(n);
  if (!Number.isFinite(v)) throw new Error(`Valor numérico inválido: ${String(n)}`);
  return v.toFixed(casas);
};
const soDigitos = (s: unknown) => trim(s).replace(/\D/g, "");
const chaveLinha = (produto: string, cor: string, entrega: string, item: string) => `${produto}|${cor}|${entrega}|${item}`;
/** "1990-01-01T00:00:00" → "" (sem data, o padrão do form); senão a data. */
const rotuloEntrega = (entrega: string) => (entrega.startsWith("1990-01-01") ? "" : entrega.slice(0, 10).split("-").reverse().join("/"));

function statusDe(entregue: number, entregar: number, cancelada: number): PedidoLinxStatus {
  if (entregar > 0) return entregue > 0 ? "parcial" : "aberto";
  if (entregue > 0) return "faturado";
  return cancelada > 0 ? "cancelado" : "aberto";
}

function bindFiliais(req: Req, filiais: string[], prefixo: string): string {
  return filiais
    .map((f, i) => {
      req.input(`${prefixo}${i}`, sql.VarChar(25), f);
      return `@${prefixo}${i}`;
    })
    .join(",");
}

function mapResumo(x: Record<string, unknown>): PedidoLinxResumo {
  const entregue = Number(x.qtdeEntregue) || 0;
  const entregar = Number(x.qtdeEntregar) || 0;
  const cancelada = Number(x.qtdeCancelada) || 0;
  return {
    pedido: trim(x.pedido),
    filial: trim(x.filial),
    cliente: trim(x.cliente),
    clienteCodigo: trim(x.clienteCodigo),
    emissao: iso(x.emissao),
    criadoPor: trim(x.criadoPor),
    qtdeOriginal: Number(x.qtdeOriginal) || 0,
    qtdeEntregue: entregue,
    qtdeEntregar: entregar,
    qtdeCancelada: cancelada,
    valorOriginal: Number(x.valorOriginal) || 0,
    valorEntregar: Number(x.valorEntregar) || 0,
    status: statusDe(entregue, entregar, cancelada),
    nfs: Number(x.nfs) || 0,
    obs: trim(x.obs).replace(/\s+/g, " "),
  };
}

const SELECT_RESUMO = `
  LTRIM(RTRIM(V.PEDIDO)) AS pedido, RTRIM(V.FILIAL) AS filial, RTRIM(V.CLIENTE_ATACADO) AS cliente,
  LTRIM(RTRIM(CF.CLIFOR)) AS clienteCodigo, V.EMISSAO AS emissao, RTRIM(V.APROVADO_POR) AS criadoPor,
  V.TOT_QTDE_ORIGINAL AS qtdeOriginal, ISNULL(V.TOT_QTDE_ENTREGUE, 0) AS qtdeEntregue, ISNULL(V.TOT_QTDE_ENTREGAR, 0) AS qtdeEntregar,
  ISNULL(V.TOT_QTDE_CANCELADA, 0) AS qtdeCancelada,
  V.TOT_VALOR_ORIGINAL AS valorOriginal, ISNULL(V.TOT_VALOR_ENTREGAR, 0) AS valorEntregar,
  (SELECT COUNT(*) FROM (SELECT DISTINCT FP.FILIAL, FP.NF_SAIDA, FP.SERIE_NF FROM FATURAMENTO_PROD FP WITH (NOLOCK)
     WHERE FP.PEDIDO = V.PEDIDO) X) AS nfs,
  CAST(V.OBS AS VARCHAR(300)) AS obs`;

/**
 * Pedidos de venda das filiais da empresa (as que faturam por esta página). Fica de fora o
 * "NF SEM PEDIDO", que é só o par interno de cada NF avulsa.
 */
export async function listarPedidosLinx(params: {
  empresa: EmpresaFat;
  status?: string;
  busca?: string;
  filial?: string;
}): Promise<PedidoLinxResumo[]> {
  const filiaisEmpresa = await filiaisNotaDaEmpresa(params.empresa);
  const filiais = params.filial && filiaisEmpresa.includes(params.filial) ? [params.filial] : filiaisEmpresa;
  const busca = trim(params.busca).toUpperCase();
  return withRequest(async (request: sql.Request | RequestLike) => {
    const req = request as Req;
    const conds = [
      `V.FILIAL IN (${bindFiliais(req, filiais, "f")})`,
      `ISNULL(V.APROVADO_POR, '') <> '${NF_SEM_PEDIDO}'`,
      "V.TABELA_FILHA = 'VENDAS_PRODUTO'",
    ];
    if (params.status === "abertos") conds.push("ISNULL(V.TOT_QTDE_ENTREGAR, 0) > 0");
    else if (params.status === "faturados") conds.push("ISNULL(V.TOT_QTDE_ENTREGUE, 0) > 0 AND ISNULL(V.TOT_QTDE_ENTREGAR, 0) = 0");
    else if (params.status === "cancelados") conds.push("ISNULL(V.TOT_QTDE_CANCELADA, 0) > 0");
    if (!busca) conds.push("V.EMISSAO >= DATEADD(DAY, -365, GETDATE())");
    if (busca) {
      req.input("bPed", sql.VarChar(12), soDigitos(busca) || "-");
      req.input("bLike", sql.VarChar(60), `%${busca}%`);
      req.input("bCli", sql.VarChar(15), soDigitos(busca).padStart(6, "0").slice(-6));
      conds.push(
        "(V.PEDIDO = @bPed OR V.CLIENTE_ATACADO COLLATE Latin1_General_CI_AI LIKE @bLike OR CF.CLIFOR = @bCli OR V.OBS LIKE @bLike)"
      );
    }
    const r = await req.query(`
      SELECT TOP ${MAX_LISTA} ${SELECT_RESUMO}
        FROM VENDAS V WITH (NOLOCK)
        LEFT JOIN CADASTRO_CLI_FOR CF WITH (NOLOCK) ON CF.NOME_CLIFOR = V.CLIENTE_ATACADO
       WHERE ${conds.join(" AND ")}
       ORDER BY V.EMISSAO DESC, CAST(V.PEDIDO AS VARCHAR(12)) DESC`);
    return (r.recordset as Record<string, unknown>[]).map(mapResumo);
  });
}

/** Pedido com itens por linha e tamanho (pedido, faturado, cancelado, saldo), estoque, NFs e cancelamentos. */
export async function detalharPedidoLinx(params: { empresa: EmpresaFat; pedido: string }): Promise<PedidoLinxDetalhe | null> {
  const pedido = soDigitos(params.pedido);
  if (!pedido) return null;
  const filiaisEmpresa = await filiaisNotaDaEmpresa(params.empresa);
  return withRequest(async (request: sql.Request | RequestLike) => {
    const req = request as Req;
    req.input("ped", sql.VarChar(12), pedido);
    const [cab] = (
      await req.query(`
        SELECT ${SELECT_RESUMO},
               LTRIM(RTRIM(V.CONDICAO_PGTO)) AS condicaoPgto, LTRIM(RTRIM(V.CODIGO_TAB_PRECO)) AS tabelaPreco,
               LTRIM(RTRIM(V.TIPO_FRETE)) AS tipoFrete, RTRIM(V.TRANSPORTADORA) AS transportadora,
               RTRIM(V.TRANSP_REDESPACHO) AS transpRedespacho, ISNULL(V.TABELA_FILHA, '') AS tabelaFilha
          FROM VENDAS V WITH (NOLOCK)
          LEFT JOIN CADASTRO_CLI_FOR CF WITH (NOLOCK) ON CF.NOME_CLIFOR = V.CLIENTE_ATACADO
         WHERE V.PEDIDO = @ped`)
    ).recordset as Record<string, unknown>[];
    if (!cab) return null;
    if (!filiaisEmpresa.includes(trim(cab.filial))) {
      throw new Error(`O pedido ${pedido} é da filial ${trim(cab.filial)}, que não fatura por esta página.`);
    }
    if (trim(cab.criadoPor) === NF_SEM_PEDIDO) {
      throw new Error(`O pedido ${pedido} é o pedido interno de uma NF avulsa ("NF SEM PEDIDO") — não é um pedido de venda.`);
    }

    // Cancelado por tamanho = soma da grade dos cancelamentos da linha (VENDAS_CANC_PROD.VOn).
    const itensR = await req.query(`
      SELECT LTRIM(RTRIM(VP.PRODUTO)) AS produto, LTRIM(RTRIM(P.DESC_PRODUTO)) AS descricao,
             LTRIM(RTRIM(VP.COR_PRODUTO)) AS cor, LTRIM(RTRIM(PC.DESC_COR_PRODUTO)) AS descCor,
             CONVERT(VARCHAR(23), VP.ENTREGA, 126) AS entrega, LTRIM(RTRIM(VP.ITEM_PEDIDO)) AS itemPedido,
             T.n AS tamanho, LTRIM(RTRIM(T.rotulo)) AS tamanhoLabel, VP.PRECO1 AS preco,
             T.vo AS qtdeOriginal, T.ve AS saldo, T.vc AS cancelado,
             CASE T.n ${GRADE.map((n) => `WHEN ${n} THEN E.ES${n}`).join(" ")} END AS estoque
        FROM VENDAS_PRODUTO VP WITH (NOLOCK)
        JOIN VENDAS V WITH (NOLOCK) ON V.PEDIDO = VP.PEDIDO
        JOIN PRODUTOS P WITH (NOLOCK) ON P.PRODUTO = VP.PRODUTO
        LEFT JOIN PRODUTO_CORES PC WITH (NOLOCK) ON PC.PRODUTO = VP.PRODUTO AND PC.COR_PRODUTO = VP.COR_PRODUTO
        LEFT JOIN PRODUTOS_TAMANHOS G WITH (NOLOCK) ON G.GRADE = P.GRADE
        LEFT JOIN ESTOQUE_PRODUTOS E WITH (NOLOCK) ON E.FILIAL = V.FILIAL AND E.PRODUTO = VP.PRODUTO AND E.COR_PRODUTO = VP.COR_PRODUTO
        LEFT JOIN (SELECT PRODUTO, COR_PRODUTO, ENTREGA, ITEM_PEDIDO, ${GRADE.map((n) => `SUM(ISNULL(VO${n}, 0)) AS C${n}`).join(", ")}
                     FROM VENDAS_CANC_PROD WITH (NOLOCK) WHERE PEDIDO = @ped
                    GROUP BY PRODUTO, COR_PRODUTO, ENTREGA, ITEM_PEDIDO) C
          ON C.PRODUTO = VP.PRODUTO AND C.COR_PRODUTO = VP.COR_PRODUTO AND C.ENTREGA = VP.ENTREGA AND C.ITEM_PEDIDO = VP.ITEM_PEDIDO
        CROSS APPLY (VALUES ${GRADE.map(
          (n) => `(${n}, G.TAMANHO_${n}, ISNULL(VP.VO${n}, 0), ISNULL(VP.VE${n}, 0), ISNULL(C.C${n}, 0))`
        ).join(",")}) T(n, rotulo, vo, ve, vc)
       WHERE VP.PEDIDO = @ped AND (T.vo > 0 OR T.ve > 0)
       ORDER BY ISNULL(VP.SEQUENCIAL_DIGITACAO, 0), VP.PRODUTO, VP.COR_PRODUTO, VP.ENTREGA, VP.ITEM_PEDIDO, T.n`);
    const itens: PedidoLinxItem[] = (itensR.recordset as Record<string, unknown>[]).map((x) => {
      const original = Number(x.qtdeOriginal) || 0;
      const saldo = Number(x.saldo) || 0;
      const cancelado = Math.min(Number(x.cancelado) || 0, Math.max(0, original - saldo));
      return {
        produto: trim(x.produto),
        descricao: trim(x.descricao),
        cor: trim(x.cor),
        descCor: trim(x.descCor),
        tamanho: Number(x.tamanho),
        tamanhoLabel: trim(x.tamanhoLabel),
        entrega: trim(x.entrega),
        itemPedido: trim(x.itemPedido) || ITEM_PADRAO,
        preco: Number(x.preco) || 0,
        qtdeOriginal: original,
        qtdeEntregue: Math.max(0, original - saldo - cancelado),
        qtdeCancelada: cancelado,
        saldo,
        estoque: x.estoque === null || x.estoque === undefined ? null : Number(x.estoque),
      };
    });

    const notasR = await req.query(`
      SELECT RTRIM(FP.FILIAL) AS filial, LTRIM(RTRIM(FP.NF_SAIDA)) AS nf, LTRIM(RTRIM(FP.SERIE_NF)) AS serie,
             MAX(F.EMISSAO) AS emissao, SUM(FP.QTDE) AS qtde, MAX(CAST(F.NOTA_CANCELADA AS INT)) AS cancelada
        FROM FATURAMENTO_PROD FP WITH (NOLOCK)
        JOIN FATURAMENTO F WITH (NOLOCK) ON F.FILIAL = FP.FILIAL AND F.NF_SAIDA = FP.NF_SAIDA AND F.SERIE_NF = FP.SERIE_NF
       WHERE FP.PEDIDO = @ped
       GROUP BY FP.FILIAL, FP.NF_SAIDA, FP.SERIE_NF
       ORDER BY MAX(F.EMISSAO), FP.NF_SAIDA`);
    const notas = (notasR.recordset as Record<string, unknown>[]).map((x) => ({
      filial: trim(x.filial),
      nf: trim(x.nf),
      serie: trim(x.serie),
      emissao: iso(x.emissao),
      qtde: Number(x.qtde) || 0,
      cancelada: Boolean(Number(x.cancelada)),
    }));

    const cancR = await req.query(`
      SELECT LTRIM(RTRIM(CP.NUM_CANCELAMENTO)) AS numero, MAX(CP.DATA_PARA_TRANSFERENCIA) AS data,
             SUM(ISNULL(CP.QTDE_CANCELADA, 0)) AS qtde, SUM(ISNULL(CP.VALOR_CANCELADO, 0)) AS valor,
             MAX(RTRIM(C.TIPO_CANCELAMENTO)) AS tipo, MAX(CAST(C.OBS AS VARCHAR(300))) AS obs
        FROM VENDAS_CANC_PROD CP WITH (NOLOCK)
        LEFT JOIN VENDAS_CANCELAMENTO C WITH (NOLOCK) ON C.NUM_CANCELAMENTO = CP.NUM_CANCELAMENTO
       WHERE CP.PEDIDO = @ped
       GROUP BY CP.NUM_CANCELAMENTO ORDER BY MAX(CP.DATA_PARA_TRANSFERENCIA) DESC`);
    const cancelamentos = (cancR.recordset as Record<string, unknown>[]).map((x) => ({
      numero: trim(x.numero),
      data: iso(x.data),
      qtde: Number(x.qtde) || 0,
      valor: Number(x.valor) || 0,
      tipo: trim(x.tipo),
      obs: trim(x.obs),
    }));

    const resumo = mapResumo(cab);
    return {
      ...resumo,
      condicaoPgto: trim(cab.condicaoPgto),
      tabelaPreco: trim(cab.tabelaPreco),
      tipoFrete: trim(cab.tipoFrete),
      transportadora: trim(cab.transportadora),
      transpRedespacho: trim(cab.transpRedespacho),
      itens,
      notas,
      cancelamentos,
      editavel: trim(cab.tabelaFilha) === "VENDAS_PRODUTO",
      cabecalhoTravado: notas.length > 0 || resumo.qtdeEntregue > 0 || resumo.qtdeCancelada > 0,
      podeExcluir: notas.length === 0 && resumo.qtdeEntregue === 0,
      corporativo: resumo.criadoPor === PEDIDO_CORPORATIVO,
    };
  });
}

// ── Leitura das linhas (para gravar) ────────────────────────────────────────

interface LinhaExistente {
  produto: string;
  cor: string;
  entrega: string;
  itemPedido: string;
  preco: number;
  seq: number;
  qtdeEntregue: number;
  qtdeCancelada: number;
  vo: number[];
  ve: number[];
}

async function lerLinhas(req: Req, param: string): Promise<LinhaExistente[]> {
  const r = await req.query(`
    SELECT LTRIM(RTRIM(PRODUTO)) AS produto, LTRIM(RTRIM(COR_PRODUTO)) AS cor,
           CONVERT(VARCHAR(23), ENTREGA, 126) AS entrega, LTRIM(RTRIM(ITEM_PEDIDO)) AS itemPedido,
           PRECO1 AS preco, ISNULL(SEQUENCIAL_DIGITACAO, 0) AS seq,
           ISNULL(QTDE_ENTREGUE, 0) AS qe, ISNULL(QTDE_CANCELADA, 0) AS qc,
           ${GRADE.map((n) => `ISNULL(VO${n}, 0) AS vo${n}, ISNULL(VE${n}, 0) AS ve${n}`).join(", ")}
      FROM VENDAS_PRODUTO WITH (NOLOCK) WHERE PEDIDO = @${param}`);
  return (r.recordset as Record<string, unknown>[]).map((x) => ({
    produto: trim(x.produto),
    cor: trim(x.cor),
    entrega: trim(x.entrega),
    itemPedido: trim(x.itemPedido) || ITEM_PADRAO,
    preco: Number(x.preco) || 0,
    seq: Number(x.seq) || 0,
    qtdeEntregue: Number(x.qe) || 0,
    qtdeCancelada: Number(x.qc) || 0,
    vo: [0, ...GRADE.map((n) => Number(x[`vo${n}`]) || 0)],
    ve: [0, ...GRADE.map((n) => Number(x[`ve${n}`]) || 0)],
  }));
}

/** Condição "a linha está como eu li" (concorrência otimista dentro da transação). */
function sqlLinhaIntacta(l: LinhaExistente): string {
  return [
    `ISNULL(QTDE_ENTREGUE, 0) = ${l.qtdeEntregue}`,
    `ISNULL(QTDE_CANCELADA, 0) = ${l.qtdeCancelada}`,
    ...GRADE.filter((n) => l.ve[n] > 0 || l.vo[n] > 0).map((n) => `ISNULL(VE${n}, 0) = ${l.ve[n]}`),
  ].join(" AND ");
}

function sqlChave(l: { produto: string; cor: string; entrega: string; itemPedido: string }): string {
  return `PEDIDO = @PEDIDO AND PRODUTO = ${lit(l.produto)} AND COR_PRODUTO = ${lit(l.cor)} AND ENTREGA = ${lit(l.entrega)} AND ITEM_PEDIDO = ${lit(l.itemPedido)}`;
}

// ── Gravação ────────────────────────────────────────────────────────────────

interface LinhaFinal {
  produto: string;
  cor: string;
  entrega: string;
  itemPedido: string;
  preco: number;
  /** Quantidade do pedido por tamanho (VO) e o travado (faturado + cancelado = VO − VE de antes). */
  vo: number[];
  travado: number[];
  existente: LinhaExistente | null;
  pct: number;
}

/**
 * Cria (sem `pedido`) ou altera (com `pedido`) um pedido de venda. Na alteração vale tudo o que o
 * form permite: incluir, tirar e mudar quantidade/preço — menos o já faturado/cancelado, que fica
 * (por tamanho, o pedido nunca cai abaixo de VO − VE; linha com algo travado mantém o preço).
 * Cliente e filial só mudam enquanto nada saiu nem foi cancelado. Tudo numa transação, com
 * conferência de que nenhuma NF mexeu no pedido entre a leitura e a gravação.
 */
export async function salvarPedidoLinx(
  input: PedidoLinxInput,
  opts: { simular?: boolean } = {}
): Promise<{ pedido: string; novo: boolean; simulacao: boolean }> {
  const padrao = PADROES[input.empresa];
  if (!padrao) throw new Error("Empresa inválida.");
  const filiaisEmpresa = await filiaisNotaDaEmpresa(input.empresa);
  const filial = trim(input.filial);
  if (!filiaisEmpresa.includes(filial)) throw new Error(`A filial ${filial || "(vazia)"} não é da ${padrao.nome}.`);
  const editando = soDigitos(input.pedido);
  const responsavel = trim(input.responsavel) || "LOGISTICA";
  const usuarioLinx = `${responsavel} / DASHBOARD`.slice(0, 25);

  const resultado = await withRequest(async (request: sql.Request | RequestLike) => {
    const req = request as Req;
    const erros: string[] = [];

    // Cliente: precisa ter cadastro de cliente (CLIENTES_ATACADO) ativo.
    const clifor = soDigitos(input.clienteCodigo).padStart(6, "0").slice(-6);
    req.input("pClifor", sql.VarChar(15), clifor);
    const [cli] = (
      await req.query(`
        SELECT RTRIM(cf.NOME_CLIFOR) AS nome, CASE WHEN ca.CLIENTE_ATACADO IS NULL THEN 0 ELSE 1 END AS atacado,
               ISNULL(ca.INATIVO, 0) AS inativo, ISNULL(ca.INDICADOR_VENDA, 'V') AS indicadorVenda,
               LTRIM(RTRIM(ca.CODIGO_TAB_PRECO)) AS tab, LTRIM(RTRIM(ca.CONDICAO_PGTO)) AS cond,
               (SELECT TOP 1 RTRIM(CR.REPRESENTANTE) FROM CLIENTE_REPRE CR WITH (NOLOCK)
                 WHERE CR.CLIENTE_ATACADO = cf.NOME_CLIFOR ORDER BY CR.REPRESENTANTE_PRINCIPAL DESC, CR.REPRESENTANTE) AS representante
          FROM CADASTRO_CLI_FOR cf WITH (NOLOCK)
          LEFT JOIN CLIENTES_ATACADO ca WITH (NOLOCK) ON ca.CLIENTE_ATACADO = cf.NOME_CLIFOR
         WHERE cf.CLIFOR = @pClifor`)
    ).recordset as Record<string, unknown>[];
    if (!cli) throw new Error(`Cliente ${clifor} não encontrado.`);
    if (!Number(cli.atacado)) erros.push("O cliente não tem cadastro de cliente (CLIENTES_ATACADO) — cadastre pela aba Clientes.");
    if (Number(cli.inativo)) erros.push("O cliente está inativo no Linx.");
    const nomeCliente = String(cli.nome).trimEnd();

    // Pedido que já existe: cabeçalho e linhas como estão agora.
    let atual: Record<string, unknown> | null = null;
    let existentes: LinhaExistente[] = [];
    if (editando) {
      req.input("pPedEdit", sql.VarChar(12), editando);
      [atual] = (
        await req.query(`
          SELECT RTRIM(V.FILIAL) AS filial, RTRIM(V.CLIENTE_ATACADO) AS cliente, RTRIM(V.APROVADO_POR) AS criadoPor,
                 ISNULL(V.TOT_QTDE_ENTREGUE, 0) AS entregue, ISNULL(V.TOT_QTDE_CANCELADA, 0) AS cancelada,
                 ISNULL(V.PORC_DESCONTO, 0) AS porcDesconto, ISNULL(V.TABELA_FILHA, '') AS tabelaFilha,
                 CASE WHEN EXISTS (SELECT 1 FROM FATURAMENTO_PROD FP WITH (NOLOCK) WHERE FP.PEDIDO = V.PEDIDO) THEN 1 ELSE 0 END AS temNf
            FROM VENDAS V WITH (NOLOCK) WHERE V.PEDIDO = @pPedEdit`)
      ).recordset as Record<string, unknown>[];
      if (!atual) throw new Error(`Pedido ${editando} não encontrado.`);
      if (!filiaisEmpresa.includes(trim(atual.filial))) throw new Error(`O pedido ${editando} não é da ${padrao.nome}.`);
      if (trim(atual.criadoPor) === NF_SEM_PEDIDO) throw new Error(`O pedido ${editando} é interno de uma NF avulsa.`);
      if (trim(atual.tabelaFilha) !== "VENDAS_PRODUTO") erros.push("Este pedido não é de produto acabado — altere pelo Linx.");
      const travado = Number(atual.temNf) > 0 || Number(atual.entregue) > 0 || Number(atual.cancelada) > 0;
      if (travado && trim(atual.filial) !== filial) erros.push(`O pedido já foi faturado/cancelado em parte: a filial continua ${trim(atual.filial)}.`);
      if (travado && String(atual.cliente).trimEnd() !== nomeCliente) erros.push(`O pedido já foi faturado/cancelado em parte: o cliente continua ${trim(atual.cliente)}.`);
      existentes = await lerLinhas(req, "pPedEdit");
    }
    const porcDesconto = Number(atual?.porcDesconto) || 0;

    // Itens digitados → linhas finais. Item de linha que já existe vem com a chave dela; item novo
    // de um produto × cor que já tem a linha padrão (1990/0000) entra nela; senão, linha nova.
    const porChave = new Map(existentes.map((l) => [chaveLinha(l.produto, l.cor, l.entrega, l.itemPedido), l]));
    const finais = new Map<string, LinhaFinal>();
    const linhaFinal = (produto: string, cor: string, entrega: string, item: string, preco: number) => {
      const k = chaveLinha(produto, cor, entrega, item);
      let f = finais.get(k);
      if (!f) {
        const ex = porChave.get(k) ?? null;
        f = {
          produto,
          cor,
          entrega,
          itemPedido: item,
          preco,
          vo: Array(MAX_GRADE + 1).fill(0),
          travado: ex ? GRADE.reduce((a, n) => ((a[n] = Math.max(0, ex.vo[n] - ex.ve[n])), a), Array(MAX_GRADE + 1).fill(0)) : Array(MAX_GRADE + 1).fill(0),
          existente: ex,
          pct: 0,
        };
        finais.set(k, f);
      } else if (f.preco !== preco) {
        erros.push(`${produto} ${cor}: uma linha do pedido tem um preço só (${f.preco.toFixed(2)} e ${preco.toFixed(2)}).`);
      }
      return f;
    };
    for (const it of input.itens ?? []) {
      const produto = trim(it.produto).toUpperCase();
      const cor = trim(it.cor).toUpperCase();
      const tamanho = Math.round(Number(it.tamanho) || 0);
      const qtde = Math.round(Number(it.qtde) || 0);
      const preco = round2(Number(it.preco) || 0);
      if (!produto) continue;
      if (qtde < 0) erros.push(`Quantidade inválida em ${produto} ${cor}.`);
      if (preco <= 0) erros.push(`Preço inválido em ${produto} ${cor}.`);
      if (tamanho < 1 || tamanho > MAX_GRADE) {
        erros.push(`Tamanho inválido em ${produto} ${cor}.`);
        continue;
      }
      let entrega = trim(it.entrega);
      let item = trim(it.itemPedido) || ITEM_PADRAO;
      if (entrega && editando && !porChave.has(chaveLinha(produto, cor, entrega, item))) {
        erros.push(`${produto} ${cor}: a linha do pedido (${rotuloEntrega(entrega) || "sem data"}) não existe mais — recarregue o pedido.`);
        continue;
      }
      if (!entrega) {
        entrega = ENTREGA_PADRAO;
        item = ITEM_PADRAO;
      }
      const f = linhaFinal(produto, cor, entrega, item, preco);
      f.vo[tamanho] += qtde;
    }
    // Linha que existia e não veio: fica só com o travado (o faturado/cancelado não sai do pedido).
    for (const ex of existentes) {
      const k = chaveLinha(ex.produto, ex.cor, ex.entrega, ex.itemPedido);
      if (!finais.has(k)) linhaFinal(ex.produto, ex.cor, ex.entrega, ex.itemPedido, ex.preco);
    }

    // Regras por linha: nunca abaixo do travado; com algo travado, o preço é o da linha.
    for (const f of finais.values()) {
      const travadoTotal = f.travado.reduce((a, b) => a + b, 0);
      if (f.existente && travadoTotal > 0 && Math.abs(f.existente.preco - f.preco) > 0.005) {
        erros.push(`${f.produto} ${f.cor}: já tem peça faturada/cancelada — o preço continua ${f.existente.preco.toFixed(2)}.`);
      }
      const veio = (input.itens ?? []).some(
        (i) => trim(i.produto).toUpperCase() === f.produto && trim(i.cor).toUpperCase() === f.cor && (trim(i.entrega) || ENTREGA_PADRAO) === f.entrega
      );
      for (const n of GRADE) {
        if (f.vo[n] >= f.travado[n]) continue;
        if (!veio) f.vo[n] = f.travado[n];
        else erros.push(`${f.produto} ${f.cor} tamanho ${n}: ${f.travado[n]} já faturada(s)/cancelada(s) — o pedido não pode ter menos que isso.`);
      }
    }

    // Produto, cor e tamanho existem no cadastro (linhas novas ou com tamanho novo).
    let idx = 0;
    for (const f of finais.values()) {
      const tams = GRADE.filter((n) => f.vo[n] > 0 && !(f.existente && f.existente.vo[n] > 0));
      if (f.existente && tams.length === 0) continue;
      idx += 1;
      req.input(`vProd${idx}`, sql.VarChar(12), f.produto);
      req.input(`vCor${idx}`, sql.VarChar(10), f.cor);
      const [p] = (
        await req.query(`
          SELECT ISNULL(P.INATIVO, 0) AS inativo, CASE WHEN PC.PRODUTO IS NULL THEN 0 ELSE 1 END AS temCor
                 ${tams.map((t) => `, LTRIM(RTRIM(ISNULL(G.TAMANHO_${t}, ''))) AS t${t}`).join("")}
            FROM PRODUTOS P WITH (NOLOCK)
            LEFT JOIN PRODUTO_CORES PC WITH (NOLOCK) ON PC.PRODUTO = P.PRODUTO AND PC.COR_PRODUTO = @vCor${idx}
            LEFT JOIN PRODUTOS_TAMANHOS G WITH (NOLOCK) ON G.GRADE = P.GRADE
           WHERE P.PRODUTO = @vProd${idx}`)
      ).recordset as Record<string, unknown>[];
      if (!p) {
        erros.push(`Produto ${f.produto} não existe no Linx.`);
        continue;
      }
      if (!f.existente && Number(p.inativo)) erros.push(`O produto ${f.produto} está inativo no Linx.`);
      if (!Number(p.temCor)) erros.push(`A cor ${f.cor} não existe no produto ${f.produto}.`);
      for (const t of tams) if (!trim(p[`t${t}`])) erros.push(`O tamanho ${t} não existe na grade do produto ${f.produto}.`);
    }

    const lista = [...finais.values()];
    const qtdeLinha = (f: LinhaFinal) => f.vo.reduce((a, b) => a + b, 0);
    const entregarLinha = (f: LinhaFinal) => GRADE.reduce((a, n) => a + (f.vo[n] - f.travado[n]), 0);
    const ficam = lista.filter((f) => qtdeLinha(f) > 0);
    if (ficam.length === 0) erros.push("Inclua ao menos um produto.");
    if (erros.length > 0) throw new Error([...new Set(erros)].join(" | "));

    // Totais e % de rateio (5 casas, sobra no 1º item — 94468: 41,78820 + 34,81294 + 23,39886).
    const valorLinha = (f: LinhaFinal) => round2(f.preco * qtdeLinha(f));
    const totQtde = ficam.reduce((s, f) => s + qtdeLinha(f), 0);
    const totEntregar = ficam.reduce((s, f) => s + entregarLinha(f), 0);
    const bruto = round2(ficam.reduce((s, f) => s + valorLinha(f), 0));
    const brutoEntregar = round2(ficam.reduce((s, f) => s + round2(f.preco * entregarLinha(f)), 0));
    const fator = 1 - porcDesconto / 100;
    const r5 = (n: number) => Math.round(n * 1e5) / 1e5;
    for (const f of ficam) f.pct = bruto > 0 ? r5((valorLinha(f) / bruto) * 100) : 0;
    if (bruto > 0) ficam[0].pct = r5(ficam[0].pct + (100 - ficam.reduce((s, f) => s + f.pct, 0)));

    req.input("FILIAL", sql.VarChar(25), filial);
    req.input("CLIENTE", sql.VarChar(25), nomeCliente);
    req.input("TAB_PRECO", sql.Char(2), (trim(input.tabelaPreco) || trim(cli.tab) || "01").slice(0, 2));
    req.input("COND_PGTO", sql.Char(3), (trim(input.condicaoPgto) || trim(cli.cond) || padrao.nota.condicaoPgto).slice(0, 3));
    req.input("TIPO_FRETE", sql.Char(2), (trim(input.tipoFrete) || padrao.nota.tipoFrete).slice(0, 2));
    req.input("TRANSP", sql.VarChar(25), trim(input.transportadora) || padrao.nota.transportadora);
    req.input("TRANSP_REDESP", sql.VarChar(25), trim(input.transpRedespacho) || trim(input.transportadora) || padrao.nota.transpRedespacho);
    req.input("REPRESENTANTE", sql.VarChar(25), trim(cli.representante) || padrao.nota.representante);
    req.input("INDICADOR_VENDA", sql.Char(1), String(cli.indicadorVenda ?? "V").slice(0, 1) || " ");
    req.input("USUARIO", sql.VarChar(25), usuarioLinx);
    req.input("OBS", sql.VarChar(sql.MAX), trim(input.obs));
    req.input("PEDIDO_EDIT", sql.VarChar(12), editando || null);

    // Linhas: DELETE (sem nada travado e zerada), UPDATE (existente) ou INSERT (nova).
    let proxSeq = existentes.reduce((m, l) => Math.max(m, l.seq), 0);
    const linhasSql: string[] = [];
    for (const f of lista) {
      const q = qtdeLinha(f);
      const ent = entregarLinha(f);
      const ex = f.existente;
      if (ex && q === 0) {
        linhasSql.push(`
  DELETE FROM VENDAS_PRODUTO WHERE ${sqlChave(ex)} AND ${sqlLinhaIntacta(ex)};
  IF @@ROWCOUNT <> 1 BEGIN ;THROW 51124, 'O pedido mudou no Linx (faturado ou alterado) — recarregue.', 1; END`);
        continue;
      }
      if (q === 0) continue;
      const tams = GRADE.filter((n) => f.vo[n] > 0 || (ex && (ex.vo[n] > 0 || ex.ve[n] > 0)));
      if (ex) {
        linhasSql.push(`
  UPDATE VENDAS_PRODUTO
     SET QTDE_ORIGINAL = ${q}, QTDE_ENTREGAR = ${ent}, PRECO1 = ${num(f.preco)},
         VALOR_ORIGINAL = ${num(valorLinha(f))}, VALOR_ENTREGAR = ${num(round2(f.preco * ent))},
         ${tams.map((n) => `VO${n} = ${f.vo[n]}, VE${n} = ${f.vo[n] - f.travado[n]}`).join(", ")},
         PORCENTAGEM_ITEM_RATEIO = ${num(f.pct, 5)}, DATA_PARA_TRANSFERENCIA = @AGORA
   WHERE ${sqlChave(ex)} AND ${sqlLinhaIntacta(ex)};
  IF @@ROWCOUNT <> 1 BEGIN ;THROW 51124, 'O pedido mudou no Linx (faturado ou alterado) — recarregue.', 1; END`);
      } else {
        proxSeq += 1;
        const qts = tams.map((n) => String(f.vo[n]));
        linhasSql.push(`
  INSERT INTO VENDAS_PRODUTO (PEDIDO, PRODUTO, COR_PRODUTO, ENTREGA, SEQUENCIAL_DIGITACAO, ITEM_PEDIDO, PACKS, LIMITE_ENTREGA,
    STATUS_VENDA_ATUAL, QTDE_ORIGINAL, QTDE_ENTREGAR, QTDE_ENTREGUE, PRECO1, VALOR_ORIGINAL, VALOR_ENTREGAR, VALOR_ENTREGUE,
    ENTREGUE_MOEDA_PADRAO, TIPO_CAIXA, PORCENTAGEM_ITEM_RATEIO, DATA_PARA_TRANSFERENCIA,
    ${tams.map((n) => `VO${n}`).join(", ")}, ${tams.map((n) => `VE${n}`).join(", ")})
  VALUES (@PEDIDO, ${lit(f.produto)}, ${lit(f.cor)}, ${lit(f.entrega)}, ${proxSeq}, ${lit(f.itemPedido)}, ' ', '${LIMITE_ENTREGA}',
    '1', ${q}, ${q}, 0, ${num(f.preco)}, ${num(valorLinha(f))}, ${num(valorLinha(f))}, 0,
    0, '01', ${num(f.pct, 5)}, @AGORA,
    ${qts.join(", ")}, ${qts.join(", ")});`);
      }
    }

    const cabecalhoNovo = `
  DECLARE @novo INT;
  UPDATE SEQUENCIAIS WITH (UPDLOCK, HOLDLOCK)
     SET @novo = CAST(SEQUENCIA AS INT) + 1, SEQUENCIA = CAST(CAST(SEQUENCIA AS INT) + 1 AS VARCHAR(12))
   WHERE TABELA_COLUNA = 'VENDAS.PEDIDO';
  IF @novo IS NULL BEGIN ;THROW 51120, 'Sequencial VENDAS.PEDIDO não encontrado.', 1; END
  DECLARE @PEDIDO CHAR(12) = CAST(@novo AS VARCHAR(12));
  IF EXISTS (SELECT 1 FROM VENDAS WITH (UPDLOCK, HOLDLOCK) WHERE PEDIDO = @PEDIDO)
  BEGIN ;THROW 51121, 'O próximo número de pedido já existe no Linx. Confira o sequencial VENDAS.PEDIDO.', 1; END

  INSERT INTO VENDAS (PEDIDO, COLECAO, CODIGO_TAB_PRECO, TIPO, CONDICAO_PGTO, FILIAL, CLIENTE_ATACADO, TRANSPORTADORA, MOEDA,
    REPRESENTANTE, GERENTE, EMISSAO, CADASTRAMENTO, PEDIDO_CLIENTE, TOT_QTDE_ORIGINAL, TOT_QTDE_ENTREGUE, TOT_QTDE_ENTREGAR,
    TOT_VALOR_ORIGINAL, TOT_VALOR_ENTREGUE, TOT_VALOR_ENTREGAR, CTRL_MULT_ENTREGAS, ENTREGA_CIF, APROVACAO, APROVADO_POR,
    CONFERIDO, CONFERIDO_POR, TABELA_FILHA, TOT_BRUTO_ENTREGUE, ACEITA_PECAS_PEQUENAS, ACEITA_PECAS_COM_CORTE, TIPO_FRETE,
    DATA_PARA_TRANSFERENCIA, TOT_ENTREGUE_MOEDA_PADRAO, TIPO_CAIXA, FILIAL_DIGITACAO, NOME_CLIFOR_ENTREGA, TRANSP_REDESPACHO,
    COBRAR_MOEDA_PADRAO, VALOR_SUB_ITENS, INDICADOR_VENDA, TIPO_RATEIO, OBS)
  VALUES (@PEDIDO, '${COLECAO_PEDIDO}', @TAB_PRECO, 'VENDA ATACADO', @COND_PGTO, @FILIAL, @CLIENTE, @TRANSP, 'R$',
    @REPRESENTANTE, @REPRESENTANTE, @HOJE, @HOJE, ' ', ${totQtde}, 0, ${totQtde},
    ${num(bruto)}, 0, ${num(bruto)}, 1, @ENTREGA_CIF, 'A', @USUARIO,
    1, @USUARIO, 'VENDAS_PRODUTO', 0, 100, 100, @TIPO_FRETE,
    @AGORA, 0, '01', @FILIAL, @CLIENTE, @TRANSP_REDESP,
    1, ${num(bruto)}, @INDICADOR_VENDA, 0, NULLIF(@OBS, ''));`;

    // Alteração: o a entregar e o original do cabeçalho são líquidos do desconto do pedido (raro, 77800).
    const cabecalhoEdicao = `
  DECLARE @PEDIDO CHAR(12) = @PEDIDO_EDIT;
  UPDATE VENDAS WITH (UPDLOCK, HOLDLOCK)
     SET CODIGO_TAB_PRECO = @TAB_PRECO, CONDICAO_PGTO = @COND_PGTO, FILIAL = @FILIAL, FILIAL_DIGITACAO = @FILIAL,
         CLIENTE_ATACADO = @CLIENTE, NOME_CLIFOR_ENTREGA = @CLIENTE, TRANSPORTADORA = @TRANSP, TRANSP_REDESPACHO = @TRANSP_REDESP,
         TIPO_FRETE = @TIPO_FRETE, ENTREGA_CIF = @ENTREGA_CIF, REPRESENTANTE = @REPRESENTANTE, GERENTE = @REPRESENTANTE,
         INDICADOR_VENDA = @INDICADOR_VENDA, OBS = NULLIF(@OBS, ''),
         TOT_QTDE_ORIGINAL = ${totQtde}, TOT_QTDE_ENTREGAR = ${totEntregar},
         TOT_VALOR_ORIGINAL = ${num(round2(bruto * fator))}, TOT_VALOR_ENTREGAR = ${num(round2(brutoEntregar * fator))},
         VALOR_SUB_ITENS = ${num(bruto)}${porcDesconto > 0 ? `, DESCONTO = ${num(round2((bruto * porcDesconto) / 100))}` : ""},
         DATA_PARA_TRANSFERENCIA = @AGORA
   WHERE PEDIDO = @PEDIDO AND ISNULL(TOT_QTDE_ENTREGUE, 0) = ${Number(atual?.entregue) || 0}
     AND ISNULL(TOT_QTDE_CANCELADA, 0) = ${Number(atual?.cancelada) || 0} AND ISNULL(APROVADO_POR, '') <> '${NF_SEM_PEDIDO}';
  IF @@ROWCOUNT <> 1 BEGIN ;THROW 51123, 'O pedido mudou no Linx (faturado ou alterado) — recarregue.', 1; END`;

    const batch = `
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRANSACTION;
BEGIN TRY
  DECLARE @AGORA DATETIME = GETDATE();
  DECLARE @HOJE DATETIME = CAST(CAST(@AGORA AS DATE) AS DATETIME);
  -- ENTREGA_CIF = TIPO_FRETE.FRETE_PAGO, como na NF ('01' → 1).
  DECLARE @ENTREGA_CIF INT = ISNULL((SELECT TOP 1 FRETE_PAGO FROM TIPO_FRETE WITH (NOLOCK) WHERE TIPO_FRETE = @TIPO_FRETE), 0);
${editando ? cabecalhoEdicao : cabecalhoNovo}
${linhasSql.join("\n")}

  ${
    opts.simular
      ? // Simulação: grava tudo (triggers inclusive), devolve o nº e desfaz — nem o sequencial fica.
        "SELECT LTRIM(RTRIM(@PEDIDO)) AS pedido;\n  ROLLBACK;"
      : "COMMIT;\n  SELECT LTRIM(RTRIM(@PEDIDO)) AS pedido;"
  }
END TRY
BEGIN CATCH
  IF @@TRANCOUNT > 0 ROLLBACK;
  ;THROW;
END CATCH`;

    let result;
    try {
      result = await req.query(batch);
    } catch (err) {
      throw new Error(`O Linx recusou o pedido: ${err instanceof Error ? err.message : String(err)}`);
    }
    const row = (result.recordset as { pedido: string }[])[0];
    if (!row?.pedido) throw new Error("A gravação não retornou o número do pedido.");
    return { pedido: trim(row.pedido), novo: !editando, corporativo: trim(atual?.criadoPor) === PEDIDO_CORPORATIVO };
  });

  // Pedido do Corporativo: o espelho no Neon passa a ter os itens do Linx.
  if (resultado.corporativo && !opts.simular) await espelharCorporativo(input.empresa, resultado.pedido);
  return { pedido: resultado.pedido, novo: resultado.novo, simulacao: Boolean(opts.simular) };
}

/** Itens do pedido (como estão no Linx) no formato do Corporativo, e grava no espelho. */
async function espelharCorporativo(empresa: EmpresaFat, pedido: string): Promise<void> {
  try {
    const d = await detalharPedidoLinx({ empresa, pedido });
    if (!d) return;
    const barras = await withRequest(async (request: sql.Request | RequestLike) => {
      const req = request as Req;
      req.input("ped", sql.VarChar(12), pedido);
      const r = await req.query(`
        SELECT LTRIM(RTRIM(B.PRODUTO)) AS produto, LTRIM(RTRIM(B.COR_PRODUTO)) AS cor, B.TAMANHO AS tamanho,
               MIN(LTRIM(RTRIM(B.CODIGO_BARRA))) AS ean, MAX(LTRIM(RTRIM(P.GRADE))) AS grade
          FROM PRODUTOS_BARRA B WITH (NOLOCK)
          JOIN PRODUTOS P WITH (NOLOCK) ON P.PRODUTO = B.PRODUTO
         WHERE EXISTS (SELECT 1 FROM VENDAS_PRODUTO VP WITH (NOLOCK) WHERE VP.PEDIDO = @ped AND VP.PRODUTO = B.PRODUTO AND VP.COR_PRODUTO = B.COR_PRODUTO)
         GROUP BY B.PRODUTO, B.COR_PRODUTO, B.TAMANHO`);
      return new Map(
        (r.recordset as Record<string, unknown>[]).map((x) => [`${trim(x.produto)}|${trim(x.cor)}|${Number(x.tamanho)}`, { ean: trim(x.ean), grade: trim(x.grade) }])
      );
    });
    const itens: PedidoItem[] = d.itens
      .filter((i) => i.qtdeOriginal > 0)
      .map((i) => {
        const b = barras.get(`${i.produto}|${i.cor}|${i.tamanho}`);
        return {
          produto: i.produto,
          descProduto: i.descricao,
          ean: b?.ean ?? "",
          cor: i.cor,
          corNome: i.descCor,
          tamanho: i.tamanhoLabel,
          grade: b?.grade ?? "",
          quantidade: i.qtdeOriginal,
          precoUnitario: i.preco,
          subtotal: round2(i.preco * i.qtdeOriginal),
        };
      });
    await sincronizarItensPorPedidoLinx(pedido, { itens, subtotal: round2(itens.reduce((s, i) => s + i.subtotal, 0)) });
  } catch (err) {
    // O Linx já foi gravado; o espelho é secundário — registra e segue.
    console.error(`[faturamento-ecommerce] pedido ${pedido}: falha ao atualizar o espelho do Corporativo`, err);
  }
}

/** Exclui um pedido que nenhuma NF faturou (VENDAS_PRODUTO e VENDAS_CANC_PROD saem junto, pela FK em cascata). */
export async function excluirPedidoLinx(params: { empresa: EmpresaFat; pedido: string }): Promise<void> {
  const pedido = soDigitos(params.pedido);
  if (!pedido) throw new Error("Informe o pedido.");
  const filiaisEmpresa = await filiaisNotaDaEmpresa(params.empresa);
  const corporativo = await withRequest(async (request: sql.Request | RequestLike) => {
    const req = request as Req;
    req.input("ped", sql.VarChar(12), pedido);
    const cond = `V.FILIAL IN (${bindFiliais(req, filiaisEmpresa, "fx")})`;
    try {
      const r = await req.query(`
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRANSACTION;
BEGIN TRY
  DECLARE @CRIADO_POR VARCHAR(25) = (SELECT RTRIM(APROVADO_POR) FROM VENDAS V WITH (UPDLOCK, HOLDLOCK) WHERE V.PEDIDO = @ped AND ${cond});
  IF NOT EXISTS (SELECT 1 FROM VENDAS V WHERE V.PEDIDO = @ped AND ${cond})
  BEGIN ;THROW 51130, 'Pedido não encontrado nesta empresa.', 1; END
  IF EXISTS (SELECT 1 FROM FATURAMENTO_PROD WITH (UPDLOCK, HOLDLOCK) WHERE PEDIDO = @ped)
  BEGIN ;THROW 51131, 'O pedido já foi faturado (total ou parte) — não pode ser excluído. Cancele o saldo.', 1; END
  DELETE V FROM VENDAS V
   WHERE V.PEDIDO = @ped AND ${cond} AND ISNULL(V.TOT_QTDE_ENTREGUE, 0) = 0 AND ISNULL(V.APROVADO_POR, '') <> '${NF_SEM_PEDIDO}';
  IF @@ROWCOUNT <> 1 BEGIN ;THROW 51132, 'Este pedido não pode ser excluído por aqui (faturado ou interno de NF).', 1; END
  COMMIT;
  SELECT @CRIADO_POR AS criadoPor;
END TRY
BEGIN CATCH
  IF @@TRANCOUNT > 0 ROLLBACK;
  ;THROW;
END CATCH`);
      return trim((r.recordset as { criadoPor: string }[])[0]?.criadoPor) === PEDIDO_CORPORATIVO;
    } catch (err) {
      throw new Error(`Não foi possível excluir o pedido: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  if (corporativo) {
    try {
      await cancelarPorPedidoLinx(pedido);
    } catch (err) {
      console.error(`[faturamento-ecommerce] pedido ${pedido} excluído no Linx; falha ao cancelar no Corporativo`, err);
    }
  }
}

// ── Cancelamento de saldo ───────────────────────────────────────────────────

/**
 * Cancela saldo do pedido como o Linx (pedido 02772): por linha, QTDE_CANCELADA/VALOR_CANCELADO
 * sobem, QTDE_ENTREGAR/VE/VALOR_ENTREGAR descem (VO fica); cabeçalho TOT_*_CANCELAD* sobe e o a
 * entregar desce; cada cancelamento ganha um nº (SEQUENCIAIS 'VENDAS_CANCELAMENTO.NUM_CANCELAMENTO')
 * e uma linha por linha do pedido em VENDAS_CANC_PROD, com a grade cancelada em VOn. Não mexe em
 * estoque (o trigger de QTDE_CANCELADA só age em venda entrega futura — testado, nada em LOJA_VENDA).
 */
export async function cancelarSaldoPedidoLinx(
  input: PedidoLinxCancelamentoInput,
  opts: { simular?: boolean } = {}
): Promise<{ numero: string; qtde: number; valor: number; simulacao: boolean }> {
  const pedido = soDigitos(input.pedido);
  if (!pedido) throw new Error("Informe o pedido.");
  const filiaisEmpresa = await filiaisNotaDaEmpresa(input.empresa);
  return withRequest(async (request: sql.Request | RequestLike) => {
    const req = request as Req;
    req.input("pPed", sql.VarChar(12), pedido);
    const [cab] = (
      await req.query(`
        SELECT RTRIM(FILIAL) AS filial, RTRIM(APROVADO_POR) AS criadoPor, ISNULL(PORC_DESCONTO, 0) AS porcDesconto,
               ISNULL(TOT_QTDE_ENTREGAR, 0) AS entregar
          FROM VENDAS WITH (NOLOCK) WHERE PEDIDO = @pPed`)
    ).recordset as Record<string, unknown>[];
    if (!cab) throw new Error(`Pedido ${pedido} não encontrado.`);
    if (!filiaisEmpresa.includes(trim(cab.filial))) throw new Error(`O pedido ${pedido} não é desta empresa.`);
    if (trim(cab.criadoPor) === NF_SEM_PEDIDO) throw new Error(`O pedido ${pedido} é interno de uma NF avulsa.`);
    const linhas = await lerLinhas(req, "pPed");
    const porChave = new Map(linhas.map((l) => [chaveLinha(l.produto, l.cor, l.entrega, l.itemPedido), l]));

    // O que cancelar, por linha e tamanho (sem itens = todo o saldo).
    const cancelar = new Map<string, { linha: LinhaExistente; grade: number[] }>();
    const somar = (l: LinhaExistente, t: number, q: number) => {
      const k = chaveLinha(l.produto, l.cor, l.entrega, l.itemPedido);
      const c = cancelar.get(k) ?? { linha: l, grade: Array(MAX_GRADE + 1).fill(0) };
      c.grade[t] += q;
      cancelar.set(k, c);
    };
    const erros: string[] = [];
    if (!input.itens || input.itens.length === 0) {
      for (const l of linhas) for (const n of GRADE) if (l.ve[n] > 0) somar(l, n, l.ve[n]);
    } else {
      for (const it of input.itens) {
        const l = porChave.get(chaveLinha(trim(it.produto).toUpperCase(), trim(it.cor).toUpperCase(), trim(it.entrega), trim(it.itemPedido) || ITEM_PADRAO));
        const t = Math.round(Number(it.tamanho) || 0);
        const q = Math.round(Number(it.qtde) || 0);
        if (!l || t < 1 || t > MAX_GRADE) {
          erros.push(`${it.produto} ${it.cor}: linha do pedido não encontrada — recarregue.`);
          continue;
        }
        if (q > 0) somar(l, t, q);
      }
      for (const c of cancelar.values()) {
        for (const n of GRADE) {
          if (c.grade[n] > c.linha.ve[n]) erros.push(`${c.linha.produto} ${c.linha.cor} tamanho ${n}: só ${c.linha.ve[n]} a faturar.`);
        }
      }
    }
    if (cancelar.size === 0) erros.push("Nada a cancelar: o pedido não tem saldo a faturar.");
    if (erros.length > 0) throw new Error([...new Set(erros)].join(" | "));

    const porcDesconto = Number(cab.porcDesconto) || 0;
    let qtdeTotal = 0;
    let valorTotal = 0;
    const partes: string[] = [];
    for (const { linha: l, grade } of cancelar.values()) {
      const tams = GRADE.filter((n) => grade[n] > 0);
      const q = tams.reduce((s, n) => s + grade[n], 0);
      const valor = round2(q * l.preco);
      qtdeTotal += q;
      valorTotal = round2(valorTotal + valor);
      partes.push(`
  UPDATE VENDAS_PRODUTO
     SET QTDE_CANCELADA = ISNULL(QTDE_CANCELADA, 0) + ${q},
         QTDE_ENTREGAR = CASE WHEN ISNULL(QTDE_ENTREGAR, 0) > ${q} THEN QTDE_ENTREGAR - ${q} ELSE 0 END,
         ${tams.map((n) => `VE${n} = ISNULL(VE${n}, 0) - ${grade[n]}`).join(", ")},
         VALOR_CANCELADO = ROUND((ISNULL(QTDE_CANCELADA, 0) + ${q}) * PRECO1, 2),
         VALOR_ENTREGAR = ROUND(CASE WHEN ISNULL(QTDE_ENTREGAR, 0) > ${q} THEN QTDE_ENTREGAR - ${q} ELSE 0 END * PRECO1, 2),
         DATA_PARA_TRANSFERENCIA = @AGORA
   WHERE ${sqlChave(l)} AND ${tams.map((n) => `ISNULL(VE${n}, 0) >= ${grade[n]}`).join(" AND ")};
  IF @@ROWCOUNT <> 1 BEGIN ;THROW 51140, 'O saldo do pedido mudou (faturado ou alterado) — recarregue.', 1; END
  INSERT INTO VENDAS_CANC_PROD (PRODUTO, ENTREGA, PEDIDO, NUM_CANCELAMENTO, COR_PRODUTO, QTDE_CANCELADA, PRECO1, PRECO2, PRECO3, PRECO4,
    DESCONTO_ITEM, IPI, VALOR_CANCELADO, ${tams.map((n) => `VO${n}`).join(", ")}, ITEM_PEDIDO, LICENCIADO_ROYALTIES, DATA_PARA_TRANSFERENCIA)
  VALUES (${lit(l.produto)}, ${lit(l.entrega)}, @PEDIDO, @NUM, ${lit(l.cor)}, ${q}, ${num(l.preco)}, 0, 0, 0,
    0, 0, ${num(valor)}, ${tams.map((n) => grade[n]).join(", ")}, ${lit(l.itemPedido)}, 0, @AGORA);`);
    }
    const valorLiquido = round2(valorTotal * (1 - porcDesconto / 100));
    const tipo = trim(input.tipo).toUpperCase() || "DESISTENCIA";
    if (!TIPOS_CANCELAMENTO.includes(tipo)) throw new Error(`Motivo de cancelamento inválido: ${tipo}.`);
    req.input("TIPO_CANC", sql.VarChar(25), tipo);
    req.input("OBS_CANC", sql.VarChar(sql.MAX), trim(input.obs));
    const batch = `
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRANSACTION;
BEGIN TRY
  DECLARE @AGORA DATETIME = GETDATE();
  DECLARE @PEDIDO CHAR(12) = @pPed;
  -- Nº do cancelamento: sequencial do Linx, com a largura que ele já tem ('00002' → '00003').
  DECLARE @NUM VARCHAR(20);
  UPDATE SEQUENCIAIS WITH (UPDLOCK, HOLDLOCK)
     SET @NUM = SEQUENCIA = RIGHT(REPLICATE('0', LEN(SEQUENCIA)) + CAST(CAST(SEQUENCIA AS INT) + 1 AS VARCHAR(20)), LEN(SEQUENCIA))
   WHERE TABELA_COLUNA = 'VENDAS_CANCELAMENTO.NUM_CANCELAMENTO';
  IF @NUM IS NULL BEGIN ;THROW 51141, 'Sequencial VENDAS_CANCELAMENTO.NUM_CANCELAMENTO não encontrado.', 1; END
  IF EXISTS (SELECT 1 FROM VENDAS_CANCELAMENTO WITH (UPDLOCK, HOLDLOCK) WHERE NUM_CANCELAMENTO = @NUM)
  BEGIN ;THROW 51143, 'O próximo nº de cancelamento já existe no Linx. Confira o sequencial.', 1; END
  -- Cabeçalho do cancelamento (motivo de VENDAS_TIPO_CANC: DESISTENCIA / DIVERGENCIA), como o 00002.
  INSERT INTO VENDAS_CANCELAMENTO (NUM_CANCELAMENTO, TIPO_CANCELAMENTO, DATA, TOT_QTDE_CANCELADA, TOT_VALOR_CANCELADO, OBS)
  VALUES (@NUM, @TIPO_CANC, CAST(CAST(@AGORA AS DATE) AS DATETIME), ${qtdeTotal}, ${num(valorTotal)}, NULLIF(@OBS_CANC, ''));
${partes.join("\n")}
  UPDATE VENDAS
     SET TOT_QTDE_CANCELADA = ISNULL(TOT_QTDE_CANCELADA, 0) + ${qtdeTotal},
         TOT_VALOR_CANCELADO = ISNULL(TOT_VALOR_CANCELADO, 0) + ${num(valorLiquido)},
         TOT_QTDE_ENTREGAR = CASE WHEN ISNULL(TOT_QTDE_ENTREGAR, 0) > ${qtdeTotal} THEN TOT_QTDE_ENTREGAR - ${qtdeTotal} ELSE 0 END,
         TOT_VALOR_ENTREGAR = CASE WHEN ISNULL(TOT_VALOR_ENTREGAR, 0) > ${num(valorLiquido)} THEN TOT_VALOR_ENTREGAR - ${num(valorLiquido)} ELSE 0 END,
         DATA_PARA_TRANSFERENCIA = @AGORA
   WHERE PEDIDO = @PEDIDO;
  IF @@ROWCOUNT <> 1 BEGIN ;THROW 51142, 'Pedido não encontrado.', 1; END
  ${opts.simular ? "SELECT LTRIM(RTRIM(@NUM)) AS numero;\n  ROLLBACK;" : "COMMIT;\n  SELECT LTRIM(RTRIM(@NUM)) AS numero;"}
END TRY
BEGIN CATCH
  IF @@TRANCOUNT > 0 ROLLBACK;
  ;THROW;
END CATCH`;
    let r;
    try {
      r = await req.query(batch);
    } catch (err) {
      throw new Error(`O Linx recusou o cancelamento: ${err instanceof Error ? err.message : String(err)}`);
    }
    const numero = trim((r.recordset as { numero: string }[])[0]?.numero);
    if (!numero) throw new Error("O cancelamento não retornou o número.");
    return { numero, qtde: qtdeTotal, valor: valorTotal, simulacao: Boolean(opts.simular) };
  });
}

/** Desfaz um cancelamento de saldo: devolve a grade ao a entregar e apaga as linhas dele em VENDAS_CANC_PROD. */
export async function desfazerCancelamentoPedidoLinx(
  params: { empresa: EmpresaFat; pedido: string; numero: string },
  opts: { simular?: boolean } = {}
): Promise<{ numero: string; qtde: number; simulacao: boolean }> {
  const pedido = soDigitos(params.pedido);
  const numero = trim(params.numero);
  if (!pedido || !numero) throw new Error("Informe o pedido e o nº do cancelamento.");
  const filiaisEmpresa = await filiaisNotaDaEmpresa(params.empresa);
  return withRequest(async (request: sql.Request | RequestLike) => {
    const req = request as Req;
    req.input("pPed", sql.VarChar(12), pedido);
    req.input("pNum", sql.VarChar(12), numero);
    const [cab] = (
      await req.query(`SELECT RTRIM(FILIAL) AS filial, ISNULL(PORC_DESCONTO, 0) AS porcDesconto FROM VENDAS WITH (NOLOCK) WHERE PEDIDO = @pPed`)
    ).recordset as Record<string, unknown>[];
    if (!cab) throw new Error(`Pedido ${pedido} não encontrado.`);
    if (!filiaisEmpresa.includes(trim(cab.filial))) throw new Error(`O pedido ${pedido} não é desta empresa.`);
    const r = await req.query(`
      SELECT LTRIM(RTRIM(PRODUTO)) AS produto, LTRIM(RTRIM(COR_PRODUTO)) AS cor, CONVERT(VARCHAR(23), ENTREGA, 126) AS entrega,
             LTRIM(RTRIM(ITEM_PEDIDO)) AS itemPedido, ISNULL(QTDE_CANCELADA, 0) AS qtde, ISNULL(VALOR_CANCELADO, 0) AS valor,
             ${GRADE.map((n) => `ISNULL(VO${n}, 0) AS c${n}`).join(", ")}
        FROM VENDAS_CANC_PROD WITH (NOLOCK) WHERE PEDIDO = @pPed AND LTRIM(RTRIM(NUM_CANCELAMENTO)) = @pNum`);
    const canc = r.recordset as Record<string, unknown>[];
    if (canc.length === 0) throw new Error(`Cancelamento ${numero} não encontrado no pedido ${pedido}.`);
    let qtdeTotal = 0;
    let valorTotal = 0;
    const partes: string[] = [];
    for (const c of canc) {
      const l = { produto: trim(c.produto), cor: trim(c.cor), entrega: trim(c.entrega), itemPedido: trim(c.itemPedido) || ITEM_PADRAO };
      const tams = GRADE.filter((n) => Number(c[`c${n}`]) > 0);
      const q = Number(c.qtde) || tams.reduce((s, n) => s + Number(c[`c${n}`]), 0);
      qtdeTotal += q;
      valorTotal = round2(valorTotal + (Number(c.valor) || 0));
      partes.push(`
  UPDATE VENDAS_PRODUTO
     SET QTDE_CANCELADA = ISNULL(QTDE_CANCELADA, 0) - ${q},
         QTDE_ENTREGAR = ISNULL(QTDE_ENTREGAR, 0) + ${q},
         ${tams.map((n) => `VE${n} = ISNULL(VE${n}, 0) + ${Number(c[`c${n}`])}`).join(", ")},
         VALOR_CANCELADO = ROUND((ISNULL(QTDE_CANCELADA, 0) - ${q}) * PRECO1, 2),
         VALOR_ENTREGAR = ROUND((ISNULL(QTDE_ENTREGAR, 0) + ${q}) * PRECO1, 2),
         DATA_PARA_TRANSFERENCIA = @AGORA
   WHERE ${sqlChave(l)} AND ISNULL(QTDE_CANCELADA, 0) >= ${q}
     AND ${tams.map((n) => `ISNULL(VO${n}, 0) - ISNULL(VE${n}, 0) >= ${Number(c[`c${n}`])}`).join(" AND ")};
  IF @@ROWCOUNT <> 1 BEGIN ;THROW 51150, 'O pedido mudou depois do cancelamento — desfaça pelo Linx.', 1; END`);
    }
    const valorLiquido = round2(valorTotal * (1 - (Number(cab.porcDesconto) || 0) / 100));
    const batch = `
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRANSACTION;
BEGIN TRY
  DECLARE @AGORA DATETIME = GETDATE();
  DECLARE @PEDIDO CHAR(12) = @pPed;
${partes.join("\n")}
  DELETE FROM VENDAS_CANC_PROD WHERE PEDIDO = @PEDIDO AND LTRIM(RTRIM(NUM_CANCELAMENTO)) = @pNum;
  -- O cabeçalho sai junto quando o cancelamento não tem mais linha (no Linx um nº pode cobrir outros pedidos).
  DELETE C FROM VENDAS_CANCELAMENTO C
   WHERE LTRIM(RTRIM(C.NUM_CANCELAMENTO)) = @pNum
     AND NOT EXISTS (SELECT 1 FROM VENDAS_CANC_PROD X WHERE X.NUM_CANCELAMENTO = C.NUM_CANCELAMENTO);
  UPDATE VENDAS
     SET TOT_QTDE_CANCELADA = CASE WHEN ISNULL(TOT_QTDE_CANCELADA, 0) > ${qtdeTotal} THEN TOT_QTDE_CANCELADA - ${qtdeTotal} ELSE 0 END,
         TOT_VALOR_CANCELADO = CASE WHEN ISNULL(TOT_VALOR_CANCELADO, 0) > ${num(valorLiquido)} THEN TOT_VALOR_CANCELADO - ${num(valorLiquido)} ELSE 0 END,
         TOT_QTDE_ENTREGAR = ISNULL(TOT_QTDE_ENTREGAR, 0) + ${qtdeTotal},
         TOT_VALOR_ENTREGAR = ISNULL(TOT_VALOR_ENTREGAR, 0) + ${num(valorLiquido)},
         DATA_PARA_TRANSFERENCIA = @AGORA
   WHERE PEDIDO = @PEDIDO;
  ${opts.simular ? "SELECT 1 AS ok;\n  ROLLBACK;" : "COMMIT;\n  SELECT 1 AS ok;"}
END TRY
BEGIN CATCH
  IF @@TRANCOUNT > 0 ROLLBACK;
  ;THROW;
END CATCH`;
    try {
      await req.query(batch);
    } catch (err) {
      throw new Error(`O Linx recusou desfazer o cancelamento: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { numero, qtde: qtdeTotal, simulacao: Boolean(opts.simular) };
  });
}
