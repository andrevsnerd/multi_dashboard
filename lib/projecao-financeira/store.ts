/**
 * Persistência da Projeção Financeira.
 *
 *  - projecao_fin_premissas (+ _hist): o que a tela editou por cima da premissa de fábrica
 *    (crescimento, verba de compras, ajuste por linha, linhas manuais do fluxo). Um JSON por
 *    empresa × ano; cada gravação guarda a versão anterior no histórico.
 *  - projecao_fin_fornecedor (+ _import): a planilha "fornecedor-geral" do financeiro. Cada envio
 *    SUBSTITUI o conteúdo da empresa (a planilha é o razão inteiro, enviada todo dia) — numa
 *    transação, então a tela nunca vê metade de um envio.
 *  - projecao_fin_vendas_mes: cache da venda de MÊS FECHADO por linha de compra (a consulta de
 *    ~30 meses custa ~2 min a frio). Mês em curso nunca entra aqui.
 *
 * Neon quando há DATABASE_URL; senão JSON em data/ (o cache de vendas só existe no Neon).
 */

import { promises as fs } from "fs";
import path from "path";

import { getNeonSql, hasPostgres } from "@/lib/db/neon";

import type {
  FornecedorMes,
  ImportacaoFornecedor,
  LancamentoFornecedor,
  PremissasProjecao,
} from "./tipos";

const FILE_PATH = path.join(process.cwd(), "data", "projecao-financeira.json");

interface FileShape {
  premissas: { companyKey: string; ano: number; dados: PremissasProjecao; updatedBy: string | null; updatedAt: string }[];
  fornecedor: { companyKey: string; importacao: ImportacaoFornecedor; lancamentos: LancamentoFornecedor[] }[];
}

async function readFile(): Promise<FileShape> {
  try {
    const parsed = JSON.parse(await fs.readFile(FILE_PATH, "utf-8")) as Partial<FileShape>;
    return { premissas: parsed.premissas ?? [], fornecedor: parsed.fornecedor ?? [] };
  } catch {
    return { premissas: [], fornecedor: [] };
  }
}

async function writeFile(data: FileShape) {
  await fs.mkdir(path.dirname(FILE_PATH), { recursive: true });
  await fs.writeFile(FILE_PATH, JSON.stringify(data, null, 2), "utf-8");
}

// ───────────────────────── schema ─────────────────────────

let pronto = false;
let ensurePromise: Promise<void> | null = null;

/** Corrida de DDL concorrente: o objeto passou a existir, é sucesso (ver ensure-table-ddl-corrida). */
function objetoJaExiste(erro: unknown): boolean {
  const code = (erro as { code?: string } | null)?.code;
  return code === "23505" || code === "42P07" || code === "42710";
}

async function ddl(exec: () => Promise<unknown>) {
  try {
    await exec();
  } catch (erro) {
    if (!objetoJaExiste(erro)) throw erro;
  }
}

async function ensureTables(): Promise<void> {
  if (pronto) return;
  if (!ensurePromise) {
    ensurePromise = migrar()
      .then(() => {
        pronto = true;
      })
      .catch((erro) => {
        ensurePromise = null;
        throw erro;
      });
  }
  return ensurePromise;
}

async function migrar() {
  const sql = getNeonSql();
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_premissas (
      company_key TEXT NOT NULL,
      ano INTEGER NOT NULL,
      dados JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (company_key, ano)
    )
  `);
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_premissas_hist (
      id BIGSERIAL PRIMARY KEY,
      company_key TEXT NOT NULL,
      ano INTEGER NOT NULL,
      dados_anteriores JSONB,
      dados_novos JSONB NOT NULL,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_fornecedor (
      id BIGSERIAL PRIMARY KEY,
      company_key TEXT NOT NULL,
      data_caixa DATE NOT NULL,
      data_competencia DATE,
      valor NUMERIC(14, 2) NOT NULL,
      status TEXT NOT NULL,
      classificacao TEXT,
      colecao TEXT,
      descricao TEXT,
      matriz TEXT,
      loja TEXT,
      forma_pgto TEXT
    )
  `);
  await ddl(() => sql`
    CREATE INDEX IF NOT EXISTS projecao_fin_fornecedor_idx ON projecao_fin_fornecedor (company_key, data_caixa)
  `);
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_fornecedor_import (
      id BIGSERIAL PRIMARY KEY,
      company_key TEXT NOT NULL,
      data_referencia DATE,
      arquivo TEXT,
      linhas INTEGER NOT NULL DEFAULT 0,
      linhas_ignoradas INTEGER NOT NULL DEFAULT 0,
      enviado_por TEXT,
      enviado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await ddl(() => sql`
    CREATE TABLE IF NOT EXISTS projecao_fin_vendas_mes (
      company_key TEXT NOT NULL,
      ym TEXT NOT NULL,
      dados JSONB NOT NULL,
      gravado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (company_key, ym)
    )
  `);
}

// ───────────────────────── premissas ─────────────────────────

export async function lerPremissas(
  companyKey: string,
  ano: number
): Promise<{ dados: PremissasProjecao; updatedBy: string | null; updatedAt: string | null }> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    const rows = (await sql`
      SELECT dados, updated_by, updated_at FROM projecao_fin_premissas
      WHERE company_key = ${companyKey} AND ano = ${ano}
    `) as { dados: PremissasProjecao; updated_by: string | null; updated_at: string }[];
    const r = rows[0];
    return {
      dados: r?.dados ?? {},
      updatedBy: r?.updated_by ?? null,
      updatedAt: r?.updated_at ? new Date(r.updated_at).toISOString() : null,
    };
  }
  const all = await readFile();
  const r = all.premissas.find((p) => p.companyKey === companyKey && p.ano === ano);
  return { dados: r?.dados ?? {}, updatedBy: r?.updatedBy ?? null, updatedAt: r?.updatedAt ?? null };
}

export async function gravarPremissas(
  companyKey: string,
  ano: number,
  dados: PremissasProjecao,
  usuario: string
): Promise<void> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    const json = JSON.stringify(dados);
    await sql.transaction([
      sql.query(
        `INSERT INTO projecao_fin_premissas_hist (company_key, ano, dados_anteriores, dados_novos, updated_by)
         SELECT $1, $2, (SELECT dados FROM projecao_fin_premissas WHERE company_key = $1 AND ano = $2), $3::jsonb, $4`,
        [companyKey, ano, json, usuario]
      ),
      sql.query(
        `INSERT INTO projecao_fin_premissas (company_key, ano, dados, updated_by, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, NOW())
         ON CONFLICT (company_key, ano) DO UPDATE SET dados = EXCLUDED.dados,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [companyKey, ano, json, usuario]
      ),
    ]);
    return;
  }
  const all = await readFile();
  const resto = all.premissas.filter((p) => !(p.companyKey === companyKey && p.ano === ano));
  resto.push({ companyKey, ano, dados, updatedBy: usuario, updatedAt: new Date().toISOString() });
  await writeFile({ ...all, premissas: resto });
}

// ───────────────────────── planilha de fornecedores ─────────────────────────

const LOTE = 1000;

export async function substituirLancamentosFornecedor(
  companyKey: string,
  lancamentos: LancamentoFornecedor[],
  meta: Omit<ImportacaoFornecedor, "enviadoEm">
): Promise<void> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    const inserts = [];
    for (let i = 0; i < lancamentos.length; i += LOTE) {
      const lote = lancamentos.slice(i, i + LOTE).map((l) => ({
        data_caixa: l.dataCaixa,
        data_competencia: l.dataCompetencia,
        valor: l.valor,
        status: l.status,
        classificacao: l.classificacao,
        colecao: l.colecao,
        descricao: l.descricao,
        matriz: l.matriz,
        loja: l.loja,
        forma_pgto: l.formaPgto,
      }));
      inserts.push(
        sql.query(
          `INSERT INTO projecao_fin_fornecedor (company_key, data_caixa, data_competencia, valor, status,
             classificacao, colecao, descricao, matriz, loja, forma_pgto)
           SELECT $1, x.data_caixa, x.data_competencia, x.valor, x.status, x.classificacao, x.colecao,
             x.descricao, x.matriz, x.loja, x.forma_pgto
           FROM jsonb_to_recordset($2::jsonb) AS x(data_caixa date, data_competencia date, valor numeric,
             status text, classificacao text, colecao text, descricao text, matriz text, loja text,
             forma_pgto text)`,
          [companyKey, JSON.stringify(lote)]
        )
      );
    }
    await sql.transaction([
      sql.query(`DELETE FROM projecao_fin_fornecedor WHERE company_key = $1`, [companyKey]),
      ...inserts,
      sql.query(
        `INSERT INTO projecao_fin_fornecedor_import (company_key, data_referencia, arquivo, linhas,
           linhas_ignoradas, enviado_por)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [companyKey, meta.dataReferencia, meta.arquivo, meta.linhas, meta.linhasIgnoradas, meta.enviadoPor]
      ),
    ]);
    return;
  }
  const all = await readFile();
  const resto = all.fornecedor.filter((f) => f.companyKey !== companyKey);
  resto.push({ companyKey, importacao: { ...meta, enviadoEm: new Date().toISOString() }, lancamentos });
  await writeFile({ ...all, fornecedor: resto });
}

export async function ultimaImportacaoFornecedor(companyKey: string): Promise<ImportacaoFornecedor | null> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    const rows = (await sql`
      SELECT data_referencia, arquivo, linhas, linhas_ignoradas, enviado_por, enviado_em
      FROM projecao_fin_fornecedor_import WHERE company_key = ${companyKey}
      ORDER BY id DESC LIMIT 1
    `) as Record<string, unknown>[];
    const r = rows[0];
    if (!r) return null;
    return {
      dataReferencia: r.data_referencia ? new Date(r.data_referencia as string).toISOString().slice(0, 10) : null,
      arquivo: String(r.arquivo ?? ""),
      linhas: Number(r.linhas) || 0,
      linhasIgnoradas: Number(r.linhas_ignoradas) || 0,
      enviadoPor: (r.enviado_por as string) ?? null,
      enviadoEm: new Date(r.enviado_em as string).toISOString(),
    };
  }
  const all = await readFile();
  return all.fornecedor.find((f) => f.companyKey === companyKey)?.importacao ?? null;
}

/** "acordo salete" e afins: coleção DIVIDA é parcelamento de dívida, não compra. */
export function ehDivida(colecao: string): boolean {
  return colecao.trim().toUpperCase() === "DIVIDA";
}

/** Classificação da planilha é digitada à mão ("salete"/"Salete", "tecido"/"Tecido"). */
export function rotuloClassificacao(v: string): string {
  const t = v.replace(/\s+/g, " ").trim();
  if (!t) return "Sem classificação";
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}

/** Soma por mês de caixa, entre `de` e `ate` (YYYY-MM, inclusive). */
export async function fornecedorPorMes(companyKey: string, de: string, ate: string): Promise<FornecedorMes[]> {
  type Linha = { ym: string; status: string; classificacao: string; colecao: string; valor: number };
  let linhas: Linha[];
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    linhas = ((await sql`
      SELECT to_char(data_caixa, 'YYYY-MM') AS ym, status,
             COALESCE(classificacao, '') AS classificacao, COALESCE(colecao, '') AS colecao,
             SUM(valor)::float AS valor
      FROM projecao_fin_fornecedor
      WHERE company_key = ${companyKey}
        AND data_caixa >= ${`${de}-01`}::date
        AND data_caixa < (${`${ate}-01`}::date + INTERVAL '1 month')
      GROUP BY 1, 2, 3, 4
    `) as Record<string, unknown>[]).map((r) => ({
      ym: String(r.ym),
      status: String(r.status),
      classificacao: String(r.classificacao),
      colecao: String(r.colecao),
      valor: Number(r.valor) || 0,
    }));
  } else {
    const all = await readFile();
    const lanc = all.fornecedor.find((f) => f.companyKey === companyKey)?.lancamentos ?? [];
    linhas = lanc
      .map((l) => ({ ym: l.dataCaixa.slice(0, 7), status: l.status, classificacao: l.classificacao, colecao: l.colecao, valor: l.valor }))
      .filter((l) => l.ym >= de && l.ym <= ate);
  }

  const porMes = new Map<string, FornecedorMes>();
  for (const l of linhas) {
    let m = porMes.get(l.ym);
    if (!m) {
      m = { ym: l.ym, pago: 0, pendente: 0, divida: 0, porClassificacao: {} };
      porMes.set(l.ym, m);
    }
    if (ehDivida(l.colecao)) {
      m.divida += l.valor;
      continue;
    }
    const pago = l.status === "PAGO";
    if (pago) m.pago += l.valor;
    else m.pendente += l.valor;
    const c = rotuloClassificacao(l.classificacao);
    const pc = (m.porClassificacao[c] ??= { pago: 0, pendente: 0 });
    if (pago) pc.pago += l.valor;
    else pc.pendente += l.valor;
  }
  return Array.from(porMes.values()).sort((a, b) => a.ym.localeCompare(b.ym));
}

/** Lançamentos de um mês de caixa (detalhe ao clicar na célula do fluxo). */
export async function lancamentosDoMes(companyKey: string, ym: string): Promise<LancamentoFornecedor[]> {
  if (hasPostgres()) {
    await ensureTables();
    const sql = getNeonSql();
    const rows = (await sql`
      SELECT to_char(data_caixa, 'YYYY-MM-DD') AS data_caixa, to_char(data_competencia, 'YYYY-MM-DD') AS data_competencia,
             valor::float AS valor, status, classificacao, colecao, descricao, matriz, loja, forma_pgto
      FROM projecao_fin_fornecedor
      WHERE company_key = ${companyKey}
        AND data_caixa >= ${`${ym}-01`}::date AND data_caixa < (${`${ym}-01`}::date + INTERVAL '1 month')
      ORDER BY valor DESC
      LIMIT 2000
    `) as Record<string, unknown>[];
    return rows.map((r) => ({
      dataCaixa: String(r.data_caixa),
      dataCompetencia: (r.data_competencia as string) ?? null,
      valor: Number(r.valor) || 0,
      status: r.status === "PAGO" ? "PAGO" : "PENDENTE",
      classificacao: String(r.classificacao ?? ""),
      colecao: String(r.colecao ?? ""),
      descricao: String(r.descricao ?? ""),
      matriz: String(r.matriz ?? ""),
      loja: String(r.loja ?? ""),
      formaPgto: String(r.forma_pgto ?? ""),
    }));
  }
  const all = await readFile();
  const lanc = all.fornecedor.find((f) => f.companyKey === companyKey)?.lancamentos ?? [];
  return lanc.filter((l) => l.dataCaixa.startsWith(ym)).sort((a, b) => b.valor - a.valor);
}

// ───────────────────────── cache de venda mensal ─────────────────────────

/** Venda de um mês fechado, compacta: [produto, cor, linha, subgrupo, grade, qtde, custo]. */
export type LinhaVendaCompacta = [string, string, string, string, string, number, number];
export interface VendasMesCompacto {
  pos: LinhaVendaCompacta[];
  ecom: LinhaVendaCompacta[];
}

export async function lerVendasMesCache(companyKey: string, yms: string[]): Promise<Map<string, VendasMesCompacto>> {
  const out = new Map<string, VendasMesCompacto>();
  if (!hasPostgres() || yms.length === 0) return out;
  try {
    await ensureTables();
    const sql = getNeonSql();
    const rows = (await sql.query(
      `SELECT ym, dados FROM projecao_fin_vendas_mes WHERE company_key = $1 AND ym = ANY($2::text[])`,
      [companyKey, yms]
    )) as { ym: string; dados: VendasMesCompacto }[];
    for (const r of rows) out.set(r.ym, r.dados);
  } catch (erro) {
    // Cache é otimização: falhou, consulta o Linx.
    console.error("Projeção financeira: cache de vendas indisponível", erro);
  }
  return out;
}

export async function gravarVendasMesCache(companyKey: string, ym: string, dados: VendasMesCompacto) {
  if (!hasPostgres()) return;
  try {
    await ensureTables();
    const sql = getNeonSql();
    await sql.query(
      `INSERT INTO projecao_fin_vendas_mes (company_key, ym, dados, gravado_em)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (company_key, ym) DO UPDATE SET dados = EXCLUDED.dados, gravado_em = NOW()`,
      [companyKey, ym, JSON.stringify(dados)]
    );
  } catch (erro) {
    console.error("Projeção financeira: falha ao gravar cache de vendas", erro);
  }
}
