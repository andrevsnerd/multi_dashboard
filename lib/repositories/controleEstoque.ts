import sql from 'mssql';

import {
  resolveCompany,
  VAREJO_VALUE,
  isEcommerceFilial,
  getFilialGroupMembers,
  getActiveFilial,
  filterStockCarryingFilials,
  buildEcommerceFaturamentoFilialSql,
} from '@/lib/config/company';
import { resolveCompanyLive, liveNameForIncoming, liveNamesForIncoming } from '@/lib/server/company-live';
import { resolveCompanyDynamic } from '@/lib/config/company-server';
import { getFilialById } from '@/lib/config/filial-registry';
import { getColecaoDescMap } from '@/lib/repositories/colecao';
import { withRequest } from '@/lib/db/connection';
import { RequestLike } from '@/lib/db/proxy';
import { getCurrentMonthRange, normalizeRangeForQuery, shiftRangeByMonths } from '@/lib/utils/date';
import { getColorDescription } from '@/lib/utils/colorMapping';
import { gradeEhFashion, MAX_TAMANHOS_GRADE, type TamanhoGrade } from '@/lib/utils/grade-tamanhos';
import { buildControleEstoqueItemKey } from '@/lib/utils/controle-estoque-metricas';
import type { DateRangeInput } from '@/types/dashboard';
import { corSemColisaoSql } from '@/lib/server/cor-colisoes';

function resolveRange(range?: DateRangeInput) {
  return normalizeRangeForQuery({
    start: range?.start,
    end: range?.end,
  });
}

function normalizeFilialListForMatch(filiais?: string[] | null): Set<string> | null {
  if (!filiais || filiais.length === 0) {
    return null;
  }

  return new Set(
    filiais
      .map((filial) => filial.trim().toUpperCase())
      .filter(Boolean)
  );
}

function restrictFiliaisToAllowed(
  filiais: string[],
  allowedFiliais?: string[] | null
): string[] {
  const allowedSet = normalizeFilialListForMatch(allowedFiliais);
  if (!allowedSet) {
    return filiais;
  }

  return filiais.filter((filial) => allowedSet.has(filial.trim().toUpperCase()));
}

/**
 * `scope` decide como grupos multi-CNPJ entram no filtro:
 *
 * - `'stock'` (default): só a perna ATIVA. Saldo num CNPJ que não fatura mais não pode
 *   ser vendido nem enviado — somá-lo ao balde do grupo fazia o E-COMMERCE prometer
 *   estoque que a loja ativa não tem. Ver filterStockCarryingFilials.
 * - `'history'`: o grupo INTEIRO. Vendas das pernas antigas do rodízio são histórico
 *   legítimo e não podem ser descartadas.
 */
async function buildFilialFilter(
  request: sql.Request | RequestLike,
  companySlug: string | undefined,
  specificFilial?: string | null,
  prefix: string = 'e',
  allowedFiliais?: string[] | null,
  scope: 'stock' | 'history' = 'stock'
): Promise<string> {
  if (!companySlug) {
    return '';
  }

  // Config DINÂMICA: a filial ativa do grupo é detectada pela venda/emissão mais
  // recente. Com a estática, o rodízio MSC↔AKS do e-commerce fica travado no
  // activeId do registry e o estoque do grupo cai para a perna parada.
  const company = (await resolveCompanyDynamic(companySlug)) ?? (await resolveCompanyLive(companySlug));

  if (!company) {
    return '';
  }

  // Normaliza nomes vindos do front para o nome vivo do banco (match por COD_FILIAL).
  specificFilial = await liveNameForIncoming(specificFilial);
  allowedFiliais = await liveNamesForIncoming(allowedFiliais);

  const isScarfme = companySlug === 'scarfme';
  const isStock = scope === 'stock';
  const allInventory = company.filialFilters['inventory'] ?? [];
  const allEcommerce = company.ecommerceFilials ?? [];
  const filiais = isStock ? filterStockCarryingFilials(company, allInventory) : allInventory;
  const ecommerceFilials = isStock ? filterStockCarryingFilials(company, allEcommerce) : allEcommerce;

  // Se uma filial específica foi selecionada, usar ela ou o grupo que ela representa
  if (specificFilial && specificFilial !== VAREJO_VALUE) {
    // Estoque colapsa no membro ativo (é ele que carrega o saldo); histórico expande o grupo.
    const baseMembers = isStock
      ? [getActiveFilial(company, specificFilial) || specificFilial]
      : (isScarfme && allEcommerce.includes(specificFilial)
          ? allEcommerce
          : getFilialGroupMembers(company, specificFilial));
    const members = restrictFiliaisToAllowed(baseMembers, allowedFiliais);
    if (members.length === 0) {
      return 'AND 1=0';
    }
    if (members.length > 1) {
      members.forEach((f, i) => request.input(`estoqueFilialGroup${i}`, sql.VarChar, f));
      const placeholders = members.map((_, i) => `@estoqueFilialGroup${i}`).join(', ');
      return `AND ${prefix}.FILIAL IN (${placeholders})`;
    }
    const filialParam = `estoqueFilial`;
    request.input(filialParam, sql.VarChar, members[0]);
    return `AND ${prefix}.FILIAL = @${filialParam}`;
  }

  // Para scarfme: se for "VAREJO", mostrar apenas filiais normais (sem ecommerce)
  if (isScarfme && specificFilial === VAREJO_VALUE) {
    const normalFiliais = restrictFiliaisToAllowed(
      filiais.filter(f => !ecommerceFilials.includes(f)),
      allowedFiliais
    );

    if (normalFiliais.length === 0) {
      return '';
    }

    normalFiliais.forEach((filial, index) => {
      request.input(`estoqueFilial${index}`, sql.VarChar, filial);
    });

    const placeholders = normalFiliais
      .map((_, index) => `@estoqueFilial${index}`)
      .join(', ');

    return `AND ${prefix}.FILIAL IN (${placeholders})`;
  }

  // Para scarfme: se for "Todas as filiais" (null), incluir também ecommerce
  // Para outras empresas: usar apenas filiais normais (sem ecommerce)
  if (isScarfme && specificFilial === null) {
    // Incluir todas as filiais (normais + e-commerce)
    // Combinar filiais normais com filiais de e-commerce para garantir que todas sejam incluídas
    const allFiliais = restrictFiliaisToAllowed(
      [...new Set([...filiais, ...ecommerceFilials])],
      allowedFiliais
    );
    
    if (allFiliais.length === 0) {
      return '';
    }

    allFiliais.forEach((filial, index) => {
      request.input(`estoqueFilial${index}`, sql.VarChar, filial);
    });

    const placeholders = allFiliais
      .map((_, index) => `@estoqueFilial${index}`)
      .join(', ');

    return `AND ${prefix}.FILIAL IN (${placeholders})`;
  }

  // Para outras empresas (ou comportamento padrão): usar apenas filiais normais (sem ecommerce)
  const normalFiliais = restrictFiliaisToAllowed(
    filiais.filter(f => !ecommerceFilials.includes(f)),
    allowedFiliais
  );

  if (normalFiliais.length === 0) {
    return '';
  }

  normalFiliais.forEach((filial, index) => {
    request.input(`estoqueFilial${index}`, sql.VarChar, filial);
  });

  const placeholders = normalFiliais
    .map((_, index) => `@estoqueFilial${index}`)
    .join(', ');

  return `AND ${prefix}.FILIAL IN (${placeholders})`;
}

async function buildEntradaFilialFilter(
  request: sql.Request | RequestLike,
  companySlug: string | undefined,
  specificFilial: string | null | undefined,
  alias: string,
  paramPrefix: string,
  allowedFiliais?: string[] | null
): Promise<string> {
  if (!companySlug) {
    return '';
  }

  const company = await resolveCompanyLive(companySlug);

  if (!company) {
    return '';
  }

  // Normaliza nomes vindos do front para o nome vivo do banco (match por COD_FILIAL).
  specificFilial = await liveNameForIncoming(specificFilial);
  allowedFiliais = await liveNamesForIncoming(allowedFiliais);

  const isScarfme = companySlug === 'scarfme';
  const filiais = company.filialFilters['sales'] ?? [];
  const ecommerceFilials = company.ecommerceFilials ?? [];

  if (specificFilial && specificFilial !== VAREJO_VALUE) {
    const baseMembers =
      isScarfme && ecommerceFilials.includes(specificFilial)
        ? ecommerceFilials
        : getFilialGroupMembers(company, specificFilial);
    const members = restrictFiliaisToAllowed(baseMembers, allowedFiliais);
    if (members.length === 0) {
      return 'AND 1=0';
    }
    if (members.length > 1) {
      members.forEach((f, i) => request.input(`${paramPrefix}Group${i}`, sql.VarChar, f));
      const placeholders = members.map((_, i) => `@${paramPrefix}Group${i}`).join(', ');
      return `AND ${alias}.FILIAL IN (${placeholders})`;
    }
    request.input(`${paramPrefix}Single`, sql.VarChar, specificFilial);
    return `AND ${alias}.FILIAL = @${paramPrefix}Single`;
  }

  if (isScarfme && specificFilial === VAREJO_VALUE) {
    const normalFiliais = restrictFiliaisToAllowed(
      filiais.filter((f) => !ecommerceFilials.includes(f)),
      allowedFiliais
    );
    if (normalFiliais.length === 0) {
      return '';
    }
    normalFiliais.forEach((filialNome, index) => {
      request.input(`${paramPrefix}${index}`, sql.VarChar, filialNome);
    });
    const placeholders = normalFiliais.map((_, index) => `@${paramPrefix}${index}`).join(', ');
    return `AND ${alias}.FILIAL IN (${placeholders})`;
  }

  const filiaisBase = restrictFiliaisToAllowed(
    isScarfme && specificFilial === null
      ? Array.from(new Set([...filiais, ...ecommerceFilials]))
      : filiais.filter((f) => !ecommerceFilials.includes(f)),
    allowedFiliais
  );

  if (filiaisBase.length === 0) {
    return '';
  }

  filiaisBase.forEach((filialNome, index) => {
    request.input(`${paramPrefix}${index}`, sql.VarChar, filialNome);
  });
  const placeholders = filiaisBase.map((_, index) => `@${paramPrefix}${index}`).join(', ');
  return `AND ${alias}.FILIAL IN (${placeholders})`;
}

async function buildVendasFilialFilter(
  request: sql.Request | RequestLike,
  companySlug: string | undefined,
  specificFilial?: string | null,
  prefix: string = 'vp',
  allowedFiliais?: string[] | null
): Promise<string> {
  if (!companySlug) {
    return '';
  }

  const company = await resolveCompanyLive(companySlug);

  if (!company) {
    return '';
  }

  // Normaliza nomes vindos do front para o nome vivo do banco (match por COD_FILIAL).
  specificFilial = await liveNameForIncoming(specificFilial);
  allowedFiliais = await liveNamesForIncoming(allowedFiliais);

  const isScarfme = companySlug === 'scarfme';
  const filiais = company.filialFilters['sales'] ?? [];
  const ecommerceFilials = company.ecommerceFilials ?? [];

  if (specificFilial && specificFilial !== VAREJO_VALUE) {
    const baseMembers =
      isScarfme && ecommerceFilials.includes(specificFilial)
        ? ecommerceFilials
        : getFilialGroupMembers(company, specificFilial);
    const members = restrictFiliaisToAllowed(baseMembers, allowedFiliais);
    if (members.length === 0) {
      return 'AND 1=0';
    }
    if (members.length > 1) {
      members.forEach((f, i) => request.input(`vendasFilialGroup${i}`, sql.VarChar, f));
      const placeholders = members.map((_, i) => `@vendasFilialGroup${i}`).join(', ');
      return `AND ${prefix}.FILIAL IN (${placeholders})`;
    }
    request.input('vendasFilial', sql.VarChar, specificFilial);
    return `AND ${prefix}.FILIAL = @vendasFilial`;
  }

  if (isScarfme && specificFilial === VAREJO_VALUE) {
    const normalFiliais = restrictFiliaisToAllowed(
      filiais.filter(f => !ecommerceFilials.includes(f)),
      allowedFiliais
    );
    
    if (normalFiliais.length === 0) {
      return '';
    }

    normalFiliais.forEach((filial, index) => {
      request.input(`vendasFilial${index}`, sql.VarChar, filial);
    });

    const placeholders = normalFiliais
      .map((_, index) => `@vendasFilial${index}`)
      .join(', ');

    return `AND ${prefix}.FILIAL IN (${placeholders})`;
  }

  if (isScarfme && specificFilial === null) {
    // Todas as filiais: só varejo em W_CTB_LOJA_* (e-commerce ScarfMe vem de FATURAMENTO nas telas que unem as duas fontes).
    const normalFiliais = restrictFiliaisToAllowed(
      filiais.filter(f => !ecommerceFilials.includes(f)),
      allowedFiliais
    );

    if (normalFiliais.length === 0) {
      return '';
    }

    normalFiliais.forEach((filialNome, index) => {
      request.input(`vendasFilial${index}`, sql.VarChar, filialNome);
    });

    const placeholders = normalFiliais
      .map((_, index) => `@vendasFilial${index}`)
      .join(', ');

    return `AND ${prefix}.FILIAL IN (${placeholders})`;
  }

  const normalFiliais = restrictFiliaisToAllowed(
    filiais.filter(f => !ecommerceFilials.includes(f)),
    allowedFiliais
  );

  if (normalFiliais.length === 0) {
    return '';
  }

  normalFiliais.forEach((filial, index) => {
    request.input(`vendasFilial${index}`, sql.VarChar, filial);
  });

  const placeholders = normalFiliais
    .map((_, index) => `@vendasFilial${index}`)
    .join(', ');

  return `AND ${prefix}.FILIAL IN (${placeholders})`;
}

/**
 * Filtro de filial em FATURAMENTO / e-commerce ScarfMe.
 * Mesma regra de fetchVendasPorCategoriaGiro: todas (null) = IN ecommerceFilials; VAREJO = exclui;
 * filial física só se estiver em ecommerceFilials.
 */
async function buildScarfmeEcommerceFaturamentoFilialFilter(
  request: sql.Request | RequestLike,
  filial: string | null,
  paramPrefix: string,
  allowedFiliais?: string[] | null
): Promise<string> {
  const companyConfig = await resolveCompanyLive('scarfme');
  if (!companyConfig) {
    return '';
  }

  // Normaliza nomes do front para o nome vivo do banco (match por COD_FILIAL).
  filial = (await liveNameForIncoming(filial)) ?? null;
  allowedFiliais = await liveNamesForIncoming(allowedFiliais);

  const ecommerceFilials = restrictFiliaisToAllowed(
    companyConfig.ecommerceFilials ?? [],
    allowedFiliais
  );

  if (filial && filial !== VAREJO_VALUE) {
    if (ecommerceFilials.includes(filial)) {
      // Uma filial e-commerce selecionada representa o GRUPO e-commerce inteiro — mesma regra de
      // buildVendasFilialFilter / buildEntradaFilialFilter / buildFilialFilter. O e-commerce ScarfMe
      // faz rodízio entre filiais (MSC↔AKS) a cada ~15d; escopar a UMA filial fazia o ritmo/qtde60d
      // perderem as vendas do outro membro do rodízio (medido na filial errada → consumo 0 →
      // "Suficiente" com estoque 0). Agrega todas as e-commerce (já restritas às permitidas acima),
      // mais as pernas históricas (ex.: MSC até 19/11/2026) com corte de EMISSAO.
      const grpClause = buildEcommerceFaturamentoFilialSql(companyConfig, {
        filialColumn: 'f.FILIAL',
        dateColumn: 'f.EMISSAO',
        current: ecommerceFilials,
        bind: (value, i) => {
          request.input(`${paramPrefix}Grp${i}`, sql.VarChar, value);
          return `@${paramPrefix}Grp${i}`;
        },
      });
      return `AND ${grpClause}`;
    }
    return `AND 1=0`;
  }

  if (filial === VAREJO_VALUE) {
    return `AND 1=0`;
  }

  if (ecommerceFilials.length === 0) {
    return '';
  }

  // Todas as filiais = e-commerce inteiro: pernas atuais + históricas com corte de EMISSAO.
  const allClause = buildEcommerceFaturamentoFilialSql(companyConfig, {
    filialColumn: 'f.FILIAL',
    dateColumn: 'f.EMISSAO',
    current: ecommerceFilials,
    bind: (value, i) => {
      request.input(`${paramPrefix}${i}`, sql.VarChar, value);
      return `@${paramPrefix}${i}`;
    },
  });
  return `AND ${allClause}`;
}

/**
 * Expressão SQL do rótulo de filial numa linha de FATURAMENTO de e-commerce (100.02/100.022).
 *
 * Perna histórica (ex.: MSC 000111, e-commerce até 19/11/2026 e HIGIENÓPOLIS depois) sai com o
 * nome da perna ATUAL do e-commerce: a nota é venda do E-COMMERCE, e com o nome cru o front
 * (getFilialLabelForDisplay) a jogava na loja que o CNPJ virou. Toda linha de e-commerce de
 * uma perna histórica é anterior ao corte por construção (buildEcommerceFaturamentoFilialSql),
 * então trocar pelo nome basta. Use no SELECT e no GROUP BY. Nomes vêm do registry/FILIAIS
 * (literal escapado, VarChar — sem parâmetro para poder repetir no mesmo request).
 */
async function ecomFaturamentoFilialLabelSql(
  companySlug: string | undefined,
  column = 'f.FILIAL'
): Promise<string> {
  if (companySlug !== 'scarfme') return column;
  const companyConfig = await resolveCompanyLive('scarfme');
  const history = (companyConfig?.ecommerceHistory ?? []).map((h) => h.filial.trim()).filter(Boolean);
  const current = (companyConfig?.ecommerceFilials ?? []).map((f) => f.trim()).find(Boolean);
  if (history.length === 0 || !current) return column;
  const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
  return `CASE WHEN LTRIM(RTRIM(${column})) IN (${history.map(lit).join(', ')}) THEN ${lit(current)} ELSE ${column} END`;
}

function buildGrupoFilter(
  request: sql.Request | RequestLike,
  company: string | undefined,
  grupos: string[] | null | undefined,
  prefix: string = 'p'
): string {
  if ((company !== 'nerd' && company !== 'scarfme') || !grupos || grupos.length === 0) {
    return '';
  }

  const gruposNormalizados = grupos.map(g => g.trim().toUpperCase()).filter(g => g !== '');
  if (gruposNormalizados.length === 0) {
    return '';
  }

  // Nome de parâmetro derivado do prefixo (alias) para evitar EDUPEPARAM quando
  // o mesmo request constrói este filtro mais de uma vez (ex.: estoque 'p' e entradas 'pr').
  const paramBase = `grupo_${prefix}`;

  if (gruposNormalizados.length === 1) {
    request.input(paramBase, sql.VarChar, gruposNormalizados[0]);
    return `AND (
      UPPER(LTRIM(RTRIM(ISNULL(${prefix}.GRUPO_PRODUTO, '')))) = @${paramBase}
    )`;
  }

  gruposNormalizados.forEach((g, index) => {
    request.input(`${paramBase}${index}`, sql.VarChar, g);
  });

  const placeholders = gruposNormalizados.map((_, index) => `@${paramBase}${index}`).join(', ');
  return `AND (
    UPPER(LTRIM(RTRIM(ISNULL(${prefix}.GRUPO_PRODUTO, '')))) IN (${placeholders})
  )`;
}

function buildLinhaFilter(
  request: sql.Request | RequestLike,
  company: string | undefined,
  linhas: string[] | null | undefined,
  prefix: string = 'p'
): string {
  if (company !== 'scarfme' || !linhas || linhas.length === 0) {
    return '';
  }

  const linhasNormalizadas = linhas.map(l => l.trim().toUpperCase()).filter(l => l !== '');
  if (linhasNormalizadas.length === 0) {
    return '';
  }

  // Nome derivado do alias (ver buildGrupoFilter): o mesmo request constrói este
  // filtro mais de uma vez (estoque 'p' e entradas 'pr') → sem isso dá EDUPEPARAM.
  const paramBase = `linha_${prefix}`;

  if (linhasNormalizadas.length === 1) {
    request.input(paramBase, sql.VarChar, linhasNormalizadas[0]);
    return `AND UPPER(LTRIM(RTRIM(ISNULL(${prefix}.LINHA, '')))) = @${paramBase}`;
  }

  linhasNormalizadas.forEach((l, index) => {
    request.input(`${paramBase}${index}`, sql.VarChar, l);
  });

  const placeholders = linhasNormalizadas.map((_, index) => `@${paramBase}${index}`).join(', ');
  return `AND UPPER(LTRIM(RTRIM(ISNULL(${prefix}.LINHA, '')))) IN (${placeholders})`;
}

function buildColecaoFilter(
  request: sql.Request | RequestLike,
  company: string | undefined,
  colecoes: string[] | null | undefined,
  prefix: string = 'p'
): string {
  if (company !== 'scarfme' || !colecoes || colecoes.length === 0) {
    return '';
  }

  const colecoesNormalizadas = colecoes.map(c => c.trim().toUpperCase()).filter(c => c !== '');
  if (colecoesNormalizadas.length === 0) {
    return '';
  }

  // Nome derivado do alias (ver buildGrupoFilter): `fetchEstoqueKPIs` monta este
  // filtro DUAS vezes no mesmo request (estoque 'p' e entradas 'pr'). Com o nome
  // fixo 'colecao' a segunda chamada estourava EDUPEPARAM — era o que quebrava o
  // comparativo do Gerador de Apresentações (fetchSalesTotals → fetchEcommerceSummary
  // → fetchEstoqueKPIs) sempre que havia filtro de coleção.
  const paramBase = `colecao_${prefix}`;

  if (colecoesNormalizadas.length === 1) {
    request.input(paramBase, sql.VarChar, colecoesNormalizadas[0]);
    return `AND UPPER(LTRIM(RTRIM(ISNULL(${prefix}.COLECAO, '')))) = @${paramBase}`;
  }

  colecoesNormalizadas.forEach((c, index) => {
    request.input(`${paramBase}${index}`, sql.VarChar, c);
  });

  const placeholders = colecoesNormalizadas.map((_, index) => `@${paramBase}${index}`).join(', ');
  return `AND UPPER(LTRIM(RTRIM(ISNULL(${prefix}.COLECAO, '')))) IN (${placeholders})`;
}

function buildSubgrupoFilter(
  request: sql.Request | RequestLike,
  company: string | undefined,
  subgrupos: string[] | null | undefined,
  prefix: string = 'p'
): string {
  if (company !== 'scarfme' || !subgrupos || subgrupos.length === 0) {
    return '';
  }

  const subgruposNormalizados = subgrupos.map(s => s.trim().toUpperCase()).filter(s => s !== '');
  if (subgruposNormalizados.length === 0) {
    return '';
  }

  // Nome derivado do alias (ver buildGrupoFilter) — mesmo motivo: estoque 'p' e entradas 'pr'.
  const paramBase = `subgrupo_${prefix}`;

  if (subgruposNormalizados.length === 1) {
    request.input(paramBase, sql.VarChar, subgruposNormalizados[0]);
    return `AND UPPER(LTRIM(RTRIM(ISNULL(${prefix}.SUBGRUPO_PRODUTO, '')))) = @${paramBase}`;
  }

  subgruposNormalizados.forEach((s, index) => {
    request.input(`${paramBase}${index}`, sql.VarChar, s);
  });

  const placeholders = subgruposNormalizados.map((_, index) => `@${paramBase}${index}`).join(', ');
  return `AND UPPER(LTRIM(RTRIM(ISNULL(${prefix}.SUBGRUPO_PRODUTO, '')))) IN (${placeholders})`;
}

function buildGradeFilter(
  request: sql.Request | RequestLike,
  company: string | undefined,
  grades: string[] | null | undefined,
  prefix: string = 'p',
  paramSuffix: string = ''
): string {
  if (company !== 'scarfme' || !grades || grades.length === 0) {
    return '';
  }

  const gradesNormalizadas = grades.map(g => g.trim().toUpperCase()).filter(g => g !== '');
  if (gradesNormalizadas.length === 0) {
    return '';
  }

  if (gradesNormalizadas.length === 1) {
    request.input(`grade${paramSuffix}`, sql.VarChar, gradesNormalizadas[0]);
    return `AND UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, ${prefix}.GRADE), '')))) = @grade${paramSuffix}`;
  }

  gradesNormalizadas.forEach((g, index) => {
    request.input(`grade${paramSuffix}${index}`, sql.VarChar, g);
  });

  const placeholders = gradesNormalizadas.map((_, index) => `@grade${paramSuffix}${index}`).join(', ');
  return `AND UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, ${prefix}.GRADE), '')))) IN (${placeholders})`;
}

/**
 * `AND (...)` de filial para FATURAMENTO de e-commerce (venda 100.02/100.022), respeitando o
 * papel por período: pernas atuais + históricas (ex.: MSC até 19/11/2026) com corte de EMISSAO.
 * Parâmetros: `@${paramPrefix}0..n` (VarChar). Devolve '' quando não há filial de e-commerce.
 * Use só quando o recorte é o e-commerce INTEIRO (todas as filiais / grupo e-commerce).
 */
function buildEcomFaturamentoFilialAnd(
  request: sql.Request | RequestLike,
  companyConfig: Parameters<typeof buildEcommerceFaturamentoFilialSql>[0],
  paramPrefix: string,
  opts: { filialColumn?: string; dateColumn?: string; current?: string[] } = {}
): string {
  const clause = buildEcommerceFaturamentoFilialSql(companyConfig, {
    filialColumn: opts.filialColumn ?? 'f.FILIAL',
    dateColumn: opts.dateColumn ?? 'f.EMISSAO',
    current: opts.current,
    bind: (value, i) => {
      request.input(`${paramPrefix}${i}`, sql.VarChar, value.trim());
      return `@${paramPrefix}${i}`;
    },
  });
  return clause ? `AND ${clause}` : '';
}

/**
 * Para SCARFME: constrói o filtro de filial para a fonte de e-commerce (FATURAMENTO).
 * Retorna `include: true` quando o UNION com FATURAMENTO deve ser adicionado.
 * Retorna `include: false` para NERD (sem e-commerce), filial varejo específica, ou VAREJO_VALUE.
 */
async function buildEcomVendasFilter(
  request: sql.Request | RequestLike,
  companySlug: string | undefined,
  specificFilial: string | null | undefined,
): Promise<{ filterSql: string; include: boolean }> {
  if (companySlug !== 'scarfme') {
    return { filterSql: '', include: false };
  }

  const company = await resolveCompanyLive(companySlug);
  if (!company) return { filterSql: '', include: false };

  const ecommerceFilials = company.ecommerceFilials ?? [];
  if (ecommerceFilials.length === 0) return { filterSql: '', include: false };

  const normalizedSpecific = specificFilial ? await liveNameForIncoming(specificFilial) : null;

  if (normalizedSpecific === VAREJO_VALUE) return { filterSql: '', include: false };

  // Filial varejo específica → sem e-commerce
  if (normalizedSpecific && !ecommerceFilials.includes(normalizedSpecific)) {
    return { filterSql: '', include: false };
  }

  // null (todas as filiais) ou uma filial de e-commerce específica → inclui FATURAMENTO.
  // Papel por período: pernas atuais + históricas (ex.: MSC até 19/11/2026) com corte de EMISSAO.
  const clause = buildEcommerceFaturamentoFilialSql(company, {
    filialColumn: 'f.FILIAL',
    dateColumn: 'f.EMISSAO',
    bind: (value, i) => {
      request.input(`ecomVendasFilial${i}`, sql.VarChar, value);
      return `@ecomVendasFilial${i}`;
    },
  });
  return { filterSql: `AND ${clause}`, include: true };
}

/**
 * Cria filtro de exclusão de linhas para ScarfMe
 * Exclui linhas configuradas em excludedLines da configuração da empresa
 * @param paramPrefix Prefixo único para os parâmetros SQL (para evitar duplicação quando chamado múltiplas vezes)
 */
function buildExclusionFilter(
  request: sql.Request | RequestLike,
  company: string | undefined,
  prefix: string = 'p',
  paramPrefix: string = 'excludedLine'
): string {
  if (company !== 'scarfme') {
    return '';
  }

  const companyConfig = resolveCompany(company);
  if (!companyConfig || !companyConfig.excludedLines || companyConfig.excludedLines.length === 0) {
    return '';
  }

  const linhasExcluidas = companyConfig.excludedLines.map(l => l.trim().toUpperCase()).filter(l => l !== '');
  if (linhasExcluidas.length === 0) {
    return '';
  }

  // Para ScarfMe, a linha pode estar em p.LINHA ou vp.LINHA (dependendo da query)
  // Vamos criar um filtro que funciona para ambos os casos
  if (linhasExcluidas.length === 1) {
    request.input(paramPrefix, sql.VarChar, linhasExcluidas[0]);
    return `AND UPPER(LTRIM(RTRIM(ISNULL(${prefix}.LINHA, '')))) <> @${paramPrefix}`;
  }

  linhasExcluidas.forEach((l, index) => {
    request.input(`${paramPrefix}${index}`, sql.VarChar, l);
  });

  const placeholders = linhasExcluidas.map((_, index) => `@${paramPrefix}${index}`).join(', ');
  return `AND UPPER(LTRIM(RTRIM(ISNULL(${prefix}.LINHA, '')))) NOT IN (${placeholders})`;
}

/**
 * Filtro de LINHA para NERD (campo LINHA). Por PADRÃO contabiliza apenas
 * 'ELETRONICOS' (comportamento histórico — dashboard e demais consumidores que
 * NÃO passam `escopo` continuam idênticos). Pode ser sobrescrito:
 *   - `escopo` undefined/'eletronicos' → só ELETRONICOS (padrão)
 *   - `escopo` 'todas'/'geral'/'all'   → sem filtro (todas as linhas)
 *   - `escopo` outro valor (ex.: 'ASSISTENCIA', 'BAG') → só aquela linha
 * O valor é sanitizado (apenas A-Z, 0-9 e espaço) antes de ir ao SQL.
 * Não altera a visão de grupos; aplicado só no backend.
 */
function buildNerdOnlyLinhaEletronicosFilter(
  company: string | undefined,
  prefix: string,
  escopo?: string | null
): string {
  if (company !== 'nerd') {
    return '';
  }
  const raw = (escopo ?? 'eletronicos').trim().toLowerCase();
  if (raw === 'todas' || raw === 'geral' || raw === 'all' || raw === '') {
    return '';
  }
  const linha =
    raw === 'eletronicos'
      ? 'ELETRONICOS'
      : (escopo ?? '').toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim();
  if (!linha) {
    return '';
  }
  return `AND UPPER(LTRIM(RTRIM(ISNULL(${prefix}.LINHA, '')))) = '${linha}'`;
}

/** Para NERD: exclui categorias BAG e ASSISTENCIA do controle de estoque */
function buildCategoriaExcludeNerd(company: string | undefined, categoriaField: string): string {
  if (company !== 'nerd') return '';
  return `AND LTRIM(RTRIM(${categoriaField})) NOT IN ('BAG', 'ASSISTENCIA')`;
}

export interface ControleEstoqueParams {
  company?: string;
  filial?: string | null;
  range?: DateRangeInput;
  periodType?: 'semanal' | 'mensal';
  grupos?: string[] | null;
  linhas?: string[] | null;
  colecoes?: string[] | null;
  subgrupos?: string[] | null;
  grades?: string[] | null;
  /** Quando true, estoque e custo do card consideram só produtos que venderam no período (range) */
  filtrarEstoquePorGiro?: boolean;
  /** Faixa de giro em dias (30, 60, 90, …). Quando > 30, exclui produtos que venderam em [0, diasInicio] (faixas disjuntas). */
  giroDias?: number;
  produtoId?: string;
  produtoSearchTerm?: string | null;
  filterByRegistrationDate?: boolean;
  /**
   * (NERD) Escopo de LINHA: undefined/'eletronicos' = só ELETRONICOS (padrão histórico);
   * 'todas'/'geral' = todas as linhas; ou uma linha específica (ex.: 'ASSISTENCIA').
   * Consumidores que não passam mantêm o comportamento atual (ELETRONICOS).
   */
  nerdLinha?: string | null;
  /**
   * (fetchEstoqueKPIs) Soma também peças × PRECO_REPOSICAO_1 e devolve `ponte`.
   * Opcional e aditivo: sem ele as queries ficam idênticas às de antes.
   */
  incluirPrecoVenda?: boolean;
  /**
   * (fetchEstoqueKPIs / fetchEstoquePorCategoria) "Início do período" = saldo VERDADEIRO
   * reconstruído pelas 8 fontes de movimento (fetchEstoqueReconstruido), em vez da conta
   * antiga "atual − entradas + vendas" (que ignorava ajustes, transferências, trocas…).
   * Com ele, fetchEstoqueKPIs devolve também `ponte` (abertura, compras e fechamento na
   * data final do período). Usado pela tela Controle de Estoque.
   */
  aberturaPorMovimento?: boolean;
}


export interface FetchCategoriasComGiroResult {
  chaves: Set<string>;
  produtosPorChave: Map<string, string[]>;
  todosProdutos: Set<string>;
}

/**
 * Busca categorias com produtos em estoque que venderam na faixa de giro selecionada.
 * diasGiro = 0 → faixa OBSOLETO: produtos que NÃO venderam nos últimos 300 dias.
 * Caso contrário, janelas EXCLUSIVAS: 30, 60, 90, 120, 150, 300 dias.
 * Retorna chaves, produtosPorChave (chave -> códigos de produto) e todosProdutos (para detalhado rápido).
 * Usa cache em memória (TTL 5min) para evitar re-executar a CTE com os mesmos parâmetros.
 */
export async function fetchCategoriasComGiro({
  company,
  filial,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  diasGiro,
}: ControleEstoqueParams & { diasGiro: number }): Promise<FetchCategoriasComGiroResult> {
  const { getGiroCache, setGiroCache } = await import('@/lib/repositories/giroCache');
  const cached = getGiroCache({
    company,
    filial,
    grupos: grupos ?? undefined,
    linhas: linhas ?? undefined,
    colecoes: colecoes ?? undefined,
    subgrupos: subgrupos ?? undefined,
    grades: grades ?? undefined,
    diasGiro,
  });
  if (cached) {
    return {
      chaves: cached.chaves,
      produtosPorChave: cached.produtosPorChave,
      todosProdutos: cached.todosProdutos,
    };
  }

  return withRequest(async (request) => {
    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vg');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineGiro');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

    const categoriaField = company === 'nerd'
      ? 'ISNULL(p.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(p.LINHA, \'SEM LINHA\')';

    // Limiar acumulado: sem venda nos últimos X dias (ou nunca vendeu).
    request.input('giroDias', sql.Int, diasGiro);

    const giroQuery = `
      ;WITH UltimaVenda AS (
        SELECT
          vg.PRODUTO,
          -- Chave de cor tolerante a zero à esquerda ('06' e '6' colapsam em '6');
          -- cores não-numéricas (ex.: 'L8') caem no fallback string. Evita falso "Nunca vendeu".
          ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(vg.COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(vg.COR_PRODUTO, '')))) AS corKey,
          MAX(vg.DATA_VENDA) AS ultimaVenda
        FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vg WITH (NOLOCK)
        WHERE vg.QTDE > 0
          ${vendasFilialFilter}
        GROUP BY ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(vg.COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(vg.COR_PRODUTO, '')))), vg.PRODUTO
      )
      SELECT DISTINCT
        e.PRODUTO AS produto,
        ISNULL(e.COR_PRODUTO, '') AS cor,
        ${categoriaField} AS categoria,
        ISNULL(p.LINHA, '') AS linha,
        ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade,
        ISNULL(p.COLECAO, '') AS colecao
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      LEFT JOIN UltimaVenda uv ON uv.PRODUTO = e.PRODUTO
        AND uv.corKey = ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(e.COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))))
      WHERE e.ESTOQUE > 0
        ${estoqueFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
        AND (uv.ultimaVenda IS NULL OR uv.ultimaVenda < DATEADD(DAY, -@giroDias, CAST(GETDATE() AS DATE)))
    `;

    const result = await request.query<{
      produto: string;
      cor?: string;
      categoria: string;
      linha: string;
      subgrupo: string;
      grade: string;
      colecao: string;
    }>(giroQuery);

    const chaves = new Set<string>();
    const produtosPorChave = new Map<string, string[]>();
    const todosProdutos = new Set<string>();

    result.recordset.forEach(row => {
      const chave = `${row.categoria?.trim() || ''}|${row.linha?.trim() || ''}|${row.subgrupo?.trim() || ''}|${row.grade?.trim() || ''}|${row.colecao?.trim() || ''}`;
      chaves.add(chave);
      const produto = (row.produto ?? '').toString().trim();
      const cor = (row.cor ?? '').toString().trim();
      if (produto) {
        const idVariacao = cor ? `${produto}|${cor}` : produto;
        todosProdutos.add(idVariacao);
        const list = produtosPorChave.get(chave) ?? [];
        if (!list.includes(idVariacao)) list.push(idVariacao);
        produtosPorChave.set(chave, list);
      }
    });

    setGiroCache(
      { company, filial, grupos, linhas, colecoes, subgrupos, grades, diasGiro },
      { chaves, produtosPorChave, todosProdutos }
    );

    return { chaves, produtosPorChave, todosProdutos };
  });
}

export interface ProdutoParado {
  produto: string;
  codigoBarra: string;
  descricao: string;
  cor: string;
  grade: string;
  linha: string;
  subgrupo: string;
  colecao: string;
  estoque: number;
}

/**
 * Retorna lista plana de produtos em estoque sem venda nos últimos diasGiro dias.
 * Inclui código de barras. Usado para export XLSX do filtro "Parado há".
 */
export async function fetchProdutosParados({
  company,
  filial,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  diasGiro,
  nerdLinha,
}: ControleEstoqueParams & { diasGiro: number }): Promise<ProdutoParado[]> {
  return withRequest(async (request) => {
    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vg');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineGiro');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p', nerdLinha);

    request.input('giroDiasParados', sql.Int, diasGiro);

    const query = `
      ;WITH UltimaVenda AS (
        SELECT
          vg.PRODUTO,
          -- Chave de cor tolerante a zero à esquerda ('06' e '6' colapsam em '6');
          -- cores não-numéricas (ex.: 'L8') caem no fallback string. Evita falso "Nunca vendeu".
          ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(vg.COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(vg.COR_PRODUTO, '')))) AS corKey,
          MAX(vg.DATA_VENDA) AS ultimaVenda
        FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vg WITH (NOLOCK)
        WHERE vg.QTDE > 0
          ${vendasFilialFilter}
        GROUP BY ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(vg.COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(vg.COR_PRODUTO, '')))), vg.PRODUTO
      )
      SELECT
        e.PRODUTO AS produto,
        ISNULL((
          SELECT TOP 1 pb.CODIGO_BARRA
          FROM PRODUTOS_BARRA pb WITH (NOLOCK)
          WHERE pb.PRODUTO = e.PRODUTO
            AND ISNULL(pb.COR_PRODUTO, '') = ISNULL(e.COR_PRODUTO, '')
            AND ISNULL(pb.CODIGO_BARRA, '') <> ''
          ORDER BY pb.CODIGO_BARRA
        ), '') AS codigoBarra,
        ISNULL(p.DESC_PRODUTO, '') AS descricao,
        ISNULL(COALESCE(cb.DESC_COR, e.COR_PRODUTO), '') AS cor,
        ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade,
        ISNULL(p.LINHA, '') AS linha,
        ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(p.COLECAO, '') AS colecao,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS estoque
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) cb ON RTRIM(LTRIM(cb.PRODUTO)) = RTRIM(LTRIM(e.PRODUTO))
         AND (RTRIM(LTRIM(CAST(cb.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(e.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, cb.COR_PRODUTO) = TRY_CONVERT(INT, e.COR_PRODUTO) AND ${corSemColisaoSql(`cb.PRODUTO`, `cb.COR_PRODUTO`, `e.COR_PRODUTO`)}))
      LEFT JOIN UltimaVenda uv ON uv.PRODUTO = e.PRODUTO
        AND uv.corKey = ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(e.COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))))
      WHERE e.ESTOQUE > 0
        ${estoqueFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND (uv.ultimaVenda IS NULL OR uv.ultimaVenda < DATEADD(DAY, -@giroDiasParados, CAST(GETDATE() AS DATE)))
      GROUP BY
        e.PRODUTO,
        e.COR_PRODUTO,
        p.DESC_PRODUTO,
        cb.DESC_COR,
        p.GRADE,
        p.LINHA,
        p.SUBGRUPO_PRODUTO,
        p.COLECAO
      HAVING SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) > 0
      ORDER BY p.LINHA, p.SUBGRUPO_PRODUTO, e.PRODUTO, e.COR_PRODUTO
    `;

    const result = await request.query<{
      produto: string;
      codigoBarra: string;
      descricao: string;
      cor: string;
      grade: string;
      linha: string;
      subgrupo: string;
      colecao: string;
      estoque: number;
    }>(query);

    return result.recordset.map(r => ({
      produto: r.produto ?? '',
      codigoBarra: r.codigoBarra ?? '',
      descricao: r.descricao ?? '',
      cor: r.cor ?? '',
      grade: r.grade ?? '',
      linha: r.linha ?? '',
      subgrupo: r.subgrupo ?? '',
      colecao: r.colecao ?? '',
      estoque: Number(r.estoque) || 0,
    }));
  });
}

export interface ProdutoParadoDetalhado {
  produto: string;
  codigoBarra: string;
  descricao: string;
  cor: string;
  /** COR_PRODUTO bruto do ERP — necessário para consultar entradas por filial. */
  corCodigo: string;
  grade: string;
  linha: string;
  grupo: string;
  subgrupo: string;
  colecao: string;
  tipo: string;
  estoque: number;
  diasParado: number;
  ultimaVenda: string | null;
}

/**
 * Retorna todos os produtos com estoque na rede, com dias parado e data da última venda.
 * Filtra por minDias: só mostra produtos parados há pelo menos X dias (0 = todos).
 * diasParado = 9999 indica produto que nunca foi vendido.
 */
export async function fetchProdutosParadosDetalhado({
  company,
  filial,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  minDias = 30,
  nerdLinha,
}: ControleEstoqueParams & { minDias?: number }): Promise<ProdutoParadoDetalhado[]> {
  return withRequest(async (request) => {
    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vg');
    const ecomVendas = await buildEcomVendasFilter(request, company, filial);
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineGiro');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p', nerdLinha);

    request.input('minDiasParado', sql.Int, minDias);

    // E-commerce union: só para SCARFME, via FATURAMENTO + W_FATURAMENTO_PROD_02
    const ecomUnion = ecomVendas.include ? `
      UNION ALL
      SELECT
        fp.PRODUTO,
        ISNULL(fp.COR_PRODUTO, '') AS COR_PRODUTO,
        CAST(f.EMISSAO AS DATE) AS dataVenda
      FROM FATURAMENTO f WITH (NOLOCK)
      JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
        ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
      WHERE fp.QTDE > 0
        AND f.NOTA_CANCELADA = 0
        ${ecomVendas.filterSql}` : '';

    const query = `
      ;WITH AllVendas AS (
        SELECT
          vg.PRODUTO,
          ISNULL(vg.COR_PRODUTO, '') AS COR_PRODUTO,
          CAST(vg.DATA_VENDA AS DATE) AS dataVenda
        FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vg WITH (NOLOCK)
        WHERE vg.QTDE > 0
          ${vendasFilialFilter}
        ${ecomUnion}
      ),
      UltimaVenda AS (
        SELECT
          PRODUTO,
          -- Chave de cor tolerante a zero à esquerda ('06' e '6' colapsam em '6');
          -- cores não-numéricas (ex.: 'L8') caem no fallback string. Evita falso "Nunca vendeu".
          ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(COR_PRODUTO, '')))) AS corKey,
          MAX(dataVenda) AS ultimaVenda
        FROM AllVendas
        GROUP BY ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(COR_PRODUTO, '')))), PRODUTO
      )
      SELECT
        e.PRODUTO AS produto,
        ISNULL((
          SELECT TOP 1 pb.CODIGO_BARRA
          FROM PRODUTOS_BARRA pb WITH (NOLOCK)
          WHERE pb.PRODUTO = e.PRODUTO
            AND ISNULL(pb.COR_PRODUTO, '') = ISNULL(e.COR_PRODUTO, '')
            AND ISNULL(pb.CODIGO_BARRA, '') <> ''
          ORDER BY pb.CODIGO_BARRA
        ), '') AS codigoBarra,
        ISNULL(p.DESC_PRODUTO, '') AS descricao,
        ISNULL(COALESCE(cb.DESC_COR, e.COR_PRODUTO), '') AS cor,
        ISNULL(e.COR_PRODUTO, '') AS corCodigo,
        ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade,
        ISNULL(p.LINHA, '') AS linha,
        ISNULL(p.GRUPO_PRODUTO, '') AS grupo,
        ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(p.COLECAO, '') AS colecao,
        ISNULL(p.TIPO_PRODUTO, '') AS tipo,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS estoque,
        uv.ultimaVenda,
        CASE
          WHEN uv.ultimaVenda IS NULL THEN 9999
          ELSE DATEDIFF(DAY, uv.ultimaVenda, CAST(GETDATE() AS DATE))
        END AS diasParado
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) cb ON RTRIM(LTRIM(cb.PRODUTO)) = RTRIM(LTRIM(e.PRODUTO))
         AND (RTRIM(LTRIM(CAST(cb.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(e.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, cb.COR_PRODUTO) = TRY_CONVERT(INT, e.COR_PRODUTO) AND ${corSemColisaoSql(`cb.PRODUTO`, `cb.COR_PRODUTO`, `e.COR_PRODUTO`)}))
      LEFT JOIN UltimaVenda uv ON uv.PRODUTO = e.PRODUTO
        AND uv.corKey = ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(e.COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))))
      WHERE e.ESTOQUE > 0
        ${estoqueFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND (
          uv.ultimaVenda IS NULL
          OR DATEDIFF(DAY, uv.ultimaVenda, CAST(GETDATE() AS DATE)) >= @minDiasParado
        )
      GROUP BY
        e.PRODUTO,
        e.COR_PRODUTO,
        p.DESC_PRODUTO,
        cb.DESC_COR,
        p.GRADE,
        p.LINHA,
        p.GRUPO_PRODUTO,
        p.SUBGRUPO_PRODUTO,
        p.COLECAO,
        p.TIPO_PRODUTO,
        uv.ultimaVenda
      HAVING SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) > 0
      ORDER BY
        CASE WHEN uv.ultimaVenda IS NULL THEN 9999 ELSE DATEDIFF(DAY, uv.ultimaVenda, CAST(GETDATE() AS DATE)) END DESC,
        p.LINHA,
        e.PRODUTO,
        e.COR_PRODUTO
    `;

    const result = await request.query<{
      produto: string;
      codigoBarra: string;
      descricao: string;
      cor: string;
      corCodigo: string;
      grade: string;
      linha: string;
      grupo: string;
      subgrupo: string;
      colecao: string;
      tipo: string;
      estoque: number;
      ultimaVenda: Date | null;
      diasParado: number;
    }>(query);

    return result.recordset.map(r => ({
      produto: r.produto ?? '',
      codigoBarra: r.codigoBarra ?? '',
      descricao: r.descricao ?? '',
      cor: r.cor ?? '',
      corCodigo: r.corCodigo ?? '',
      grade: r.grade ?? '',
      linha: r.linha ?? '',
      grupo: r.grupo ?? '',
      subgrupo: r.subgrupo ?? '',
      colecao: r.colecao ?? '',
      tipo: r.tipo ?? '',
      estoque: Number(r.estoque) || 0,
      diasParado: Number(r.diasParado) || 0,
      ultimaVenda: r.ultimaVenda instanceof Date
        ? r.ultimaVenda.toISOString().split('T')[0]
        : (r.ultimaVenda ? String(r.ultimaVenda).split('T')[0] : null),
    }));
  });
}

export interface EntradaPorFilial {
  codFilial: string;
  display: string;
  ultimaEntrada: string;
}

/**
 * Para produtos "nunca vendeu": retorna a última entrada reconhecida por filial,
 * unindo ESTOQUE_PROD_ENT e LOJA_ENTRADAS. Serve de diagnóstico no tooltip.
 */
export async function fetchUltimasEntradasPorFilial({
  produto,
  cor,
}: {
  produto: string;
  cor: string;
}): Promise<EntradaPorFilial[]> {
  const produtoTrim = (produto ?? '').trim();
  if (!produtoTrim) return [];

  return withRequest(async (request) => {
    request.input('ep_produto', sql.VarChar, produtoTrim);

    const corNorm = (cor ?? '').trim();
    const corNormNum = Number.parseInt(corNorm, 10);
    const hasCor = corNorm !== '';

    let corFilterEstoque = '';
    let corFilterLoja = '';
    if (hasCor) {
      request.input('ep_cor_str', sql.VarChar, corNorm);
      request.input('ep_cor_num', sql.Int, Number.isNaN(corNormNum) ? null : corNormNum);
      corFilterEstoque = `AND (
          LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, ''))) = @ep_cor_str
          OR (
            @ep_cor_num IS NOT NULL
            AND TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, ''))), '')) = @ep_cor_num
          )
        )`;
      corFilterLoja = `AND (
          LTRIM(RTRIM(ISNULL(LEP.COR_PRODUTO, ''))) = @ep_cor_str
          OR (
            @ep_cor_num IS NOT NULL
            AND TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(ISNULL(LEP.COR_PRODUTO, ''))), '')) = @ep_cor_num
          )
        )`;
    }

    const query = `
      SELECT codFilial, MAX(ultimaEntrada) AS ultimaEntrada
      FROM (
        SELECT
          UPPER(LTRIM(RTRIM(ISNULL(f.COD_FILIAL, E.FILIAL)))) AS codFilial,
          CAST(E.EMISSAO AS DATE) AS ultimaEntrada
        FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
        JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK)
          ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
          AND E.FILIAL = P.FILIAL
        LEFT JOIN FILIAIS f WITH (NOLOCK)
          ON LTRIM(RTRIM(ISNULL(f.COD_FILIAL, ''))) = LTRIM(RTRIM(ISNULL(E.FILIAL, '')))
          OR LTRIM(RTRIM(ISNULL(f.FILIAL, ''))) = LTRIM(RTRIM(ISNULL(E.FILIAL, '')))
        WHERE LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))) = @ep_produto
          AND E.EMISSAO IS NOT NULL
          ${corFilterEstoque}

        UNION ALL

        SELECT
          UPPER(LTRIM(RTRIM(ISNULL(f.COD_FILIAL, LE.FILIAL)))) AS codFilial,
          CAST(LE.EMISSAO AS DATE) AS ultimaEntrada
        FROM LOJA_ENTRADAS_PRODUTO AS LEP WITH (NOLOCK)
        INNER JOIN LOJA_ENTRADAS AS LE WITH (NOLOCK)
          ON LEP.FILIAL = LE.FILIAL
          AND LEP.ROMANEIO_PRODUTO = LE.ROMANEIO_PRODUTO
        LEFT JOIN FILIAIS f WITH (NOLOCK)
          ON LTRIM(RTRIM(ISNULL(f.COD_FILIAL, ''))) = LTRIM(RTRIM(ISNULL(LE.FILIAL, '')))
          OR LTRIM(RTRIM(ISNULL(f.FILIAL, ''))) = LTRIM(RTRIM(ISNULL(LE.FILIAL, '')))
        WHERE LTRIM(RTRIM(ISNULL(LEP.PRODUTO, ''))) = @ep_produto
          AND LE.EMISSAO IS NOT NULL
          AND (LE.ENTRADA_CANCELADA = 0 OR LE.ENTRADA_CANCELADA IS NULL)
          ${corFilterLoja}
      ) src
      WHERE codFilial IS NOT NULL AND codFilial <> ''
      GROUP BY codFilial
      ORDER BY ultimaEntrada DESC
    `;

    const result = await request.query<{ codFilial: string; ultimaEntrada: Date | null }>(query);

    return result.recordset
      .filter(r => r.codFilial && r.ultimaEntrada)
      .map(r => {
        const dt = r.ultimaEntrada instanceof Date ? r.ultimaEntrada : new Date(r.ultimaEntrada!);
        const iso = dt.toISOString().split('T')[0];
        const filialDef = getFilialById(r.codFilial);
        return {
          codFilial: r.codFilial,
          display: filialDef?.display ?? r.codFilial,
          ultimaEntrada: iso,
        };
      });
  });
}

export interface EstoqueKPI {
  estoqueTotal: number;
  valorEmEstoque: number;
  vendasEsteMes: number;
  categoriasAtivas: number;
  estoqueTotalAnterior: number;
  valorEmEstoqueAnterior: number;
  vendasMesAnterior: number;
  /**
   * Abertura (= "Início do período"), compras e fechamento (= estoque atual) com custo e
   * valor de venda. Só vem com `incluirPrecoVenda` (aba Visão Faturamento do Controle de
   * Estoque); os demais consumidores não pagam o custo extra. VENDAS não saem daqui: na aba
   * elas vêm do faturamento oficial.
   */
  ponte?: EstoquePontePeriodo;
}

export interface EstoquePonteLinha {
  pecas: number;
  /** Peças × CUSTO_REPOSICAO1 (mesma valorização do "Valor em estoque"). */
  custo: number;
  /** Peças × PRECO_REPOSICAO_1 (preço de venda da tabela mestre PRODUTOS). */
  valorVenda: number;
}

export interface EstoquePontePeriodo {
  abertura: EstoquePonteLinha;
  compras: EstoquePonteLinha;
  fechamento: EstoquePonteLinha;
  /** Só com aberturaPorMovimento: peças movidas no período por fonte. */
  fontes?: EstoqueFontesMovimento;
}

export interface CategoriaEstoque {
  categoria: string;
  estoqueAtual: number;
  custoTotal: number;
  custoUnitario: number;
  vendasPeriodo: number; // Renomeado de vendasMes - Venda Total (período)
  duracao: number; // dias
  projecaoMes: number;
  projecaoAnual: number;
  projecaoVendasMes: number; // projeção de vendas mensal (média dos últimos meses)
  tendenciaSemanal: number; // quantidade real (diferença semanal)
  estoqueSemanaPassada: number; // estoque do início do período selecionado (calculado: estoque atual - entradas + vendas + e-commerce)
  // Campos detalhados quando há filtros selecionados
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
}

export interface EvolucaoEstoqueData {
  semana: string;
  [categoria: string]: string | number;
}

export interface VendasCategoriaData {
  categoria: string;
  vendas: number;
}

export interface DetalheEntradaSemana {
  data: Date | string;
  romaneio: string;
  produto: string;
  descricao: string;
  cor: string;
  corDescricao: string;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  quantidade: number;
  filial: string;
  vendas?: number; // Vendas do produto+cor na mesma semana
}

export interface DetalheVendaSemana {
  data: Date | string;
  ticket: string;
  produto: string;
  descricao: string;
  cor: string;
  corDescricao: string;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  quantidade: number;
  filial: string;
  valorLiquido?: number;
}

export interface DetalheEcommerceSemana {
  data: Date | string;
  nf: string;
  serie: string;
  produto: string;
  descricao: string;
  cor: string;
  corDescricao: string;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  quantidade: number;
  filial: string;
  valorLiquido?: number;
}

export interface PrevisaoEstoque {
  categoria: string;
  estoqueAtual: number;
  vendaTotal: number;
  duracao: number;
  prevFimMes: number;
  prevFimAno: number;
}

/**
 * Busca os KPIs principais de controle de estoque
 */
export async function fetchEstoqueKPIs({
  company,
  filial,
  range,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  produtoId,
  produtoSearchTerm,
  filterByRegistrationDate = false,
  incluirPrecoVenda = false,
  aberturaPorMovimento = false,
}: ControleEstoqueParams): Promise<EstoqueKPI> {
  // Saldo verdadeiro no início/fim do período — roda em paralelo às queries abaixo.
  const reconstrucaoPromise = aberturaPorMovimento
    ? (() => {
        const { start, end } = resolveRange(range);
        return fetchEstoqueReconstruido({ company, filial, grupos, linhas, colecoes, subgrupos, grades, ini: start, fim: end });
      })()
    : null;
  // Evita "unhandled rejection" se a query principal falhar antes do await.
  reconstrucaoPromise?.catch(() => undefined);
  return withRequest(async (request) => {
    // Valor de venda = PRECO_REPOSICAO_1 da tabela mestre PRODUTOS (mesmo par custo/preço do
    // Gerador, ver fetchProdutosCustoPrecoMestre). Desligado, a coluna some: query idêntica.
    const precoCol = (qtdeExpr: string, alias: string, produtoAlias = 'p') =>
      incluirPrecoVenda
        ? `, SUM((${qtdeExpr}) * ISNULL(${produtoAlias}.PRECO_REPOSICAO_1, 0)) AS ${alias}`
        : '';

    // Usar o período selecionado pelo usuário (range) para calcular vendas
    const { start: periodoStartKPI, end: periodoEndKPI } = resolveRange(range);
    
    // Calcular período anterior: mesmos dias do mês anterior
    // Se período atual é 01/01 a 20/01 (inclusivo), período anterior é 01/12 a 20/12 (inclusivo)
    // O periodoEndKPI é exclusivo (21/01), então precisamos calcular corretamente
    // Calcular a duração do período atual em milissegundos
    const duracaoPeriodo = periodoEndKPI.getTime() - periodoStartKPI.getTime();
    
    // Calcular data de início do período anterior (mesmo dia do mês anterior)
    const periodoAnteriorStart = new Date(periodoStartKPI);
    const mesAtual = periodoStartKPI.getUTCMonth();
    if (mesAtual === 0) {
      // Se estamos em janeiro, voltar para dezembro do ano anterior
      periodoAnteriorStart.setUTCFullYear(periodoStartKPI.getUTCFullYear() - 1);
      periodoAnteriorStart.setUTCMonth(11);
    } else {
      periodoAnteriorStart.setUTCMonth(mesAtual - 1);
    }
    
    // Calcular data de fim do período anterior mantendo a mesma duração
    const periodoAnteriorEnd = new Date(periodoAnteriorStart.getTime() + duracaoPeriodo);
    
    // Manter currentMonth apenas para comparação com mês anterior (vendasMesAnterior)
    const now = new Date();
    const currentMonth = {
      start: new Date(now.getFullYear(), now.getMonth(), 1),
      end: new Date(now.getFullYear(), now.getMonth() + 1, 1), // Início do próximo mês (exclusivo)
    };
    const previousMonth = shiftRangeByMonths(currentMonth, -1);
    
    const companyConfig = await resolveCompanyLive(company);
    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vp');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineKPI');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');
    let produtoFilter = '';
    if (produtoId) {
      request.input('produtoIdKPI', sql.VarChar, produtoId);
      produtoFilter = `AND e.PRODUTO = @produtoIdKPI`;
    } else if (produtoSearchTerm && produtoSearchTerm.trim().length >= 2) {
      request.input('produtoSearchTermKPI', sql.VarChar, `%${produtoSearchTerm.trim()}%`);
      produtoFilter = `AND p.DESC_PRODUTO LIKE @produtoSearchTermKPI`;
    }
    let registrationDateFilter = '';
    if (filterByRegistrationDate) {
      request.input('registrationStartDateKPI', sql.DateTime, periodoStartKPI);
      request.input('registrationEndDateKPI', sql.DateTime, periodoEndKPI);
      registrationDateFilter = `AND p.DATA_CADASTRAMENTO >= @registrationStartDateKPI
        AND p.DATA_CADASTRAMENTO < @registrationEndDateKPI
        AND p.DATA_CADASTRAMENTO IS NOT NULL`;
    }

    // Estoque atual
    // Para categorias ativas, usar o campo correto baseado na empresa
    const categoriaFieldKPI = company === 'nerd' 
      ? 'p.GRUPO_PRODUTO'
      : 'p.LINHA';
    
    const estoqueQuery = `
      SELECT 
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS estoqueTotal,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE * ISNULL(p.CUSTO_REPOSICAO1, 0) ELSE 0 END) AS valorTotal,
        COUNT(DISTINCT CASE WHEN e.ESTOQUE > 0 THEN ${categoriaFieldKPI} END) AS categoriasAtivas
        ${precoCol('CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END', 'valorTabela')}
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      WHERE 1=1
        ${estoqueFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${produtoFilter}
        ${registrationDateFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND e.ESTOQUE > 0
        AND ${categoriaFieldKPI} <> ''
        AND ${categoriaFieldKPI} <> 'SEM GRUPO'
        AND ${categoriaFieldKPI} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaFieldKPI)}
    `;

    const estoqueResult = await request.query<{
      estoqueTotal: number | null;
      valorTotal: number | null;
      categoriasAtivas: number | null;
      valorTabela?: number | null;
    }>(estoqueQuery);

    const estoqueRow = estoqueResult.recordset[0] ?? {
      estoqueTotal: 0,
      valorTotal: 0,
      categoriasAtivas: 0,
    };

    // Vendas do período selecionado (varejo)
    request.input('periodoStartKPI', sql.DateTime, periodoStartKPI);
    request.input('periodoEndKPI', sql.DateTime, periodoEndKPI);
    
    const vendasAtualQuery = `
      SELECT 
        SUM(vp.QTDE - ISNULL(vp.QTDE_CANCELADA, 0)) AS vendasMes
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @periodoStartKPI
        AND vp.DATA_VENDA < @periodoEndKPI
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
    `;

    const vendasAtualResult = await request.query<{
      vendasMes: number | null;
    }>(vendasAtualQuery);

    // Buscar vendas de e-commerce do período selecionado (apenas para ScarfMe quando filial é null)
    let ecommerceVendasMes = 0;
    let ecommerceFilialFilter = '';
    const isScarfme = company === 'scarfme';
    const hasEcommerce = (companyConfig?.ecommerceFilials?.length ?? 0) > 0;
    const shouldIncludeEcommerce = isScarfme && hasEcommerce && filial === null;
    
    if (shouldIncludeEcommerce) {
      // Para "Todas as filiais" (null), buscar todas as filiais de e-commerce
      // (atuais + históricas com corte de EMISSAO).
      ecommerceFilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommerceFilialKPI');

      if (ecommerceFilialFilter) {
        const ecommerceVendasQuery = `
          SELECT 
            SUM(CAST(fp.QTDE AS FLOAT)) AS vendasMes
          FROM FATURAMENTO f WITH (NOLOCK)
          JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK) 
            ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
          LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
          WHERE f.EMISSAO >= @periodoStartKPI
            AND f.EMISSAO < @periodoEndKPI
            AND f.NOTA_CANCELADA = 0
            AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
            AND CAST(fp.QTDE AS FLOAT) > 0
            ${ecommerceFilialFilter}
            ${grupoFilter}
            ${linhaFilter}
            ${colecaoFilter}
            ${subgrupoFilter}
            ${gradeFilter}
            ${exclusionFilter}
            ${nerdOnlyEletronicosFilter}
        `;

        const ecommerceVendasResult = await request.query<{
          vendasMes: number | null;
        }>(ecommerceVendasQuery);

        ecommerceVendasMes = Number(ecommerceVendasResult.recordset[0]?.vendasMes ?? 0);
      }
    }

    // Vendas do período anterior (com a mesma duração do período selecionado)
    request.input('periodoAnteriorStartKPI', sql.DateTime, periodoAnteriorStart);
    request.input('periodoAnteriorEndKPI', sql.DateTime, periodoAnteriorEnd);
    
    const vendasAnteriorQuery = `
      SELECT 
        SUM(vp.QTDE - ISNULL(vp.QTDE_CANCELADA, 0)) AS vendasMes
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @periodoAnteriorStartKPI
        AND vp.DATA_VENDA < @periodoAnteriorEndKPI
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
    `;

    const vendasAnteriorResult = await request.query<{
      vendasMes: number | null;
    }>(vendasAnteriorQuery);

    // Buscar vendas de e-commerce do período anterior (apenas para ScarfMe quando filial é null)
    let ecommerceVendasMesAnterior = 0;
    if (shouldIncludeEcommerce) {
      const ecommerceFilials = companyConfig?.ecommerceFilials ?? [];
      if (ecommerceFilials.length > 0) {
        const ecommerceFilialFilterAnterior = ecommerceFilialFilter; // Reutilizar o mesmo filtro
        
        const ecommerceVendasAnteriorQuery = `
          SELECT 
            SUM(CAST(fp.QTDE AS FLOAT)) AS vendasMes
          FROM FATURAMENTO f WITH (NOLOCK)
          JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK) 
            ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
          LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
          WHERE f.EMISSAO >= @periodoAnteriorStartKPI
            AND f.EMISSAO < @periodoAnteriorEndKPI
            AND f.NOTA_CANCELADA = 0
            AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
            AND CAST(fp.QTDE AS FLOAT) > 0
            ${ecommerceFilialFilterAnterior}
            ${grupoFilter}
            ${linhaFilter}
            ${colecaoFilter}
            ${subgrupoFilter}
            ${gradeFilter}
            ${exclusionFilter}
            ${nerdOnlyEletronicosFilter}
        `;

        const ecommerceVendasAnteriorResult = await request.query<{
          vendasMes: number | null;
        }>(ecommerceVendasAnteriorQuery);

        ecommerceVendasMesAnterior = Number(ecommerceVendasAnteriorResult.recordset[0]?.vendasMes ?? 0);
      }
    }

    // Calcular estoque anterior usando a mesma lógica dos cards de categorias
    // Estoque Anterior = Estoque Atual - Entradas (período) + Vendas (período) + E-commerce (período)
    // Usar o período selecionado pelo usuário (range) - reutilizar as variáveis já declaradas

    // Buscar entradas do período selecionado (apenas na matriz, excluindo devoluções)
    let matrizFilialFilterKPI = '';
    let lojasFilterSaidasKPI = '';
    
    if (companyConfig) {
      let matrizFiliais: string[] = [];
      if (company === 'scarfme') {
        matrizFiliais = ['SCARF ME - MATRIZ'];
      } else if (company === 'nerd') {
        matrizFiliais = ['NERD'];
      }

      if (matrizFiliais.length > 0) {
        matrizFiliais.forEach((filialMatriz, index) => {
          request.input(`matrizFilialKPI${index}`, sql.VarChar, filialMatriz);
        });
        const placeholders = matrizFiliais.map((_, i) => `@matrizFilialKPI${i}`).join(', ');
        matrizFilialFilterKPI = `AND E.FILIAL IN (${placeholders})`;
      }

      const filiais = companyConfig.filialFilters['inventory'] ?? [];
      const ecommerceFilials = companyConfig.ecommerceFilials ?? [];
      const lojasNormais = filiais.filter(f => {
        if (company === 'scarfme') {
          return f !== 'SCARF ME - MATRIZ' && !ecommerceFilials.includes(f);
        } else if (company === 'nerd') {
          return f !== 'NERD';
        }
        return true;
      });
      
      if (lojasNormais.length > 0) {
        lojasNormais.forEach((filialLoja, index) => {
          request.input(`lojaSaidaKPI${index}`, sql.VarChar, filialLoja);
        });
        const placeholders = lojasNormais.map((_, i) => `@lojaSaidaKPI${i}`).join(', ');
        lojasFilterSaidasKPI = `AND S.FILIAL IN (${placeholders})`;
      }
    }

    request.input('periodoStartKPIEntradas', sql.DateTime, periodoStartKPI);
    request.input('periodoEndKPIEntradas', sql.DateTime, periodoEndKPI);

    // Criar filtros para entradas usando o alias 'pr'
    const grupoFilterEntradasKPI = buildGrupoFilter(request, company, grupos, 'pr');
    const linhaFilterEntradasKPI = buildLinhaFilter(request, company, linhas, 'pr');
    const colecaoFilterEntradasKPI = buildColecaoFilter(request, company, colecoes, 'pr');
    const subgrupoFilterEntradasKPI = buildSubgrupoFilter(request, company, subgrupos, 'pr');
    const gradeFilterEntradasKPI = buildGradeFilter(request, company, grades, 'pr', 'Entradas');
    const exclusionFilterEntradasKPI = buildExclusionFilter(request, company, 'pr', 'excludedLineKPIEntradas');
    const nerdOnlyEletronicosFilterEntradasKPI = buildNerdOnlyLinhaEletronicosFilter(company, 'pr');
    const categoriaFieldEntradasKPI = company === 'nerd' 
      ? 'pr.GRUPO_PRODUTO'
      : 'pr.LINHA';

    const entradasPeriodoQuery = `
      SELECT 
        SUM(CAST(P.QTDE AS FLOAT)) AS entradas,
        SUM(CAST(P.QTDE AS FLOAT) * ISNULL(pr.CUSTO_REPOSICAO1, 0)) AS valorEntradas
        ${precoCol('CAST(P.QTDE AS FLOAT)', 'valorTabelaEntradas', 'pr')}
      FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
      LEFT JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK) ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
      LEFT JOIN PRODUTOS pr WITH (NOLOCK) ON pr.PRODUTO = P.PRODUTO
      WHERE pr.PRODUTO IS NOT NULL
        AND E.EMISSAO >= @periodoStartKPIEntradas
        AND E.EMISSAO < @periodoEndKPIEntradas
        ${matrizFilialFilterKPI}
        ${grupoFilterEntradasKPI}
        ${linhaFilterEntradasKPI}
        ${colecaoFilterEntradasKPI}
        ${subgrupoFilterEntradasKPI}
        ${gradeFilterEntradasKPI}
        ${exclusionFilterEntradasKPI}
        ${nerdOnlyEletronicosFilterEntradasKPI}
        AND ${categoriaFieldEntradasKPI} <> ''
        AND ${categoriaFieldEntradasKPI} <> 'SEM GRUPO'
        AND ${categoriaFieldEntradasKPI} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaFieldEntradasKPI)}
        -- EXCLUIR devoluções/transferências
        AND NOT EXISTS (
          SELECT 1
          FROM ESTOQUE_PROD_SAI AS S WITH (NOLOCK)
          LEFT JOIN ESTOQUE_PROD1_SAI AS PS WITH (NOLOCK) ON S.ROMANEIO_PRODUTO = PS.ROMANEIO_PRODUTO
          WHERE PS.PRODUTO = P.PRODUTO
            AND ISNULL(PS.COR_PRODUTO, '') = ISNULL(P.COR_PRODUTO, '')
            AND CAST(S.EMISSAO AS DATE) = CAST(E.EMISSAO AS DATE)
            ${lojasFilterSaidasKPI}
        )
    `;

    const entradasPeriodoResult = await request.query<{
      entradas: number | null;
      valorEntradas: number | null;
      valorTabelaEntradas?: number | null;
    }>(entradasPeriodoQuery);

    // Buscar vendas do período selecionado
    const vendasPeriodoQuery = `
      SELECT
        SUM(vp.QTDE - ISNULL(vp.QTDE_CANCELADA, 0)) AS vendas,
        SUM((vp.QTDE - ISNULL(vp.QTDE_CANCELADA, 0)) * ISNULL(p.CUSTO_REPOSICAO1, 0)) AS valorVendas
        ${precoCol('vp.QTDE - ISNULL(vp.QTDE_CANCELADA, 0)', 'valorTabelaVendas')}
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @periodoStartKPI
        AND vp.DATA_VENDA < @periodoEndKPI
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND ${categoriaFieldKPI} <> ''
        AND ${categoriaFieldKPI} <> 'SEM GRUPO'
        AND ${categoriaFieldKPI} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaFieldKPI)}
    `;

    const vendasPeriodoResult = await request.query<{
      vendas: number | null;
      valorVendas: number | null;
      valorTabelaVendas?: number | null;
    }>(vendasPeriodoQuery);

    // Buscar e-commerce do período selecionado (apenas para ScarfMe)
    // Usar a mesma lógica das categorias individuais para garantir consistência
    let ecommercePeriodo = 0;
    let valorEcommercePeriodo = 0;
    let valorTabelaEcommercePeriodo = 0;
    if (company === 'scarfme') {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        const ecommerceFilials = companyConfig.ecommerceFilials ?? [];
        let ecommerceFilialFilterKPI = '';
        
        // Aplicar a mesma lógica de filtro de filial das categorias individuais
        if (filial && filial !== VAREJO_VALUE) {
          // Se uma filial específica foi selecionada, usar apenas ela (se for e-commerce)
          if (ecommerceFilials.includes(filial)) {
            request.input('ecommercePeriodoFilialKPI', sql.VarChar, filial);
            ecommerceFilialFilterKPI = `AND f.FILIAL = @ecommercePeriodoFilialKPI`;
          } else {
            // Se a filial selecionada não é e-commerce, não incluir e-commerce
            ecommerceFilialFilterKPI = `AND 1=0`; // Sempre falso
          }
        } else if (filial === VAREJO_VALUE) {
          // Se for "VAREJO", não incluir e-commerce
          ecommerceFilialFilterKPI = `AND 1=0`; // Sempre falso
        } else if (filial === null) {
          // Se for "Todas as filiais", incluir todas as filiais de e-commerce
          // (atuais + históricas com corte de EMISSAO).
          ecommerceFilialFilterKPI = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommercePeriodoFilialKPI');
        }
        
        if (ecommerceFilialFilterKPI && !ecommerceFilialFilterKPI.includes('1=0')) {
          request.input('periodoStartKPIEcommerce', sql.DateTime, periodoStartKPI);
          request.input('periodoEndKPIEcommerce', sql.DateTime, periodoEndKPI);
          const ecommercePeriodoQuery = `
            SELECT 
              SUM(CAST(fp.QTDE AS FLOAT)) AS ecommerce,
              SUM(CAST(fp.QTDE AS FLOAT) * ISNULL(p.CUSTO_REPOSICAO1, 0)) AS valorEcommerce
              ${precoCol('CAST(fp.QTDE AS FLOAT)', 'valorTabelaEcommerce')}
            FROM FATURAMENTO f WITH (NOLOCK)
            JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
              ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
            LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
            WHERE f.EMISSAO >= @periodoStartKPIEcommerce
              AND f.EMISSAO < @periodoEndKPIEcommerce
              AND f.NOTA_CANCELADA = 0
              AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
              AND CAST(fp.QTDE AS FLOAT) > 0
              ${ecommerceFilialFilterKPI}
              ${grupoFilter}
              ${linhaFilter}
              ${colecaoFilter}
              ${subgrupoFilter}
              ${gradeFilter}
              ${exclusionFilter}
              AND ${categoriaFieldKPI} <> ''
              AND ${categoriaFieldKPI} <> 'SEM GRUPO'
              AND ${categoriaFieldKPI} <> 'SEM LINHA'
              ${buildCategoriaExcludeNerd(company, categoriaFieldKPI)}
          `;

          const ecommercePeriodoResult = await request.query<{
            ecommerce: number | null;
            valorEcommerce: number | null;
            valorTabelaEcommerce?: number | null;
          }>(ecommercePeriodoQuery);

          ecommercePeriodo = Number(ecommercePeriodoResult.recordset[0]?.ecommerce ?? 0);
          valorEcommercePeriodo = Number(ecommercePeriodoResult.recordset[0]?.valorEcommerce ?? 0);
          valorTabelaEcommercePeriodo = Number(ecommercePeriodoResult.recordset[0]?.valorTabelaEcommerce ?? 0);
        }
      }
    }

    const entradasPeriodo = Number(entradasPeriodoResult.recordset[0]?.entradas ?? 0);
    const valorEntradasPeriodo = Number(entradasPeriodoResult.recordset[0]?.valorEntradas ?? 0);
    const vendasPeriodo = Number(vendasPeriodoResult.recordset[0]?.vendas ?? 0);
    const valorVendasPeriodo = Number(vendasPeriodoResult.recordset[0]?.valorVendas ?? 0);
    const estoqueAtual = Number(estoqueRow.estoqueTotal ?? 0);

    // IMPORTANTE: Calcular estoque anterior usando EXATAMENTE a mesma fórmula das categorias individuais
    // Fórmula: Estoque Período Anterior = Estoque Atual - Entradas na Matriz (período) + Vendas (período) + E-commerce (período)
    // As variáveis entradasPeriodo, vendasPeriodo e ecommercePeriodo já foram calculadas com os mesmos filtros
    // que as categorias individuais usam (incluindo filtro de categoria)
    const estoqueAnterior = Math.max(0, Math.round(
      estoqueAtual - entradasPeriodo + vendasPeriodo + ecommercePeriodo
    ));

    // Calcular valor em estoque anterior usando a mesma fórmula do estoque total
    // Fórmula: Valor em Estoque Anterior = Valor em Estoque Atual - Valor Entradas (período) + Valor Vendas (período) + Valor E-commerce (período)
    const valorEmEstoqueAtual = Number(estoqueRow.valorTotal ?? 0);
    const valorEmEstoqueAnterior = Math.max(0, 
      valorEmEstoqueAtual - valorEntradasPeriodo + valorVendasPeriodo + valorEcommercePeriodo
    );

    // Somar vendas de varejo + e-commerce
    const vendasVarejoMes = Math.round(Number(vendasAtualResult.recordset[0]?.vendasMes ?? 0));
    const vendasVarejoMesAnterior = Math.round(Number(vendasAnteriorResult.recordset[0]?.vendasMes ?? 0));
    
    const vendasTotalMes = vendasVarejoMes + ecommerceVendasMes;
    const vendasTotalMesAnterior = vendasVarejoMesAnterior + ecommerceVendasMesAnterior;

    // Abertura/compras/fechamento com valor de venda. A abertura em valor de venda usa
    // exatamente a mesma fórmula de `valorEmEstoqueAnterior` acima, só trocando o custo
    // pelo PRECO_REPOSICAO_1.
    let ponte: EstoquePontePeriodo | undefined;
    if (incluirPrecoVenda) {
      const valorVendaAtual = Number(estoqueRow.valorTabela ?? 0);
      const valorVendaEntradas = Number(entradasPeriodoResult.recordset[0]?.valorTabelaEntradas ?? 0);
      const valorVendaVendas = Number(vendasPeriodoResult.recordset[0]?.valorTabelaVendas ?? 0);
      ponte = {
        abertura: {
          pecas: estoqueAnterior,
          custo: valorEmEstoqueAnterior,
          valorVenda: Math.max(0, valorVendaAtual - valorVendaEntradas + valorVendaVendas + valorTabelaEcommercePeriodo),
        },
        compras: {
          pecas: Math.round(entradasPeriodo),
          custo: valorEntradasPeriodo,
          valorVenda: valorVendaEntradas,
        },
        fechamento: {
          pecas: Math.round(estoqueAtual),
          custo: valorEmEstoqueAtual,
          valorVenda: valorVendaAtual,
        },
      };
    }

    // Início do período VERDADEIRO (8 fontes de movimento) substitui a conta antiga.
    if (reconstrucaoPromise) {
      const tot = somarEstoqueReconstruido(await reconstrucaoPromise);
      return {
        estoqueTotal: Math.round(estoqueAtual),
        valorEmEstoque: valorEmEstoqueAtual,
        vendasEsteMes: vendasTotalMes,
        categoriasAtivas: Number(estoqueRow.categoriasAtivas ?? 0),
        estoqueTotalAnterior: Math.round(tot.ini.pecas),
        valorEmEstoqueAnterior: tot.ini.custo,
        vendasMesAnterior: vendasTotalMesAnterior,
        ponte: {
          abertura: { pecas: Math.round(tot.ini.pecas), custo: tot.ini.custo, valorVenda: tot.ini.valorVenda },
          compras: { pecas: Math.round(tot.compras.pecas), custo: tot.compras.custo, valorVenda: tot.compras.valorVenda },
          fechamento: { pecas: Math.round(tot.fim.pecas), custo: tot.fim.custo, valorVenda: tot.fim.valorVenda },
          fontes: tot.fontes,
        },
      };
    }

    return {
      estoqueTotal: Math.round(estoqueAtual),
      valorEmEstoque: valorEmEstoqueAtual,
      vendasEsteMes: vendasTotalMes,
      categoriasAtivas: Number(estoqueRow.categoriasAtivas ?? 0),
      estoqueTotalAnterior: estoqueAnterior,
      valorEmEstoqueAnterior: valorEmEstoqueAnterior,
      vendasMesAnterior: vendasTotalMesAnterior,
      ...(ponte ? { ponte } : {}),
    };
  });
}

/**
 * Busca dados de estoque por categoria
 */
export async function fetchEstoquePorCategoria({
  company,
  filial,
  range,
  periodType = 'semanal',
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  filtrarEstoquePorGiro = false,
  giroDias,
  aberturaPorMovimento = false,
}: ControleEstoqueParams): Promise<CategoriaEstoque[]> {
  // Início do período verdadeiro por categoria (8 fontes). Com giro ligado o estoque do
  // card é outro recorte (só itens da faixa), então lá segue a conta antiga.
  const usaReconstrucao = aberturaPorMovimento && !filtrarEstoquePorGiro;
  const reconstrucaoPromise = usaReconstrucao
    ? (() => {
        const { start, end } = resolveRange(range);
        return fetchEstoqueReconstruido({ company, filial, grupos, linhas, colecoes, subgrupos, grades, ini: start, fim: end });
      })()
    : null;
  reconstrucaoPromise?.catch(() => undefined);
  return withRequest(async (request) => {
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonthNum = now.getMonth() + 1; // 1-12
    const currentMonth = {
      start: new Date(now.getFullYear(), now.getMonth(), 1),
      end: new Date(now.getFullYear(), now.getMonth() + 1, 1), // Início do próximo mês (exclusivo)
    };

    const { start: periodoStart, end: periodoEnd } = resolveRange(range);
    request.input('periodoStart', sql.DateTime, periodoStart);
    request.input('periodoEnd', sql.DateTime, periodoEnd);

    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vp');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineCategoria');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

    // ============================================
    // MUDANÇA CRÍTICA 2: Vendas SEM filtro de filial
    // ============================================
    // Construir filtro que INCLUI TODAS as filiais (físicas + ecommerce)
    // para garantir que não perdemos vendas no cálculo de "Vendas Totais (período)"
    let vendasGlobaisFilter = '';
    if (company) {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        // Unir filiais de venda e filiais de ecommerce em um único conjunto
        const todasFiliais = new Set([
          ...(companyConfig.filialFilters['sales'] ?? []),
          ...(companyConfig.ecommerceFilials ?? [])
        ]);

        if (todasFiliais.size > 0) {
           const filiaisArray = Array.from(todasFiliais);
           filiaisArray.forEach((f, i) => request.input(`vendaGlobalFilial${i}`, sql.VarChar, f));
           const placeholders = filiaisArray.map((_, i) => `@vendaGlobalFilial${i}`).join(', ');
           vendasGlobaisFilter = `AND vp.FILIAL IN (${placeholders})`;
        }
      }
    }

    // ============================================
    // MUDANÇA CRÍTICA 1: SEMPRE retornar detalhes
    // ============================================
    // SEMPRE retornar dados no nível mais granular (Linha + Subgrupo + Grade + Coleção)
    // para permitir expansão no frontend sem precisar fazer novas queries
    // Determinar campo de categoria baseado na empresa
    const categoriaField = company === 'nerd' 
      ? 'ISNULL(p.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(p.LINHA, \'SEM LINHA\')';

    // SEMPRE incluir campos detalhados para permitir expansão no frontend
    const camposAdicionais = `, ISNULL(p.LINHA, '') AS linha, ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo, ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade, ISNULL(p.COLECAO, '') AS colecao`;
    const groupByAdicional = `, ISNULL(p.LINHA, ''), ISNULL(p.SUBGRUPO_PRODUTO, ''), ISNULL(CONVERT(VARCHAR, p.GRADE), ''), ISNULL(p.COLECAO, '')`;

    // Campos adicionais para queries de vendas (mesmo que camposAdicionais, mas para queries de vendas)
    const camposVendasAdicionais = camposAdicionais;
    const groupByVendasAdicional = groupByAdicional;

    // Quando giro ativo: só somar estoque de produtos que venderam no período (card = resultado final).
    // Faixa Obsoleto (giroDias=0): só NOT EXISTS (venda nos últimos 300 dias).
    // Faixas disjuntas: se giroDias > 30 (ex.: 60), excluir produtos que venderam em [0, diasInicio] para não duplicar.
    //
    // OTIMIZAÇÃO: Em vez de EXISTS/NOT EXISTS correlacionados inline (O(N) seeks),
    // usamos um CTE pre-materializado com MAX(DATA_VENDA) por PRODUTO + JOIN.
    // O filtroGiroEstoque agora é uma condição simples no WHERE sobre o campo uv.ultimaVenda.
    // O CTE (giroCtePreamble) é injetado antes do SELECT principal.
    if (filtrarEstoquePorGiro && typeof giroDias === 'number' && Number.isFinite(giroDias)) {
      request.input('giroDiasCat', sql.Int, giroDias);
    }

    // Determinar se precisamos do CTE de giro
    const needsGiroCte = filtrarEstoquePorGiro && vendasGlobaisFilter;

    // Preamble CTE: calcula MAX(DATA_VENDA) por produto+cor (giro por cor: só entra estoque da cor que vendeu)
    const giroCtePreamble = needsGiroCte
      ? `;WITH GiroUltimaVenda AS (
          SELECT
            vp.PRODUTO,
            -- Chave de cor tolerante a zero à esquerda ('06' e '6' colapsam em '6');
            -- cores não-numéricas (ex.: 'L8') caem no fallback string. Evita falso "Nunca vendeu".
            ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(vp.COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(vp.COR_PRODUTO, '')))) AS corKey,
            MAX(vp.DATA_VENDA) AS ultimaVenda
          FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
          WHERE vp.QTDE > 0
            ${vendasGlobaisFilter}
          GROUP BY ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(vp.COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(vp.COR_PRODUTO, '')))), vp.PRODUTO
        )`
      : '';

    // JOIN adicional: por produto e cor
    const giroJoinClause = needsGiroCte
      ? `LEFT JOIN GiroUltimaVenda guv ON guv.PRODUTO = e.PRODUTO
        AND guv.corKey = ISNULL(CAST(TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(e.COR_PRODUTO)), '')) AS VARCHAR(20)), LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))))`
      : '';

    const filtroGiroEstoque = needsGiroCte
      ? ` AND (guv.ultimaVenda IS NULL OR guv.ultimaVenda < DATEADD(DAY, -@giroDiasCat, CAST(GETDATE() AS DATE)))`
      : '';

    const estoqueQuery = `
      ${giroCtePreamble}
      SELECT 
        ${categoriaField} AS categoria
        ${camposAdicionais},
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS estoqueAtual,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE * ISNULL(p.CUSTO_REPOSICAO1, 0) ELSE 0 END) AS custoTotal
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      ${giroJoinClause}
      WHERE 1=1
        ${estoqueFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND e.ESTOQUE > 0
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
        ${filtroGiroEstoque}
      GROUP BY ${categoriaField}${groupByAdicional}
      HAVING SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) > 0
    `;

    const estoqueResult = await request.query<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      estoqueAtual: number | null;
      custoTotal: number | null;
    }>(estoqueQuery);

    // QUERY DE VENDAS REFEITA
    // - Usa o período selecionado (periodoStart/End)
    // - Usa o filtro inclusivo (vendasTotalFilter) para incluir todas as filiais (físicas + ecommerce)
    // - Agrupa por ano/mês também para permitir cálculos de projeção se necessário

    const vendasMensaisQuery = `
      SELECT 
        ${categoriaField} AS categoria
        ${camposVendasAdicionais},
        YEAR(vp.DATA_VENDA) AS ano,
        MONTH(vp.DATA_VENDA) AS mes,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS vendas
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @periodoStart
        AND vp.DATA_VENDA < @periodoEnd
        AND vp.QTDE > 0
        ${vendasGlobaisFilter} 
        ${grupoFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        -- NÃO aplicar linhaFilter, colecaoFilter, subgrupoFilter, gradeFilter aqui
        -- para não perder vendas que pertencem à categoria
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}${groupByVendasAdicional}, YEAR(vp.DATA_VENDA), MONTH(vp.DATA_VENDA)
    `;

    const vendasMensaisResult = await request.query<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      ano: number;
      mes: number;
      vendas: number | null;
    }>(vendasMensaisQuery);

    // Buscar vendas de e-commerce do período (apenas para ScarfMe)
    // IMPORTANTE: Incluir e-commerce na "Venda Total (período)"
    let ecommercePeriodoResult: { recordset: Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; ano: number; mes: number; vendas: number | null }> } = { recordset: [] };
    if (company === 'scarfme') {
      // Criar filtro de filial para e-commerce que inclua todas as filiais de e-commerce
      let ecommercePeriodoFilialFilter = '';
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        // Atuais + históricas com corte de EMISSAO (papel por período).
        ecommercePeriodoFilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommercePeriodoFilial');
      }

      const ecommercePeriodoQuery = `
        SELECT
          ${categoriaField} AS categoria
          ${camposVendasAdicionais},
          YEAR(f.EMISSAO) AS ano,
          MONTH(f.EMISSAO) AS mes,
          SUM(CAST(fp.QTDE AS FLOAT)) AS vendas
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
        WHERE f.EMISSAO >= @periodoStart
          AND f.EMISSAO < @periodoEnd
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND CAST(fp.QTDE AS FLOAT) > 0
          ${ecommercePeriodoFilialFilter}
          ${grupoFilter}
          ${exclusionFilter}
          ${nerdOnlyEletronicosFilter}
          -- NÃO aplicar linhaFilter, colecaoFilter, subgrupoFilter, gradeFilter aqui
          -- para não perder vendas que pertencem à categoria
          AND ${categoriaField} <> ''
          AND ${categoriaField} <> 'SEM GRUPO'
          AND ${categoriaField} <> 'SEM LINHA'
          ${buildCategoriaExcludeNerd(company, categoriaField)}
        GROUP BY ${categoriaField}${groupByVendasAdicional}, YEAR(f.EMISSAO), MONTH(f.EMISSAO)
      `;

      ecommercePeriodoResult = await request.query<{
        categoria: string;
        linha?: string;
        subgrupo?: string;
        grade?: string;
        colecao?: string;
        ano: number;
        mes: number;
        vendas: number | null;
      }>(ecommercePeriodoQuery);
    }

    // ============================================
    // PROCESSAMENTO: Agrupar vendas por chave detalhada
    // ============================================
    // SEMPRE usar chave detalhada (categoria|linha|subgrupo|grade|colecao)
    const vendasPorCategoriaTotal = new Map<string, number>();
    const vendasPorCategoriaMesAtual = new Map<string, number>();

    // Processar vendas físicas
    vendasMensaisResult.recordset.forEach((row: any) => {
      const categoria = row.categoria?.trim() || '';
      // SEMPRE usar chave detalhada
      const chave = `${categoria}|${row.linha?.trim() || ''}|${row.subgrupo?.trim() || ''}|${row.grade?.trim() || ''}|${row.colecao?.trim() || ''}`;

      const qtd = Number(row.vendas || 0);

      // Somar ao total do período (Venda Total)
      const totalAtual = vendasPorCategoriaTotal.get(chave) || 0;
      vendasPorCategoriaTotal.set(chave, totalAtual + qtd);

      // Verificar se pertence ao mês atual (para projeção)
      if (row.ano === currentYear && row.mes === currentMonthNum) {
        const mesAtual = vendasPorCategoriaMesAtual.get(chave) || 0;
        vendasPorCategoriaMesAtual.set(chave, mesAtual + qtd);
      }
    });

    // Processar vendas de e-commerce e somar ao total
    ecommercePeriodoResult.recordset.forEach((row: any) => {
      const categoria = row.categoria?.trim() || '';
      // SEMPRE usar chave detalhada
      const chave = `${categoria}|${row.linha?.trim() || ''}|${row.subgrupo?.trim() || ''}|${row.grade?.trim() || ''}|${row.colecao?.trim() || ''}`;

      const qtd = Number(row.vendas || 0);

      // Somar ao total do período (Venda Total) - INCLUINDO E-COMMERCE
      const totalAtual = vendasPorCategoriaTotal.get(chave) || 0;
      vendasPorCategoriaTotal.set(chave, totalAtual + qtd);

      // Verificar se pertence ao mês atual (para projeção)
      if (row.ano === currentYear && row.mes === currentMonthNum) {
        const mesAtual = vendasPorCategoriaMesAtual.get(chave) || 0;
        vendasPorCategoriaMesAtual.set(chave, mesAtual + qtd);
      }
    });

    // Calcular período anterior com a mesma duração (para outras queries que ainda usam)
    // Nota: periodoStart e periodoEnd já foram calculados no início da função e declarados como inputs acima
    const duracaoPeriodo = periodoEnd.getTime() - periodoStart.getTime();
    const periodoAnteriorEnd = new Date(periodoStart.getTime() - 1); // Um dia antes do início do período atual
    const periodoAnteriorStart = new Date(periodoAnteriorEnd.getTime() - duracaoPeriodo);
    
    // Pré-calcular datas necessárias para a query consolidada de vendas
    const ultimos30DiasStart = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const hoje = new Date(now.getTime());
    hoje.setHours(23, 59, 59, 999);
    const previousMonth = shiftRangeByMonths(currentMonth, -1);
    
    // Declarar apenas os parâmetros do período anterior (periodoStart e periodoEnd já foram declarados acima)
    request.input('periodoAnteriorStart', sql.DateTime, periodoAnteriorStart);
    request.input('periodoAnteriorEnd', sql.DateTime, periodoAnteriorEnd);

    // Criar filtros separados para query de entradas (usar prefixo 'pr')
    // Nota: Como os filtros já foram criados com 'p', vamos reutilizar os mesmos parâmetros SQL
    // mas ajustar o prefixo da tabela na string do filtro
    const grupoFilterEntradas = grupoFilter ? grupoFilter.replace(/p\./g, 'pr.') : '';
    const linhaFilterEntradas = linhaFilter ? linhaFilter.replace(/p\./g, 'pr.') : '';
    const colecaoFilterEntradas = colecaoFilter ? colecaoFilter.replace(/p\./g, 'pr.') : '';
    const subgrupoFilterEntradas = subgrupoFilter ? subgrupoFilter.replace(/p\./g, 'pr.') : '';
    const gradeFilterEntradas = gradeFilter ? gradeFilter.replace(/p\./g, 'pr.') : '';
    // Criar novo filtro de exclusão para entradas com prefixo único
    const exclusionFilterEntradas = buildExclusionFilter(request, company, 'pr', 'excludedLineCategoriaEntradas');
    const nerdOnlyEletronicosFilterEntradas = buildNerdOnlyLinhaEletronicosFilter(company, 'pr');

    // Campos adicionais para query de entradas (usar alias 'pr' ao invés de 'p')
    // SEMPRE incluir campos detalhados
    const camposEntradasAdicionais = `, ISNULL(pr.LINHA, '') AS linha, ISNULL(pr.SUBGRUPO_PRODUTO, '') AS subgrupo, ISNULL(CONVERT(VARCHAR, pr.GRADE), '') AS grade, ISNULL(pr.COLECAO, '') AS colecao`;
    const groupByEntradasAdicional = `, ISNULL(pr.LINHA, ''), ISNULL(pr.SUBGRUPO_PRODUTO, ''), ISNULL(CONVERT(VARCHAR, pr.GRADE), ''), ISNULL(pr.COLECAO, '')`;

    // Ajustar categoriaField para usar alias 'pr' nas queries de entradas
    const categoriaFieldEntradas = company === 'nerd' 
      ? 'ISNULL(pr.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(pr.LINHA, \'SEM LINHA\')';

    // Identificar filiais matriz para considerar apenas entradas reais (compras)
    // As principais entradas sempre são na matriz, transferências para lojas não devem contar
    let matrizFilialFilter = '';
    const companyConfig = await resolveCompanyLive(company);
    if (companyConfig) {
      // Identificar matriz baseada na empresa
      let matrizFiliais: string[] = [];
      if (company === 'scarfme') {
        // Para SCARFME, a matriz é apenas "SCARF ME - MATRIZ"
        matrizFiliais = ['SCARF ME - MATRIZ'];
      } else if (company === 'nerd') {
        // Para NERD, a matriz é simplesmente "NERD"
        matrizFiliais = ['NERD'];
      }

      // Se há filial específica selecionada E não é matriz, não contar entradas
      // (porque isso seria uma visão de filial específica, não do total)
      if (filial && filial !== VAREJO_VALUE && !matrizFiliais.includes(filial)) {
        // Se filial específica não é matriz, usar filtro de filial (mas não há entradas reais lá)
        // Manter o entradasFilialFilter existente, mas ainda precisamos filtrar apenas matriz
        // Na verdade, para histórico correto, SEMPRE contar apenas entradas da matriz
        // independente do filtro de filial, porque entradas reais só acontecem na matriz
      }

      // Sempre filtrar entradas apenas na matriz para cálculo correto de histórico
      // Transferências para lojas não são entradas reais, são apenas movimentações internas
      if (matrizFiliais.length > 0) {
        matrizFiliais.forEach((filialMatriz, index) => {
          request.input(`matrizFilial${index}`, sql.VarChar, filialMatriz);
        });
        const placeholders = matrizFiliais.map((_, i) => `@matrizFilial${i}`).join(', ');
        matrizFilialFilter = `AND E.FILIAL IN (${placeholders})`;
      }
    }

    // Criar filtro para excluir filiais matriz/ecommerce das saídas
    // Queremos verificar se houve saída de LOJA (não matriz) no mesmo dia
    let lojasFilterSaidas = '';
    if (companyConfig) {
      const filiais = companyConfig.filialFilters['inventory'] ?? [];
      const ecommerceFilials = companyConfig.ecommerceFilials ?? [];
      // Filtrar apenas filiais que NÃO são matriz nem ecommerce
      const lojasNormais = filiais.filter(f => {
        if (company === 'scarfme') {
          return f !== 'SCARF ME - MATRIZ' && !ecommerceFilials.includes(f);
        } else if (company === 'nerd') {
          return f !== 'NERD';
        }
        return true;
      });
      
      if (lojasNormais.length > 0) {
        lojasNormais.forEach((filialLoja, index) => {
          request.input(`lojaSaida${index}`, sql.VarChar, filialLoja);
        });
        const placeholders = lojasNormais.map((_, i) => `@lojaSaida${i}`).join(', ');
        lojasFilterSaidas = `AND S.FILIAL IN (${placeholders})`;
      }
    }

    // Buscar entradas do período selecionado
    // IMPORTANTE: Considerar apenas entradas na matriz que NÃO são devoluções/transferências
    // Regra: Se um produto SAIU de uma loja no mesmo dia que ENTROU na matriz, é devolução (não conta)
    // Apenas entradas na matriz SEM saída correspondente de loja são compras reais
    const entradasSemanaQuery = `
      SELECT 
        ${categoriaFieldEntradas} AS categoria
        ${camposEntradasAdicionais},
        SUM(CAST(P.QTDE AS FLOAT)) AS entradas
      FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
      LEFT JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK) ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
      LEFT JOIN PRODUTOS pr WITH (NOLOCK) ON pr.PRODUTO = P.PRODUTO
      WHERE pr.PRODUTO IS NOT NULL
        AND E.EMISSAO >= @periodoStart
        AND E.EMISSAO < @periodoEnd
        ${matrizFilialFilter}
        ${grupoFilterEntradas}
        ${linhaFilterEntradas}
        ${colecaoFilterEntradas}
        ${subgrupoFilterEntradas}
        ${gradeFilterEntradas}
        ${exclusionFilterEntradas}
        ${nerdOnlyEletronicosFilterEntradas}
        AND ${categoriaFieldEntradas} <> ''
        AND ${categoriaFieldEntradas} <> 'SEM GRUPO'
        AND ${categoriaFieldEntradas} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaFieldEntradas)}
        -- EXCLUIR devoluções/transferências: se houve saída de LOJA (não matriz) no mesmo dia com mesmo produto+cor, é devolução
        AND NOT EXISTS (
          SELECT 1
          FROM ESTOQUE_PROD_SAI AS S WITH (NOLOCK)
          LEFT JOIN ESTOQUE_PROD1_SAI AS PS WITH (NOLOCK) ON S.ROMANEIO_PRODUTO = PS.ROMANEIO_PRODUTO
          WHERE PS.PRODUTO = P.PRODUTO
            AND ISNULL(PS.COR_PRODUTO, '') = ISNULL(P.COR_PRODUTO, '')
            AND CAST(S.EMISSAO AS DATE) = CAST(E.EMISSAO AS DATE)
            ${lojasFilterSaidas}
        )
      GROUP BY ${categoriaFieldEntradas}${groupByEntradasAdicional}
    `;

    const entradasSemanaResult = await request.query<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      entradas: number | null;
    }>(entradasSemanaQuery);

    // Buscar vendas do período selecionado (já usa vendasFilialFilter que foi criado anteriormente)
    // ============================================
    // OTIMIZAÇÃO: CONSOLIDAR 4 queries de vendas em 1 única query
    // ============================================
    // Antes: 4 queries sequenciais (vendasSemana, vendasPeriodoAnterior, vendasMesAnterior, vendasUltimos30Dias)
    // Agora: 1 query com CASE WHEN que classifica cada venda nos buckets corretos.
    // Usa o range mais amplo possível e filtra internamente via CASE WHEN.
    // Reduz de 4 roundtrips para 1, cortando ~75% da latência de rede + compilação SQL.
    
    // Calcular o range mais amplo que cobre todos os períodos
    const allDates = [periodoStart, periodoEnd, periodoAnteriorStart, periodoAnteriorEnd, previousMonth.start, previousMonth.end, ultimos30DiasStart, now];
    const minDate = new Date(Math.min(...allDates.map(d => d.getTime())));
    const maxDate = new Date(Math.max(...allDates.map(d => d.getTime())));
    
    request.input('vendasConsolidadaMin', sql.DateTime, minDate);
    request.input('vendasConsolidadaMax', sql.DateTime, maxDate);
    request.input('vcPeriodoStart', sql.DateTime, periodoStart);
    request.input('vcPeriodoEnd', sql.DateTime, periodoEnd);
    request.input('vcAnteriorStart', sql.DateTime, periodoAnteriorStart);
    request.input('vcAnteriorEnd', sql.DateTime, periodoAnteriorEnd);
    request.input('vcPrevMonthStart', sql.DateTime, previousMonth.start);
    request.input('vcPrevMonthEnd', sql.DateTime, previousMonth.end);
    request.input('vcUlt30Start', sql.DateTime, ultimos30DiasStart);
    request.input('vcUlt30End', sql.DateTime, now);
    
    const vendasConsolidadaQuery = `
      SELECT 
        ${categoriaField} AS categoria
        ${camposVendasAdicionais},
        SUM(CASE WHEN vp.DATA_VENDA >= @vcPeriodoStart AND vp.DATA_VENDA < @vcPeriodoEnd AND vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS vendasPeriodo,
        SUM(CASE WHEN vp.DATA_VENDA >= @vcAnteriorStart AND vp.DATA_VENDA < @vcAnteriorEnd AND vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS vendasAnterior,
        SUM(CASE WHEN vp.DATA_VENDA >= @vcPrevMonthStart AND vp.DATA_VENDA < @vcPrevMonthEnd AND vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS vendasMesAnterior,
        SUM(CASE WHEN vp.DATA_VENDA >= @vcUlt30Start AND vp.DATA_VENDA < @vcUlt30End AND vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS vendas30Dias
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @vendasConsolidadaMin
        AND vp.DATA_VENDA < @vendasConsolidadaMax
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}${groupByVendasAdicional}
    `;

    const vendasConsolidadaResult = await request.query<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      vendasPeriodo: number | null;
      vendasAnterior: number | null;
      vendasMesAnterior: number | null;
      vendas30Dias: number | null;
    }>(vendasConsolidadaQuery);

    // Desempacotar resultados consolidados nos 4 maps que o restante do código espera
    const vendasSemanaMap = new Map<string, number>();
    const vendasPeriodoAnteriorMap = new Map<string, number>();
    const vendasMesAnteriorMap = new Map<string, number>();
    const vendasUltimos30DiasMap = new Map<string, number>();

    vendasConsolidadaResult.recordset.forEach(row => {
      const categoria = row.categoria?.trim() || '';
      const chaveCategoria = `${categoria}|${row.linha?.trim() || ''}|${row.subgrupo?.trim() || ''}|${row.grade?.trim() || ''}|${row.colecao?.trim() || ''}`;
      
      const vp = Number(row.vendasPeriodo ?? 0);
      const va = Number(row.vendasAnterior ?? 0);
      const vma = Number(row.vendasMesAnterior ?? 0);
      const v30 = Number(row.vendas30Dias ?? 0);
      
      if (vp > 0) vendasSemanaMap.set(chaveCategoria, vp);
      if (va > 0) vendasPeriodoAnteriorMap.set(chaveCategoria, va);
      if (vma > 0) vendasMesAnteriorMap.set(chaveCategoria, vma);
      if (v30 > 0) vendasUltimos30DiasMap.set(chaveCategoria, v30);
    });

    // Criar filtro de filial para e-commerce com a mesma lógica do buildFilialFilter
    // Mas com nomes de parâmetros únicos para evitar conflitos (EDUPEPARAM)
    let ecommerceFilialFilter = '';
    if (company === 'scarfme') {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        const isScarfme = company === 'scarfme';
        const filiais = companyConfig.filialFilters['inventory'] ?? [];
        const ecommerceFilials = companyConfig.ecommerceFilials ?? [];

        // Se uma filial específica foi selecionada, usar apenas ela
        if (filial && filial !== VAREJO_VALUE) {
          request.input('ecommerceSemanaFilial', sql.VarChar, filial);
          ecommerceFilialFilter = `AND f.FILIAL = @ecommerceSemanaFilial`;
        }
        // Para scarfme: se for "VAREJO", mostrar apenas filiais normais (sem ecommerce)
        else if (isScarfme && filial === VAREJO_VALUE) {
          const normalFiliais = filiais.filter(f => !ecommerceFilials.includes(f));
          if (normalFiliais.length > 0) {
            normalFiliais.forEach((f, index) => {
              request.input(`ecommerceSemanaFilial${index}`, sql.VarChar, f);
            });
            const placeholders = normalFiliais.map((_, i) => `@ecommerceSemanaFilial${i}`).join(', ');
            ecommerceFilialFilter = `AND f.FILIAL IN (${placeholders})`;
            // Papel por período: perna que FOI e-commerce (ex.: MSC até 19/11/2026, hoje loja física)
            // está em normalFiliais, mas as notas dela antes do corte são e-commerce → fora do VAREJO.
            const historicoEcom = buildEcommerceFaturamentoFilialSql(companyConfig, {
              filialColumn: 'f.FILIAL',
              dateColumn: 'f.EMISSAO',
              current: [],
              bind: (value, i) => {
                request.input(`ecommerceSemanaHistFilial${i}`, sql.VarChar, value);
                return `@ecommerceSemanaHistFilial${i}`;
              },
            });
            if (historicoEcom) ecommerceFilialFilter += ` AND NOT ${historicoEcom}`;
          }
        }
        // Para scarfme: se for "Todas as filiais" (null), incluir também ecommerce
        else if (isScarfme && filial === null) {
          if (filiais.length > 0) {
            filiais.forEach((f, index) => {
              request.input(`ecommerceSemanaFilial${index}`, sql.VarChar, f);
            });
            const placeholders = filiais.map((_, i) => `@ecommerceSemanaFilial${i}`).join(', ');
            ecommerceFilialFilter = `AND f.FILIAL IN (${placeholders})`;
          }
        }
        // Para outras empresas (ou comportamento padrão): usar apenas filiais normais (sem ecommerce)
        else {
          const normalFiliais = filiais.filter(f => !ecommerceFilials.includes(f));
          if (normalFiliais.length > 0) {
            normalFiliais.forEach((f, index) => {
              request.input(`ecommerceSemanaFilial${index}`, sql.VarChar, f);
            });
            const placeholders = normalFiliais.map((_, i) => `@ecommerceSemanaFilial${i}`).join(', ');
            ecommerceFilialFilter = `AND f.FILIAL IN (${placeholders})`;
          }
        }
      }
    }

    // Campos adicionais para query de e-commerce (usar alias 'p' - mesmo que vendas)
    // categoriaField também usa 'p', então está correto

    // Buscar e-commerce do período selecionado (apenas para ScarfMe)
    let ecommerceSemanaResult: { recordset: Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; ecommerce: number | null }> } = { recordset: [] };
    if (company === 'scarfme') {
      const ecommerceSemanaQuery = `
        SELECT 
          ${categoriaField} AS categoria
          ${camposVendasAdicionais},
          SUM(CAST(fp.QTDE AS FLOAT)) AS ecommerce
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK) 
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
        WHERE f.EMISSAO >= @periodoStart
          AND f.EMISSAO < @periodoEnd
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND CAST(fp.QTDE AS FLOAT) > 0
          ${ecommerceFilialFilter}
          ${grupoFilter}
          ${linhaFilter}
          ${colecaoFilter}
          ${subgrupoFilter}
          ${gradeFilter}
          ${exclusionFilter}
          ${nerdOnlyEletronicosFilter}
          AND ${categoriaField} <> ''
          AND ${categoriaField} <> 'SEM GRUPO'
          AND ${categoriaField} <> 'SEM LINHA'
          ${buildCategoriaExcludeNerd(company, categoriaField)}
        GROUP BY ${categoriaField}${groupByVendasAdicional}
      `;

      ecommerceSemanaResult = await request.query<{
        categoria: string;
        linha?: string;
        subgrupo?: string;
        grade?: string;
        colecao?: string;
        ecommerce: number | null;
      }>(ecommerceSemanaQuery);
    }

    // Agrupar movimentações por categoria
    const entradasSemanaMap = new Map<string, number>();
    entradasSemanaResult.recordset.forEach(row => {
      const categoria = row.categoria?.trim() || '';
      // SEMPRE usar chave detalhada
      const chaveCategoria = `${categoria}|${row.linha?.trim() || ''}|${row.subgrupo?.trim() || ''}|${row.grade?.trim() || ''}|${row.colecao?.trim() || ''}`;
      entradasSemanaMap.set(chaveCategoria, Number(row.entradas ?? 0));
    });

    // vendasSemanaMap, vendasPeriodoAnteriorMap, vendasMesAnteriorMap, vendasUltimos30DiasMap
    // já foram preenchidos pela query consolidada acima

    const ecommerceSemanaMap = new Map<string, number>();
    ecommerceSemanaResult.recordset.forEach(row => {
      const categoria = row.categoria?.trim() || '';
      const chaveCategoria = `${categoria}|${row.linha?.trim() || ''}|${row.subgrupo?.trim() || ''}|${row.grade?.trim() || ''}|${row.colecao?.trim() || ''}`;
      ecommerceSemanaMap.set(chaveCategoria, Number(row.ecommerce ?? 0));
    });

    // ============================================
    // IMPORTANTE: Criar lista de TODAS as categorias que aparecem nas VENDAS
    // (não apenas no estoque), para não perder vendas de produtos sem estoque
    // ============================================
    const categoriasUnicasVendas = new Map<string, { categoria: string; linha: string; subgrupo: string; grade: string; colecao: string }>();
    
    // Adicionar todas as categorias que aparecem nas vendas físicas
    vendasMensaisResult.recordset.forEach((row: any) => {
      const categoria = row.categoria?.trim() || '';
      const linha = row.linha?.trim() || '';
      const subgrupo = row.subgrupo?.trim() || '';
      const grade = row.grade?.trim() || '';
      const colecao = row.colecao?.trim() || '';
      const chave = `${categoria}|${linha}|${subgrupo}|${grade}|${colecao}`;
      
      if (!categoriasUnicasVendas.has(chave)) {
        categoriasUnicasVendas.set(chave, { categoria, linha, subgrupo, grade, colecao });
      }
    });
    
    // Adicionar todas as categorias que aparecem no e-commerce
    ecommercePeriodoResult.recordset.forEach((row: any) => {
      const categoria = row.categoria?.trim() || '';
      const linha = row.linha?.trim() || '';
      const subgrupo = row.subgrupo?.trim() || '';
      const grade = row.grade?.trim() || '';
      const colecao = row.colecao?.trim() || '';
      const chave = `${categoria}|${linha}|${subgrupo}|${grade}|${colecao}`;
      
      if (!categoriasUnicasVendas.has(chave)) {
        categoriasUnicasVendas.set(chave, { categoria, linha, subgrupo, grade, colecao });
      }
    });
    
    // Adicionar também categorias que aparecem no estoque (caso não tenham vendas)
    estoqueResult.recordset.forEach(row => {
      const categoria = row.categoria?.trim() || '';
      const linha = row.linha?.trim() || '';
      const subgrupo = row.subgrupo?.trim() || '';
      const grade = row.grade?.trim() || '';
      const colecao = row.colecao?.trim() || '';
      const chave = `${categoria}|${linha}|${subgrupo}|${grade}|${colecao}`;
      
      if (!categoriasUnicasVendas.has(chave)) {
        categoriasUnicasVendas.set(chave, { categoria, linha, subgrupo, grade, colecao });
      }
    });
    
    // Início do período verdadeiro por chave; categorias que tinham estoque no início e
    // zeraram (sem venda) também entram, senão a soma dos cards perde esse saldo.
    const inicioPorChave = new Map<string, number>();
    if (reconstrucaoPromise) {
      for (const r of await reconstrucaoPromise) {
        const chave = chaveCategoriaEstoque(r);
        inicioPorChave.set(chave, (inicioPorChave.get(chave) ?? 0) + r.ini.pecas);
        if (r.ini.pecas > 0 && !categoriasUnicasVendas.has(chave)) {
          categoriasUnicasVendas.set(chave, {
            categoria: r.categoria, linha: r.linha, subgrupo: r.subgrupo, grade: r.grade, colecao: r.colecao,
          });
        }
      }
    }

    // Criar um mapa de estoque por chave
    const estoquePorChave = new Map<string, { estoqueAtual: number; custoTotal: number }>();
    estoqueResult.recordset.forEach(row => {
      const categoria = row.categoria?.trim() || '';
      const linha = row.linha?.trim() || '';
      const subgrupo = row.subgrupo?.trim() || '';
      const grade = row.grade?.trim() || '';
      const colecao = row.colecao?.trim() || '';
      const chave = `${categoria}|${linha}|${subgrupo}|${grade}|${colecao}`;
      
      estoquePorChave.set(chave, {
        estoqueAtual: Number(row.estoqueAtual ?? 0),
        custoTotal: Number(row.custoTotal ?? 0),
      });
    });
    
    // Processar resultados: criar lista baseada em TODAS as categorias (vendas + estoque)
    const categorias: CategoriaEstoque[] = Array.from(categoriasUnicasVendas.values()).map(detalhes => {
      const categoria = detalhes.categoria;
      const linha = detalhes.linha;
      const subgrupo = detalhes.subgrupo;
      const grade = detalhes.grade;
      const colecao = detalhes.colecao;
      
      // SEMPRE usar chave detalhada
      const chaveCategoria = `${categoria}|${linha}|${subgrupo}|${grade}|${colecao}`;
      
      // Buscar estoque (pode ser 0 se não houver estoque)
      const estoqueInfo = estoquePorChave.get(chaveCategoria) || {
        estoqueAtual: 0,
        custoTotal: 0,
      };
      
      const estoqueAtual = estoqueInfo.estoqueAtual;
      const custoTotal = estoqueInfo.custoTotal;
      const custoUnitario = 0; // Não aplicável para categorias agregadas
      
      // RECUPERAR VALORES CALCULADOS
      const vendasPeriodo = vendasPorCategoriaTotal.get(chaveCategoria) || 0; // Venda Total (Período)
      const vendasMesAtual = vendasPorCategoriaMesAtual.get(chaveCategoria) || 0; // Apenas para projeção

      // Cálculos de Projeção (mantidos baseados no mês atual para consistência)
      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      const currentDay = now.getDate();
      
      // FALLBACK: Se estivermos nos primeiros 5 dias do mês, usar média do mês anterior ou últimos 30 dias
      let vendasParaProjecao = vendasMesAtual;
      let diasParaProjecao = currentDay;
      
      if (currentDay <= 5 && vendasMesAtual === 0) {
        // Tentar usar vendas do mês anterior primeiro
        const vendasMesAnterior = vendasMesAnteriorMap.get(chaveCategoria) || 0;
        const daysInPreviousMonth = new Date(previousMonth.end.getTime() - 1).getDate();
        
        if (vendasMesAnterior > 0) {
          // Usar média diária do mês anterior
          const mediaDiariaMesAnterior = vendasMesAnterior / daysInPreviousMonth;
          vendasParaProjecao = mediaDiariaMesAnterior * currentDay;
          diasParaProjecao = currentDay;
        } else {
          // Se não houver vendas no mês anterior, tentar últimos 30 dias
          const vendas30Dias = vendasUltimos30DiasMap.get(chaveCategoria) || 0;
          if (vendas30Dias > 0) {
            // Usar média diária dos últimos 30 dias
            const mediaDiaria30Dias = vendas30Dias / 30;
            vendasParaProjecao = mediaDiaria30Dias * currentDay;
            diasParaProjecao = currentDay;
          }
        }
      } else if (currentDay <= 5 && vendasMesAtual > 0) {
        // Se temos algumas vendas mas ainda estamos nos primeiros 5 dias,
        // usar uma média ponderada: 70% do mês anterior + 30% do mês atual
        const vendasMesAnterior = vendasMesAnteriorMap.get(chaveCategoria) || 0;
        const daysInPreviousMonth = new Date(previousMonth.end.getTime() - 1).getDate();
        
        if (vendasMesAnterior > 0) {
          const mediaDiariaMesAnterior = vendasMesAnterior / daysInPreviousMonth;
          const mediaDiariaMesAtual = vendasMesAtual / currentDay;
          // Média ponderada: 70% mês anterior, 30% mês atual
          const mediaPonderada = (mediaDiariaMesAnterior * 0.7) + (mediaDiariaMesAtual * 0.3);
          vendasParaProjecao = mediaPonderada * currentDay;
          diasParaProjecao = currentDay;
        }
      }
      
      // Projeção baseada na performance (mês atual ou fallback)
      const projecaoMensal = diasParaProjecao > 0 
        ? Math.round((vendasParaProjecao / diasParaProjecao) * daysInMonth) 
        : 0;
      
      // Calcular vendas restantes do mês (apenas o que falta vender)
      // Dias restantes = total de dias do mês - dia atual
      const diasRestantes = daysInMonth - currentDay;
      const projecaoVendasRestantes = diasParaProjecao > 0 && diasRestantes > 0
        ? Math.round((vendasParaProjecao / diasParaProjecao) * diasRestantes)
        : 0;
      
      // Calcular projeção anual corretamente
      // IMPORTANTE: Não podemos multiplicar projecaoMensal pelos meses restantes,
      // porque projecaoMensal é do mês INTEIRO e já vendemos parte do mês atual
      // Exemplo: Se estamos em 20/01, devemos usar:
      // - Vendas restantes de janeiro (11 dias): projecaoVendasRestantes
      // - Vendas dos próximos 11 meses completos (fev a dez): projecaoMensal * 11
      const mesesCompletosRestantes = 12 - (now.getMonth() + 1); // Meses após o mês atual
      const projecaoAnual = projecaoVendasRestantes + (projecaoMensal * mesesCompletosRestantes);
      
      // Duração do estoque baseada na projeção mensal
      const diasEstoque = projecaoMensal > 0 
        ? Math.round((estoqueAtual / projecaoMensal) * 30) 
        : 999;

      // Calcular Estoque Final Mês = Estoque Atual - Vendas Restantes do Mês
      // IMPORTANTE: Subtrair apenas o que falta vender, não o mês inteiro
      const estoqueFinalMes = Math.round(estoqueAtual - projecaoVendasRestantes);

      // Calcular Estoque Final Ano = Estoque Atual - Projeção dos Meses Restantes
      // IMPORTANTE: Multiplicar pelos meses restantes, não por 12
      const estoqueFinalAno = Math.round(estoqueAtual - projecaoAnual);

      // Calcular estoque do período anterior
      // IMPORTANTE: entradasSemana agora contém apenas entradas na matriz (compras reais)
      // Transferências para lojas são movimentações internas e não alteram o estoque total
      // Estoque Período Anterior = Estoque Atual - Entradas na Matriz (período) + Vendas (período) + E-commerce (período)
      const entradasSemana = entradasSemanaMap.get(chaveCategoria) || 0; // Apenas entradas na matriz (compras reais)
      const vendasSemana = vendasSemanaMap.get(chaveCategoria) || 0;
      const ecommerceSemana = ecommerceSemanaMap.get(chaveCategoria) || 0;
      
      // Vendas e e-commerce realmente reduzem o estoque total
      // Entradas na matriz aumentam o estoque total (são compras reais)
      // Transferências não são consideradas aqui (já filtradas na query de entradas)
      const estoquePeriodoAnterior = reconstrucaoPromise
        ? Math.round(inicioPorChave.get(chaveCategoria) ?? 0)
        : Math.max(0, Math.round(estoqueAtual - entradasSemana + vendasSemana + ecommerceSemana));

      // Calcular diferença do período (quantidade real, não percentual)
      const diferencaPeriodo = Math.round(estoqueAtual - estoquePeriodoAnterior);

      return {
        categoria,
        estoqueAtual: Math.round(estoqueAtual),
        custoTotal,
        custoUnitario,
        vendasPeriodo: Math.round(vendasPeriodo), // Campo novo com valor total do período
        duracao: diasEstoque,
        projecaoMes: estoqueFinalMes, // Estoque Final Mês
        projecaoAnual: estoqueFinalAno, // Estoque Final Ano
        projecaoVendasMes: Math.round(projecaoMensal), // Projeção de vendas mensal
        tendenciaSemanal: diferencaPeriodo, // Diferença em quantidade real
        estoqueSemanaPassada: estoquePeriodoAnterior,
        // SEMPRE retornar campos detalhados
        linha: linha || undefined,
        subgrupo: subgrupo || undefined,
        grade: grade || undefined,
        colecao: colecao || undefined,
      };
    });
    
    // Filtrar apenas categorias que têm estoque OU vendas (para não mostrar categorias vazias)
    const categoriasFiltradas = categorias.filter(cat =>
      cat.estoqueAtual > 0 || cat.vendasPeriodo > 0 || cat.estoqueSemanaPassada > 0
    );

    return categoriasFiltradas.sort((a, b) => b.estoqueAtual - a.estoqueAtual);
  });
}

/**
 * Busca dados de evolução semanal do estoque
 */
export async function fetchEvolucaoEstoque({
  company,
  filial,
  periodType = 'semanal',
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
}: ControleEstoqueParams): Promise<EvolucaoEstoqueData[]> {
  return withRequest(async (request) => {
    const companyConfig = await resolveCompanyLive(company);
    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');
    const categoriaField = company === 'nerd' 
      ? 'ISNULL(p.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(p.LINHA, \'SEM LINHA\')';

    // Para ScarfMe com filial null (Todas as filiais), garantir que inclui e-commerce
    // O buildFilialFilter já inclui todas as filiais quando filial === null para ScarfMe
    // que inclui as filiais normais + e-commerce (se estiverem em filialFilters['inventory'])
    // Mas vamos garantir que está funcionando corretamente
    
    // Buscar categorias principais (já inclui e-commerce quando filial === null para ScarfMe)
    const categoriasQuery = `
      SELECT TOP 5
        ${categoriaField} AS categoria,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS estoqueTotal
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      WHERE 1=1
        ${estoqueFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${nerdOnlyEletronicosFilter}
        AND e.ESTOQUE > 0
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}
      HAVING SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) > 0
      ORDER BY estoqueTotal DESC
    `;

    const categoriasResult = await request.query<{
      categoria: string;
      estoqueTotal: number | null;
    }>(categoriasQuery);

    const categorias = categoriasResult.recordset.map(row => row.categoria?.trim() || '').filter(c => c);

    if (categorias.length === 0) {
      return [];
    }

    // Para simplificar, vamos usar o estoque atual como base para todas as semanas
    // Em um sistema real, isso seria calculado com base em histórico
    const semanas = periodType === 'semanal' 
      ? ['Sem 1', 'Sem 2', 'Sem 3', 'Sem 4']
      : ['Mês 1', 'Mês 2', 'Mês 3', 'Mês 4'];

    const data: EvolucaoEstoqueData[] = semanas.map(semana => {
      const row: EvolucaoEstoqueData = { semana };
      categorias.forEach(categoria => {
        // Buscar estoque atual da categoria (simplificado)
        const categoriaRow = categoriasResult.recordset.find(r => (r.categoria?.trim() || '') === categoria);
        const estoqueBase = Number(categoriaRow?.estoqueTotal ?? 0);
        // Aplicar variação aleatória pequena para simular evolução
        const variacao = 1 + (Math.random() * 0.1 - 0.05); // ±5%
        row[categoria] = Math.round(estoqueBase * variacao);
      });
      return row;
    });

    return data;
  });
}

/**
 * Busca detalhes das entradas da semana para uma categoria específica
 * Retorna lista detalhada de produtos que entraram na matriz (compras reais, sem devoluções)
 */
export async function fetchDetalhesEntradasSemana({
  company,
  filial,
  categoria,
  linha,
  subgrupo,
  grade,
  colecao,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  range,
}: {
  company?: string;
  filial?: string | null;
  categoria: string;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  grupos?: string[];
  linhas?: string[];
  colecoes?: string[];
  subgrupos?: string[];
  grades?: string[];
  range?: { start?: Date | string; end?: Date | string };
}): Promise<DetalheEntradaSemana[]> {
  return withRequest(async (request) => {
    // Calcular período baseado no range selecionado
    // Usar normalizeRangeForQuery para garantir tratamento correto de timezone e inclusão do último dia
    const normalizedRange = normalizeRangeForQuery(range);
    const periodoStart = normalizedRange.start;
    const periodoEnd = normalizedRange.end;
    
    request.input('periodoStart', sql.DateTime, periodoStart);
    request.input('periodoEnd', sql.DateTime, periodoEnd);

    const companyConfig = await resolveCompanyLive(company);
    
    // Identificar matriz
    let matrizFiliais: string[] = [];
    if (company === 'scarfme') {
      matrizFiliais = ['SCARF ME - MATRIZ'];
    } else if (company === 'nerd') {
      matrizFiliais = ['NERD'];
    }
    
    let matrizFilialFilter = '';
    if (matrizFiliais.length > 0) {
      matrizFiliais.forEach((filialMatriz, index) => {
        request.input(`matrizFilial${index}`, sql.VarChar, filialMatriz);
      });
      const placeholders = matrizFiliais.map((_, i) => `@matrizFilial${i}`).join(', ');
      matrizFilialFilter = `AND E.FILIAL IN (${placeholders})`;
    }

    // Criar filtros de categoria
    // Usar alias 'prd' que é usado na query
    const categoriaField = company === 'nerd' 
      ? 'ISNULL(prd.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(prd.LINHA, \'SEM LINHA\')';
    
    let categoriaFilter = '';
    const categoriaNormalizada = categoria.trim();
    request.input('categoria', sql.VarChar, categoriaNormalizada);
    
    // Se categoria é grupo (NERD) ou linha (SCARFME), usar campo apropriado
    // Usar TRIM para garantir que espaços não causem problemas
    if (company === 'nerd') {
      categoriaFilter = `AND LTRIM(RTRIM(ISNULL(prd.GRUPO_PRODUTO, 'SEM GRUPO'))) = @categoria`;
    } else {
      categoriaFilter = `AND LTRIM(RTRIM(ISNULL(prd.LINHA, 'SEM LINHA'))) = @categoria`;
    }

    // Filtros adicionais (linha, subgrupo, grade, colecao) - usar alias 'prd' da query
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'prd');
    const linhaFilter = buildLinhaFilter(request, company, linhas || (linha ? [linha] : []), 'prd');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes || (colecao ? [colecao] : []), 'prd');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos || (subgrupo ? [subgrupo] : []), 'prd');
    const gradeFilter = buildGradeFilter(request, company, grades || (grade ? [grade] : []), 'prd');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'prd');

    // Criar filtro para excluir devoluções (lojas normais, não matriz/ecommerce)
    let lojasFilterSaidas = '';
    if (companyConfig) {
      const filiais = companyConfig.filialFilters['inventory'] ?? [];
      const ecommerceFilials = companyConfig.ecommerceFilials ?? [];
      const lojasNormais = filiais.filter(f => {
        if (company === 'scarfme') {
          return f !== 'SCARF ME - MATRIZ' && !ecommerceFilials.includes(f);
        } else if (company === 'nerd') {
          return f !== 'NERD';
        }
        return true;
      });
      
      if (lojasNormais.length > 0) {
        lojasNormais.forEach((filialLoja, index) => {
          request.input(`lojaSaida${index}`, sql.VarChar, filialLoja);
        });
        const placeholders = lojasNormais.map((_, i) => `@lojaSaida${i}`).join(', ');
        lojasFilterSaidas = `AND S.FILIAL IN (${placeholders})`;
      }
    }

    // Buscar entradas detalhadas
    const query = `
      SELECT 
        E.EMISSAO AS data,
        E.ROMANEIO_PRODUTO AS romaneio,
        P.PRODUTO AS produto,
        ISNULL(prd.DESC_PRODUTO, '') AS descricao,
        ISNULL(P.COR_PRODUTO, '') AS cor,
        ISNULL(c.DESC_COR, '') AS corDescricao,
        ISNULL(prd.LINHA, '') AS linha,
        ISNULL(prd.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(CONVERT(VARCHAR, prd.GRADE), '') AS grade,
        ISNULL(prd.COLECAO, '') AS colecao,
        CAST(P.QTDE AS FLOAT) AS quantidade,
        E.FILIAL AS filial
      FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
      LEFT JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK) ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
      LEFT JOIN PRODUTOS prd WITH (NOLOCK) ON prd.PRODUTO = P.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(P.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(P.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, P.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `P.COR_PRODUTO`)}))
      WHERE prd.PRODUTO IS NOT NULL
        AND E.EMISSAO >= @periodoStart
        AND E.EMISSAO < @periodoEnd
        ${matrizFilialFilter}
        ${categoriaFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${nerdOnlyEletronicosFilter}
        -- EXCLUIR devoluções
        AND NOT EXISTS (
          SELECT 1
          FROM ESTOQUE_PROD_SAI AS S WITH (NOLOCK)
          LEFT JOIN ESTOQUE_PROD1_SAI AS PS WITH (NOLOCK) ON S.ROMANEIO_PRODUTO = PS.ROMANEIO_PRODUTO
          WHERE PS.PRODUTO = P.PRODUTO
            AND ISNULL(PS.COR_PRODUTO, '') = ISNULL(P.COR_PRODUTO, '')
            AND CAST(S.EMISSAO AS DATE) = CAST(E.EMISSAO AS DATE)
            ${lojasFilterSaidas}
        )
      ORDER BY E.EMISSAO DESC, prd.DESC_PRODUTO, P.COR_PRODUTO
    `;

    const result = await request.query<{
      data: Date;
      romaneio: string;
      produto: string;
      descricao: string;
      cor: string;
      corDescricao: string;
      linha: string | null;
      subgrupo: string | null;
      grade: string | null;
      colecao: string | null;
      quantidade: number | null;
      filial: string;
    }>(query);

    // Buscar vendas para cada produto+cor na semana
    const produtosCores = new Map<string, number>();
    result.recordset.forEach(row => {
      const chave = `${row.produto}|${row.cor}`;
      produtosCores.set(chave, 0);
    });

    if (produtosCores.size > 0) {
      // Criar placeholders para produtos e cores
      const produtosUnicos = Array.from(new Set(result.recordset.map(r => r.produto)));
      const coresUnicas = Array.from(new Set(result.recordset.map(r => r.cor).filter(c => c)));

      produtosUnicos.forEach((produto, index) => {
        request.input(`produtoVenda${index}`, sql.VarChar, produto);
      });
      coresUnicas.forEach((cor, index) => {
        request.input(`corVenda${index}`, sql.VarChar, cor);
      });

      const produtoPlaceholders = produtosUnicos.map((_, i) => `@produtoVenda${i}`).join(', ');
      const corPlaceholders = coresUnicas.length > 0 
        ? coresUnicas.map((_, i) => `@corVenda${i}`).join(', ')
        : '';

      // Vendas somam o grupo inteiro: histórico das pernas antigas do rodízio é legítimo.
      const vendasFilialFilter = await buildFilialFilter(request, company, filial, 'vp', null, 'history');

      const vendasQuery = `
        SELECT 
          vp.PRODUTO,
          ISNULL(vp.COR_PRODUTO, '') AS cor,
          SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS vendas
        FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
        WHERE vp.DATA_VENDA >= @periodoStart
        AND vp.DATA_VENDA < @periodoEnd
          AND vp.QTDE > 0
          AND vp.PRODUTO IN (${produtoPlaceholders})
          ${corPlaceholders ? `AND ISNULL(vp.COR_PRODUTO, '') IN (${corPlaceholders})` : ''}
          ${vendasFilialFilter}
        GROUP BY vp.PRODUTO, ISNULL(vp.COR_PRODUTO, '')
      `;

      const vendasResult = await request.query<{
        PRODUTO: string;
        cor: string;
        vendas: number | null;
      }>(vendasQuery);

      vendasResult.recordset.forEach(row => {
        const chave = `${row.PRODUTO}|${row.cor}`;
        produtosCores.set(chave, Number(row.vendas ?? 0));
      });
    }

    // Montar resultado final
    return result.recordset.map(row => {
      const chave = `${row.produto}|${row.cor}`;
      const vendas = produtosCores.get(chave) || 0;

      return {
        data: row.data,
        romaneio: row.romaneio || '',
        produto: row.produto || '',
        descricao: row.descricao || '',
        cor: row.cor || '',
        corDescricao: row.corDescricao || '',
        linha: row.linha || undefined,
        subgrupo: row.subgrupo || undefined,
        grade: row.grade || undefined,
        colecao: row.colecao || undefined,
        quantidade: Number(row.quantidade ?? 0),
        filial: row.filial || '',
        vendas,
      };
    });
  });
}

/**
 * Busca detalhes das vendas da semana para uma categoria específica
 * Retorna lista detalhada de produtos vendidos na semana
 */
export async function fetchDetalhesVendasSemana({
  company,
  filial,
  categoria,
  linha,
  subgrupo,
  grade,
  colecao,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  range,
}: {
  company?: string;
  filial?: string | null;
  categoria: string;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  grupos?: string[];
  linhas?: string[];
  colecoes?: string[];
  subgrupos?: string[];
  grades?: string[];
  range?: { start?: Date | string; end?: Date | string };
}): Promise<DetalheVendaSemana[]> {
  // Perna histórica do e-commerce (MSC até 19/11/2026) sai rotulada como e-commerce, não como a loja que virou.
  const ecomFilialLbl = await ecomFaturamentoFilialLabelSql(company);
  return withRequest(async (request) => {
    // Calcular período baseado no range selecionado
    // Usar normalizeRangeForQuery para garantir tratamento correto de timezone e inclusão do último dia
    const normalizedRange = normalizeRangeForQuery(range);
    const periodoStart = normalizedRange.start;
    const periodoEnd = normalizedRange.end;
    
    request.input('periodoStart', sql.DateTime, periodoStart);
    request.input('periodoEnd', sql.DateTime, periodoEnd);

    // Criar filtros de categoria
    const categoriaField = company === 'nerd' 
      ? 'ISNULL(p.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(p.LINHA, \'SEM LINHA\')';
    
    // Usar TRIM para garantir que espaços não causem problemas
    const categoriaNormalizada = categoria.trim();
    request.input('categoria', sql.VarChar, categoriaNormalizada);
    
    let categoriaFilter = '';
    if (company === 'nerd') {
      categoriaFilter = `AND LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, 'SEM GRUPO'))) = @categoria`;
    } else {
      categoriaFilter = `AND LTRIM(RTRIM(ISNULL(p.LINHA, 'SEM LINHA'))) = @categoria`;
    }

    // Filtros adicionais
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas || (linha ? [linha] : []), 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes || (colecao ? [colecao] : []), 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos || (subgrupo ? [subgrupo] : []), 'p');
    const gradeFilter = buildGradeFilter(request, company, grades || (grade ? [grade] : []), 'p');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vp');

    // Filtro de filial para e-commerce (apenas ScarfMe)
    let ecommerceFilialFilter = '';
    if (company === 'scarfme') {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        const filiais = companyConfig.filialFilters['inventory'] ?? [];
        const ecommerceFilials = companyConfig.ecommerceFilials ?? [];

        if (filial && filial !== VAREJO_VALUE) {
          request.input('ecommerceDetalheFilial', sql.VarChar, filial);
          ecommerceFilialFilter = `AND f.FILIAL = @ecommerceDetalheFilial`;
        } else if (filial === null) {
          // Todas as filiais (incluindo e-commerce)
          if (filiais.length > 0) {
            filiais.forEach((f, index) => {
              request.input(`ecommerceDetalheFilial${index}`, sql.VarChar, f);
            });
            const placeholders = filiais.map((_, i) => `@ecommerceDetalheFilial${i}`).join(', ');
            ecommerceFilialFilter = `AND f.FILIAL IN (${placeholders})`;
          }
        } else {
          // Apenas e-commerce quando filial é VAREJO ou undefined
          // (atuais + históricas com corte de EMISSAO).
          ecommerceFilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommerceDetalheFilial', {
            current: ecommerceFilials,
          });
        }
      }
    }

    // Buscar vendas detalhadas (normais + e-commerce)
    const query = `
      -- Vendas normais (loja)
      SELECT 
        vp.DATA_VENDA AS data,
        vp.TICKET AS ticket,
        vp.PRODUTO AS produto,
        ISNULL(vp.DESC_PRODUTO, '') AS descricao,
        ISNULL(vp.COR_PRODUTO, '') AS cor,
        ISNULL(c.DESC_COR, '') AS corDescricao,
        ISNULL(p.LINHA, '') AS linha,
        ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade,
        ISNULL(p.COLECAO, '') AS colecao,
        CASE WHEN vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END AS quantidade,
        vp.FILIAL AS filial,
        CASE 
          WHEN vp.QTDE_CANCELADA = 0 THEN 
            (vp.PRECO_LIQUIDO * vp.QTDE) - ISNULL(vp.DESCONTO_VENDA, 0)
          ELSE 0
        END AS valorLiquido
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = vp.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(vp.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(vp.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, vp.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `vp.COR_PRODUTO`)}))
      WHERE vp.DATA_VENDA >= @periodoStart
        AND vp.DATA_VENDA < @periodoEnd
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${categoriaFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${nerdOnlyEletronicosFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      
      ${company === 'scarfme' ? `
      UNION ALL
      
      -- Vendas de e-commerce
      SELECT 
        f.EMISSAO AS data,
        CONCAT(f.NF_SAIDA, '-', f.SERIE_NF) AS ticket,
        fp.PRODUTO AS produto,
        ISNULL(p.DESC_PRODUTO, '') AS descricao,
        ISNULL(fp.COR_PRODUTO, '') AS cor,
        ISNULL(c.DESC_COR, '') AS corDescricao,
        ISNULL(p.LINHA, '') AS linha,
        ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade,
        ISNULL(p.COLECAO, '') AS colecao,
        CAST(fp.QTDE AS FLOAT) AS quantidade,
        ${ecomFilialLbl} AS filial,
        ISNULL(fp.VALOR_LIQUIDO, 0) AS valorLiquido
      FROM FATURAMENTO f WITH (NOLOCK)
      JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
        ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(fp.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(fp.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, fp.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `fp.COR_PRODUTO`)}))
        WHERE f.EMISSAO >= @periodoStart
          AND f.EMISSAO < @periodoEnd
        AND f.NOTA_CANCELADA = 0
        AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
        AND CAST(fp.QTDE AS FLOAT) > 0
        ${ecommerceFilialFilter}
        ${categoriaFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      ` : ''}
      
      ORDER BY data DESC, ticket, produto, cor
    `;

    const result = await request.query<{
      data: Date;
      ticket: string;
      produto: string;
      descricao: string;
      cor: string;
      corDescricao: string;
      linha: string | null;
      subgrupo: string | null;
      grade: string | null;
      colecao: string | null;
      quantidade: number | null;
      filial: string;
      valorLiquido: number | null;
    }>(query);

    // Montar resultado final
    return result.recordset.map(row => ({
      data: row.data,
      ticket: row.ticket || '',
      produto: row.produto || '',
      descricao: row.descricao || '',
      cor: row.cor || '',
      corDescricao: row.corDescricao || '',
      linha: row.linha || undefined,
      subgrupo: row.subgrupo || undefined,
      grade: row.grade || undefined,
      colecao: row.colecao || undefined,
      quantidade: Number(row.quantidade ?? 0),
      filial: row.filial || '',
      valorLiquido: Number(row.valorLiquido ?? 0),
    }));
  });
}

/**
 * Busca detalhes das vendas de e-commerce da semana para uma categoria específica
 */
export async function fetchDetalhesEcommerceSemana({
  company,
  filial,
  categoria,
  linha,
  subgrupo,
  grade,
  colecao,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  range,
}: {
  company?: string;
  filial?: string | null;
  categoria: string;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  grupos?: string[];
  linhas?: string[];
  colecoes?: string[];
  subgrupos?: string[];
  grades?: string[];
  range?: { start?: Date | string; end?: Date | string };
}): Promise<DetalheEcommerceSemana[]> {
  // Perna histórica do e-commerce (MSC até 19/11/2026) sai rotulada como e-commerce, não como a loja que virou.
  const ecomFilialLbl = await ecomFaturamentoFilialLabelSql(company);
  return withRequest(async (request) => {
    // E-commerce só existe para ScarfMe
    if (company !== 'scarfme') {
      return [];
    }

    // Calcular período baseado no range selecionado
    // Usar normalizeRangeForQuery para garantir tratamento correto de timezone e inclusão do último dia
    const normalizedRange = normalizeRangeForQuery(range);
    const periodoStart = normalizedRange.start;
    const periodoEnd = normalizedRange.end;
    
    request.input('periodoStart', sql.DateTime, periodoStart);
    request.input('periodoEnd', sql.DateTime, periodoEnd);

    // Criar filtros de categoria
    const categoriaField = 'ISNULL(p.LINHA, \'SEM LINHA\')';
    
    let categoriaFilter = '';
    request.input('categoria', sql.VarChar, categoria.trim());
    categoriaFilter = `AND ISNULL(p.LINHA, 'SEM LINHA') = @categoria`;

    // Filtros adicionais
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas || (linha ? [linha] : []), 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes || (colecao ? [colecao] : []), 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos || (subgrupo ? [subgrupo] : []), 'p');
    const gradeFilter = buildGradeFilter(request, company, grades || (grade ? [grade] : []), 'p');

    // Filtro de filial para e-commerce
    let ecommerceFilialFilter = '';
    const companyConfig = await resolveCompanyLive(company);
    if (companyConfig) {
      const filiais = companyConfig.filialFilters['inventory'] ?? [];
      const ecommerceFilials = companyConfig.ecommerceFilials ?? [];

      if (filial && filial !== VAREJO_VALUE) {
        request.input('ecommerceDetalheFilial', sql.VarChar, filial);
        ecommerceFilialFilter = `AND f.FILIAL = @ecommerceDetalheFilial`;
      } else if (filial === null) {
        // Todas as filiais (incluindo e-commerce)
        if (filiais.length > 0) {
          filiais.forEach((f, index) => {
            request.input(`ecommerceDetalheFilial${index}`, sql.VarChar, f);
          });
          const placeholders = filiais.map((_, i) => `@ecommerceDetalheFilial${i}`).join(', ');
          ecommerceFilialFilter = `AND f.FILIAL IN (${placeholders})`;
        }
      } else {
        // Apenas e-commerce quando filial é VAREJO ou undefined
        // (atuais + históricas com corte de EMISSAO).
        ecommerceFilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommerceDetalheFilial', {
          current: ecommerceFilials,
        });
      }
    }

    // Buscar e-commerce detalhado
    const query = `
      SELECT 
        f.EMISSAO AS data,
        f.NF_SAIDA AS nf,
        f.SERIE_NF AS serie,
        fp.PRODUTO AS produto,
        ISNULL(p.DESC_PRODUTO, '') AS descricao,
        ISNULL(fp.COR_PRODUTO, '') AS cor,
        ISNULL(c.DESC_COR, '') AS corDescricao,
        ISNULL(p.LINHA, '') AS linha,
        ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade,
        ISNULL(p.COLECAO, '') AS colecao,
        CAST(fp.QTDE AS FLOAT) AS quantidade,
        ${ecomFilialLbl} AS filial,
        ISNULL(fp.VALOR_LIQUIDO, 0) AS valorLiquido
      FROM FATURAMENTO f WITH (NOLOCK)
      JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
        ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(fp.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(fp.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, fp.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `fp.COR_PRODUTO`)}))
        WHERE f.EMISSAO >= @periodoStart
          AND f.EMISSAO < @periodoEnd
        AND f.NOTA_CANCELADA = 0
        AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
        AND CAST(fp.QTDE AS FLOAT) > 0
        ${ecommerceFilialFilter}
        ${categoriaFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      ORDER BY f.EMISSAO DESC, f.NF_SAIDA, fp.PRODUTO, fp.COR_PRODUTO
    `;

    const result = await request.query<{
      data: Date;
      nf: string;
      serie: string;
      produto: string;
      descricao: string;
      cor: string;
      corDescricao: string;
      linha: string | null;
      subgrupo: string | null;
      grade: string | null;
      colecao: string | null;
      quantidade: number | null;
      filial: string;
      valorLiquido: number | null;
    }>(query);

    // Montar resultado final
    return result.recordset.map(row => ({
      data: row.data,
      nf: row.nf || '',
      serie: row.serie || '',
      produto: row.produto || '',
      descricao: row.descricao || '',
      cor: row.cor || '',
      corDescricao: row.corDescricao || '',
      linha: row.linha || undefined,
      subgrupo: row.subgrupo || undefined,
      grade: row.grade || undefined,
      colecao: row.colecao || undefined,
      quantidade: Number(row.quantidade ?? 0),
      filial: row.filial || '',
      valorLiquido: Number(row.valorLiquido ?? 0),
    }));
  });
}

/**
 * Busca dados de vendas por categoria (varejo + e-commerce, mesma regra dos cards)
 * Inclui exclusionFilter igual aos KPIs para o total bater com o card "Vendas"
 */
export async function fetchVendasPorCategoria({
  company,
  filial,
  range,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
}: ControleEstoqueParams): Promise<VendasCategoriaData[]> {
  return withRequest(async (request) => {
    const { start: periodoStart, end: periodoEnd } = resolveRange(range);
    const companyConfig = await resolveCompanyLive(company);
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vp');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineVendasCat');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');
    const categoriaField = company === 'nerd' 
      ? 'ISNULL(p.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(p.LINHA, \'SEM LINHA\')';

    request.input('periodoStart', sql.DateTime, periodoStart);
    request.input('periodoEnd', sql.DateTime, periodoEnd);

    const query = `
      SELECT 
        ${categoriaField} AS categoria,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS vendas
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @periodoStart
        AND vp.DATA_VENDA < @periodoEnd
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}
      HAVING SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) > 0
      ORDER BY vendas DESC
    `;

    const result = await request.query<{
      categoria: string;
      vendas: number | null;
    }>(query);

    const vendasPorCategoria = new Map<string, number>();
    result.recordset.forEach(row => {
      const cat = row.categoria?.trim() || '';
      vendasPorCategoria.set(cat, Math.round(Number(row.vendas ?? 0)));
    });

    // E-commerce do período: mesma regra dos cards (ScarfMe quando "Todas as filiais")
    const shouldIncludeEcommerce = company === 'scarfme' && (filial === null || filial === undefined) && companyConfig && (companyConfig.ecommerceFilials?.length ?? 0) > 0;
    if (shouldIncludeEcommerce) {
      // Atuais + históricas com corte de EMISSAO (papel por período).
      const ecommerceVendasCatFilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommerceVendasCatFilial');
      const ecommerceQuery = `
        SELECT 
          ${categoriaField} AS categoria,
          SUM(CAST(fp.QTDE AS FLOAT)) AS vendas
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK) 
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
        WHERE f.EMISSAO >= @periodoStart
          AND f.EMISSAO < @periodoEnd
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND CAST(fp.QTDE AS FLOAT) > 0
          ${ecommerceVendasCatFilialFilter}
          ${grupoFilter}
          ${linhaFilter}
          ${colecaoFilter}
          ${subgrupoFilter}
          ${gradeFilter}
          ${exclusionFilter}
          ${nerdOnlyEletronicosFilter}
          AND ${categoriaField} <> ''
          AND ${categoriaField} <> 'SEM GRUPO'
          AND ${categoriaField} <> 'SEM LINHA'
          ${buildCategoriaExcludeNerd(company, categoriaField)}
        GROUP BY ${categoriaField}
      `;
      const ecommerceResult = await request.query<{ categoria: string; vendas: number | null }>(ecommerceQuery);
      ecommerceResult.recordset.forEach(row => {
        const cat = row.categoria?.trim() || '';
        const v = Math.round(Number(row.vendas ?? 0));
        vendasPorCategoria.set(cat, (vendasPorCategoria.get(cat) ?? 0) + v);
      });
    }

    return Array.from(vendasPorCategoria.entries())
      .map(([categoria, vendas]) => ({ categoria, vendas }))
      .sort((a, b) => b.vendas - a.vendas);
  });
}

/**
 * Busca vendas por categoria para Controle de Giro (com detalhes e usando período selecionado)
 * Inclui vendas de varejo e ecommerce
 */
export async function fetchVendasPorCategoriaGiro({
  company,
  filial,
  range,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
}: ControleEstoqueParams): Promise<Array<{
  categoria: string;
  vendas: number;
  vendasVarejo: number;
  vendasEcommerce: number;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
}>> {
  return withRequest(async (request) => {
    const { start: periodoStart, end: periodoEnd } = resolveRange(range);
    
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vp');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineGiro');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');
    const categoriaField = company === 'nerd' 
      ? 'ISNULL(p.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(p.LINHA, \'SEM LINHA\')';

    request.input('periodoStart', sql.DateTime, periodoStart);
    request.input('periodoEnd', sql.DateTime, periodoEnd);

    // Determinar se devemos mostrar detalhes (quando há filtros selecionados ou linhas para expandir)
    // Para SCARFME: mostrar subgrupos quando há linhas selecionadas (expansão)
    // Se há apenas linhas (expansão), mostrar apenas subgrupo (sem grade/coleção)
    // Se há outros filtros, mostrar todos os detalhes
    const apenasExpansaoSubgrupo = company === 'scarfme' && 
      (linhas && linhas.length > 0) && 
      !(colecoes && colecoes.length > 0) && 
      !(subgrupos && subgrupos.length > 0) && 
      !(grades && grades.length > 0);
    
    const mostrarDetalhes = (company === 'scarfme' && (
      (linhas && linhas.length > 0) || // Linhas selecionadas = expansão para subgrupos
      (colecoes && colecoes.length > 0) || 
      (subgrupos && subgrupos.length > 0) || 
      (grades && grades.length > 0)
    )) || (company === 'nerd' && (
      (subgrupos && subgrupos.length > 0) || 
      (grades && grades.length > 0) ||
      (colecoes && colecoes.length > 0)
    ));

    // Incluir campos detalhados
    // Se é apenas expansão de subgrupo, mostrar apenas subgrupo
    // Caso contrário, mostrar todos os detalhes
    const camposAdicionais = mostrarDetalhes
      ? (apenasExpansaoSubgrupo
          ? `, ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo`
          : (company === 'scarfme'
              ? `, ISNULL(p.LINHA, '') AS linha, ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo, ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade, ISNULL(p.COLECAO, '') AS colecao`
              : `, ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo, ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade, ISNULL(p.COLECAO, '') AS colecao`))
      : '';
    
    const groupByAdicional = mostrarDetalhes
      ? (apenasExpansaoSubgrupo
          ? `, ISNULL(p.SUBGRUPO_PRODUTO, '')`
          : (company === 'scarfme'
              ? `, ISNULL(p.LINHA, ''), ISNULL(p.SUBGRUPO_PRODUTO, ''), ISNULL(CONVERT(VARCHAR, p.GRADE), ''), ISNULL(p.COLECAO, '')`
              : `, ISNULL(p.SUBGRUPO_PRODUTO, ''), ISNULL(CONVERT(VARCHAR, p.GRADE), ''), ISNULL(p.COLECAO, '')`))
      : '';

    // Buscar vendas de varejo usando a tabela bruta LOJA_VENDA_PRODUTO
    // Seguindo a mesma lógica do exportar_todos_relatorios.py para garantir consistência
    // Ajustar o filtro de filial: buildVendasFilialFilter gera "vp.FILIAL" mas a tabela bruta não tem essa coluna
    // Precisamos usar "f.FILIAL" (nome da filial) após o JOIN com FILIAIS
    const vendasFilialFilterAjustado = vendasFilialFilter.replace(/vp\.FILIAL/g, 'f.FILIAL');
    
    const queryVarejo = `
      WITH VendasBase AS (
        SELECT 
          vp.TICKET,
          vp.CODIGO_FILIAL,
          vp.DATA_VENDA,
          vp.PRODUTO,
          vp.COR_PRODUTO,
          vp.TAMANHO,
          vp.QTDE,
          vp.QTDE_CANCELADA,
          f.FILIAL,
          p.GRUPO_PRODUTO,
          p.SUBGRUPO_PRODUTO,
          p.LINHA,
          p.COLECAO,
          p.GRADE,
          p.GRIFFE
        FROM LOJA_VENDA_PRODUTO vp WITH (NOLOCK)
        INNER JOIN LOJA_VENDA v WITH (NOLOCK)
          ON v.CODIGO_FILIAL = vp.CODIGO_FILIAL 
          AND v.TICKET = vp.TICKET
        LEFT JOIN FILIAIS f WITH (NOLOCK)
          ON f.COD_FILIAL = vp.CODIGO_FILIAL
        LEFT JOIN PRODUTOS p WITH (NOLOCK) 
          ON p.PRODUTO = vp.PRODUTO
        WHERE vp.DATA_VENDA >= @periodoStart
          AND vp.DATA_VENDA < @periodoEnd
          AND vp.QTDE > 0
          ${vendasFilialFilterAjustado}
          ${grupoFilter}
          ${linhaFilter}
          ${colecaoFilter}
          ${subgrupoFilter}
          ${gradeFilter}
          ${exclusionFilter}
          ${nerdOnlyEletronicosFilter}
      ),
      TrocasItem AS (
        SELECT 
          vt.TICKET,
          vt.CODIGO_FILIAL,
          vt.PRODUTO,
          vt.COR_PRODUTO,
          vt.TAMANHO,
          SUM(vt.QTDE) AS QTDE_TROCA
        FROM LOJA_VENDA_TROCA vt WITH (NOLOCK)
        WHERE vt.QTDE_CANCELADA = 0
        GROUP BY vt.TICKET, vt.CODIGO_FILIAL, vt.PRODUTO, vt.COR_PRODUTO, vt.TAMANHO
      ),
      VendasComNumero AS (
        SELECT 
          vb.*,
          ROW_NUMBER() OVER (
            PARTITION BY vb.TICKET, vb.CODIGO_FILIAL, vb.PRODUTO, vb.COR_PRODUTO, vb.TAMANHO
            ORDER BY vb.TICKET, vb.CODIGO_FILIAL, vb.PRODUTO, vb.COR_PRODUTO, vb.TAMANHO
          ) AS RN
        FROM VendasBase vb
      ),
      VendasComTrocas AS (
        SELECT 
          vcn.*,
          CASE WHEN vcn.RN = 1 THEN ISNULL(ti.QTDE_TROCA, 0) ELSE 0 END AS QTDE_TROCA
        FROM VendasComNumero vcn
        LEFT JOIN TrocasItem ti ON ti.TICKET = vcn.TICKET 
          AND ti.CODIGO_FILIAL = vcn.CODIGO_FILIAL
          AND ti.PRODUTO = vcn.PRODUTO
          AND ISNULL(ti.COR_PRODUTO, '') = ISNULL(vcn.COR_PRODUTO, '')
          AND ISNULL(ti.TAMANHO, 0) = ISNULL(vcn.TAMANHO, 0)
      )
      SELECT 
        ${company === 'nerd' ? 'ISNULL(vct.GRUPO_PRODUTO, \'SEM GRUPO\')' : 'ISNULL(vct.LINHA, \'SEM LINHA\')'} AS categoria${camposAdicionais.replace(/p\./g, 'vct.')},
        SUM(CASE 
          WHEN vct.QTDE_CANCELADA = 0 THEN (vct.QTDE - vct.QTDE_TROCA)
          ELSE 0 
        END) AS vendas
      FROM VendasComTrocas vct
      WHERE ${company === 'nerd' ? 'ISNULL(vct.GRUPO_PRODUTO, \'SEM GRUPO\')' : 'ISNULL(vct.LINHA, \'SEM LINHA\')'} <> ''
        AND ${company === 'nerd' ? 'ISNULL(vct.GRUPO_PRODUTO, \'SEM GRUPO\')' : 'ISNULL(vct.LINHA, \'SEM LINHA\')'} <> 'SEM GRUPO'
        AND ${company === 'nerd' ? 'ISNULL(vct.GRUPO_PRODUTO, \'SEM GRUPO\')' : 'ISNULL(vct.LINHA, \'SEM LINHA\')'} <> 'SEM LINHA'
        ${company === 'nerd' ? `AND LTRIM(RTRIM(ISNULL(vct.GRUPO_PRODUTO, 'SEM GRUPO'))) NOT IN ('BAG', 'ASSISTENCIA')` : ''}
        ${company === 'nerd' ? `AND UPPER(LTRIM(RTRIM(ISNULL(vct.LINHA, '')))) = 'ELETRONICOS'` : ''}
      GROUP BY ${company === 'nerd' ? 'ISNULL(vct.GRUPO_PRODUTO, \'SEM GRUPO\')' : 'ISNULL(vct.LINHA, \'SEM LINHA\')'}${groupByAdicional.replace(/p\./g, 'vct.')}
      HAVING SUM(CASE 
        WHEN vct.QTDE_CANCELADA = 0 THEN (vct.QTDE - vct.QTDE_TROCA)
        ELSE 0 
      END) > 0
    `;

    const resultVarejo = await request.query<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      vendas: number | null;
    }>(queryVarejo);

    // Criar filtro de filial para e-commerce com a mesma lógica usada em outras funções
    let ecommerceFilialFilter = '';
    if (company === 'scarfme') {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        const isScarfme = company === 'scarfme';
        const filiais = companyConfig.filialFilters['inventory'] ?? [];
        const ecommerceFilials = companyConfig.ecommerceFilials ?? [];

        // Se uma filial específica foi selecionada, usar apenas ela (se for e-commerce)
        if (filial && filial !== VAREJO_VALUE) {
          if (ecommerceFilials.includes(filial)) {
            request.input('ecommerceGiroFilial', sql.VarChar, filial);
            ecommerceFilialFilter = `AND f.FILIAL = @ecommerceGiroFilial`;
          } else {
            // Se a filial selecionada não é e-commerce, não incluir e-commerce
            ecommerceFilialFilter = `AND 1=0`; // Sempre falso
          }
        }
        // Para scarfme: se for "VAREJO", não incluir e-commerce
        else if (isScarfme && filial === VAREJO_VALUE) {
          ecommerceFilialFilter = `AND 1=0`; // Sempre falso
        }
        // Para scarfme: se for "Todas as filiais" (null), incluir todas as filiais de e-commerce
        else if (isScarfme && filial === null) {
          // Atuais + históricas com corte de EMISSAO (papel por período).
          ecommerceFilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommerceGiroFilial');
        }
      }
    }

    // Buscar vendas de ecommerce (apenas para ScarfMe quando aplicável)
    let resultEcommerce: { recordset: Array<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      vendas: number | null;
    }> } = { recordset: [] };

    if (company === 'scarfme' && ecommerceFilialFilter && !ecommerceFilialFilter.includes('1=0')) {
      const queryEcommerce = `
        SELECT 
          ${categoriaField} AS categoria${camposAdicionais},
          SUM(CAST(fp.QTDE AS FLOAT)) AS vendas
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK) 
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
        WHERE f.EMISSAO >= @periodoStart
          AND f.EMISSAO < @periodoEnd
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND CAST(fp.QTDE AS FLOAT) > 0
          ${ecommerceFilialFilter}
          ${grupoFilter}
          ${linhaFilter}
          ${colecaoFilter}
          ${subgrupoFilter}
          ${gradeFilter}
          ${exclusionFilter}
          ${nerdOnlyEletronicosFilter}
          AND ${categoriaField} <> ''
          AND ${categoriaField} <> 'SEM GRUPO'
          AND ${categoriaField} <> 'SEM LINHA'
          ${buildCategoriaExcludeNerd(company, categoriaField)}
        GROUP BY ${categoriaField}${groupByAdicional}
        HAVING SUM(CAST(fp.QTDE AS FLOAT)) > 0
      `;

      resultEcommerce = await request.query<{
        categoria: string;
        linha?: string;
        subgrupo?: string;
        grade?: string;
        colecao?: string;
        vendas: number | null;
      }>(queryEcommerce);
    }

    // Agregar vendas de varejo e ecommerce por categoria
    const vendasMap = new Map<string, {
      categoria: string;
      vendas: number;
      vendasVarejo: number;
      vendasEcommerce: number;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
    }>();

    // Adicionar vendas de varejo
    resultVarejo.recordset.forEach(row => {
      const categoria = row.categoria?.trim() || '';
      const linha = row.linha?.trim() || '';
      const subgrupo = row.subgrupo?.trim() || '';
      const grade = row.grade?.trim() || '';
      const colecao = row.colecao?.trim() || '';
      const chave = `${categoria}|${linha}|${subgrupo}|${grade}|${colecao}`;
      const vendas = Math.round(Number(row.vendas ?? 0));

      if (vendasMap.has(chave)) {
        const item = vendasMap.get(chave)!;
        item.vendasVarejo += vendas;
        item.vendas += vendas;
      } else {
        vendasMap.set(chave, {
          categoria,
          vendas,
          vendasVarejo: vendas,
          vendasEcommerce: 0,
          linha: linha || undefined,
          subgrupo: subgrupo || undefined,
          grade: grade || undefined,
          colecao: colecao || undefined,
        });
      }
    });

    // Adicionar vendas de ecommerce
    resultEcommerce.recordset.forEach(row => {
      const categoria = row.categoria?.trim() || '';
      const linha = row.linha?.trim() || '';
      const subgrupo = row.subgrupo?.trim() || '';
      const grade = row.grade?.trim() || '';
      const colecao = row.colecao?.trim() || '';
      const chave = `${categoria}|${linha}|${subgrupo}|${grade}|${colecao}`;
      const vendas = Math.round(Number(row.vendas ?? 0));

      if (vendasMap.has(chave)) {
        const item = vendasMap.get(chave)!;
        item.vendasEcommerce += vendas;
        item.vendas += vendas;
      } else {
        vendasMap.set(chave, {
          categoria,
          vendas,
          vendasVarejo: 0,
          vendasEcommerce: vendas,
          linha: linha || undefined,
          subgrupo: subgrupo || undefined,
          grade: grade || undefined,
          colecao: colecao || undefined,
        });
      }
    });

    // Converter mapa para array e ordenar por vendas (decrescente)
    return Array.from(vendasMap.values())
      .filter(item => item.vendas > 0)
      .sort((a, b) => b.vendas - a.vendas);
  });
}

/**
 * Busca previsões de vendas e estoque
 */
export async function fetchPrevisoesEstoque({
  company,
  filial,
  range,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
}: ControleEstoqueParams): Promise<PrevisaoEstoque[]> {
  return withRequest(async (request) => {
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonthNum = now.getMonth() + 1; // 1-12
    const currentMonth = {
      start: new Date(now.getFullYear(), now.getMonth(), 1),
      end: new Date(now.getFullYear(), now.getMonth() + 1, 1), // Início do próximo mês (exclusivo)
    };
    
    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vp');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');
    const categoriaField = company === 'nerd' 
      ? 'ISNULL(p.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(p.LINHA, \'SEM LINHA\')';

    // Determinar se devemos mostrar detalhes (quando há filtros selecionados)
    const mostrarDetalhes = company === 'scarfme' && (
      (linhas && linhas.length > 0) || 
      (colecoes && colecoes.length > 0) || 
      (subgrupos && subgrupos.length > 0) || 
      (grades && grades.length > 0)
    );

    // Se mostrar detalhes, incluir campos adicionais e agrupar por eles
    const camposAdicionais = mostrarDetalhes
      ? `, ISNULL(p.LINHA, '') AS linha, ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo, ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade, ISNULL(p.COLECAO, '') AS colecao`
      : '';
    
    const groupByAdicional = mostrarDetalhes
      ? `, ISNULL(p.LINHA, ''), ISNULL(p.SUBGRUPO_PRODUTO, ''), ISNULL(CONVERT(VARCHAR, p.GRADE), ''), ISNULL(p.COLECAO, '')`
      : '';

    // Campos adicionais para queries de vendas (mesmo que camposAdicionais, mas para queries de vendas)
    const camposVendasAdicionais = camposAdicionais;
    const groupByVendasAdicional = groupByAdicional;

    // Estoque por categoria (com detalhes se necessário)
    const estoqueQuery = `
      SELECT 
        ${categoriaField} AS categoria
        ${camposAdicionais},
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS estoqueAtual
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      WHERE 1=1
        ${estoqueFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${nerdOnlyEletronicosFilter}
        AND e.ESTOQUE > 0
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}${groupByAdicional}
      HAVING SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) > 0
    `;

    const estoqueResult = await request.query<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      estoqueAtual: number | null;
    }>(estoqueQuery);

    // Resolver período do range selecionado
    const { start: periodoStart, end: periodoEnd } = resolveRange(range);
    
    // Buscar vendas reais do período selecionado para calcular vendaTotal
    const vendasPeriodoQuery = `
      SELECT 
        ${categoriaField} AS categoria
        ${camposVendasAdicionais},
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS vendas
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @periodoStart
        AND vp.DATA_VENDA < @periodoEnd
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${nerdOnlyEletronicosFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}${groupByVendasAdicional}
    `;

    request.input('periodoStart', sql.DateTime, periodoStart);
    request.input('periodoEnd', sql.DateTime, periodoEnd);

    const vendasPeriodoResult = await request.query<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      vendas: number | null;
    }>(vendasPeriodoQuery);

    // Agrupar vendas totais por categoria (varejo)
    const vendasPorCategoria = new Map<string, number>();
    vendasPeriodoResult.recordset.forEach(row => {
      const categoria = row.categoria?.trim() || '';
      // SEMPRE usar chave detalhada para manter consistência
      const chaveCategoria = `${categoria}|${row.linha?.trim() || ''}|${row.subgrupo?.trim() || ''}|${row.grade?.trim() || ''}|${row.colecao?.trim() || ''}`;
      const vendas = Number(row.vendas ?? 0);
      vendasPorCategoria.set(chaveCategoria, (vendasPorCategoria.get(chaveCategoria) || 0) + vendas);
    });

    // Buscar vendas de e-commerce do período (apenas para ScarfMe)
    let ecommercePeriodoResult: { recordset: Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; vendas: number | null }> } = { recordset: [] };
    if (company === 'scarfme') {
      // Criar filtro de filial para e-commerce que inclua todas as filiais de e-commerce
      let ecommercePeriodoFilialFilter = '';
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        // Atuais + históricas com corte de EMISSAO (papel por período).
        ecommercePeriodoFilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommercePeriodoFilial');
      }

      const ecommercePeriodoQuery = `
        SELECT
          ${categoriaField} AS categoria
          ${camposVendasAdicionais},
          SUM(CAST(fp.QTDE AS FLOAT)) AS vendas
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK) 
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
        WHERE f.EMISSAO >= @periodoStart
          AND f.EMISSAO < @periodoEnd
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND CAST(fp.QTDE AS FLOAT) > 0
          ${ecommercePeriodoFilialFilter}
          ${grupoFilter}
          ${linhaFilter}
          ${colecaoFilter}
          ${subgrupoFilter}
          ${gradeFilter}
          ${nerdOnlyEletronicosFilter}
          AND ${categoriaField} <> ''
          AND ${categoriaField} <> 'SEM GRUPO'
          AND ${categoriaField} <> 'SEM LINHA'
          ${buildCategoriaExcludeNerd(company, categoriaField)}
        GROUP BY ${categoriaField}${groupByVendasAdicional}
      `;

      ecommercePeriodoResult = await request.query<{
        categoria: string;
        linha?: string;
        subgrupo?: string;
        grade?: string;
        colecao?: string;
        vendas: number | null;
      }>(ecommercePeriodoQuery);

      // Adicionar vendas de e-commerce às vendas totais
      ecommercePeriodoResult.recordset.forEach(row => {
        const categoria = row.categoria?.trim() || '';
        // SEMPRE usar chave detalhada para manter consistência
        const chaveCategoria = `${categoria}|${row.linha?.trim() || ''}|${row.subgrupo?.trim() || ''}|${row.grade?.trim() || ''}|${row.colecao?.trim() || ''}`;
        const vendas = Number(row.vendas ?? 0);
        vendasPorCategoria.set(chaveCategoria, (vendasPorCategoria.get(chaveCategoria) || 0) + vendas);
      });
    }

    // Buscar vendas do mês atual até hoje para calcular projeção
    // Projeção = (vendas até hoje / dias corridos) × total de dias do mês
    const hoje = new Date(now.getTime());
    hoje.setHours(23, 59, 59, 999); // Fim do dia de hoje

    // Buscar vendas do mês atual até hoje
    const vendasMensaisQuery = `
      SELECT 
        ${categoriaField} AS categoria
        ${camposVendasAdicionais},
        YEAR(vp.DATA_VENDA) AS ano,
        MONTH(vp.DATA_VENDA) AS mes,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS vendas
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @currentMonthStart
        AND vp.DATA_VENDA <= @hoje
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}${groupByVendasAdicional}, YEAR(vp.DATA_VENDA), MONTH(vp.DATA_VENDA)
    `;

    request.input('currentMonthStart', sql.DateTime, currentMonth.start);
    request.input('hoje', sql.DateTime, hoje);

    const vendasMensaisResult = await request.query<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      ano: number;
      mes: number;
      vendas: number | null;
    }>(vendasMensaisQuery);

    // Agrupar vendas por categoria e mês (usar chave composta quando mostrarDetalhes)
    // Usar chave ano-mês para garantir que pegamos os últimos 3 meses completos
    const vendasPorCategoriaMes = new Map<string, Map<string, number>>();
    vendasMensaisResult.recordset.forEach(row => {
      const categoria = row.categoria?.trim() || '';
      // Se mostrarDetalhes, criar chave composta incluindo os campos adicionais
      // SEMPRE usar chave detalhada
      const chaveCategoria = `${categoria}|${row.linha?.trim() || ''}|${row.subgrupo?.trim() || ''}|${row.grade?.trim() || ''}|${row.colecao?.trim() || ''}`;
      const chaveAnoMes = `${row.ano}-${row.mes}`;
      const vendas = Number(row.vendas ?? 0);
      
      if (!vendasPorCategoriaMes.has(chaveCategoria)) {
        vendasPorCategoriaMes.set(chaveCategoria, new Map());
      }
      vendasPorCategoriaMes.get(chaveCategoria)!.set(chaveAnoMes, vendas);
    });

    // Processar resultados conforme lógica do Python
    const previsoes: PrevisaoEstoque[] = estoqueResult.recordset.map(row => {
      const categoria = row.categoria?.trim() || '';
      const estoqueAtual = Number(row.estoqueAtual ?? 0);
      
      // Campos detalhados (quando mostrarDetalhes é true)
      const linha = mostrarDetalhes ? (row.linha?.trim() || '') : undefined;
      const subgrupo = mostrarDetalhes ? (row.subgrupo?.trim() || '') : undefined;
      const grade = mostrarDetalhes ? (row.grade?.trim() || '') : undefined;
      const colecao = mostrarDetalhes ? (row.colecao?.trim() || '') : undefined;

      // Criar chave para buscar vendas (SEMPRE usar chave detalhada para manter consistência)
      const chaveCategoria = `${categoria}|${linha || ''}|${subgrupo || ''}|${grade || ''}|${colecao || ''}`;
      
      // Buscar vendas totais do período selecionado
      const vendaTotal = Number(vendasPorCategoria.get(chaveCategoria) || 0);
      
      // Buscar vendas do mês atual até hoje para calcular projeção
      // Projeção = (vendas até hoje / dias corridos) × total de dias do mês
      const chaveMesAtual = `${currentYear}-${currentMonthNum}`;
      const vendasMeses = vendasPorCategoriaMes.get(chaveCategoria);
      const vendasAteHoje = vendasMeses?.get(chaveMesAtual) || 0;
      
      // Calcular dias corridos do mês até hoje
      const diasCorridos = now.getDate(); // Dia do mês (1-31)
      
      // Calcular total de dias do mês
      const totalDiasMes = new Date(currentYear, currentMonthNum, 0).getDate(); // Último dia do mês
      
      // Calcular Projeção Mensal = (vendas até hoje / dias corridos) × total de dias do mês
      const projecaoMensal = diasCorridos > 0
        ? Math.round((vendasAteHoje / diasCorridos) * totalDiasMes)
        : 0;

      // Calcular Projeção Ano = Projeção Mensal × meses restantes
      const mesesRestantes = Math.max(0, 12 - currentMonthNum + 1);
      const projecaoAnual = Math.round(projecaoMensal * mesesRestantes);

      // Calcular Estoque Final Mês = Estoque - Projeção Mensal
      const prevFimMes = Math.round(estoqueAtual - projecaoMensal);

      // Calcular Estoque Final Ano = Estoque - Projeção Ano
      const prevFimAno = Math.round(estoqueAtual - projecaoAnual);

      // Calcular Dias de Estoque = (Estoque / Projeção Mensal) × total de dias do mês
      // Isso calcula quantos dias o estoque atual durará baseado na projeção de vendas mensal
      // Exemplo: Se temos 100 unidades e a projeção mensal é 50 unidades (em 31 dias),
      // então temos 2 meses de estoque = 2 × 31 = 62 dias
      const diasEstoque = projecaoMensal > 0
        ? Math.round((estoqueAtual / projecaoMensal) * totalDiasMes)
        : 999;

      return {
        categoria,
        estoqueAtual: Math.round(estoqueAtual),
        vendaTotal: Math.round(vendaTotal || 0),
        duracao: diasEstoque,
        prevFimMes,
        prevFimAno,
      };
    });

    return previsoes.sort((a, b) => b.estoqueAtual - a.estoqueAtual);
  });
}

/**
 * Interface para detalhes de variação de produto
 */
export interface ProdutoVariacaoDetalhes {
  produto: string;
  descricao: string;
  linha: string;
  subgrupo: string;
  grade: string;
  colecao: string;
  cor: string;
  estoque: number;
  preco: number;
  custoUnitario: number;
  custoTotal: number;
  vendasTotais: number;
}

/**
 * Interface para resumo de detalhes do produto
 */
export interface ProdutoDetalhesResumo {
  totalItens: number;
  estoqueTotal: number;
  custoTotal: number;
  vendasTotais: number;
}

/**
 * Interface para resposta completa de detalhes do produto
 */
export interface ProdutoDetalhesCompleto {
  nomeProduto: string;
  resumo: ProdutoDetalhesResumo;
  variacoes: ProdutoVariacaoDetalhes[];
}

/**
 * Parâmetros para buscar detalhes de um produto
 */
export interface ProdutoDetalhesParams {
  company?: string;
  filial?: string | null;
  produtoNome?: string;
  linha?: string;
  grupo?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  cor?: string;
  /** Quando informado (ex: giro ativo), usa este período para vendas e retorna só variações que venderam no período */
  startDate?: Date;
  endDate?: Date;
  filtrarApenasComVendas?: boolean;
  /** Faixa de giro em dias (30, 60, 90, …). Quando > 30, exclui produtos que venderam em [0, diasInicio] (faixas disjuntas). */
  giroDias?: number;
  /** Quando presente (ex: do cache/sessionStorage do giro), filtra por estes códigos e pula toda a lógica de giro (CTE/EXISTS/NOT EXISTS). */
  produtosPermitidos?: string[];
  /** Termos da busca (ex.: SKU, trecho do nome ou grade), combinados com OR. */
  buscaItens?: string[];
  /** Incluir linhas cuja soma de estoque nas filiais visíveis é zero. */
  mostrarZerados?: boolean;
  /** Incluir linhas cuja soma de estoque nas filiais visíveis é negativa. */
  mostrarNegativos?: boolean;
}

/**
 * Busca detalhes de um produto específico com todas as suas variações
 */
export async function fetchProdutoDetalhes({
  company,
  filial,
  produtoNome,
  linha,
  grupo,
  subgrupo,
  grade,
  colecao,
  startDate: startDateParam,
  endDate: endDateParam,
  filtrarApenasComVendas = false,
  giroDias: giroDiasParam,
  produtosPermitidos: produtosPermitidosParam,
}: ProdutoDetalhesParams): Promise<ProdutoDetalhesCompleto> {
  return withRequest(async (request) => {
    const useProdutosPermitidos = Array.isArray(produtosPermitidosParam) && produtosPermitidosParam.length > 0;
    const now = new Date();
    const currentMonth = {
      start: new Date(now.getFullYear(), now.getMonth(), 1),
      end: new Date(now.getFullYear(), now.getMonth() + 1, 1),
    };
    const startDate = startDateParam ?? currentMonth.start;
    const endDate = endDateParam ?? currentMonth.end;

    request.input('startDate', sql.DateTime, startDate);
    request.input('endDate', sql.DateTime, endDate);

    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vp');
    
    // Construir filtros baseados nos parâmetros
    // Criar filtros separados para estoque (alias 'e') e vendas (alias 'vp')
    let produtoFilterEstoque = '';
    let produtoFilterVendas = '';
    
    // PRIORIDADE 1: Se produtoNome for fornecido, filtrar diretamente pelo código do produto
    if (produtoNome) {
      const produtoNormalizado = produtoNome.trim().replace(/\s+/g, '');
      request.input('produtoCodigoEstoque', sql.VarChar, produtoNormalizado);
      request.input('produtoCodigoVendas', sql.VarChar, produtoNormalizado);
      produtoFilterEstoque = `AND LTRIM(RTRIM(e.PRODUTO)) = @produtoCodigoEstoque`;
      produtoFilterVendas = `AND LTRIM(RTRIM(vp.PRODUTO)) = @produtoCodigoVendas`;
    } else {
      // Se não houver produtoNome, usar filtros por categoria (grupo/linha)
      // Para NERD: usar grupo, para SCARFME: usar linha
      if (company === 'nerd' && grupo) {
        request.input('grupoFiltro', sql.VarChar, grupo.toUpperCase().trim());
        produtoFilterEstoque = `AND UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, '')))) = @grupoFiltro`;
        produtoFilterVendas = `AND UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, '')))) = @grupoFiltro`;
      } else if (linha) {
        // SCARFME: Se linha for fornecida, usar ela
        request.input('linhaFiltro', sql.VarChar, linha.toUpperCase().trim());
        produtoFilterEstoque = `AND UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) = @linhaFiltro`;
        produtoFilterVendas = `AND UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) = @linhaFiltro`;
      }
    }
    
    // Filtros adicionais (subgrupo, grade, colecao) - aplicar em ambos os filtros
    if (subgrupo) {
      request.input('subgrupo', sql.VarChar, subgrupo.toUpperCase().trim());
      produtoFilterEstoque += ` AND UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, '')))) = @subgrupo`;
      produtoFilterVendas += ` AND UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, '')))) = @subgrupo`;
    }
    
    if (grade) {
      request.input('grade', sql.VarChar, grade.toUpperCase().trim());
      produtoFilterEstoque += ` AND UPPER(LTRIM(RTRIM(CONVERT(VARCHAR, p.GRADE)))) = @grade`;
      produtoFilterVendas += ` AND UPPER(LTRIM(RTRIM(CONVERT(VARCHAR, p.GRADE)))) = @grade`;
    }
    
    if (colecao) {
      request.input('colecao', sql.VarChar, colecao.toUpperCase().trim());
      produtoFilterEstoque += ` AND UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, '')))) = @colecao`;
      produtoFilterVendas += ` AND UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, '')))) = @colecao`;
    }
    
    // Para NERD, também aplicar filtro de grupo se fornecido (para garantir que está no grupo correto)
    if (produtoNome && company === 'nerd' && grupo) {
      request.input('grupoFiltro', sql.VarChar, grupo.toUpperCase().trim());
      produtoFilterEstoque += ` AND UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, '')))) = @grupoFiltro`;
      produtoFilterVendas += ` AND UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, '')))) = @grupoFiltro`;
    }

    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

    // Quando produtosPermitidos vem do cache/sessionStorage do giro: filtra por (PRODUTO, COR) — formato "produto|cor" ou só "produto".
    let produtoFilterPermitidos = '';
    if (useProdutosPermitidos && produtosPermitidosParam) {
      const pares = produtosPermitidosParam.slice(0, 2000).map((s) => {
        const t = String(s).trim();
        const i = t.indexOf('|');
        return i >= 0 ? [t.slice(0, i), t.slice(i + 1)] as [string, string] : [t, ''] as [string, string];
      });
      const orClauses = pares.map(([prod, cor], i) => {
        request.input(`permP${i}`, sql.VarChar, prod);
        request.input(`permC${i}`, sql.VarChar, cor);
        return `(LTRIM(RTRIM(e.PRODUTO)) = @permP${i} AND ISNULL(LTRIM(RTRIM(e.COR_PRODUTO)), '') = @permC${i})`;
      });
      if (orClauses.length > 0) {
        produtoFilterPermitidos = ` AND (${orClauses.join(' OR ')})`;
      }
    }

    // Detalhe por categoria + giro: limiar acumulado — sem venda nos últimos X dias (ou nunca vendeu).
    // Ignorado quando useProdutosPermitidos (detalhado usa lista do cache).
    const detalheCategoriaComGiro = !useProdutosPermitidos && (filtrarApenasComVendas || (startDateParam != null && endDateParam != null)) && company === 'nerd' && grupo && !subgrupo && !grade && !colecao;
    let filtroGiroNaQueryDetalhe = '';
    if (detalheCategoriaComGiro && typeof giroDiasParam === 'number' && company) {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        const todasFiliaisVenda = new Set([
          ...(companyConfig.filialFilters['sales'] ?? []),
          ...(companyConfig.ecommerceFilials ?? []),
        ]);
        if (todasFiliaisVenda.size > 0) {
          const arr = Array.from(todasFiliaisVenda);
          arr.forEach((f, i) => request.input(`varGiroFilial${i}`, sql.VarChar, f));
          const ph = arr.map((_, i) => `@varGiroFilial${i}`).join(', ');
          request.input('giroDiasDetalhe', sql.Int, giroDiasParam);
          filtroGiroNaQueryDetalhe = ` AND NOT EXISTS (
              SELECT 1 FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
              WHERE vp.PRODUTO = e.PRODUTO
                AND ISNULL(vp.COR_PRODUTO, '') = ISNULL(e.COR_PRODUTO, '')
                AND vp.QTDE > 0
                AND vp.DATA_VENDA >= DATEADD(DAY, -@giroDiasDetalhe, CAST(GETDATE() AS DATE))
                AND vp.DATA_VENDA < DATEADD(DAY, 1, CAST(GETDATE() AS DATE))
                AND vp.FILIAL IN (${ph})
            )`;
        }
      }
    }

    const categoriaFieldDetalhe = company === 'nerd' ? 'ISNULL(p.GRUPO_PRODUTO, \'SEM GRUPO\')' : '';
    const excludeNerdDetalhe = company === 'nerd' ? buildCategoriaExcludeNerd(company, categoriaFieldDetalhe) : '';

    const variacoesFromJoin = `FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(e.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(e.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, e.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `e.COR_PRODUTO`)}))`;
    const variacoesGiroFilter = filtroGiroNaQueryDetalhe;
    const variacoesQuery = `
      SELECT
        e.PRODUTO AS produto,
        ISNULL(p.DESC_PRODUTO, '') AS descricao,
        ${company === 'nerd' ? 'ISNULL(p.GRUPO_PRODUTO, \'\') AS linha,' : 'ISNULL(p.LINHA, \'\') AS linha,'}
        ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade,
        ISNULL(p.COLECAO, '') AS colecao,
        ISNULL(COALESCE(c.DESC_COR, e.COR_PRODUTO), '') AS cor,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS estoque,
        ISNULL(COALESCE(p.PRECO_REPOSICAO_1, p.PRECO_A_VISTA_REPOSICAO_1, p.REVENDA), 0) AS preco,
        ISNULL(p.CUSTO_REPOSICAO1, 0) AS custoUnitario,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE * ISNULL(p.CUSTO_REPOSICAO1, 0) ELSE 0 END) AS custoTotal
      ${variacoesFromJoin}
      WHERE 1=1
        ${estoqueFilialFilter}
        ${useProdutosPermitidos ? produtoFilterPermitidos : produtoFilterEstoque}
        ${nerdOnlyEletronicosFilter}
        AND e.ESTOQUE > 0
        ${company === 'nerd' ? `AND ISNULL(p.GRUPO_PRODUTO, '') <> ''` : `AND ISNULL(p.LINHA, '') <> ''`}
        ${excludeNerdDetalhe}
        ${variacoesGiroFilter}
      GROUP BY 
        e.PRODUTO,
        p.DESC_PRODUTO,
        ${company === 'nerd' ? 'p.GRUPO_PRODUTO,' : 'p.LINHA,'}
        p.SUBGRUPO_PRODUTO,
        p.GRADE,
        p.COLECAO,
        COALESCE(c.DESC_COR, e.COR_PRODUTO),
        p.CUSTO_REPOSICAO1,
        p.PRECO_REPOSICAO_1,
        p.PRECO_A_VISTA_REPOSICAO_1,
        p.REVENDA
      HAVING SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) > 0
      ORDER BY SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) DESC, e.PRODUTO, COALESCE(c.DESC_COR, e.COR_PRODUTO)
    `;

    const variacoesResult = await request.query<{
      produto: string;
      descricao: string;
      linha: string;
      subgrupo: string;
      grade: string;
      colecao: string;
      cor: string;
      estoque: number | null;
      preco: number | null;
      custoUnitario: number | null;
      custoTotal: number | null;
    }>(variacoesQuery);

    // Buscar vendas acumuladas por produto e cor
    const vendasQuery = `
      SELECT 
        vp.PRODUTO AS produto,
        ISNULL(COALESCE(c.DESC_COR, vp.DESC_COR_PRODUTO), '') AS cor,
        SUM(CASE WHEN vp.QTDE_CANCELADA > 0 THEN 0 ELSE vp.QTDE END) AS vendasTotais
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(vp.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(vp.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, vp.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `vp.COR_PRODUTO`)}))
      WHERE vp.DATA_VENDA >= @startDate
        AND vp.DATA_VENDA < @endDate
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${produtoFilterVendas}
        ${nerdOnlyEletronicosFilter}
        ${company === 'nerd' ? `AND ISNULL(p.GRUPO_PRODUTO, '') <> ''` : `AND ISNULL(p.LINHA, '') <> ''`}
      GROUP BY 
        vp.PRODUTO,
        COALESCE(c.DESC_COR, vp.DESC_COR_PRODUTO)
    `;

    const vendasResult = await request.query<{
      produto: string;
      cor: string;
      vendasTotais: number | null;
    }>(vendasQuery);

    // Criar mapa de vendas: chave = produto|cor
    const vendasMap = new Map<string, number>();
    vendasResult.recordset.forEach((row) => {
      const key = `${row.produto?.trim() || ''}|${row.cor?.trim() || ''}`;
      vendasMap.set(key, Math.round(Number(row.vendasTotais ?? 0)));
    });

    let variacoes: ProdutoVariacaoDetalhes[] = variacoesResult.recordset.map((row) => {
      const key = `${row.produto?.trim() || ''}|${row.cor?.trim() || ''}`;
      const vendas = vendasMap.get(key) || 0;

      return {
        produto: row.produto?.trim() || '',
        descricao: row.descricao?.trim() || '',
        linha: row.linha?.trim() || '',
        subgrupo: row.subgrupo?.trim() || '',
        grade: row.grade?.trim() || '',
        colecao: row.colecao?.trim() || '',
        cor: row.cor?.trim() || '',
        estoque: Math.round(Number(row.estoque ?? 0)),
        preco: Number(row.preco ?? 0),
        custoUnitario: Number(row.custoUnitario ?? 0),
        custoTotal: Number(row.custoTotal ?? 0),
        vendasTotais: vendas,
      };
    });

    // Giro ativo e NÃO é detalhe por categoria: filtrar em JS (só itens que venderam). Quando é detalhe por categoria, a query já aplicou o EXISTS.
    if ((filtrarApenasComVendas || (startDateParam != null && endDateParam != null)) && !detalheCategoriaComGiro) {
      const produtosComVenda = new Set<string>();
      vendasResult.recordset.forEach((row) => {
        const p = row.produto?.trim();
        if (p) produtosComVenda.add(p);
      });
      variacoes = variacoes.filter((v) => produtosComVenda.has(v.produto));
    }

    // Resumo: sempre soma das variações (quando detalhe categoria+giro, a query já é a mesma do card, então o total bate).
    const totalItens = variacoes.length;
    const estoqueTotal = variacoes.reduce((sum, v) => sum + v.estoque, 0);
    const custoTotal = variacoes.reduce((sum, v) => sum + v.custoTotal, 0);
    const vendasTotais = variacoes.reduce((sum, v) => sum + v.vendasTotais, 0);

    // Determinar nome do produto (usar linha/grupo se disponível, senão usar produtoNome ou linha/grupo do parâmetro)
    const nomeProduto = variacoes.length > 0 
      ? variacoes[0].linha || (company === 'nerd' ? grupo : linha) || produtoNome || 'Produto'
      : (company === 'nerd' ? grupo : linha) || produtoNome || 'Produto';

    return {
      nomeProduto,
      resumo: {
        totalItens,
        estoqueTotal,
        custoTotal,
        vendasTotais,
      },
      variacoes,
    };
  });
}

/**
 * Interface para detalhes de variação de produto por filial
 */
export interface ProdutoVariacaoDetalhesPorFilial {
  produto: string;
  descricao: string;
  linha: string;
  subgrupo: string;
  grade: string;
  colecao: string;
  cor: string;
  filial: string;
  estoque: number;
  preco: number;
  custoUnitario: number;
  custoTotal: number;
  vendasTotais: number;
  /**
   * Estoque quebrado por tamanho da grade, alinhado a `tamanhosPorGrade[grade]`.
   * Só vem preenchido nas grades de tamanho P/M/G — nas demais é `null` e a linha
   * continua sendo só o agrupado. Soma sempre igual a `estoque`.
   */
  estoquePorTamanho: number[] | null;
}

/**
 * Interface para resumo de detalhes do produto por filial
 */
export interface ProdutoDetalhesResumoPorFilial {
  totalFiliais: number;
  estoqueTotal: number;
  custoTotal: number;
  vendasTotais: number;
}

/**
 * Interface para resposta completa de detalhes do produto por filial
 */
export interface ProdutoDetalhesCompletoPorFilial {
  nomeProduto: string;
  resumo: ProdutoDetalhesResumoPorFilial;
  variacoes: ProdutoVariacaoDetalhesPorFilial[];
  /** Rótulos dos tamanhos de cada grade quebrada por tamanho (hoje só `{"P/M/G": ["P","M","G"]}`). */
  tamanhosPorGrade: Record<string, string[]>;
}

/**
 * Grades cujos tamanhos são exatamente P, M e G — as únicas que a Estoque Consulta
 * quebra em linhas por tamanho, por decisão do dono.
 *
 * O casamento é pelos RÓTULOS de `PRODUTOS_TAMANHOS`, não pelo nome da grade: hoje a
 * única que qualifica se chama mesmo "P/M/G" (824 produtos), mas um cadastro novo
 * escrito de outro jeito continua entrando sozinho. As posições da grade valem em todo
 * o Linx (`ESTOQUE_PRODUTOS.ES1..ES48`) — aqui 1=P, 2=M, 3=G.
 */
async function fetchGradesPMG(request: sql.Request | RequestLike): Promise<Map<string, string[]>> {
  const vazios = Array.from(
    { length: 45 },
    (_, i) => `LTRIM(RTRIM(ISNULL(CAST(TAMANHO_${i + 4} AS VARCHAR(20)), ''))) = ''`
  ).join(' AND ');

  const result = await request.query<{ grade: string }>(`
    SELECT LTRIM(RTRIM(CONVERT(VARCHAR, GRADE))) AS grade
    FROM PRODUTOS_TAMANHOS WITH (NOLOCK)
    WHERE UPPER(LTRIM(RTRIM(ISNULL(CAST(TAMANHO_1 AS VARCHAR(20)), '')))) = 'P'
      AND UPPER(LTRIM(RTRIM(ISNULL(CAST(TAMANHO_2 AS VARCHAR(20)), '')))) = 'M'
      AND UPPER(LTRIM(RTRIM(ISNULL(CAST(TAMANHO_3 AS VARCHAR(20)), '')))) = 'G'
      AND ${vazios}
  `);

  const map = new Map<string, string[]>();
  for (const row of result.recordset) {
    const grade = (row.grade ?? '').trim();
    if (grade) map.set(grade.toUpperCase(), ['P', 'M', 'G']);
  }
  return map;
}

/**
 * Busca detalhes de um produto específico com todas as suas variações por filial
 */
/** Filtro de dimensão: um valor, vários (multi-select) ou nada. */
export type FiltroValor = string | string[] | undefined | null;

/** Normaliza para lista UPPER/trim, sem vazios nem repetidos. */
function toFiltroValores(value: FiltroValor): string[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return Array.from(new Set(list.map((v) => String(v).trim().toUpperCase()).filter(Boolean)));
}

/** ` AND expr IN (@p0, @p1…)` com parâmetros tipados; '' quando não há valor. */
function bindInFiltro(
  request: sql.Request | RequestLike,
  prefix: string,
  expr: string,
  valores: string[],
): string {
  if (valores.length === 0) return '';
  const names = valores.map((valor, i) => {
    request.input(`${prefix}${i}`, sql.VarChar, valor);
    return `@${prefix}${i}`;
  });
  return ` AND ${expr} IN (${names.join(', ')})`;
}

export type ProdutoDetalhesPorFilialParams = Omit<
  ProdutoDetalhesParams,
  'linha' | 'grupo' | 'subgrupo' | 'grade' | 'colecao' | 'cor'
> & {
  linha?: FiltroValor;
  grupo?: FiltroValor;
  subgrupo?: FiltroValor;
  grade?: FiltroValor;
  colecao?: FiltroValor;
  cor?: FiltroValor;
};

export async function fetchProdutoDetalhesPorFilial({
  company,
  filial,
  produtoNome,
  linha,
  grupo,
  subgrupo,
  grade,
  colecao,
  cor,
  produtosPermitidos: produtosPermitidosParam,
  buscaItens: buscaItensParam,
  mostrarZerados = false,
  mostrarNegativos = false,
}: ProdutoDetalhesPorFilialParams): Promise<ProdutoDetalhesCompletoPorFilial> {
  return withRequest(async (request) => {
    // Filtros de dimensão aceitam vários valores (multi-select da Estoque Consulta): viram IN.
    const categoriaValores = toFiltroValores(company === 'nerd' ? grupo : linha);
    const categoriaExpr =
      company === 'nerd'
        ? `UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))))`
        : `UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, ''))))`;
    const subgrupoValores = toFiltroValores(subgrupo);
    const gradeValores = toFiltroValores(grade);
    const colecaoValores = toFiltroValores(colecao);
    // Cor compara sem espaço nenhum dos dois lados (cadastro tem espaço duplo solto).
    const corValores = toFiltroValores(cor).map((c) => c.replace(/\s+/g, ''));
    const useProdutosPermitidos = Array.isArray(produtosPermitidosParam) && produtosPermitidosParam.length > 0;
    const buscaItens = (buscaItensParam ?? [])
      .map((t) => String(t).trim())
      .filter(Boolean)
      .slice(0, 30);

    const now = new Date();
    const currentMonth = {
      start: new Date(now.getFullYear(), now.getMonth(), 1),
      end: new Date(now.getFullYear(), now.getMonth() + 1, 1),
    };

    request.input('startDate', sql.DateTime, currentMonth.start);
    request.input('endDate', sql.DateTime, currentMonth.end);

    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vp');

    let produtoFilter = '';

    if (!useProdutosPermitidos && buscaItens.length > 0) {
      const orParts: string[] = [];
      // Resolve barcodes upfront — single indexed lookup, avoids correlated EXISTS per row
      const barcodeTokens = buscaItens.map((t) => t.trim()).filter(Boolean);
      barcodeTokens.forEach((bc, i) => request.input(`bc${i}`, sql.VarChar, bc));
      const bcPlaceholders = barcodeTokens.map((_, i) => `@bc${i}`).join(', ');
      const bcResult = await request.query<{ codigoBarra: string; produto: string; corProduto: string }>(`
        SELECT LTRIM(RTRIM(CODIGO_BARRA)) AS codigoBarra,
               LTRIM(RTRIM(PRODUTO))      AS produto,
               ISNULL(LTRIM(RTRIM(COR_PRODUTO)), '') AS corProduto
        FROM PRODUTOS_BARRA WITH (NOLOCK)
        WHERE LTRIM(RTRIM(CODIGO_BARRA)) IN (${bcPlaceholders})
      `);
      const resolvedBarcodes = new Map<string, { produto: string; corProduto: string }>();
      for (const row of bcResult.recordset) {
        resolvedBarcodes.set(row.codigoBarra, { produto: row.produto, corProduto: row.corProduto });
      }

      buscaItens.forEach((token, i) => {
        const norm = token.toUpperCase().replace(/\s+/g, '');
        const like = `%${token.toUpperCase()}%`;
        const resolved = resolvedBarcodes.get(token.trim());
        request.input(`buscaNorm${i}`, sql.VarChar, norm);
        request.input(`buscaLike${i}`, sql.VarChar, like);

        if (resolved) {
          request.input(`bcProd${i}`, sql.VarChar, resolved.produto);
          request.input(`bcCor${i}`, sql.VarChar, resolved.corProduto);
          orParts.push(`(
            LTRIM(RTRIM(e.PRODUTO)) = @bcProd${i}
            AND ISNULL(LTRIM(RTRIM(e.COR_PRODUTO)), '') = @bcCor${i}
          )`);
        } else {
          orParts.push(`(
            UPPER(REPLACE(LTRIM(RTRIM(e.PRODUTO)), ' ', '')) = @buscaNorm${i}
            OR UPPER(ISNULL(p.DESC_PRODUTO, '')) LIKE @buscaLike${i}
            OR UPPER(LTRIM(RTRIM(CONVERT(VARCHAR, p.GRADE)))) = @buscaNorm${i}
          )`);
        }
      });
      produtoFilter = `AND (${orParts.join(' OR ')})`;
      produtoFilter += bindInFiltro(request, 'catFiltro', categoriaExpr, categoriaValores);
    } else if (!useProdutosPermitidos && produtoNome) {
      const produtoCodigoNormalizado = produtoNome.toUpperCase().trim().replace(/\s+/g, '');
      request.input('produtoCodigoEstoque', sql.VarChar, produtoCodigoNormalizado);
      produtoFilter = `AND UPPER(REPLACE(LTRIM(RTRIM(e.PRODUTO)), ' ', '')) = @produtoCodigoEstoque`;
    } else if (!useProdutosPermitidos) {
      produtoFilter = bindInFiltro(request, 'catFiltro', categoriaExpr, categoriaValores);
    }

    if (!useProdutosPermitidos) {
      produtoFilter += bindInFiltro(request, 'subgrupo', `UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, ''))))`, subgrupoValores);
      produtoFilter += bindInFiltro(request, 'grade', `UPPER(LTRIM(RTRIM(CONVERT(VARCHAR, p.GRADE))))`, gradeValores);
      produtoFilter += bindInFiltro(request, 'colecao', `UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, ''))))`, colecaoValores);
    }

    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

    // produtosPermitidos no formato "produto|cor" (giro por cor)
    let produtoFilterPermitidosPorFilial = '';
    if (useProdutosPermitidos && produtosPermitidosParam) {
      const pares = produtosPermitidosParam.slice(0, 2000).map((s) => {
        const t = String(s).trim();
        const i = t.indexOf('|');
        return i >= 0 ? [t.slice(0, i), t.slice(i + 1)] as [string, string] : [t, ''] as [string, string];
      });
      const orClauses = pares.map(([prod, corVal], i) => {
        request.input(`permFilialP${i}`, sql.VarChar, prod);
        request.input(`permFilialC${i}`, sql.VarChar, corVal);
        return `(LTRIM(RTRIM(e.PRODUTO)) = @permFilialP${i} AND ISNULL(LTRIM(RTRIM(e.COR_PRODUTO)), '') = @permFilialC${i})`;
      });
      if (orClauses.length > 0) {
        produtoFilterPermitidosPorFilial = ` AND (${orClauses.join(' OR ')})`;
      }
    }

    // Filtro de cor (se fornecido)
    let corFilter = '';
    if (corValores.length > 0) {
      corFilter = bindInFiltro(
        request,
        'corFiltro',
        `UPPER(LTRIM(RTRIM(REPLACE(ISNULL(COALESCE(c.DESC_COR, e.COR_PRODUTO), ''), ' ', ''))))`,
        corValores,
      );
    }

    // Buscar todas as variações do produto com estoque por filial (valores reais; filtro positivo/zero/negativo no fim)
    const variacoesQuery = `
      SELECT 
        e.PRODUTO AS produto,
        ISNULL(p.DESC_PRODUTO, '') AS descricao,
        ${company === 'nerd' ? 'ISNULL(p.GRUPO_PRODUTO, \'\') AS linha,' : 'ISNULL(p.LINHA, \'\') AS linha,'}
        ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade,
        ISNULL(p.COLECAO, '') AS colecao,
        ISNULL(COALESCE(c.DESC_COR, e.COR_PRODUTO), '') AS cor,
        e.FILIAL AS filial,
        CASE
          WHEN COUNT(CASE WHEN e.ESTOQUE > 0 THEN 1 END) > 0
            THEN SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END)
          ELSE SUM(e.ESTOQUE)
        END AS estoque,
        ISNULL(COALESCE(p.PRECO_REPOSICAO_1, p.PRECO_A_VISTA_REPOSICAO_1, p.REVENDA), 0) AS preco,
        ISNULL(p.CUSTO_REPOSICAO1, 0) AS custoUnitario,
        CASE
          WHEN COUNT(CASE WHEN e.ESTOQUE > 0 THEN 1 END) > 0
            THEN SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE * ISNULL(p.CUSTO_REPOSICAO1, 0) ELSE 0 END)
          ELSE SUM(e.ESTOQUE * ISNULL(p.CUSTO_REPOSICAO1, 0))
        END AS custoTotal,
        -- Posições 1..3 da grade (P/M/G). Repetem EXATAMENTE a mesma escolha de linhas do
        -- estoque agrupado acima, senão a soma dos tamanhos não fecharia com o total.
        ${[1, 2, 3]
          .map(
            (n) => `CASE
          WHEN COUNT(CASE WHEN e.ESTOQUE > 0 THEN 1 END) > 0
            THEN SUM(CASE WHEN e.ESTOQUE > 0 THEN ISNULL(e.ES${n}, 0) ELSE 0 END)
          ELSE SUM(ISNULL(e.ES${n}, 0))
        END AS es${n}`
          )
          .join(',\n        ')}
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(e.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(e.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, e.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `e.COR_PRODUTO`)}))
      WHERE 1=1
        ${estoqueFilialFilter}
        ${useProdutosPermitidos ? produtoFilterPermitidosPorFilial : produtoFilter}
        ${corFilter}
        ${nerdOnlyEletronicosFilter}
        ${company === 'nerd' ? `AND ISNULL(p.GRUPO_PRODUTO, '') <> ''` : `AND ISNULL(p.LINHA, '') <> ''`}
      GROUP BY 
        e.PRODUTO,
        p.DESC_PRODUTO,
        ${company === 'nerd' ? 'p.GRUPO_PRODUTO,' : 'p.LINHA,'}
        p.SUBGRUPO_PRODUTO,
        p.GRADE,
        p.COLECAO,
        COALESCE(c.DESC_COR, e.COR_PRODUTO),
        p.CUSTO_REPOSICAO1,
        p.PRECO_REPOSICAO_1,
        p.PRECO_A_VISTA_REPOSICAO_1,
        p.REVENDA,
        e.FILIAL
      ORDER BY SUM(e.ESTOQUE) DESC, e.PRODUTO, COALESCE(c.DESC_COR, e.COR_PRODUTO), e.FILIAL
    `;

    const variacoesResult = await request.query<{
      produto: string;
      descricao: string;
      linha: string;
      subgrupo: string;
      grade: string;
      colecao: string;
      cor: string;
      filial: string;
      estoque: number | null;
      preco: number | null;
      custoUnitario: number | null;
      custoTotal: number | null;
      es1: number | null;
      es2: number | null;
      es3: number | null;
    }>(variacoesQuery);

    const gradesPMG = await fetchGradesPMG(request);

    // Buscar vendas SIMPLES: apenas do produto específico, agrupado por cor e filial
    // Se temos produtoNome (código do produto), filtrar APENAS por ele (SEM filtro de filial)
    let vendasFilter = '';
    let usarFiltroFilialVendas = true;
    let vendasCorFilter = '';

    if (!useProdutosPermitidos && buscaItens.length > 0) {
      const orPartsV: string[] = [];
      buscaItens.forEach((token, i) => {
        const norm = token.toUpperCase().replace(/\s+/g, '');
        const like = `%${token.toUpperCase()}%`;
        request.input(`buscaVNorm${i}`, sql.VarChar, norm);
        request.input(`buscaVLike${i}`, sql.VarChar, like);
        orPartsV.push(`(
          UPPER(REPLACE(LTRIM(RTRIM(vp.PRODUTO)), ' ', '')) = @buscaVNorm${i}
          OR UPPER(ISNULL(p.DESC_PRODUTO, '')) LIKE @buscaVLike${i}
          OR UPPER(LTRIM(RTRIM(CONVERT(VARCHAR, p.GRADE)))) = @buscaVNorm${i}
        )`);
      });
      vendasFilter = `AND (${orPartsV.join(' OR ')})`;
      vendasFilter += bindInFiltro(request, 'catFiltroVendas', categoriaExpr, categoriaValores);
      vendasFilter += bindInFiltro(request, 'subgrupoVendas', `UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, ''))))`, subgrupoValores);
      vendasFilter += bindInFiltro(request, 'gradeVendas', `UPPER(LTRIM(RTRIM(CONVERT(VARCHAR, p.GRADE))))`, gradeValores);
      vendasFilter += bindInFiltro(request, 'colecaoVendas', `UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, ''))))`, colecaoValores);
      usarFiltroFilialVendas = false;
    } else if (produtoNome) {
      // Quando temos código do produto específico, buscar vendas em TODAS as filiais
      // Normalizar o código do produto (remover espaços e converter para maiúsculo)
      const produtoCodigoNormalizado = produtoNome.toUpperCase().trim().replace(/\s+/g, '');
      request.input('produtoCodigo', sql.VarChar, produtoCodigoNormalizado);
      vendasFilter = `AND UPPER(REPLACE(LTRIM(RTRIM(vp.PRODUTO)), ' ', '')) = @produtoCodigo`;
      usarFiltroFilialVendas = false; // Não filtrar por filial quando temos produto específico
    } else {
      // Senão, usar os filtros normais (linha, subgrupo, etc) E filtro de filial
      vendasFilter = produtoFilter;
    }
    
    // Filtro de cor para vendas (se fornecido)
    if (corValores.length > 0) {
      vendasCorFilter = bindInFiltro(
        request,
        'corFiltroVendas',
        `UPPER(REPLACE(LTRIM(RTRIM(ISNULL(COALESCE(c.DESC_COR, vp.DESC_COR_PRODUTO), ''))), ' ', ''))`,
        corValores,
      );
    }
    
    const vendasQuery = `
      SELECT 
        vp.PRODUTO AS produto,
        ISNULL(COALESCE(c.DESC_COR, vp.DESC_COR_PRODUTO), '') AS cor,
        vp.FILIAL AS filial,
        SUM(CASE WHEN vp.QTDE_CANCELADA > 0 THEN 0 ELSE vp.QTDE END) AS vendasTotais
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(vp.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(vp.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, vp.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `vp.COR_PRODUTO`)}))
      WHERE vp.DATA_VENDA >= @startDate
        AND vp.DATA_VENDA < @endDate
        AND vp.QTDE > 0
        ${usarFiltroFilialVendas ? vendasFilialFilter : ''}
        ${vendasFilter}
        ${vendasCorFilter}
      GROUP BY 
        vp.PRODUTO,
        COALESCE(c.DESC_COR, vp.DESC_COR_PRODUTO),
        vp.FILIAL
    `;

    const vendasResult = await request.query<{
      produto: string;
      cor: string;
      filial: string;
      vendasTotais: number | null;
    }>(vendasQuery);

    // Função para normalizar strings (remover espaços extras e trim)
    const normalizeString = (str: string | null | undefined): string => {
      if (!str) return '';
      return str.trim().replace(/\s+/g, ' ');
    };

    // Criar mapa de vendas: chave = produto|cor|filial (para distribuir as vendas por filial)
    const vendasMap = new Map<string, number>();
    vendasResult.recordset.forEach((row) => {
      const produtoNorm = normalizeString(row.produto);
      const corNorm = normalizeString(row.cor);
      const filialNorm = normalizeString(row.filial);
      const key = `${produtoNorm}|${corNorm}|${filialNorm}`;
      vendasMap.set(key, Math.round(Number(row.vendasTotais ?? 0)));
    });

    // Criar mapa de variações existentes (do estoque): chave = produto|cor|filial
    const variacoesMap = new Map<string, typeof variacoesResult.recordset[0]>();
    variacoesResult.recordset.forEach((row) => {
      const produtoNorm = normalizeString(row.produto);
      const corNorm = normalizeString(row.cor);
      const filialNorm = normalizeString(row.filial);
      const key = `${produtoNorm}|${corNorm}|${filialNorm}`;
      variacoesMap.set(key, row);
    });

    // Criar lista de variações: incluir todas do estoque + filiais com vendas mas sem estoque
    const shouldKeepRow = (estoque: number) => {
      if (estoque > 0) return true;
      if (estoque === 0 && mostrarZerados) return true;
      if (estoque < 0 && mostrarNegativos) return true;
      return false;
    };

    const variacoes: ProdutoVariacaoDetalhesPorFilial[] = [];
    
    // Primeiro, adicionar todas as variações do estoque com suas vendas
    variacoesResult.recordset.forEach((row) => {
      const produtoNorm = normalizeString(row.produto);
      const corNorm = normalizeString(row.cor);
      const filialNorm = normalizeString(row.filial);
      const key = `${produtoNorm}|${corNorm}|${filialNorm}`;
      const vendas = vendasMap.get(key) || 0;

      const estoque = Math.round(Number(row.estoque ?? 0));
      if (!shouldKeepRow(estoque)) {
        return;
      }

      const gradeTrim = row.grade?.trim() || '';
      const ehPMG = gradesPMG.has(gradeTrim.toUpperCase());

      variacoes.push({
        produto: row.produto?.trim() || '',
        descricao: row.descricao?.trim() || '',
        linha: row.linha?.trim() || '',
        subgrupo: row.subgrupo?.trim() || '',
        grade: gradeTrim,
        colecao: row.colecao?.trim() || '',
        cor: row.cor?.trim() || '',
        filial: row.filial?.trim() || '',
        estoque,
        preco: Number(row.preco ?? 0),
        custoUnitario: Number(row.custoUnitario ?? 0),
        custoTotal: Number(row.custoTotal ?? 0),
        vendasTotais: vendas,
        estoquePorTamanho: ehPMG
          ? [row.es1, row.es2, row.es3].map((v) => Math.round(Number(v ?? 0)))
          : null,
      });
    });

    // Depois, adicionar filiais que têm vendas mas não têm estoque
    vendasResult.recordset.forEach((row) => {
      const produtoNorm = normalizeString(row.produto);
      const corNorm = normalizeString(row.cor);
      const filialNorm = normalizeString(row.filial);
      const key = `${produtoNorm}|${corNorm}|${filialNorm}`;
      
      // Se não existe no estoque, adicionar com estoque 0
      if (!variacoesMap.has(key) && shouldKeepRow(0)) {
        // Buscar dados do produto de uma variação existente para pegar descrição, linha, etc
        const primeiraVariacao = variacoesResult.recordset[0];
        variacoes.push({
          produto: row.produto?.trim() || '',
          descricao: primeiraVariacao?.descricao?.trim() || '',
          linha: primeiraVariacao?.linha?.trim() || '',
          subgrupo: primeiraVariacao?.subgrupo?.trim() || '',
          grade: primeiraVariacao?.grade?.trim() || '',
          colecao: primeiraVariacao?.colecao?.trim() || '',
          cor: row.cor?.trim() || '',
          filial: row.filial?.trim() || '',
          estoque: 0,
          preco: primeiraVariacao ? Number(primeiraVariacao.preco ?? 0) : 0,
          custoUnitario: primeiraVariacao ? Number(primeiraVariacao.custoUnitario ?? 0) : 0,
          custoTotal: 0,
          vendasTotais: Math.round(Number(row.vendasTotais ?? 0)),
          // Filial que só teve venda entra com estoque 0 — zero em todos os tamanhos.
          estoquePorTamanho: gradesPMG.has((primeiraVariacao?.grade?.trim() || '').toUpperCase())
            ? [0, 0, 0]
            : null,
        });
      }
    });

    // Calcular resumo
    const filiaisUnicas = new Set(variacoes.map((v) => v.filial));
    const totalFiliais = filiaisUnicas.size;
    const estoqueTotal = variacoes.reduce((sum, v) => sum + v.estoque, 0);
    const custoTotal = variacoes.reduce((sum, v) => sum + v.custoTotal, 0);
    const vendasTotais = variacoes.reduce((sum, v) => sum + v.vendasTotais, 0);

    // Determinar nome do produto (usar linha se disponível, senão usar produtoNome ou linha do parâmetro)
    const linhaNome = toFiltroValores(linha).join(', ');
    const nomeProduto = variacoes.length > 0
      ? variacoes[0].linha || linhaNome || produtoNome || 'Produto'
      : linhaNome || produtoNome || 'Produto';

    return {
      nomeProduto,
      resumo: {
        totalFiliais,
        estoqueTotal,
        custoTotal,
        vendasTotais,
      },
      variacoes,
      tamanhosPorGrade: Object.fromEntries(gradesPMG),
    };
  });
}

export interface ProjecaoMensal {
  categoria: string;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  mes: string; // "JAN", "FEV", etc.
  mesNumero: number; // 1-12
  ano: number;
  vendas: number;
  estoque: number;
  duracao: number; // dias
  isMesAtual: boolean;
  isMesPassado: boolean;
  /** Vendas reais no mês (só no mês atual): varejo + e-commerce até hoje */
  vendasReais?: number;
  /** Projeção por canal (ano passado): varejo e e-commerce para tooltip da linha de projeção */
  vendasVarejo?: number;
  vendasEcommerce?: number;
  /** Vendas reais por canal (só no mês atual): para tooltip da linha VENDA (real) */
  vendasVarejoReal?: number;
  vendasEcommerceReal?: number;
  /** Preenchido só em meses passados: estoque/duração do snapshot daquele mês (aparece ao virar o mês) */
  estoqueRealSnapshot?: number;
  duracaoRealSnapshot?: number;
}

export interface ProjecaoCategoria {
  categoria: string;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  produto?: string;
  descricao?: string;
  cor?: string;
  meses: ProjecaoMensal[];
}

/**
 * Busca dados de projeção mensal de vendas e estoque
 * Base de projeção: vendas do ano passado + 10%
 */
export async function fetchProjecaoMensal({
  company,
  filial,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
}: ControleEstoqueParams): Promise<ProjecaoCategoria[]> {
  return withRequest(async (request) => {
    const now = new Date();
    const anoAtual = now.getFullYear();
    const mesAtual = now.getMonth() + 1; // 1-12
    const anoPassado = anoAtual - 1;

    // Sargable year ranges: register early so all queries can use them
    const anoPassadoStart = new Date(anoPassado, 0, 1);
    const anoPassadoEnd = new Date(anoAtual, 0, 1);
    const anoAtualStart = new Date(anoAtual, 0, 1);
    const anoAtualEnd = new Date(anoAtual + 1, 0, 1);
    request.input('anoPassadoStart', sql.DateTime, anoPassadoStart);
    request.input('anoPassadoEnd', sql.DateTime, anoPassadoEnd);
    request.input('anoAtualStart', sql.DateTime, anoAtualStart);
    request.input('anoAtualEnd', sql.DateTime, anoAtualEnd);

    // Determinar campo de categoria baseado na empresa
    const categoriaField = company === 'nerd' 
      ? 'UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, \'\'))))'
      : 'UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, \'\'))))';

    // Campos adicionais para detalhamento
    const camposAdicionais = company === 'scarfme'
      ? ', UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, \'\')))) AS linha, UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, \'\')))) AS subgrupo, UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, p.GRADE), \'\')))) AS grade, UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, \'\')))) AS colecao, ISNULL(p.PRODUTO, \'\') AS produto, UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, \'\')))) AS descricao'
      : ', UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, \'\')))) AS subgrupo, UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, p.GRADE), \'\')))) AS grade, UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, \'\')))) AS colecao, ISNULL(p.PRODUTO, \'\') AS produto, UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, \'\')))) AS descricao';

    const groupByAdicional = company === 'scarfme'
      ? ', UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, \'\')))), UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, \'\')))), UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, p.GRADE), \'\')))), UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, \'\')))), ISNULL(p.PRODUTO, \'\'), UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, \'\'))))'
      : ', UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, \'\')))), UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, p.GRADE), \'\')))), UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, \'\')))), ISNULL(p.PRODUTO, \'\'), UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, \'\'))))';

    // Cor do produto: ScarfMe não tem tabela CORES; NERD usa JOIN em CORES para DESC_COR
    // RTRIM/LTRIM em todas as colunas de cor para evitar mismatch por espaços (colunas CHAR)
    const useCoresTable = company !== 'scarfme';
    const corCampoEstoque = useCoresTable
      ? `, UPPER(LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, '')))) AS cor, ISNULL(c.DESC_COR, '') AS corDesc`
      : `, UPPER(LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, '')))) AS cor, '' AS corDesc`;
    const corGroupEstoque = useCoresTable
      ? `, UPPER(LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, '')))), ISNULL(c.DESC_COR, '')`
      : `, UPPER(LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))))`;
    const corCampoVendas = `, UPPER(LTRIM(RTRIM(ISNULL(vp.COR_PRODUTO, '')))) AS cor`;
    const corGroupVendas = `, UPPER(LTRIM(RTRIM(ISNULL(vp.COR_PRODUTO, ''))))`;
    const corCampoEcommerce = `, UPPER(LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, '')))) AS cor`;
    const corGroupEcommerce = `, UPPER(LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, ''))))`;

    // Canal: se filial varejo específica (ou VAREJO) → sem e-commerce; se filial e-commerce → sem varejo
    const isEcommerceSelected = isEcommerceFilial(company, filial ?? '');
    const includeEcommerce = company === 'scarfme' && (filial === null || isEcommerceSelected);
    const includeVarejo = !isEcommerceSelected;

    // Quando filial de e-commerce selecionada, estoque deve incluir TODAS as filiais de e-commerce
    // (não apenas a filial "representante" que o buildFilialFilter filtraria para uma só)
    let estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    if (isEcommerceSelected && company === 'scarfme') {
      const companyConfig = await resolveCompanyLive(company);
      const ecommerceFilials = companyConfig?.ecommerceFilials ?? [];
      if (ecommerceFilials.length > 0) {
        ecommerceFilials.forEach((f, i) => request.input(`estoqueEcommerceFilial${i}`, sql.VarChar, f.trim()));
        const placeholders = ecommerceFilials.map((_, i) => `@estoqueEcommerceFilial${i}`).join(', ');
        estoqueFilialFilter = `AND e.FILIAL IN (${placeholders})`;
      }
    }

    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vp');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineProjecao');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

    // Vendas do mês atual (vendasReais): filtrar pela mesma filial/grupo selecionado.
    // Quando filial = null e scarfme, inclui ecommerce de varejo junto (para bater com o card total).
    let vendasMesAtualFilialFilter = '';
    if (company) {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        let filiaisParaMesAtual: string[];
        if (filial && filial !== VAREJO_VALUE && !isEcommerceSelected) {
          // Filial específica: usar o grupo dela (ex: ambas as Paulistas)
          filiaisParaMesAtual = getFilialGroupMembers(companyConfig, filial);
        } else if (filial === VAREJO_VALUE) {
          // Varejo: apenas filiais normais (sem e-commerce)
          filiaisParaMesAtual = (companyConfig.filialFilters['sales'] ?? []).filter(
            f => !(companyConfig.ecommerceFilials ?? []).includes(f)
          );
        } else {
          // Todas as filiais (filial = null): inclui varejo + e-commerce para bater com o card total
          filiaisParaMesAtual = Array.from(new Set([
            ...(companyConfig.filialFilters['sales'] ?? []),
            ...(companyConfig.ecommerceFilials ?? []),
          ]));
        }
        if (filiaisParaMesAtual.length > 0) {
          filiaisParaMesAtual.forEach((f, i) => request.input(`vendasMesAtualFilial${i}`, sql.VarChar, f));
          const placeholders = filiaisParaMesAtual.map((_, i) => `@vendasMesAtualFilial${i}`).join(', ');
          vendasMesAtualFilialFilter = `AND vp.FILIAL IN (${placeholders})`;
        }
      }
    }

    // 1. Buscar estoque atual por categoria (ScarfMe não tem tabela CORES)
    const coresJoinEstoque = useCoresTable ? `LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(e.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(e.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, e.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `e.COR_PRODUTO`)}))` : '';
    const estoqueQuery = `
      SELECT
        ${categoriaField} AS categoria
        ${camposAdicionais}${corCampoEstoque},
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS estoqueAtual
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      ${coresJoinEstoque}
      WHERE 1=1
        ${estoqueFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND e.ESTOQUE > 0
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}${groupByAdicional}${corGroupEstoque}
      HAVING SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) > 0
    `;

    const estoqueResult = await request.query<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      produto?: string;
      descricao?: string;
      cor?: string;
      corDesc?: string;
      estoqueAtual: number | null;
    }>(estoqueQuery);

    // 2. Buscar vendas do ano passado por categoria e mês (varejo)
    const vendasAnoPassadoQuery = `
      SELECT
        ${categoriaField} AS categoria
        ${camposAdicionais}${corCampoVendas},
        MONTH(vp.DATA_VENDA) AS mes,
        SUM(vp.QTDE - ISNULL(vp.QTDE_CANCELADA, 0)) AS vendas
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @anoPassadoStart AND vp.DATA_VENDA < @anoPassadoEnd
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}${groupByAdicional}${corGroupVendas}, MONTH(vp.DATA_VENDA)
    `;

    const vendasAnoPassadoResult = includeVarejo
      ? await request.query<{
          categoria: string;
          linha?: string;
          subgrupo?: string;
          grade?: string;
          colecao?: string;
          mes: number;
          vendas: number | null;
        }>(vendasAnoPassadoQuery)
      : { recordset: [] as Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; mes: number; vendas: number | null }> };

    // 2.1. Buscar vendas de e-commerce do ano passado por categoria e mês (apenas ScarfMe)
    let ecommerceAnoPassadoResult: { recordset: Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; mes: number; vendas: number | null }> } = { recordset: [] };
    if (includeEcommerce) {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        // Atuais + históricas com corte de EMISSAO (papel por período).
        const ecommerceAnoPassadoFilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommerceAnoPassadoFilial', {
          filialColumn: `REPLACE(REPLACE(LTRIM(RTRIM(f.FILIAL)), NCHAR(0x00A0), ' '), CHAR(9), ' ')`,
        });

        if (ecommerceAnoPassadoFilialFilter) {
          // Usar data de entrega (fp.ENTREGA) quando existir, senao emissao - para bater com vendas por mes de entrega
          const dataEcommerce = `COALESCE(CAST(fp.ENTREGA AS DATE), CAST(f.EMISSAO AS DATE))`;
          const ecommerceAnoPassadoQuery = `
            SELECT
              ${categoriaField} AS categoria
              ${camposAdicionais}${corCampoEcommerce},
              MONTH(${dataEcommerce}) AS mes,
              SUM(CAST(fp.QTDE AS FLOAT)) AS vendas
            FROM FATURAMENTO f WITH (NOLOCK)
            JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
              ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
            LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
            WHERE f.EMISSAO >= @anoPassadoStart AND f.EMISSAO < @anoPassadoEnd
              AND YEAR(${dataEcommerce}) = ${anoPassado}
              AND f.NOTA_CANCELADA = 0
              AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
              AND CAST(fp.QTDE AS FLOAT) > 0
              ${ecommerceAnoPassadoFilialFilter}
              ${grupoFilter}
              ${exclusionFilter}
              ${nerdOnlyEletronicosFilter}
              AND ${categoriaField} <> ''
              AND ${categoriaField} <> 'SEM GRUPO'
              AND ${categoriaField} <> 'SEM LINHA'
              ${buildCategoriaExcludeNerd(company, categoriaField)}
            GROUP BY ${categoriaField}${groupByAdicional}${corGroupEcommerce}, MONTH(${dataEcommerce})
          `;

          ecommerceAnoPassadoResult = await request.query<{
            categoria: string;
            linha?: string;
            subgrupo?: string;
            grade?: string;
            colecao?: string;
            mes: number;
            vendas: number | null;
          }>(ecommerceAnoPassadoQuery);
        }
      }
    }

    // 3. Buscar vendas do mês atual (até hoje) - varejo
    // Usar EXATAMENTE o mesmo período do Controle de Estoque (getCurrentMonthRange + normalizeRangeForQuery)
    // e mesmo operador (end exclusivo: < periodoEnd) para o total bater com "Venda Total (período)"
    const hoje = new Date();
    const currentMonthRange = getCurrentMonthRange();
    const { start: periodoStartMesAtual, end: periodoEndMesAtual } = normalizeRangeForQuery(currentMonthRange);
    const previousMonth = shiftRangeByMonths(currentMonthRange, -1);
    const { start: prevMonthStart, end: prevMonthEnd } = normalizeRangeForQuery(previousMonth);
    const ultimos30DiasStart = new Date(hoje.getTime() - 30 * 24 * 60 * 60 * 1000);
    const diasNoMes = new Date(hoje.getFullYear(), hoje.getMonth() + 1, 0).getDate();
    const diasCorridos = hoje.getDate();

    request.input('periodoStartMesAtual', sql.DateTime, periodoStartMesAtual);
    request.input('periodoEndMesAtual', sql.DateTime, periodoEndMesAtual);
    request.input('prevMonthStart', sql.DateTime, prevMonthStart);
    request.input('prevMonthEnd', sql.DateTime, prevMonthEnd);
    request.input('ultimos30Start', sql.DateTime, ultimos30DiasStart);
    request.input('ultimos30End', sql.DateTime, periodoEndMesAtual);

    // Mesma regra do Controle de Estoque: não aplicar linha/subgrupo/grade/coleção nas vendas,
    // só grupo e exclusion, para o total bater com "Venda Total (período)"
    const vendasMesAtualQuery = `
      SELECT
        ${categoriaField} AS categoria
        ${camposAdicionais}${corCampoVendas},
        SUM(vp.QTDE - ISNULL(vp.QTDE_CANCELADA, 0)) AS vendas
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @periodoStartMesAtual
        AND vp.DATA_VENDA < @periodoEndMesAtual
        AND vp.QTDE > 0
        ${vendasMesAtualFilialFilter}
        ${grupoFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}${groupByAdicional}${corGroupVendas}
    `;

    const vendasMesAtualResult = includeVarejo
      ? await request.query<{
          categoria: string;
          linha?: string;
          subgrupo?: string;
          grade?: string;
          colecao?: string;
          vendas: number | null;
        }>(vendasMesAtualQuery)
      : { recordset: [] as Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; vendas: number | null }> };

    // 3.0. Vendas mês anterior e últimos 30 dias (para regra dos primeiros 5 dias = Controle de Estoque)
    const vendasMesAnterior30DiasQuery = `
      SELECT
        ${categoriaField} AS categoria
        ${camposAdicionais}${corCampoVendas},
        SUM(CASE WHEN vp.DATA_VENDA >= @prevMonthStart AND vp.DATA_VENDA < @prevMonthEnd THEN vp.QTDE - ISNULL(vp.QTDE_CANCELADA, 0) ELSE 0 END) AS vendasMesAnterior,
        SUM(CASE WHEN vp.DATA_VENDA >= @ultimos30Start AND vp.DATA_VENDA < @ultimos30End THEN vp.QTDE - ISNULL(vp.QTDE_CANCELADA, 0) ELSE 0 END) AS vendas30Dias
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @prevMonthStart
        AND vp.DATA_VENDA < @ultimos30End
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}${groupByAdicional}${corGroupVendas}
    `;
    const vendasMesAnterior30DiasResult = includeVarejo
      ? await request.query<{
          categoria: string;
          linha?: string;
          subgrupo?: string;
          grade?: string;
          colecao?: string;
          vendasMesAnterior: number | null;
          vendas30Dias: number | null;
        }>(vendasMesAnterior30DiasQuery)
      : { recordset: [] as Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; vendasMesAnterior: number | null; vendas30Dias: number | null }> };

    // 2.9. E-commerce mês anterior e últimos 30 dias (ScarfMe) - para regra dos primeiros 5 dias incluir canal
    let ecommerceMesAnterior30DiasResult: { recordset: Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; vendasMesAnterior: number | null; vendas30Dias: number | null }> } = { recordset: [] };
    if (includeEcommerce) {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig?.ecommerceFilials?.length) {
        // Atuais + históricas com corte de EMISSAO (papel por período).
        const ecommercePrev30FilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommercePrev30Filial', {
          filialColumn: `REPLACE(REPLACE(LTRIM(RTRIM(f.FILIAL)), NCHAR(0x00A0), ' '), CHAR(9), ' ')`,
        });
        const ecommercePrev30Query = `
          SELECT
            ${categoriaField} AS categoria
            ${camposAdicionais}${corCampoEcommerce},
            SUM(CASE WHEN f.EMISSAO >= @prevMonthStart AND f.EMISSAO < @prevMonthEnd AND f.NOTA_CANCELADA = 0 THEN CAST(fp.QTDE AS FLOAT) ELSE 0 END) AS vendasMesAnterior,
            SUM(CASE WHEN f.EMISSAO >= @ultimos30Start AND f.EMISSAO < @ultimos30End AND f.NOTA_CANCELADA = 0 THEN CAST(fp.QTDE AS FLOAT) ELSE 0 END) AS vendas30Dias
          FROM FATURAMENTO f WITH (NOLOCK)
          JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK) ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
          LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
          WHERE f.EMISSAO >= @prevMonthStart AND f.EMISSAO < @ultimos30End
            AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
            AND CAST(fp.QTDE AS FLOAT) > 0
            ${ecommercePrev30FilialFilter}
            ${grupoFilter}
            ${linhaFilter}
            ${colecaoFilter}
            ${subgrupoFilter}
            ${gradeFilter}
            ${exclusionFilter}
            ${nerdOnlyEletronicosFilter}
            AND ${categoriaField} <> '' AND ${categoriaField} <> 'SEM GRUPO' AND ${categoriaField} <> 'SEM LINHA'
            ${buildCategoriaExcludeNerd(company, categoriaField)}
          GROUP BY ${categoriaField}${groupByAdicional}${corGroupEcommerce}
        `;
        ecommerceMesAnterior30DiasResult = await request.query(ecommercePrev30Query);
      }
    }

    // 3.1. Buscar vendas de e-commerce do mês atual (até hoje) - apenas ScarfMe
    let ecommerceMesAtualResult: { recordset: Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; vendas: number | null }> } = { recordset: [] };
    if (includeEcommerce) {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig) {
        // Atuais + históricas com corte de EMISSAO (papel por período).
        const ecommerceMesAtualFilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommerceMesAtualFilial', {
          filialColumn: `REPLACE(REPLACE(LTRIM(RTRIM(f.FILIAL)), NCHAR(0x00A0), ' '), CHAR(9), ' ')`,
        });

        if (ecommerceMesAtualFilialFilter) {
          const ecommerceMesAtualQuery = `
            SELECT
              ${categoriaField} AS categoria
              ${camposAdicionais}${corCampoEcommerce},
              SUM(CAST(fp.QTDE AS FLOAT)) AS vendas
            FROM FATURAMENTO f WITH (NOLOCK)
            JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
              ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
            LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
            WHERE f.EMISSAO >= @periodoStartMesAtual
              AND f.EMISSAO < @periodoEndMesAtual
              AND f.NOTA_CANCELADA = 0
              AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
              AND CAST(fp.QTDE AS FLOAT) > 0
              ${ecommerceMesAtualFilialFilter}
              ${grupoFilter}
              ${exclusionFilter}
              ${nerdOnlyEletronicosFilter}
              AND ${categoriaField} <> ''
              AND ${categoriaField} <> 'SEM GRUPO'
              AND ${categoriaField} <> 'SEM LINHA'
              ${buildCategoriaExcludeNerd(company, categoriaField)}
            GROUP BY ${categoriaField}${groupByAdicional}${corGroupEcommerce}
          `;

          ecommerceMesAtualResult = await request.query<{
            categoria: string;
            linha?: string;
            subgrupo?: string;
            grade?: string;
            colecao?: string;
            vendas: number | null;
          }>(ecommerceMesAtualQuery);
        }
      }
    }

    // 3.2. Vendas do ano atual por mês (mesma estrutura do ano passado, só ano = atual) — varejo
    const vendasAnoAtualPorMesQuery = `
      SELECT
        ${categoriaField} AS categoria
        ${camposAdicionais}${corCampoVendas},
        MONTH(vp.DATA_VENDA) AS mes,
        SUM(vp.QTDE - ISNULL(vp.QTDE_CANCELADA, 0)) AS vendas
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      WHERE vp.DATA_VENDA >= @anoAtualStart AND vp.DATA_VENDA < @anoAtualEnd
        AND vp.QTDE > 0
        ${vendasMesAtualFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
      GROUP BY ${categoriaField}${groupByAdicional}${corGroupVendas}, MONTH(vp.DATA_VENDA)
    `;
    const vendasAnoAtualPorMesResult = includeVarejo
      ? await request.query<{
          categoria: string;
          linha?: string;
          subgrupo?: string;
          grade?: string;
          colecao?: string;
          mes: number;
          vendas: number | null;
        }>(vendasAnoAtualPorMesQuery)
      : { recordset: [] as Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; mes: number; vendas: number | null }> };

    // 3.3. E-commerce ano atual por mês (ScarfMe)
    let ecommerceAnoAtualPorMesResult: { recordset: Array<{ categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string; mes: number; vendas: number | null }> } = { recordset: [] };
    if (includeEcommerce) {
      const companyConfig = await resolveCompanyLive(company);
      if (companyConfig?.ecommerceFilials?.length) {
        // Atuais + históricas com corte de EMISSAO (papel por período).
        const ecommerceAnoAtualFilialFilter = buildEcomFaturamentoFilialAnd(request, companyConfig, 'ecommerceAnoAtualFilial', {
          filialColumn: `REPLACE(REPLACE(LTRIM(RTRIM(f.FILIAL)), NCHAR(0x00A0), ' '), CHAR(9), ' ')`,
        });
        const dataEcommerce = `COALESCE(CAST(fp.ENTREGA AS DATE), CAST(f.EMISSAO AS DATE))`;
        const ecommerceAnoAtualPorMesQuery = `
          SELECT
            ${categoriaField} AS categoria
            ${camposAdicionais}${corCampoEcommerce},
            MONTH(${dataEcommerce}) AS mes,
            SUM(CAST(fp.QTDE AS FLOAT)) AS vendas
          FROM FATURAMENTO f WITH (NOLOCK)
          JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK) ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
          LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = fp.PRODUTO
          WHERE f.EMISSAO >= @anoAtualStart AND f.EMISSAO < @anoAtualEnd
            AND YEAR(${dataEcommerce}) = ${anoAtual}
            AND f.NOTA_CANCELADA = 0
            AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
            AND CAST(fp.QTDE AS FLOAT) > 0
            ${ecommerceAnoAtualFilialFilter}
            ${grupoFilter}
            ${linhaFilter}
            ${colecaoFilter}
            ${subgrupoFilter}
            ${gradeFilter}
            ${exclusionFilter}
            ${nerdOnlyEletronicosFilter}
            AND ${categoriaField} <> '' AND ${categoriaField} <> 'SEM GRUPO' AND ${categoriaField} <> 'SEM LINHA'
            ${buildCategoriaExcludeNerd(company, categoriaField)}
          GROUP BY ${categoriaField}${groupByAdicional}${corGroupEcommerce}, MONTH(${dataEcommerce})
        `;
        ecommerceAnoAtualPorMesResult = await request.query(ecommerceAnoAtualPorMesQuery);
      }
    }

    // 4. Buscar entradas por mês do ano atual (para reconstrução do estoque retroativo dos meses passados)
    // Usa mesma lógica de fetchEstoquePorCategoria: apenas entradas na matriz, excluindo devoluções
    // (saída de loja no mesmo dia que entrada na matriz = devolução, não compra nova).
    const categoriaFieldEntradas = company === 'nerd'
      ? 'ISNULL(pr.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(pr.LINHA, \'SEM LINHA\')';

    const camposEntradasProjecaoAdicionais = company === 'scarfme'
      ? `, UPPER(LTRIM(RTRIM(ISNULL(pr.LINHA, '')))) AS linha, UPPER(LTRIM(RTRIM(ISNULL(pr.SUBGRUPO_PRODUTO, '')))) AS subgrupo, UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, pr.GRADE), '')))) AS grade, UPPER(LTRIM(RTRIM(ISNULL(pr.COLECAO, '')))) AS colecao, ISNULL(P.PRODUTO, '') AS produto`
      : `, UPPER(LTRIM(RTRIM(ISNULL(pr.SUBGRUPO_PRODUTO, '')))) AS subgrupo, UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, pr.GRADE), '')))) AS grade, UPPER(LTRIM(RTRIM(ISNULL(pr.COLECAO, '')))) AS colecao, ISNULL(P.PRODUTO, '') AS produto`;

    const groupByEntradasProjecaoAdicionais = company === 'scarfme'
      ? `, UPPER(LTRIM(RTRIM(ISNULL(pr.LINHA, '')))), UPPER(LTRIM(RTRIM(ISNULL(pr.SUBGRUPO_PRODUTO, '')))), UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, pr.GRADE), '')))), UPPER(LTRIM(RTRIM(ISNULL(pr.COLECAO, '')))), ISNULL(P.PRODUTO, '')`
      : `, UPPER(LTRIM(RTRIM(ISNULL(pr.SUBGRUPO_PRODUTO, '')))), UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, pr.GRADE), '')))), UPPER(LTRIM(RTRIM(ISNULL(pr.COLECAO, '')))), ISNULL(P.PRODUTO, '')`;

    // Reutiliza params já registrados, apenas troca prefixo da tabela na string SQL
    const grupoFilterEntradas = grupoFilter ? grupoFilter.replace(/p\./g, 'pr.') : '';
    const linhaFilterEntradas = linhaFilter ? linhaFilter.replace(/p\./g, 'pr.') : '';
    const colecaoFilterEntradas = colecaoFilter ? colecaoFilter.replace(/p\./g, 'pr.') : '';
    const subgrupoFilterEntradas = subgrupoFilter ? subgrupoFilter.replace(/p\./g, 'pr.') : '';
    const gradeFilterEntradas = gradeFilter ? gradeFilter.replace(/p\./g, 'pr.') : '';
    const exclusionFilterEntradas = buildExclusionFilter(request, company, 'pr', 'excludedLineProjecaoEntradas');
    const nerdOnlyEletronicosFilterEntradas = buildNerdOnlyLinhaEletronicosFilter(company, 'pr');

    let matrizProjecaoFilialFilter = '';
    let lojasProjecaoFilterSaidas = '';
    {
      const companyConf = await resolveCompanyLive(company);
      if (companyConf) {
        const matrizFiliais: string[] = company === 'scarfme' ? ['SCARF ME - MATRIZ'] : company === 'nerd' ? ['NERD'] : [];
        if (matrizFiliais.length > 0) {
          matrizFiliais.forEach((f, i) => request.input(`matrizProjecaoFilial${i}`, sql.VarChar, f));
          const mPlaceholders = matrizFiliais.map((_, i) => `@matrizProjecaoFilial${i}`).join(', ');
          matrizProjecaoFilialFilter = `AND E.FILIAL IN (${mPlaceholders})`;
        }
        const filiais = companyConf.filialFilters['inventory'] ?? [];
        const ecommerceFilials = companyConf.ecommerceFilials ?? [];
        const lojasNormais = filiais.filter(f =>
          company === 'scarfme' ? f !== 'SCARF ME - MATRIZ' && !ecommerceFilials.includes(f)
          : company === 'nerd' ? f !== 'NERD'
          : true
        );
        if (lojasNormais.length > 0) {
          lojasNormais.forEach((f, i) => request.input(`lojaSaidaProjecao${i}`, sql.VarChar, f));
          const lPlaceholders = lojasNormais.map((_, i) => `@lojaSaidaProjecao${i}`).join(', ');
          lojasProjecaoFilterSaidas = `AND S.FILIAL IN (${lPlaceholders})`;
        }
      }
    }

    const entradasPorMesQuery = `
      SELECT
        ${categoriaFieldEntradas} AS categoria
        ${camposEntradasProjecaoAdicionais},
        UPPER(LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, '')))) AS cor,
        MONTH(E.EMISSAO) AS mes,
        SUM(CAST(P.QTDE AS FLOAT)) AS entradas
      FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
      LEFT JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK) ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
      LEFT JOIN PRODUTOS pr WITH (NOLOCK) ON pr.PRODUTO = P.PRODUTO
      WHERE pr.PRODUTO IS NOT NULL
        AND E.EMISSAO >= @anoAtualStart AND E.EMISSAO < @periodoEndMesAtual
        ${matrizProjecaoFilialFilter}
        ${grupoFilterEntradas}
        ${linhaFilterEntradas}
        ${colecaoFilterEntradas}
        ${subgrupoFilterEntradas}
        ${gradeFilterEntradas}
        ${exclusionFilterEntradas}
        ${nerdOnlyEletronicosFilterEntradas}
        AND ${categoriaFieldEntradas} <> ''
        AND ${categoriaFieldEntradas} <> 'SEM GRUPO'
        AND ${categoriaFieldEntradas} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaFieldEntradas)}
        AND NOT EXISTS (
          SELECT 1
          FROM ESTOQUE_PROD_SAI AS S WITH (NOLOCK)
          LEFT JOIN ESTOQUE_PROD1_SAI AS PS WITH (NOLOCK) ON S.ROMANEIO_PRODUTO = PS.ROMANEIO_PRODUTO
          WHERE PS.PRODUTO = P.PRODUTO
            AND ISNULL(PS.COR_PRODUTO, '') = ISNULL(P.COR_PRODUTO, '')
            AND CAST(S.EMISSAO AS DATE) = CAST(E.EMISSAO AS DATE)
            ${lojasProjecaoFilterSaidas}
        )
      GROUP BY ${categoriaFieldEntradas}${groupByEntradasProjecaoAdicionais}, UPPER(LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, '')))), MONTH(E.EMISSAO)
    `;

    const entradasPorMesResult = await request.query<{
      categoria: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      produto?: string;
      cor?: string;
      mes: number;
      entradas: number | null;
    }>(entradasPorMesQuery);

    // Processar dados
    const mesesNomes = ['JAN', 'FEV', 'MAR', 'ABR', 'MAI', 'JUN', 'JUL', 'AGO', 'SET', 'OUT', 'NOV', 'DEZ'];
    
    // Sempre usar nível máximo de detalhe (categoria + linha + subgrupo + grade + coleção),
    // para permitir expansão no frontend (mesma regra do fetchEstoquePorCategoria).
    // Os filtros (grupos, linhas, subgrupos, grades) continuam aplicados no WHERE das queries.
    const nivelAgrupamento = 2;
    
    // Mapear estoque atual (chave sempre no nível máximo)
    const descricaoMap = new Map<string, string>();
    const corDisplayMap = new Map<string, string>(); // cor display (descrição legível)
    const estoqueMap = new Map<string, number>();
    estoqueResult.recordset.forEach(row => {
      const key = `${row.categoria}|${row.linha || ''}|${row.subgrupo || ''}|${row.grade || ''}|${row.colecao || ''}|${row.produto || ''}|${row.cor || ''}`;
      const estoqueAtual = Number(row.estoqueAtual ?? 0);
      estoqueMap.set(key, (estoqueMap.get(key) || 0) + estoqueAtual);
      if (row.descricao && !descricaoMap.has(key)) descricaoMap.set(key, row.descricao);
      if (!corDisplayMap.has(key)) corDisplayMap.set(key, getColorDescription(row.cor, row.corDesc));
    });

    // Mapear vendas do ano passado por mês (varejo) — chave sempre nível máximo
    const vendasAnoPassadoMap = new Map<string, Map<number, number>>();
    const vendasAnoPassadoVarejoMap = new Map<string, Map<number, number>>();
    const vendasAnoPassadoEcommerceMap = new Map<string, Map<number, number>>();
    vendasAnoPassadoResult.recordset.forEach(row => {
      const key = `${row.categoria}|${row.linha || ''}|${row.subgrupo || ''}|${row.grade || ''}|${row.colecao || ''}|${(row as any).produto || ''}|${(row as any).cor || ''}`;
      if (!vendasAnoPassadoMap.has(key)) {
        vendasAnoPassadoMap.set(key, new Map());
      }
      if (!vendasAnoPassadoVarejoMap.has(key)) {
        vendasAnoPassadoVarejoMap.set(key, new Map());
      }
      const mesMap = vendasAnoPassadoMap.get(key)!;
      const mesMapVarejo = vendasAnoPassadoVarejoMap.get(key)!;
      const mesNumero = row.mes;
      const vendasAtual = Number(row.vendas ?? 0);
      mesMap.set(mesNumero, (mesMap.get(mesNumero) || 0) + vendasAtual);
      mesMapVarejo.set(mesNumero, (mesMapVarejo.get(mesNumero) || 0) + vendasAtual);
    });

    // Somar vendas de e-commerce do ano passado (e no map combinado e no map só e-commerce)
    ecommerceAnoPassadoResult.recordset.forEach(row => {
      const key = `${row.categoria}|${row.linha || ''}|${row.subgrupo || ''}|${row.grade || ''}|${row.colecao || ''}|${(row as any).produto || ''}|${(row as any).cor || ''}`;
      if (!vendasAnoPassadoMap.has(key)) {
        vendasAnoPassadoMap.set(key, new Map());
      }
      if (!vendasAnoPassadoEcommerceMap.has(key)) {
        vendasAnoPassadoEcommerceMap.set(key, new Map());
      }
      const mesMap = vendasAnoPassadoMap.get(key)!;
      const mesMapEcommerce = vendasAnoPassadoEcommerceMap.get(key)!;
      const mesNumero = row.mes;
      const vendasEcommerce = Number(row.vendas ?? 0);
      mesMap.set(mesNumero, (mesMap.get(mesNumero) || 0) + vendasEcommerce);
      mesMapEcommerce.set(mesNumero, (mesMapEcommerce.get(mesNumero) || 0) + vendasEcommerce);
    });

    // Mapear vendas do mês atual (varejo e e-commerce separados para tooltip na linha "venda real")
    const vendasMesAtualMap = new Map<string, number>();
    const vendasVarejoMesAtualMap = new Map<string, number>();
    const vendasEcommerceMesAtualMap = new Map<string, number>();
    vendasMesAtualResult.recordset.forEach(row => {
      const key = `${row.categoria}|${row.linha || ''}|${row.subgrupo || ''}|${row.grade || ''}|${row.colecao || ''}|${(row as any).produto || ''}|${(row as any).cor || ''}`;
      const vendasAtual = Number(row.vendas ?? 0);
      vendasMesAtualMap.set(key, (vendasMesAtualMap.get(key) || 0) + vendasAtual);
      vendasVarejoMesAtualMap.set(key, (vendasVarejoMesAtualMap.get(key) || 0) + vendasAtual);
      // Capturar descrição para produtos que podem não ter estoque (segunda passagem)
      if ((row as any).descricao && !descricaoMap.has(key)) descricaoMap.set(key, (row as any).descricao);
    });

    // Somar vendas de e-commerce do mês atual
    ecommerceMesAtualResult.recordset.forEach(row => {
      const key = `${row.categoria}|${row.linha || ''}|${row.subgrupo || ''}|${row.grade || ''}|${row.colecao || ''}|${(row as any).produto || ''}|${(row as any).cor || ''}`;
      const vendasEcommerce = Number(row.vendas ?? 0);
      vendasMesAtualMap.set(key, (vendasMesAtualMap.get(key) || 0) + vendasEcommerce);
      vendasEcommerceMesAtualMap.set(key, (vendasEcommerceMesAtualMap.get(key) || 0) + vendasEcommerce);
    });

    // Vendas reais por mês (ano atual): total e breakdown varejo/e-commerce para tooltip em todos os meses
    const vendasReaisPorMesMap = new Map<string, Map<number, number>>();
    const vendasReaisVarejoPorMesMap = new Map<string, Map<number, number>>();
    const vendasReaisEcommercePorMesMap = new Map<string, Map<number, number>>();
    vendasAnoAtualPorMesResult.recordset.forEach(row => {
      const key = `${row.categoria}|${row.linha || ''}|${row.subgrupo || ''}|${row.grade || ''}|${row.colecao || ''}|${(row as any).produto || ''}|${(row as any).cor || ''}`;
      if (!vendasReaisPorMesMap.has(key)) {
        vendasReaisPorMesMap.set(key, new Map());
        vendasReaisVarejoPorMesMap.set(key, new Map());
      }
      const mesMap = vendasReaisPorMesMap.get(key)!;
      const mesMapVarejo = vendasReaisVarejoPorMesMap.get(key)!;
      const mesNumero = row.mes;
      const v = Number(row.vendas ?? 0);
      mesMap.set(mesNumero, (mesMap.get(mesNumero) || 0) + v);
      mesMapVarejo.set(mesNumero, (mesMapVarejo.get(mesNumero) || 0) + v);
      // Capturar descrição para produtos que podem não ter estoque (segunda passagem)
      if ((row as any).descricao && !descricaoMap.has(key)) descricaoMap.set(key, (row as any).descricao);
    });
    ecommerceAnoAtualPorMesResult.recordset.forEach(row => {
      const key = `${row.categoria}|${row.linha || ''}|${row.subgrupo || ''}|${row.grade || ''}|${row.colecao || ''}|${(row as any).produto || ''}|${(row as any).cor || ''}`;
      if (!vendasReaisPorMesMap.has(key)) {
        vendasReaisPorMesMap.set(key, new Map());
        vendasReaisEcommercePorMesMap.set(key, new Map());
      }
      const mesMap = vendasReaisPorMesMap.get(key)!;
      if (!vendasReaisEcommercePorMesMap.has(key)) vendasReaisEcommercePorMesMap.set(key, new Map());
      const mesMapEcommerce = vendasReaisEcommercePorMesMap.get(key)!;
      const mesNumero = row.mes;
      const v = Number(row.vendas ?? 0);
      mesMap.set(mesNumero, (mesMap.get(mesNumero) || 0) + v);
      mesMapEcommerce.set(mesNumero, (mesMapEcommerce.get(mesNumero) || 0) + v);
    });

    // Mapear vendas mês anterior e últimos 30 dias (regra dos primeiros 5 dias)
    const vendasMesAnteriorMap = new Map<string, number>();
    const vendasUltimos30DiasMap = new Map<string, number>();
    vendasMesAnterior30DiasResult.recordset.forEach(row => {
      const key = `${row.categoria}|${row.linha || ''}|${row.subgrupo || ''}|${row.grade || ''}|${row.colecao || ''}|${(row as any).produto || ''}|${(row as any).cor || ''}`;
      const vma = Number(row.vendasMesAnterior ?? 0);
      const v30 = Number(row.vendas30Dias ?? 0);
      if (vma > 0) vendasMesAnteriorMap.set(key, vma);
      if (v30 > 0) vendasUltimos30DiasMap.set(key, v30);
    });
    ecommerceMesAnterior30DiasResult.recordset.forEach(row => {
      const key = `${row.categoria}|${row.linha || ''}|${row.subgrupo || ''}|${row.grade || ''}|${row.colecao || ''}|${(row as any).produto || ''}|${(row as any).cor || ''}`;
      const vma = Number(row.vendasMesAnterior ?? 0);
      const v30 = Number(row.vendas30Dias ?? 0);
      if (vma > 0) vendasMesAnteriorMap.set(key, (vendasMesAnteriorMap.get(key) || 0) + vma);
      if (v30 > 0) vendasUltimos30DiasMap.set(key, (vendasUltimos30DiasMap.get(key) || 0) + v30);
    });

    // Mapear entradas por mês do ano atual (para reconstrução retroativa do estoque dos meses passados)
    const entradasPorMesMap = new Map<string, Map<number, number>>();
    entradasPorMesResult.recordset.forEach(row => {
      const key = `${row.categoria}|${row.linha || ''}|${row.subgrupo || ''}|${row.grade || ''}|${row.colecao || ''}|${row.produto || ''}|${row.cor || ''}`;
      if (!entradasPorMesMap.has(key)) entradasPorMesMap.set(key, new Map());
      const mesMap = entradasPorMesMap.get(key)!;
      mesMap.set(row.mes, (mesMap.get(row.mes) || 0) + Number(row.entradas ?? 0));
    });

    // Gerar projeções para 12 meses a partir do mês atual
    const categoriasMap = new Map<string, ProjecaoCategoria>();

    estoqueMap.forEach((estoqueInicial, key) => {
      // Chave no formato categoria|linha|subgrupo|grade|colecao|produto|cor
      const parts = key.split('|');
      const categoria = parts[0];
      const linha = parts[1] || undefined;
      const subgrupo = parts[2] || undefined;
      const grade = parts[3] || undefined;
      const colecao = parts[4] || undefined;
      const produto = parts[5] || undefined;
      const cor = corDisplayMap.get(key) || undefined; // descrição legível (ex: "BRANCO", "PRETO")
      const descricao = descricaoMap.get(key) || undefined;

      if (!categoriasMap.has(key)) {
        categoriasMap.set(key, {
          categoria,
          linha,
          subgrupo,
          grade,
          colecao,
          produto,
          descricao,
          cor,
          meses: [],
        });
      }

      const projecao = categoriasMap.get(key)!;
      let estoqueAtual = estoqueInicial;
      const vendasAnoPassadoPorMes = vendasAnoPassadoMap.get(key) || new Map();
      const vendasAnoPassadoVarejoPorMes = vendasAnoPassadoVarejoMap.get(key) || new Map();
      const vendasAnoPassadoEcommercePorMes = vendasAnoPassadoEcommerceMap.get(key) || new Map();
      const vendasMesAtual = vendasMesAtualMap.get(key) || 0;
      const vendasReaisPorMes = vendasReaisPorMesMap.get(key) || new Map();
      const vendasReaisVarejoPorMes = vendasReaisVarejoPorMesMap.get(key) || new Map();
      const vendasReaisEcommercePorMes = vendasReaisEcommercePorMesMap.get(key) || new Map();

      // Calcular total de vendas do ano passado (para usar como fallback se não houver dados do mês específico)
      let totalVendasAnoPassado = 0;
      vendasAnoPassadoPorMes.forEach(v => totalVendasAnoPassado += v);
      const projecaoMensalMedia = totalVendasAnoPassado > 0 ? (totalVendasAnoPassado / 12) * 1.1 : 0;

      const diasNoMesAtual = new Date(anoAtual, mesAtual, 0).getDate();
      const diasCorridos = now.getDate();

      // Todos os 12 meses do ano (JAN a DEZ) para comparativo anual
      for (let i = 0; i < 12; i++) {
        const mesIndex = i;
        const ano = anoAtual;
        const mesNumero = mesIndex + 1;
        const isMesAtual = mesNumero === mesAtual;
        const isMesPassado = mesNumero < mesAtual;

        let vendas: number;
        let estoqueProjecao: number;
        let vendasReais: number | undefined;
        let vendasVarejoProj: number | undefined;
        let vendasEcommerceProj: number | undefined;

        const varejoMesAnoPassado = vendasAnoPassadoVarejoPorMes.get(mesNumero) || 0;
        const ecommerceMesAnoPassado = vendasAnoPassadoEcommercePorMes.get(mesNumero) || 0;
        const totalLy = varejoMesAnoPassado + ecommerceMesAnoPassado;

        if (isMesPassado) {
          // Mês já passado: tooltip = valores reais ano passado; projeção = soma do tooltip + 10%
          if (totalLy > 0) {
            vendas = Math.round(totalLy * 1.1);
          } else {
            const vendasMesAnoPassado = vendasAnoPassadoPorMes.get(mesNumero) || 0;
            vendas = vendasMesAnoPassado > 0 ? Math.round(vendasMesAnoPassado * 1.1) : Math.round(projecaoMensalMedia);
          }
          estoqueProjecao = 0; // frontend exibe "-"
          const realDoMes = vendasReaisPorMes.get(mesNumero);
          if (realDoMes != null) vendasReais = Math.round(realDoMes);
          vendasVarejoProj = Math.round(varejoMesAnoPassado);
          vendasEcommerceProj = Math.round(ecommerceMesAnoPassado);
        } else if (isMesAtual) {
          // Mesmo critério dos demais meses: tooltip = ano passado; projeção = soma do tooltip + 10%
          if (totalLy > 0) {
            vendas = Math.round(totalLy * 1.1);
          } else {
            const vendasMesAnoPassado = vendasAnoPassadoPorMes.get(mesNumero) || 0;
            vendas = vendasMesAnoPassado > 0 ? Math.round(vendasMesAnoPassado * 1.1) : Math.round(projecaoMensalMedia);
          }
          vendasReais = Math.round(vendasMesAtual);
          vendasVarejoProj = Math.round(varejoMesAnoPassado);
          vendasEcommerceProj = Math.round(ecommerceMesAnoPassado);
          estoqueProjecao = estoqueAtual; // estoque no início do mês (exibido)
        } else {
          // Mês futuro: tooltip = valores reais ano passado; projeção = soma do tooltip + 10%
          if (totalLy > 0) {
            vendas = Math.round(totalLy * 1.1);
          } else {
            const vendasMesAnoPassado = vendasAnoPassadoPorMes.get(mesNumero) || 0;
            vendas = vendasMesAnoPassado > 0 ? Math.round(vendasMesAnoPassado * 1.1) : Math.round(projecaoMensalMedia);
          }
          estoqueProjecao = estoqueAtual;
          vendasVarejoProj = Math.round(varejoMesAnoPassado);
          vendasEcommerceProj = Math.round(ecommerceMesAnoPassado);
        }
        // Atualizar estoque apenas para mês atual e futuros (não para passados)
        if (!isMesPassado) {
          const vendasADescontar = isMesAtual && vendasReais != null
            ? Math.max(0, vendas - vendasReais)
            : vendas;
          estoqueAtual = Math.max(0, estoqueAtual - vendasADescontar);
        }

        const varejoReal = isMesAtual
          ? Math.round(vendasVarejoMesAtualMap.get(key) || 0)
          : Math.round(vendasReaisVarejoPorMes.get(mesNumero) || 0);
        const ecommerceReal = isMesAtual
          ? Math.round(vendasEcommerceMesAtualMap.get(key) || 0)
          : Math.round(vendasReaisEcommercePorMes.get(mesNumero) || 0);
        const temReal = vendasReais != null || varejoReal > 0 || ecommerceReal > 0;
        projecao.meses.push({
          categoria,
          linha,
          subgrupo,
          grade,
          colecao,
          mes: mesesNomes[mesIndex],
          mesNumero,
          ano,
          vendas,
          estoque: estoqueProjecao,
          duracao: 0, // preenchido abaixo
          isMesAtual,
          isMesPassado,
          ...(vendasReais !== undefined && { vendasReais }),
          ...(vendasVarejoProj !== undefined && { vendasVarejo: vendasVarejoProj }),
          ...(vendasEcommerceProj !== undefined && { vendasEcommerce: vendasEcommerceProj }),
          ...(temReal && { vendasVarejoReal: varejoReal, vendasEcommerceReal: ecommerceReal }),
        });
      }

      // Duração: só para meses com estoque (mês atual e futuros); passados ficam 0
      const diasRestantesMesAtual = diasNoMesAtual - diasCorridos;
      for (let i = 0; i < projecao.meses.length; i++) {
        const mesI = projecao.meses[i];
        if (mesI.estoque <= 0) continue; // mês passado ou sem estoque
        let remaining = mesI.estoque;
        let totalDias = 0;
        let ultimoConsumoDiario = 0;
        const startJ = i;

        for (let j = startJ; j < projecao.meses.length; j++) {
          const mesJ = projecao.meses[j];
          const isMesAtualJ = mesJ.isMesAtual;
          // Mês atual: apenas a diferença (projeção − vendas reais) e apenas dias restantes no mês
          const vendasMes = isMesAtualJ && mesJ.vendasReais != null
            ? Math.max(0, mesJ.vendas - mesJ.vendasReais)
            : mesJ.vendas;
          const diasNoMes = isMesAtualJ && diasRestantesMesAtual > 0
            ? diasRestantesMesAtual
            : new Date(mesJ.ano, mesJ.mesNumero, 0).getDate();
          if (diasNoMes <= 0 || vendasMes <= 0) continue;
          const consumoDiario = vendasMes / diasNoMes;
          ultimoConsumoDiario = consumoDiario;
          const diasParaEsvaziar = remaining / consumoDiario;
          if (diasParaEsvaziar >= diasNoMes) {
            totalDias += diasNoMes;
            remaining -= vendasMes;
          } else {
            totalDias += Math.round(diasParaEsvaziar);
            remaining = 0; // já contabilizado nos dias acima; evita somar de novo no bloco "remaining > 0"
            break;
          }
        }
        // Só estender com consumo do último mês se sobrou estoque após consumir meses INTEIROS (ex.: além de dezembro)
        if (remaining > 0 && ultimoConsumoDiario > 0) {
          totalDias += Math.round(remaining / ultimoConsumoDiario);
        } else if (remaining > 0) {
          // Sem meses seguintes (ex.: duração em dezembro): usar consumo do próprio último mês da janela
          const ultimoMes = projecao.meses[projecao.meses.length - 1];
          const diasNoUltimoMes = new Date(ultimoMes.ano, ultimoMes.mesNumero, 0).getDate();
          if (diasNoUltimoMes > 0 && ultimoMes.vendas > 0) {
            const consumoDiario = ultimoMes.vendas / diasNoUltimoMes;
            totalDias += Math.round(remaining / consumoDiario);
          }
        }
        const estoqueUsado = projecao.meses[i].estoque;
        projecao.meses[i].duracao = estoqueUsado > 0 ? totalDias : 0;
      }

      // Reconstruir estoque retroativo dos meses passados a partir do estoque atual.
      // Fórmula (mesma lógica do controle de estoque):
      //   estoque_inicio_mes(m) = estoque_inicio_mes(m+1) + vendas_reais(m) - entradas(m)
      // Partindo de: estoque_inicio_mesAtual = estoqueAgora + vendasMesAtualAteHoje - entradasMesAtualAteHoje
      if (mesAtual > 1) {
        const entradasPorMes = entradasPorMesMap.get(key) || new Map<number, number>();
        const vendasMesAtualTotal = vendasMesAtualMap.get(key) || 0;
        const entradasMesAtual = entradasPorMes.get(mesAtual) || 0;
        let estoqueReconstruido = Math.max(0, estoqueInicial + vendasMesAtualTotal - entradasMesAtual);
        for (let m = mesAtual - 1; m >= 1; m--) {
          const vendasMes = vendasReaisPorMes.get(m) || 0;
          const entradasMes = entradasPorMes.get(m) || 0;
          estoqueReconstruido = Math.max(0, estoqueReconstruido + vendasMes - entradasMes);
          const mesEntry = projecao.meses[m - 1];
          if (mesEntry && mesEntry.isMesPassado) {
            mesEntry.estoqueRealSnapshot = estoqueReconstruido;
            if (estoqueReconstruido > 0 && vendasMes > 0) {
              const diasNoMes = new Date(anoAtual, m, 0).getDate();
              mesEntry.duracaoRealSnapshot = Math.round(estoqueReconstruido / (vendasMes / diasNoMes));
            } else {
              mesEntry.duracaoRealSnapshot = 0;
            }
          }
        }
      }
    });

    // Segunda passagem: capturar vendas de produtos SEM estoque que venderam no ANO ATUAL.
    // Esses produtos não entram no estoqueMap, logo ficam ausentes do categoriasMap e suas
    // vendasReais seriam perdidas na agregação por linha no frontend.
    // Fonte: apenas vendasMesAtualMap (mês corrente) e vendasReaisPorMesMap (ano atual por mês)
    // → nunca inclui produtos que só venderam no ano passado.
    const todasChavesVendas = new Set([
      ...vendasMesAtualMap.keys(),      // vendas do mês atual (ano corrente)
      ...vendasReaisPorMesMap.keys(),   // vendas mensais do ano corrente
    ]);

    todasChavesVendas.forEach((key) => {
      if (categoriasMap.has(key)) return; // já processado pelo loop do estoque

      const parts = key.split('|');
      const categoria = parts[0];
      if (!categoria || categoria === '' || categoria === 'SEM LINHA' || categoria === 'SEM GRUPO') return;

      const linha = parts[1] || undefined;
      const subgrupo = parts[2] || undefined;
      const grade = parts[3] || undefined;
      const colecao = parts[4] || undefined;
      const produto = parts[5] || undefined;
      // cor: extraída da chave (código bruto, ex: "03").
      // Tenta corDisplayMap primeiro, depois o mapeamento estático colorMapping.json
      // (mesmo caminho dos produtos com estoque via getColorDescription), e por último
      // usa o código bruto como fallback para nunca exibir apenas o número.
      const corRaw = parts[6] || undefined;
      const cor = corRaw
        ? (corDisplayMap.get(key) || getColorDescription(corRaw, '') || corRaw)
        : undefined;

      const vendasMesAtual = vendasMesAtualMap.get(key) || 0;
      const vendasReaisPorMes = vendasReaisPorMesMap.get(key) || new Map();
      const vendasAnoPassadoPorMes = vendasAnoPassadoMap.get(key) || new Map();
      const vendasAnoPassadoVarejoPorMes = vendasAnoPassadoVarejoMap.get(key) || new Map();
      const vendasAnoPassadoEcommercePorMes = vendasAnoPassadoEcommerceMap.get(key) || new Map();

      // Só adicionar se houver vendas reais nesse mês ou no ano atual
      const temVendasReaisAnoAtual = vendasMesAtual > 0 || [...vendasReaisPorMes.values()].some(v => v > 0);
      if (!temVendasReaisAnoAtual) return;

      const projecao: ProjecaoCategoria = {
        categoria,
        linha,
        subgrupo,
        grade,
        colecao,
        produto,
        descricao: descricaoMap.get(key),
        cor,   // preserva cor para que expansão produto+cor funcione no frontend
        meses: [],
      };

      const diasNoMesAtual = new Date(anoAtual, mesAtual, 0).getDate();
      const diasCorridos = now.getDate();

      for (let i = 0; i < 12; i++) {
        const mesNumero = i + 1;
        const isMesAtual = mesNumero === mesAtual;
        const isMesPassado = mesNumero < mesAtual;

        const varejoMesAnoPassado = vendasAnoPassadoVarejoPorMes.get(mesNumero) || 0;
        const ecommerceMesAnoPassado = vendasAnoPassadoEcommercePorMes.get(mesNumero) || 0;
        const totalLy = varejoMesAnoPassado + ecommerceMesAnoPassado;

        let vendas: number;
        if (totalLy > 0) {
          vendas = Math.round(totalLy * 1.1);
        } else {
          const vendasMesAnoPassado = vendasAnoPassadoPorMes.get(mesNumero) || 0;
          vendas = vendasMesAnoPassado > 0 ? Math.round(vendasMesAnoPassado * 1.1) : 0;
        }

        let vendasReais: number | undefined;
        if (isMesAtual) {
          vendasReais = Math.round(vendasMesAtual);
        } else {
          const realDoMes = vendasReaisPorMes.get(mesNumero);
          if (realDoMes != null) vendasReais = Math.round(realDoMes);
        }

        const varejoReal = isMesAtual
          ? Math.round(vendasVarejoMesAtualMap.get(key) || 0)
          : Math.round(vendasReaisVarejoPorMesMap.get(key)?.get(mesNumero) || 0);
        const ecommerceReal = isMesAtual
          ? Math.round(vendasEcommerceMesAtualMap.get(key) || 0)
          : Math.round(vendasReaisEcommercePorMesMap.get(key)?.get(mesNumero) || 0);
        const temReal = vendasReais != null || varejoReal > 0 || ecommerceReal > 0;

        projecao.meses.push({
          categoria,
          linha,
          subgrupo,
          grade,
          colecao,
          mes: mesesNomes[i],
          mesNumero,
          ano: anoAtual,
          vendas,
          estoque: 0,   // sem estoque — apenas vendasReais importa
          duracao: 0,
          isMesAtual,
          isMesPassado,
          ...(vendasReais !== undefined && { vendasReais }),
          ...(varejoMesAnoPassado > 0 && { vendasVarejo: Math.round(varejoMesAnoPassado) }),
          ...(ecommerceMesAnoPassado > 0 && { vendasEcommerce: Math.round(ecommerceMesAnoPassado) }),
          ...(temReal && { vendasVarejoReal: varejoReal, vendasEcommerceReal: ecommerceReal }),
        });
      }

      categoriasMap.set(key, projecao);
    });

    return Array.from(categoriasMap.values());
  });
}

// ─── Lista de Compra Sugerida ────────────────────────────────────────────────

export interface ProdutoVendaUltimos3Meses {
  produto: string;
  codigoBarra?: string;
  cor?: string;
  corDescricao?: string;
  descricao: string;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
  vendas3meses: number;
  /** Qtde vendida nos últimos 60 dias (referência visual na lista ABC) */
  vendas60dias: number;
  /** Qtde vendida no mês atual (até agora), usada para duração real */
  vendasMesAtual: number;
  valor3meses: number;
  /** Custo unitário de reposição (PRODUTOS.CUSTO_REPOSICAO1), alinhado ao restante do estoque */
  custoUnitario: number;
  /** Estoque atual (soma de todas as filiais filtradas) */
  estoqueAtual: number;
  primeiraEntradaFilial?: string | null;
  diasHistoricoFilial?: number;
  mesesHistoricoFilial?: number;
  historicoParcial?: boolean;
  percParticipacao: number;
  qtdSugerida: number;
}

export async function fetchTopProdutosUltimos3Meses({
  company,
  filial,
  categoria,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  produtos,
  qtdCompra,
  porCor = false,
  includeHistorico = false,
  limit = 50,
  allowedFiliais,
  nerdLinha,
}: {
  company?: string;
  filial?: string | null;
  categoria?: string | null;
  grupos?: string[] | null;
  linhas?: string[] | null;
  colecoes?: string[] | null;
  subgrupos?: string[] | null;
  grades?: string[] | null;
  produtos?: string[] | null;
  qtdCompra: number;
  porCor?: boolean;
  includeHistorico?: boolean;
  limit?: number;
  allowedFiliais?: string[] | null;
  /** (NERD) Escopo de linha — ver buildNerdOnlyLinhaEletronicosFilter. Padrão ELETRONICOS. */
  nerdLinha?: string | null;
}): Promise<ProdutoVendaUltimos3Meses[]> {
  return withRequest(async (request) => {
    const filialSel = filial ?? null;
    const useCoresTable = company === 'nerd';
    const now = new Date();
    const fimPeriodo = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    // Últimos 12 meses
    const inicio12Meses = new Date(fimPeriodo);
    inicio12Meses.setDate(inicio12Meses.getDate() - 365);
    const inicio60dias = new Date(fimPeriodo);
    inicio60dias.setDate(inicio60dias.getDate() - 60);
    const inicioMesAtual = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1));
    request.input('inicio3m', sql.DateTime, inicio12Meses);
    request.input('fim3m', sql.DateTime, fimPeriodo);
    request.input('inicio60d', sql.DateTime, inicio60dias);
    request.input('inicioMesAtual', sql.DateTime, inicioMesAtual);
    request.input('lc_limit', sql.Int, limit);

    // Quando se busca por código de produto específico (lookup de preço unitário),
    // os filtros de empresa/exclusão/filial são ignorados nas queries de vendas/estoque
    // para incluir todas as filiais e obter o preço real.
    // Porém, os filtros de histórico (primeira entrada/venda por filial) SEMPRE usam filial
    // para que mesesHistoricoFilial reflita o período real do produto naquela filial.
    const isProdutoLookup = produtos != null && produtos.length > 0;

    const vendasFilialFilter = isProdutoLookup
      ? ''
      : await buildVendasFilialFilter(request, company, filialSel, 'vp', allowedFiliais);
    const estoqueFilialFilter = isProdutoLookup ? '' : await buildFilialFilter(request, company, filialSel, 'e2', allowedFiliais);
    // Filtros de histórico sempre respeitam filial (preço ignora filial, mas período histórico não)
    const entradaEstoqueFilialFilter = await buildEntradaFilialFilter(request, company, filialSel, 'E', 'lcHistEntradaEstoque', allowedFiliais);
    const entradaLojaFilialFilter = await buildEntradaFilialFilter(request, company, filialSel, 'LE', 'lcHistEntradaLoja', allowedFiliais);
    const grupoFilter = isProdutoLookup ? '' : buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = isProdutoLookup ? '' : buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = isProdutoLookup ? '' : buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = isProdutoLookup ? '' : buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = isProdutoLookup ? '' : buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = isProdutoLookup ? '' : buildExclusionFilter(request, company, 'p', 'excludedLineLc');
    const nerdOnlyEletronicosFilter = isProdutoLookup ? '' : buildNerdOnlyLinhaEletronicosFilter(company, 'p', nerdLinha);

    // Filtro de categoria específica (se informado)
    let categoriaFilter = '';
    if (categoria) {
      const categoriaField = company === 'nerd'
        ? 'UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, \'\'))))'
        : 'UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, \'\'))))';
      request.input('lcCategoria', sql.VarChar, categoria.trim().toUpperCase());
      categoriaFilter = `AND ${categoriaField} = @lcCategoria`;
    }

    // Filtro de produtos específicos (para busca de preço unitário)
    let produtosFilter = '';
    if (produtos && produtos.length > 0) {
      const produtosNorm = produtos.map(p => p.trim()).filter(p => p !== '');
      if (produtosNorm.length === 1) {
        request.input('lcProduto0', sql.VarChar, produtosNorm[0]);
        produtosFilter = `AND LTRIM(RTRIM(ISNULL(vp.PRODUTO, ''))) = @lcProduto0`;
      } else if (produtosNorm.length > 1) {
        produtosNorm.forEach((p, i) => request.input(`lcProduto${i}`, sql.VarChar, p));
        const placeholders = produtosNorm.map((_, i) => `@lcProduto${i}`).join(', ');
        produtosFilter = `AND LTRIM(RTRIM(ISNULL(vp.PRODUTO, ''))) IN (${placeholders})`;
      }
    }

    const produtosFilterEc = produtosFilter.replace(/vp\./g, 'fp.');
    const ecommerceFatFilialFilter =
      company === 'scarfme' && !isProdutoLookup
        ? await buildScarfmeEcommerceFaturamentoFilialFilter(request, filialSel, 'lcEcFil', allowedFiliais)
        : '';
    const mergeScarfmeEcommerce =
      company === 'scarfme' &&
      !isProdutoLookup &&
      ecommerceFatFilialFilter !== '' &&
      !ecommerceFatFilialFilter.includes('1=0');

    const coresJoin = (porCor && useCoresTable)
      ? `LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(vp.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(vp.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, vp.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `vp.COR_PRODUTO`)}))`
      : '';

    const corDescricaoExpr = useCoresTable
      ? `COALESCE(c.DESC_COR, vp.DESC_COR_PRODUTO, vp.COR_PRODUTO)`
      : `COALESCE(vp.DESC_COR_PRODUTO, vp.COR_PRODUTO)`;

    const barcodeGroupBy = porCor
      ? `pb.PRODUTO, ISNULL(pb.COR_PRODUTO, '')`
      : `pb.PRODUTO`;
    const barcodeSelectCor = porCor
      ? "ISNULL(pb.COR_PRODUTO, '') AS cor,"
      : '';
    const barcodeJoinCorVp = porCor
      ? " AND ISNULL(pb_vp.cor, '') = ISNULL(vp.COR_PRODUTO, '')"
      : '';
    const barcodeJoinCorFp = porCor
      ? " AND ISNULL(pb_fp.cor, '') = ISNULL(fp.COR_PRODUTO, '')"
      : '';
    const barcodeLookupSubquery = `
      SELECT
        pb.PRODUTO,
        ${barcodeSelectCor}
        MIN(LTRIM(RTRIM(pb.CODIGO_BARRA))) AS codigoBarra
      FROM PRODUTOS_BARRA pb WITH (NOLOCK)
      WHERE ISNULL(LTRIM(RTRIM(pb.CODIGO_BARRA)), '') <> ''
      GROUP BY ${barcodeGroupBy}
    `;

    const estoqueJoinSubquery = `
      LEFT JOIN (
        SELECT
          e2.PRODUTO,
          ${porCor ? "ISNULL(e2.COR_PRODUTO, '') AS cor," : ""}
          SUM(CASE WHEN e2.ESTOQUE > 0 THEN e2.ESTOQUE ELSE 0 END) AS estoqueAtual
        FROM ESTOQUE_PRODUTOS e2 WITH (NOLOCK)
        WHERE 1=1
          ${estoqueFilialFilter}
        GROUP BY e2.PRODUTO${porCor ? ", ISNULL(e2.COR_PRODUTO, '')" : ""}
      ) est ON est.PRODUTO = u.produto${porCor ? " AND ISNULL(est.cor, '') = ISNULL(u.cor, '')" : ""}
    `;

    const innerListaVarejo = `
      SELECT
        ISNULL(vp.PRODUTO, '') AS produto,
        MAX(ISNULL(pb_vp.codigoBarra, '')) AS codigoBarra,
        ${porCor ? "ISNULL(vp.COR_PRODUTO, '') AS cor," : ""}
        ${porCor ? `MAX(ISNULL(${corDescricaoExpr}, '')) AS corDescricao,` : ""}
        UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))) AS descricao,
        MAX(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) AS linha,
        MAX(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, '')))) AS subgrupo,
        MAX(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, p.GRADE), '')))) AS grade,
        MAX(LTRIM(RTRIM(ISNULL(p.COLECAO, '')))) AS colecao,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS qtde3meses,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 AND vp.DATA_VENDA >= @inicio60d THEN vp.QTDE ELSE 0 END) AS qtde60dias,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 AND vp.DATA_VENDA >= @inicioMesAtual THEN vp.QTDE ELSE 0 END) AS qtdeMesAtual,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN (vp.PRECO_LIQUIDO * vp.QTDE) - ISNULL(vp.DESCONTO_VENDA, 0) ELSE 0 END) AS valor3meses,
        MAX(ISNULL(p.CUSTO_REPOSICAO1, 0)) AS custoUnitario
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      LEFT JOIN (
        ${barcodeLookupSubquery}
      ) pb_vp ON pb_vp.PRODUTO = vp.PRODUTO${barcodeJoinCorVp}
      ${coresJoin}
      WHERE vp.DATA_VENDA >= @inicio3m
        AND vp.DATA_VENDA < @fim3m
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        ${categoriaFilter}
        ${produtosFilter}
      GROUP BY ISNULL(vp.PRODUTO, ''), ${porCor ? "ISNULL(vp.COR_PRODUTO, ''), " : ""}UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, ''))))
    `;

    const ecCoresJoinLista = porCor
      ? `LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) cb ON RTRIM(LTRIM(cb.PRODUTO)) = RTRIM(LTRIM(fp.PRODUTO))
         AND (RTRIM(LTRIM(CAST(cb.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(fp.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, cb.COR_PRODUTO) = TRY_CONVERT(INT, fp.COR_PRODUTO) AND ${corSemColisaoSql(`cb.PRODUTO`, `cb.COR_PRODUTO`, `fp.COR_PRODUTO`)}))`
      : '';

    const innerListaEcommerce = `
      SELECT
        ISNULL(fp.PRODUTO, '') AS produto,
        MAX(ISNULL(pb_fp.codigoBarra, '')) AS codigoBarra,
        ${porCor ? "ISNULL(fp.COR_PRODUTO, '') AS cor," : ""}
        ${porCor ? "MAX(ISNULL(COALESCE(cb.DESC_COR, fp.COR_PRODUTO), '')) AS corDescricao," : ""}
        UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))) AS descricao,
        MAX(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) AS linha,
        MAX(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, '')))) AS subgrupo,
        MAX(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, p.GRADE), '')))) AS grade,
        MAX(LTRIM(RTRIM(ISNULL(p.COLECAO, '')))) AS colecao,
        SUM(CAST(fp.QTDE AS FLOAT)) AS qtde3meses,
        SUM(CASE WHEN f.EMISSAO >= @inicio60d THEN CAST(fp.QTDE AS FLOAT) ELSE 0 END) AS qtde60dias,
        SUM(CASE WHEN f.EMISSAO >= @inicioMesAtual THEN CAST(fp.QTDE AS FLOAT) ELSE 0 END) AS qtdeMesAtual,
        SUM(CAST(fp.QTDE AS FLOAT) * ISNULL(fp.VALOR_LIQUIDO, 0)) AS valor3meses,
        MAX(ISNULL(p.CUSTO_REPOSICAO1, 0)) AS custoUnitario
      FROM FATURAMENTO f WITH (NOLOCK)
      JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
        ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON fp.PRODUTO = p.PRODUTO
      LEFT JOIN (
        ${barcodeLookupSubquery}
      ) pb_fp ON pb_fp.PRODUTO = fp.PRODUTO${barcodeJoinCorFp}
      ${ecCoresJoinLista}
      WHERE f.EMISSAO >= @inicio3m
        AND f.EMISSAO < @fim3m
        AND f.NOTA_CANCELADA = 0
        AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
        AND CAST(fp.QTDE AS FLOAT) > 0
        ${ecommerceFatFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        ${categoriaFilter}
        ${produtosFilterEc}
      GROUP BY ISNULL(fp.PRODUTO, ''), ${porCor ? "ISNULL(fp.COR_PRODUTO, ''), " : ""}UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, ''))))
    `;

    const query = mergeScarfmeEcommerce
      ? `
      SELECT TOP (@lc_limit)
        u.produto,
        MAX(ISNULL(u.codigoBarra, '')) AS codigoBarra,
        ${porCor ? "u.cor," : ""}
        ${porCor ? "MAX(u.corDescricao) AS corDescricao," : ""}
        u.descricao,
        MAX(u.linha) AS linha,
        MAX(u.subgrupo) AS subgrupo,
        MAX(u.grade) AS grade,
        MAX(u.colecao) AS colecao,
        SUM(u.qtde3meses) AS qtde3meses,
        SUM(u.qtde60dias) AS qtde60dias,
        SUM(u.qtdeMesAtual) AS qtdeMesAtual,
        SUM(u.valor3meses) AS valor3meses,
        MAX(u.custoUnitario) AS custoUnitario,
        MAX(ISNULL(est.estoqueAtual, 0)) AS estoqueAtual
      FROM (
        ${innerListaVarejo}
        UNION ALL
        ${innerListaEcommerce}
      ) u
      ${estoqueJoinSubquery}
      GROUP BY u.produto, ${porCor ? "u.cor, " : ""}u.descricao
      HAVING SUM(u.valor3meses) > 0
      ORDER BY SUM(u.valor3meses) DESC
    `
      : `
      SELECT TOP (@lc_limit)
        ISNULL(vp.PRODUTO, '') AS produto,
        MAX(ISNULL(pb_vp.codigoBarra, '')) AS codigoBarra,
        ${porCor ? "ISNULL(vp.COR_PRODUTO, '') AS cor," : ""}
        ${porCor ? `MAX(ISNULL(${corDescricaoExpr}, '')) AS corDescricao,` : ""}
        UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, '')))) AS descricao,
        MAX(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) AS linha,
        MAX(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, '')))) AS subgrupo,
        MAX(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, p.GRADE), '')))) AS grade,
        MAX(LTRIM(RTRIM(ISNULL(p.COLECAO, '')))) AS colecao,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN vp.QTDE ELSE 0 END) AS qtde3meses,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 AND vp.DATA_VENDA >= @inicio60d THEN vp.QTDE ELSE 0 END) AS qtde60dias,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 AND vp.DATA_VENDA >= @inicioMesAtual THEN vp.QTDE ELSE 0 END) AS qtdeMesAtual,
        SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN (vp.PRECO_LIQUIDO * vp.QTDE) - ISNULL(vp.DESCONTO_VENDA, 0) ELSE 0 END) AS valor3meses,
        MAX(ISNULL(p.CUSTO_REPOSICAO1, 0)) AS custoUnitario,
        MAX(ISNULL(est.estoqueAtual, 0)) AS estoqueAtual
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON vp.PRODUTO = p.PRODUTO
      LEFT JOIN (
        ${barcodeLookupSubquery}
      ) pb_vp ON pb_vp.PRODUTO = vp.PRODUTO${barcodeJoinCorVp}
      ${coresJoin}
      LEFT JOIN (
        SELECT
          e2.PRODUTO,
          ${porCor ? "ISNULL(e2.COR_PRODUTO, '') AS cor," : ""}
          SUM(CASE WHEN e2.ESTOQUE > 0 THEN e2.ESTOQUE ELSE 0 END) AS estoqueAtual
        FROM ESTOQUE_PRODUTOS e2 WITH (NOLOCK)
        WHERE 1=1
          ${estoqueFilialFilter}
        GROUP BY e2.PRODUTO${porCor ? ", ISNULL(e2.COR_PRODUTO, '')" : ""}
      ) est ON est.PRODUTO = ISNULL(vp.PRODUTO, '')${porCor ? " AND ISNULL(est.cor, '') = ISNULL(vp.COR_PRODUTO, '')" : ""}
      WHERE vp.DATA_VENDA >= @inicio3m
        AND vp.DATA_VENDA < @fim3m
        AND vp.QTDE > 0
        ${vendasFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        ${categoriaFilter}
        ${produtosFilter}
      GROUP BY ISNULL(vp.PRODUTO, ''), ${porCor ? "ISNULL(vp.COR_PRODUTO, ''), " : ""}UPPER(LTRIM(RTRIM(ISNULL(p.DESC_PRODUTO, ''))))
      HAVING SUM(CASE WHEN vp.QTDE_CANCELADA = 0 THEN (vp.PRECO_LIQUIDO * vp.QTDE) - ISNULL(vp.DESCONTO_VENDA, 0) ELSE 0 END) > 0
      ORDER BY valor3meses DESC
    `;

    const result = await request.query<{
      produto: string;
      codigoBarra?: string;
      cor?: string;
      corDescricao?: string;
      descricao: string;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
      qtde3meses: number;
      qtde60dias: number;
      qtdeMesAtual: number;
      valor3meses: number;
      custoUnitario: number;
      estoqueAtual: number;
    }>(query);

    const rows = result.recordset.map(r => ({
      produto: r.produto?.trim() ?? '',
      codigoBarra: (r.codigoBarra ?? '').trim() || undefined,
      ...(porCor ? { cor: (r.cor ?? "").trim() } : {}),
      ...(porCor ? { corDescricao: (r.corDescricao ?? "").trim() || undefined } : {}),
      descricao: r.descricao?.trim() ?? '',
      linha: (r.linha ?? '').trim() || undefined,
      subgrupo: (r.subgrupo ?? '').trim() || undefined,
      grade: (r.grade ?? '').trim() || undefined,
      colecao: (r.colecao ?? '').trim() || undefined,
      vendas3meses: Math.round(Number(r.qtde3meses ?? 0)),
      vendas60dias: Math.round(Number(r.qtde60dias ?? 0)),
      vendasMesAtual: Math.round(Number(r.qtdeMesAtual ?? 0)),
      valor3meses: Math.round(Number(r.valor3meses ?? 0)),
      custoUnitario: Number(r.custoUnitario ?? 0),
      estoqueAtual: Math.round(Number(r.estoqueAtual ?? 0)),
    })).filter(r => r.produto !== '' && r.valor3meses > 0);

    const makeHistoricoKey = (produto: string, cor?: string | null) =>
      `${produto.trim()}|${porCor ? (cor ?? '').trim() : ''}`;
    const historicoKeySql = (produtoExpr: string, corExpr: string) =>
      porCor
        ? `LTRIM(RTRIM(ISNULL(${produtoExpr}, ''))) + '|' + LTRIM(RTRIM(ISNULL(${corExpr}, '')))`
        : `LTRIM(RTRIM(ISNULL(${produtoExpr}, ''))) + '|'`;
    const buildHistorico = (dataBase: Date | null) => {
      if (!dataBase || Number.isNaN(dataBase.getTime())) {
        return {
          diasHistoricoFilial: 365,
          mesesHistoricoFilial: 12,
          historicoParcial: false,
        };
      }
      const msPerDay = 1000 * 60 * 60 * 24;
      const diasHistoricoFilial = Math.min(365, Math.max(0, Math.floor((Date.now() - dataBase.getTime()) / msPerDay)));
      return {
        diasHistoricoFilial,
        mesesHistoricoFilial: Math.min(12, Math.max(1, diasHistoricoFilial / 30)),
        historicoParcial: diasHistoricoFilial < 365,
      };
    };

    let rowsComHistorico = rows.map((r) => ({
      ...r,
      primeiraEntradaFilial: null as string | null,
      ...buildHistorico(null),
    }));

    const historicoKeys = Array.from(new Set(rows.map((r) => makeHistoricoKey(r.produto, porCor ? r.cor : null))));
    if (includeHistorico && historicoKeys.length > 0) {
      try {
        request.input('lcHistoricoKeysJson', sql.NVarChar(sql.MAX), JSON.stringify(historicoKeys));
        // No modo isProdutoLookup, vendasFilialFilter está vazio mas o histórico precisa de filial.
        // Chama buildVendasFilialFilter com alias VH (primeira vez — sem colisão de params).
        // No modo normal, reutiliza o filtro já construído apenas trocando o alias.
        const vendasFilialHistoricoFilter = isProdutoLookup
          ? await buildVendasFilialFilter(request, company, filialSel, 'VH', allowedFiliais)
          : vendasFilialFilter.replace(/vp\./g, 'VH.');
        const keyVarejo = historicoKeySql('VH.PRODUTO', 'VH.COR_PRODUTO');
        const keyEcommerce = historicoKeySql('FP.PRODUTO', 'FP.COR_PRODUTO');
        const keyEntradaEstoque = historicoKeySql('P.PRODUTO', 'P.COR_PRODUTO');
        const keyEntradaLoja = historicoKeySql('LEP.PRODUTO', 'LEP.COR_PRODUTO');

        const primeiraVendaResult = await request.query<{ itemKey: string; primeiraVendaFilial: Date | null }>(`
          WITH keys AS (
            SELECT CAST([value] AS VARCHAR(255)) AS itemKey
            FROM OPENJSON(@lcHistoricoKeysJson)
          )
          SELECT itemKey, MAX(primeiraVendaFilial) AS primeiraVendaFilial
          FROM (
            SELECT
              itemKey,
              filial,
              MIN(primeiraVendaFilial) AS primeiraVendaFilial
            FROM (
              SELECT
                ${keyVarejo} AS itemKey,
                VH.FILIAL AS filial,
                VH.DATA_VENDA AS primeiraVendaFilial
              FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO VH WITH (NOLOCK)
              WHERE VH.DATA_VENDA < @fim3m
                AND VH.QTDE > 0
                AND VH.QTDE_CANCELADA = 0
                AND ${keyVarejo} IN (SELECT itemKey FROM keys)
                ${vendasFilialHistoricoFilter}

              ${mergeScarfmeEcommerce ? `
              UNION ALL

              SELECT
                ${keyEcommerce} AS itemKey,
                F.FILIAL AS filial,
                F.EMISSAO AS primeiraVendaFilial
              FROM FATURAMENTO F WITH (NOLOCK)
              JOIN W_FATURAMENTO_PROD_02 FP WITH (NOLOCK)
                ON F.FILIAL = FP.FILIAL AND F.NF_SAIDA = FP.NF_SAIDA AND F.SERIE_NF = FP.SERIE_NF
              WHERE F.EMISSAO < @fim3m
                AND F.NOTA_CANCELADA = 0
                AND F.NATUREZA_SAIDA IN ('100.02', '100.022')
                AND CAST(FP.QTDE AS FLOAT) > 0
                AND ${keyEcommerce} IN (SELECT itemKey FROM keys)
                ${ecommerceFatFilialFilter}
              ` : ''}
            ) vendas_historicas
            GROUP BY itemKey, filial
          ) primeiras_vendas_por_filial
          GROUP BY itemKey
        `);

        const primeiraEntradaResult = await request.query<{ itemKey: string; primeiraEntradaFilial: Date | null }>(`
          WITH keys AS (
            SELECT CAST([value] AS VARCHAR(255)) AS itemKey
            FROM OPENJSON(@lcHistoricoKeysJson)
          )
          SELECT itemKey, MAX(primeiraEntradaFilial) AS primeiraEntradaFilial
          FROM (
            SELECT
              itemKey,
              filial,
              MIN(primeiraEntradaFilial) AS primeiraEntradaFilial
            FROM (
              SELECT
                ${keyEntradaEstoque} AS itemKey,
                E.FILIAL AS filial,
                E.EMISSAO AS primeiraEntradaFilial
              FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
              JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK)
                ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
                AND E.FILIAL = P.FILIAL
              WHERE P.PRODUTO IS NOT NULL
                AND E.EMISSAO IS NOT NULL
                AND ${keyEntradaEstoque} IN (SELECT itemKey FROM keys)
                ${entradaEstoqueFilialFilter}

              UNION ALL

              SELECT
                ${keyEntradaLoja} AS itemKey,
                LE.FILIAL AS filial,
                LE.EMISSAO AS primeiraEntradaFilial
              FROM LOJA_ENTRADAS_PRODUTO AS LEP WITH (NOLOCK)
              INNER JOIN LOJA_ENTRADAS AS LE WITH (NOLOCK)
                ON LEP.FILIAL = LE.FILIAL
                AND LEP.ROMANEIO_PRODUTO = LE.ROMANEIO_PRODUTO
              WHERE LEP.PRODUTO IS NOT NULL
                AND LE.EMISSAO IS NOT NULL
                AND (LE.ENTRADA_CANCELADA = 0 OR LE.ENTRADA_CANCELADA IS NULL)
                AND ${keyEntradaLoja} IN (SELECT itemKey FROM keys)
                ${entradaLojaFilialFilter}
            ) entradas
            GROUP BY itemKey, filial
          ) primeiras_entradas_por_filial
          GROUP BY itemKey
        `);

        const primeiraVendaMap = new Map(
          primeiraVendaResult.recordset.map((r) => [r.itemKey, r.primeiraVendaFilial ? new Date(r.primeiraVendaFilial) : null])
        );
        const primeiraEntradaMap = new Map(
          primeiraEntradaResult.recordset.map((r) => [r.itemKey, r.primeiraEntradaFilial ? new Date(r.primeiraEntradaFilial) : null])
        );

        rowsComHistorico = rows.map((r) => {
          const key = makeHistoricoKey(r.produto, porCor ? r.cor : null);
          const dataBase = primeiraEntradaMap.get(key) ?? primeiraVendaMap.get(key) ?? null;
          return {
            ...r,
            primeiraEntradaFilial: dataBase ? dataBase.toISOString() : null,
            ...buildHistorico(dataBase),
          };
        });
      } catch (error) {
        console.warn('[fetchTopProdutosUltimos3Meses] Falha ao carregar historico parcial por filial; usando fallback seguro.', error);
      }
    }

    const totalValor = rowsComHistorico.reduce((s, r) => s + r.valor3meses, 0);
    if (totalValor === 0 || qtdCompra <= 0) {
      return rowsComHistorico.map(r => ({ ...r, percParticipacao: 0, qtdSugerida: 0 }));
    }

    // Distribuição proporcional por VALOR de venda — método da maior sobra (Hamilton)
    const withExact = rowsComHistorico.map(r => {
      const perc = r.valor3meses / totalValor;
      const exato = perc * qtdCompra;
      const floor = Math.floor(exato);
      const frac = exato - floor;
      return { ...r, perc, floor, frac };
    });

    const totalFloor = withExact.reduce((s, r) => s + r.floor, 0);
    const remainder = qtdCompra - totalFloor;

    const sortedByFrac = [...withExact]
      .map((r, idx) => ({ idx, frac: r.frac }))
      .sort((a, b) => b.frac - a.frac);

    const boostSet = new Set(sortedByFrac.slice(0, remainder).map(r => r.idx));

    const comSugestao = withExact
      .map((r, i) => ({
        produto: r.produto,
        codigoBarra: r.codigoBarra,
        ...(porCor ? { cor: (r.cor ?? "").trim() } : {}),
        ...(porCor ? { corDescricao: (r.corDescricao ?? "").trim() || undefined } : {}),
        descricao: r.descricao,
        linha: (r.linha ?? '').trim() || undefined,
        subgrupo: (r.subgrupo ?? '').trim() || undefined,
        grade: (r.grade ?? '').trim() || undefined,
        colecao: (r.colecao ?? '').trim() || undefined,
        vendas3meses: r.vendas3meses,
        vendas60dias: r.vendas60dias,
        vendasMesAtual: r.vendasMesAtual,
        valor3meses: r.valor3meses,
        custoUnitario: r.custoUnitario,
        estoqueAtual: r.estoqueAtual,
        primeiraEntradaFilial: r.primeiraEntradaFilial,
        diasHistoricoFilial: r.diasHistoricoFilial,
        mesesHistoricoFilial: r.mesesHistoricoFilial,
        historicoParcial: r.historicoParcial,
        percParticipacao: Math.round(r.perc * 1000) / 10,
        qtdSugerida: r.floor + (boostSet.has(i) ? 1 : 0),
      }));

    return comSugestao;
  });
}

/**
 * Estoque por filial QUEBRADO POR TAMANHO da grade, para a distribuição por tamanho da
 * compra salva. Devolve `tamanhos: []` quando o produto não é de grade fashion (P/M/G e
 * companhia) — aí o chamador segue com a distribuição agregada de sempre.
 *
 * Deliberadamente separado de [fetchEstoqueProdutoPorFilial]: aquela é usada por meia
 * dúzia de telas e não vale a pena arriscar mexer nela por causa de um caso só.
 *
 * Negativo conta como zero, igual ao resto do app — quem tem -2 no P precisa dos 3 do
 * mínimo por inteiro, não de 5.
 */
export async function fetchEstoqueProdutoPorFilialPorTamanho({
  company,
  filial,
  produto,
  corProduto,
}: {
  company?: string;
  filial?: string | null;
  produto: string;
  corProduto?: string | null;
}): Promise<{
  grade: string | null;
  tamanhos: TamanhoGrade[];
  porFilial: Array<{ filial: string; estoque: number; porTamanho: number[] }>;
}> {
  return withRequest(async (request) => {
    const produtoNorm = produto.trim();
    request.input('pt_produto', sql.VarChar, produtoNorm);

    const gradeResult = await request.query<Record<string, string | null>>(`
      SELECT TOP 1
        LTRIM(RTRIM(CONVERT(VARCHAR(60), p.GRADE))) AS grade,
        ${Array.from(
          { length: MAX_TAMANHOS_GRADE },
          (_, i) => `LTRIM(RTRIM(ISNULL(CAST(pt.TAMANHO_${i + 1} AS VARCHAR(20)), ''))) AS T${i + 1}`
        ).join(',\n        ')}
      FROM PRODUTOS p WITH (NOLOCK)
      LEFT JOIN PRODUTOS_TAMANHOS pt WITH (NOLOCK)
        ON LTRIM(RTRIM(CONVERT(VARCHAR(60), pt.GRADE))) = LTRIM(RTRIM(CONVERT(VARCHAR(60), p.GRADE)))
      WHERE LTRIM(RTRIM(ISNULL(p.PRODUTO, ''))) = @pt_produto
    `);

    const gradeRow = gradeResult.recordset[0];
    const grade = (gradeRow?.grade ?? '').trim() || null;

    const tamanhos: TamanhoGrade[] = [];
    if (gradeRow) {
      for (let i = 1; i <= MAX_TAMANHOS_GRADE; i += 1) {
        const label = (gradeRow[`T${i}`] ?? '').trim();
        if (label) tamanhos.push({ ordinal: i, label });
      }
    }

    if (!gradeEhFashion(tamanhos)) {
      return { grade, tamanhos: [], porFilial: [] };
    }

    const corNorm = (corProduto ?? '').trim();
    request.input('pt_cor', sql.VarChar, corNorm);
    const corNormNum = Number.parseInt(corNorm, 10);
    request.input('pt_cor_num', sql.Int, Number.isNaN(corNormNum) ? null : corNormNum);

    const estoqueFilialFilter = await buildFilialFilter(request, company, filial ?? null, 'e');
    const corFilter = corProduto != null
      ? `AND (
          LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))) = @pt_cor
          OR (
            @pt_cor_num IS NOT NULL
            AND TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))), '')) = @pt_cor_num
          )
        )`
      : '';

    const colunasTamanho = tamanhos
      .map((t) => `SUM(ISNULL(e.ES${t.ordinal}, 0)) AS T${t.ordinal}`)
      .join(',\n        ');

    const result = await request.query<Record<string, string | number | null>>(`
      SELECT
        e.FILIAL AS filial,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS positiveStock,
        ${colunasTamanho}
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      WHERE LTRIM(RTRIM(ISNULL(e.PRODUTO, ''))) = @pt_produto
        ${corFilter}
        ${estoqueFilialFilter}
      GROUP BY e.FILIAL
      ORDER BY e.FILIAL
    `);

    const porFilial = result.recordset.map((row) => ({
      filial: String(row.filial ?? '').trim(),
      estoque: Math.round(Math.max(0, Number(row.positiveStock ?? 0))),
      porTamanho: tamanhos.map((t) => Math.round(Number(row[`T${t.ordinal}`] ?? 0))),
    }));

    return { grade, tamanhos, porFilial };
  });
}

export async function fetchEstoqueProdutoPorFilial({
  company,
  filial,
  produto,
  corProduto,
}: {
  company?: string;
  filial?: string | null;
  produto: string;
  corProduto?: string | null;
}): Promise<Array<{ filial: string; estoque: number }>> {
  return withRequest(async (request) => {
    const produtoNorm = produto.trim();
    request.input('p_produto', sql.VarChar, produtoNorm);
    const corNorm = (corProduto ?? '').trim();
    request.input('p_cor', sql.VarChar, corNorm);
    const corNormNum = Number.parseInt(corNorm, 10);
    request.input('p_cor_num', sql.Int, Number.isNaN(corNormNum) ? null : corNormNum);

    const estoqueFilialFilter = await buildFilialFilter(request, company, filial ?? null, 'e');
    const corFilter = corProduto != null
      ? `AND (
          LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))) = @p_cor
          OR (
            @p_cor_num IS NOT NULL
            AND TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))), '')) = @p_cor_num
          )
        )`
      : '';

    const query = `
      SELECT
        e.FILIAL AS filial,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS positiveStock,
        SUM(CASE WHEN e.ESTOQUE < 0 THEN e.ESTOQUE ELSE 0 END) AS negativeStock,
        COUNT(CASE WHEN e.ESTOQUE > 0 THEN 1 END) AS positiveCount
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      WHERE LTRIM(RTRIM(ISNULL(e.PRODUTO, ''))) = @p_produto
        ${corFilter}
        ${estoqueFilialFilter}
      GROUP BY e.FILIAL
      ORDER BY e.FILIAL
    `;

    const result = await request.query<{
      filial: string;
      positiveStock: number | null;
      negativeStock: number | null;
      positiveCount: number | null;
    }>(query);

    return result.recordset.map((r) => {
      const positiveStock = Number(r.positiveStock ?? 0);
      const negativeStock = Number(r.negativeStock ?? 0);
      const positiveCount = Number(r.positiveCount ?? 0);
      const estoque = Math.max(0, positiveStock); // negativos nunca contam
      return { filial: r.filial, estoque: Math.round(estoque) };
    });
  });
}

export async function fetchVendasProdutoPorFilial({
  company,
  filial,
  produto,
  corProduto,
  includeHistoricoRows = false,
}: {
  company?: string;
  filial?: string | null;
  produto: string;
  corProduto?: string | null;
  includeHistoricoRows?: boolean;
}): Promise<{
  rows: Array<{
    filial: string;
    qtde12m: number;
    qtde60d: number;
    qtdeMesAtual: number;
    valor12m: number;
    custoUnitario: number;
    diasDesdeUltimaVenda: number | null;
    primeiraEntradaFilial: Date | null;
    diasHistoricoFilial: number;
    mesesHistoricoFilial: number;
    historicoParcial: boolean;
    diasComEstoquePositivo: number;
    diasSemEstoque: number;
    mesesDisponiveis: number;
    velocidadeAjustada: number;
  }>;
  resumoDisponibilidade: {
    diasComEstoquePositivo: number;
    diasSemEstoque: number;
    mesesDisponiveis: number;
    velocidadeAjustada: number;
    /** Dias do maior período contínuo com estoque nos últimos 12 meses (até 60). */
    ritmoDiasComEstoque: number;
    /** Vendas líquidas ocorridas nesse período. */
    ritmoVendasPeriodo: number;
    /** Data de início da janela usada (ISO yyyy-mm-dd), ou null. */
    ritmoInicioIso: string | null;
    /** Data de término desse período (ISO yyyy-mm-dd), ou null. */
    ritmoFimIso: string | null;
    /** Dias COM venda dentro da janela (mede concentração das vendas). */
    ritmoDiasComVenda: number;
    /** 1ª venda dentro da janela (ISO), ou null. */
    ritmoPrimeiraVendaIso: string | null;
    /** Última venda dentro da janela (ISO), ou null. */
    ritmoUltimaVendaIso: string | null;
    /** Dias do trecho RECENTE com estoque (último período contínuo, teto 60). */
    ritmoRecenteDias: number;
    /** Vendas líquidas no trecho recente. */
    ritmoRecenteVendas: number;
    /** Início do trecho recente (ISO), ou null. */
    ritmoRecenteInicioIso: string | null;
    /** Fim do trecho recente (ISO), ou null. */
    ritmoRecenteFimIso: string | null;
    /** Última venda DENTRO do trecho recente (ISO), ou null. Sinal de "vendeu recentemente?". */
    ritmoRecenteUltimaVendaIso: string | null;
    /** Gap (dias) entre o fim do maior trecho e o início do recente (0 = mesmo trecho). */
    ritmoGapDias: number;
  };
}> {
  // Perna histórica do e-commerce (MSC até 19/11/2026) sai rotulada como e-commerce, não como a loja que virou.
  const ecomFilialLbl = await ecomFaturamentoFilialLabelSql(company);
  return withRequest(async (request) => {
    const filialSel = filial ?? null;
    const now = new Date();
    const fimPeriodo = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    const inicio12m = new Date(fimPeriodo);
    inicio12m.setDate(inicio12m.getDate() - 365);
    const inicio60d = new Date(fimPeriodo);
    inicio60d.setDate(inicio60d.getDate() - 60);
    const inicioMesAtual = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1));
    request.input('vf_inicio12m', sql.DateTime, inicio12m);
    request.input('vf_fim', sql.DateTime, fimPeriodo);
    request.input('vf_inicio60d', sql.DateTime, inicio60d);
    request.input('vf_inicioMesAtual', sql.DateTime, inicioMesAtual);
    request.input('vf_produto', sql.VarChar, produto.trim());

    const produtoCadastroResult = await request.query<{ custoUnitario: number | null }>(`
      SELECT TOP 1 ISNULL(CUSTO_REPOSICAO1, 0) AS custoUnitario
      FROM PRODUTOS WITH (NOLOCK)
      WHERE LTRIM(RTRIM(ISNULL(PRODUTO, ''))) = @vf_produto
    `);
    const produtoCustoUnitario = Number(produtoCadastroResult.recordset[0]?.custoUnitario ?? 0);

    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filialSel, 'vf');
    const ecommerceFatFilialFilter =
      company === 'scarfme'
        ? await buildScarfmeEcommerceFaturamentoFilialFilter(request, filialSel, 'vfEcFil')
        : '';
    const entradaEstoqueFilialFilter = await buildEntradaFilialFilter(request, company, filialSel, 'E', 'entradaEstoqueFilial');
    const entradaLojaFilialFilter = await buildEntradaFilialFilter(request, company, filialSel, 'LE', 'entradaLojaFilial');
    const mergeScarfmeEcommerce =
      company === 'scarfme' &&
      ecommerceFatFilialFilter !== '' &&
      !ecommerceFatFilialFilter.includes('1=0');

    const corNorm = (corProduto ?? '').trim();
    const corNormNum = Number.parseInt(corNorm, 10);
    const corFilterVf = corProduto != null
      ? `AND (
          LTRIM(RTRIM(ISNULL(vf.COR_PRODUTO, ''))) = @vf_cor
          OR (
            @vf_cor_num IS NOT NULL
            AND TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(ISNULL(vf.COR_PRODUTO, ''))), '')) = @vf_cor_num
          )
        )`
      : '';
    const corFilterFp = corProduto != null
      ? `AND (
          LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, ''))) = @vf_cor
          OR (
            @vf_cor_num IS NOT NULL
            AND TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, ''))), '')) = @vf_cor_num
          )
        )`
      : '';
    const corFilterEntradaEstoque = corProduto != null
      ? `AND (
          LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, ''))) = @vf_cor
          OR (
            @vf_cor_num IS NOT NULL
            AND TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, ''))), '')) = @vf_cor_num
          )
        )`
      : '';
    const corFilterEntradaLoja = corProduto != null
      ? `AND (
          LTRIM(RTRIM(ISNULL(LEP.COR_PRODUTO, ''))) = @vf_cor
          OR (
            @vf_cor_num IS NOT NULL
            AND TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(ISNULL(LEP.COR_PRODUTO, ''))), '')) = @vf_cor_num
          )
        )`
      : '';
    if (corProduto != null) {
      request.input('vf_cor', sql.VarChar, corNorm);
      request.input('vf_cor_num', sql.Int, Number.isNaN(corNormNum) ? null : corNormNum);
    }

    const queryVarejo = `
      SELECT
        vf.FILIAL AS filial,
        SUM(CASE WHEN vf.QTDE_CANCELADA = 0 THEN vf.QTDE ELSE 0 END) AS qtde12m,
        SUM(CASE WHEN vf.QTDE_CANCELADA = 0 AND vf.DATA_VENDA >= @vf_inicio60d THEN vf.QTDE ELSE 0 END) AS qtde60d,
        SUM(CASE WHEN vf.QTDE_CANCELADA = 0 THEN (ISNULL(vf.PRECO_LIQUIDO, 0) * vf.QTDE) - ISNULL(vf.DESCONTO_VENDA, 0) ELSE 0 END) AS valor12m,
        MAX(ISNULL(p.CUSTO_REPOSICAO1, 0)) AS custoUnitario,
        MAX(CASE WHEN vf.QTDE_CANCELADA = 0 THEN vf.DATA_VENDA ELSE NULL END) AS ultimaVenda
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vf WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON LTRIM(RTRIM(ISNULL(p.PRODUTO, ''))) = @vf_produto
      WHERE vf.DATA_VENDA >= @vf_inicio12m
        AND vf.DATA_VENDA < @vf_fim
        AND vf.QTDE > 0
        AND LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) = @vf_produto
        ${corFilterVf}
        ${vendasFilialFilter}
      GROUP BY vf.FILIAL
    `;

    const result = await request.query<{ filial: string; qtde12m: number; qtde60d: number; valor12m: number | null; custoUnitario: number | null; ultimaVenda: Date | null }>(queryVarejo);
    const byFilial = new Map<string, { filial: string; qtde12m: number; qtde60d: number; qtdeMesAtual: number; valor12m: number; custoUnitario: number; ultimaVenda: Date | null; primeiraEntradaFilial: Date | null; primeiraVendaFilial: Date | null }>();
    for (const r of result.recordset) {
      byFilial.set(r.filial, {
        filial: r.filial,
        qtde12m: Math.round(Number(r.qtde12m ?? 0)),
        qtde60d: Math.round(Number(r.qtde60d ?? 0)),
        qtdeMesAtual: 0,
        valor12m: Number(r.valor12m ?? 0),
        custoUnitario: Number(r.custoUnitario ?? 0) || produtoCustoUnitario,
        ultimaVenda: r.ultimaVenda ? new Date(r.ultimaVenda) : null,
        primeiraEntradaFilial: null,
        primeiraVendaFilial: null,
      });
    }

    if (mergeScarfmeEcommerce) {
      const queryEcommerce = `
        SELECT
          ${ecomFilialLbl} AS filial,
          SUM(CAST(fp.QTDE AS FLOAT)) AS qtde12m,
          SUM(CASE WHEN f.EMISSAO >= @vf_inicio60d THEN CAST(fp.QTDE AS FLOAT) ELSE 0 END) AS qtde60d,
          SUM(ISNULL(fp.VALOR_LIQUIDO, 0)) AS valor12m,
          MAX(ISNULL(p.CUSTO_REPOSICAO1, 0)) AS custoUnitario,
          MAX(CASE WHEN f.NOTA_CANCELADA = 0 THEN f.EMISSAO ELSE NULL END) AS ultimaVenda
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON LTRIM(RTRIM(ISNULL(p.PRODUTO, ''))) = @vf_produto
        WHERE f.EMISSAO >= @vf_inicio12m
          AND f.EMISSAO < @vf_fim
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND CAST(fp.QTDE AS FLOAT) > 0
          AND LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) = @vf_produto
          ${corFilterFp}
          ${ecommerceFatFilialFilter}
        GROUP BY ${ecomFilialLbl}
      `;
      const ecRes = await request.query<{ filial: string; qtde12m: number; qtde60d: number; valor12m: number | null; custoUnitario: number | null; ultimaVenda: Date | null }>(queryEcommerce);
      for (const r of ecRes.recordset) {
        const q12 = Math.round(Number(r.qtde12m ?? 0));
        const q60 = Math.round(Number(r.qtde60d ?? 0));
        const val = Number(r.valor12m ?? 0);
        const custo = Number(r.custoUnitario ?? 0);
        const ecUltimaVenda = r.ultimaVenda ? new Date(r.ultimaVenda) : null;
        const ex = byFilial.get(r.filial);
        if (ex) {
          ex.qtde12m += q12;
          ex.qtde60d += q60;
          ex.valor12m += val;
          ex.custoUnitario = Math.max(ex.custoUnitario, custo || produtoCustoUnitario);
          // mantém a data de venda mais recente entre varejo e e-commerce
          if (ecUltimaVenda && (!ex.ultimaVenda || ecUltimaVenda > ex.ultimaVenda)) {
            ex.ultimaVenda = ecUltimaVenda;
          }
        } else {
          byFilial.set(r.filial, { filial: r.filial, qtde12m: q12, qtde60d: q60, qtdeMesAtual: 0, valor12m: val, custoUnitario: custo || produtoCustoUnitario, ultimaVenda: ecUltimaVenda, primeiraEntradaFilial: null, primeiraVendaFilial: null });
        }
      }
    }

    const queryVarejoMesAtual = `
      SELECT
        vf.FILIAL AS filial,
        SUM(CASE WHEN vf.QTDE_CANCELADA = 0 THEN vf.QTDE ELSE 0 END) AS qtdeMesAtual
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vf WITH (NOLOCK)
      WHERE vf.DATA_VENDA >= @vf_inicioMesAtual
        AND vf.DATA_VENDA < @vf_fim
        AND vf.QTDE > 0
        AND LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) = @vf_produto
        ${corFilterVf}
        ${vendasFilialFilter}
      GROUP BY vf.FILIAL
    `;

    const varejoMesAtualRes = await request.query<{ filial: string; qtdeMesAtual: number | null }>(queryVarejoMesAtual);
    for (const r of varejoMesAtualRes.recordset) {
      const qMes = Math.round(Number(r.qtdeMesAtual ?? 0));
      const ex = byFilial.get(r.filial);
      if (ex) {
        ex.qtdeMesAtual = qMes;
      } else {
        byFilial.set(r.filial, {
          filial: r.filial,
          qtde12m: 0,
          qtde60d: 0,
          qtdeMesAtual: qMes,
          valor12m: 0,
          custoUnitario: produtoCustoUnitario,
          ultimaVenda: null,
          primeiraEntradaFilial: null,
          primeiraVendaFilial: null,
        });
      }
    }

    if (mergeScarfmeEcommerce) {
      const queryEcommerceMesAtual = `
        SELECT
          ${ecomFilialLbl} AS filial,
          SUM(CAST(fp.QTDE AS FLOAT)) AS qtdeMesAtual
        FROM FATURAMENTO f WITH (NOLOCK)
        JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
          ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
        WHERE f.EMISSAO >= @vf_inicioMesAtual
          AND f.EMISSAO < @vf_fim
          AND f.NOTA_CANCELADA = 0
          AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
          AND CAST(fp.QTDE AS FLOAT) > 0
          AND LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) = @vf_produto
          ${corFilterFp}
          ${ecommerceFatFilialFilter}
        GROUP BY ${ecomFilialLbl}
      `;

      const ecommerceMesAtualRes = await request.query<{ filial: string; qtdeMesAtual: number | null }>(queryEcommerceMesAtual);
      for (const r of ecommerceMesAtualRes.recordset) {
        const qMes = Math.round(Number(r.qtdeMesAtual ?? 0));
        const ex = byFilial.get(r.filial);
        if (ex) {
          ex.qtdeMesAtual += qMes;
        } else {
          byFilial.set(r.filial, {
            filial: r.filial,
            qtde12m: 0,
            qtde60d: 0,
            qtdeMesAtual: qMes,
            valor12m: 0,
            custoUnitario: produtoCustoUnitario,
            ultimaVenda: null,
            primeiraEntradaFilial: null,
            primeiraVendaFilial: null,
          });
        }
      }
    }

    if (includeHistoricoRows) {
      const queryPrimeiraVenda = `
        SELECT
          filial,
          MIN(primeiraVendaFilial) AS primeiraVendaFilial
        FROM (
          SELECT
            vf.FILIAL AS filial,
            vf.DATA_VENDA AS primeiraVendaFilial
          FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vf WITH (NOLOCK)
          WHERE vf.DATA_VENDA < @vf_fim
            AND vf.QTDE > 0
            AND vf.QTDE_CANCELADA = 0
            AND LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) = @vf_produto
            ${corFilterVf}
            ${vendasFilialFilter}

          ${mergeScarfmeEcommerce ? `
          UNION ALL

          SELECT
            ${ecomFilialLbl} AS filial,
            f.EMISSAO AS primeiraVendaFilial
          FROM FATURAMENTO f WITH (NOLOCK)
          JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
            ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
          WHERE f.EMISSAO < @vf_fim
            AND f.NOTA_CANCELADA = 0
            AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
            AND CAST(fp.QTDE AS FLOAT) > 0
            AND LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) = @vf_produto
            ${corFilterFp}
            ${ecommerceFatFilialFilter}
          ` : ''}
        ) vendas_historicas
        GROUP BY filial
      `;

      try {
        const primeiraVendaResult = await request.query<{ filial: string; primeiraVendaFilial: Date | null }>(queryPrimeiraVenda);
        for (const r of primeiraVendaResult.recordset) {
          const primeiraVendaFilial = r.primeiraVendaFilial ? new Date(r.primeiraVendaFilial) : null;
          const ex = byFilial.get(r.filial);
          if (ex) {
            ex.primeiraVendaFilial =
              primeiraVendaFilial && (!ex.primeiraVendaFilial || primeiraVendaFilial < ex.primeiraVendaFilial)
                ? primeiraVendaFilial
                : ex.primeiraVendaFilial;
          } else {
            byFilial.set(r.filial, {
              filial: r.filial,
              qtde12m: 0,
              qtde60d: 0,
              qtdeMesAtual: 0,
              valor12m: 0,
              custoUnitario: produtoCustoUnitario,
              ultimaVenda: null,
              primeiraEntradaFilial: null,
              primeiraVendaFilial,
            });
          }
        }
      } catch (error) {
        console.warn('[fetchVendasProdutoPorFilial] Falha ao carregar primeira venda por filial; usando fallback seguro.', error);
      }

      const queryPrimeiraEntrada = `
      SELECT
        filial,
        MIN(primeiraEntradaFilial) AS primeiraEntradaFilial
      FROM (
        SELECT
          E.FILIAL AS filial,
          E.EMISSAO AS primeiraEntradaFilial
        FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
        JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK)
          ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
          AND E.FILIAL = P.FILIAL
        WHERE P.PRODUTO IS NOT NULL
          AND E.EMISSAO IS NOT NULL
          AND LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))) = @vf_produto
          ${corFilterEntradaEstoque}
          ${entradaEstoqueFilialFilter}

        UNION ALL

        SELECT
          LE.FILIAL AS filial,
          LE.EMISSAO AS primeiraEntradaFilial
        FROM LOJA_ENTRADAS_PRODUTO AS LEP WITH (NOLOCK)
        INNER JOIN LOJA_ENTRADAS AS LE WITH (NOLOCK)
          ON LEP.FILIAL = LE.FILIAL
          AND LEP.ROMANEIO_PRODUTO = LE.ROMANEIO_PRODUTO
        WHERE LEP.PRODUTO IS NOT NULL
          AND LE.EMISSAO IS NOT NULL
          AND LTRIM(RTRIM(ISNULL(LEP.PRODUTO, ''))) = @vf_produto
          AND (LE.ENTRADA_CANCELADA = 0 OR LE.ENTRADA_CANCELADA IS NULL)
          ${corFilterEntradaLoja}
          ${entradaLojaFilialFilter}
      ) entradas
      GROUP BY filial
    `;

      try {
        const entradasResult = await request.query<{ filial: string; primeiraEntradaFilial: Date | null }>(queryPrimeiraEntrada);
        for (const r of entradasResult.recordset) {
          const primeiraEntradaFilial = r.primeiraEntradaFilial ? new Date(r.primeiraEntradaFilial) : null;
          const ex = byFilial.get(r.filial);
          if (ex) {
            ex.primeiraEntradaFilial =
              primeiraEntradaFilial && (!ex.primeiraEntradaFilial || primeiraEntradaFilial < ex.primeiraEntradaFilial)
                ? primeiraEntradaFilial
                : ex.primeiraEntradaFilial;
          } else {
            byFilial.set(r.filial, {
              filial: r.filial,
              qtde12m: 0,
              qtde60d: 0,
              qtdeMesAtual: 0,
              valor12m: 0,
              custoUnitario: produtoCustoUnitario,
              ultimaVenda: null,
              primeiraEntradaFilial,
              primeiraVendaFilial: null,
            });
          }
        }
      } catch (error) {
        console.warn('[fetchVendasProdutoPorFilial] Falha ao carregar historico por filial; usando fallback seguro.', error);
      }
    }

    const estoqueDisponibilidadeFilialFilter = await buildFilialFilter(request, company, filialSel, 'EA');
    const saidaEstoqueFilialFilter = estoqueDisponibilidadeFilialFilter.replace(/EA\./g, 'ES.');
    const queryEstoqueAtual = `
      SELECT
        EA.FILIAL AS filial,
        SUM(CASE WHEN EA.ESTOQUE > 0 THEN EA.ESTOQUE ELSE 0 END) AS positiveStock,
        SUM(CASE WHEN EA.ESTOQUE < 0 THEN EA.ESTOQUE ELSE 0 END) AS negativeStock,
        COUNT(CASE WHEN EA.ESTOQUE > 0 THEN 1 END) AS positiveCount
      FROM ESTOQUE_PRODUTOS EA WITH (NOLOCK)
      WHERE LTRIM(RTRIM(ISNULL(EA.PRODUTO, ''))) = @vf_produto
        ${corProduto != null
          ? `AND (
              LTRIM(RTRIM(ISNULL(EA.COR_PRODUTO, ''))) = @vf_cor
              OR (
                @vf_cor_num IS NOT NULL
                AND TRY_CONVERT(INT, NULLIF(LTRIM(RTRIM(ISNULL(EA.COR_PRODUTO, ''))), '')) = @vf_cor_num
              )
            )`
          : ''}
        ${estoqueDisponibilidadeFilialFilter}
      GROUP BY EA.FILIAL
    `;
    const estoqueAtualResult = await request.query<{
      filial: string;
      positiveStock: number | null;
      negativeStock: number | null;
      positiveCount: number | null;
    }>(queryEstoqueAtual);

    type DailyMovementRow = { d: Date; filial: string; qty: number | null };
    const entriesDailyQuery = `
      SELECT
        CAST(E.EMISSAO AS DATE) AS d,
        E.FILIAL AS filial,
        SUM(ISNULL(P.QTDE, 0)) AS qty
      FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
      INNER JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK)
        ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
        AND E.FILIAL = P.FILIAL
      WHERE LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))) = @vf_produto
        AND E.EMISSAO >= @vf_inicio12m
        AND E.EMISSAO < @vf_fim
        ${corFilterEntradaEstoque}
        ${entradaEstoqueFilialFilter}
      GROUP BY CAST(E.EMISSAO AS DATE), E.FILIAL

      UNION ALL

      SELECT
        CAST(LE.EMISSAO AS DATE) AS d,
        LE.FILIAL AS filial,
        SUM(ISNULL(LEP.QTDE_ENTRADA, 0)) AS qty
      FROM LOJA_ENTRADAS_PRODUTO AS LEP WITH (NOLOCK)
      INNER JOIN LOJA_ENTRADAS AS LE WITH (NOLOCK)
        ON LEP.FILIAL = LE.FILIAL
        AND LEP.ROMANEIO_PRODUTO = LE.ROMANEIO_PRODUTO
      WHERE LTRIM(RTRIM(ISNULL(LEP.PRODUTO, ''))) = @vf_produto
        AND LE.EMISSAO >= @vf_inicio12m
        AND LE.EMISSAO < @vf_fim
        AND (LE.ENTRADA_CANCELADA = 0 OR LE.ENTRADA_CANCELADA IS NULL)
        ${corFilterEntradaLoja}
        ${entradaLojaFilialFilter}
      GROUP BY CAST(LE.EMISSAO AS DATE), LE.FILIAL
    `;
    const exitsDailyQuery = `
      SELECT
        CAST(ES.EMISSAO AS DATE) AS d,
        ES.FILIAL AS filial,
        SUM(ISNULL(P.QTDE, 0)) AS qty
      FROM ESTOQUE_PROD_SAI AS ES WITH (NOLOCK)
      INNER JOIN ESTOQUE_PROD1_SAI AS P WITH (NOLOCK)
        ON ES.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
      WHERE LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))) = @vf_produto
        AND ES.EMISSAO >= @vf_inicio12m
        AND ES.EMISSAO < @vf_fim
        ${corFilterEntradaEstoque}
        ${saidaEstoqueFilialFilter}
      GROUP BY CAST(ES.EMISSAO AS DATE), ES.FILIAL
    `;
    const retailSalesDailyQuery = `
      WITH vendas_base AS (
        SELECT
          vf.*,
          CASE WHEN vf.QTDE_CANCELADA > 0 THEN 0 ELSE vf.QTDE END AS totalQtdeVenda
        FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vf WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) = @vf_produto
          AND vf.DATA_VENDA >= @vf_inicio12m
          AND vf.DATA_VENDA < @vf_fim
          AND vf.QTDE > 0
          ${corFilterVf}
          ${vendasFilialFilter}
      ),
      trocas_item AS (
        SELECT
          TICKET,
          CODIGO_FILIAL,
          PRODUTO,
          COR_PRODUTO,
          TAMANHO,
          SUM(QTDE) AS qtdeTroca
        FROM LOJA_VENDA_TROCA WITH (NOLOCK)
        WHERE QTDE_CANCELADA = 0
        GROUP BY TICKET, CODIGO_FILIAL, PRODUTO, COR_PRODUTO, TAMANHO
      )
      SELECT
        CAST(vb.DATA_VENDA AS DATE) AS d,
        vb.FILIAL AS filial,
        SUM(vb.totalQtdeVenda - ISNULL(ti.qtdeTroca, 0)) AS qty
      FROM vendas_base vb
      LEFT JOIN trocas_item ti
        ON ti.TICKET = vb.TICKET
        AND ti.CODIGO_FILIAL = vb.CODIGO_FILIAL
        AND ti.PRODUTO = vb.PRODUTO
        AND ISNULL(ti.COR_PRODUTO, '') = ISNULL(vb.COR_PRODUTO, '')
        AND ISNULL(ti.TAMANHO, 0) = ISNULL(vb.TAMANHO, 0)
      GROUP BY CAST(vb.DATA_VENDA AS DATE), vb.FILIAL
    `;
    const ecommerceSalesDailyQuery = `
      SELECT
        CAST(f.EMISSAO AS DATE) AS d,
        ${ecomFilialLbl} AS filial,
        SUM(CAST(fp.QTDE AS FLOAT)) AS qty
      FROM FATURAMENTO f WITH (NOLOCK)
      JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
        ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
      WHERE LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) = @vf_produto
        AND f.EMISSAO >= @vf_inicio12m
        AND f.EMISSAO < @vf_fim
        AND f.NOTA_CANCELADA = 0
        AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
        AND CAST(fp.QTDE AS FLOAT) > 0
        ${corFilterFp}
        ${ecommerceFatFilialFilter}
      GROUP BY CAST(f.EMISSAO AS DATE), ${ecomFilialLbl}
    `;

    const [entriesDailyRes, exitsDailyRes, retailSalesDailyRes, ecommerceSalesDailyRes] =
      await Promise.all([
        request.query<DailyMovementRow>(entriesDailyQuery),
        request.query<DailyMovementRow>(exitsDailyQuery),
        request.query<DailyMovementRow>(retailSalesDailyQuery),
        mergeScarfmeEcommerce
          ? request.query<DailyMovementRow>(ecommerceSalesDailyQuery)
          : Promise.resolve({ recordset: [] } as { recordset: DailyMovementRow[] }),
      ]);

    return computeDisponibilidade({
      byFilial,
      estoqueAtual: estoqueAtualResult.recordset,
      entriesDaily: entriesDailyRes.recordset,
      exitsDaily: exitsDailyRes.recordset,
      retailSalesDaily: retailSalesDailyRes.recordset,
      ecommerceSalesDaily: ecommerceSalesDailyRes.recordset,
      produtoCustoUnitario,
      filialSel,
      inicio12m,
      fimPeriodo,
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Núcleo de disponibilidade/ritmo COMPARTILHADO entre o caminho por-item
// (fetchVendasProdutoPorFilial) e o caminho em LOTE (fetchVendasProdutoPorFilialLote).
// É a parte cara e delicada do cálculo; manter UM só corpo garante resultado idêntico
// nos dois caminhos. Ver memória compra-sugerida-abc-conexao-perdida-n1-proxy.
// ─────────────────────────────────────────────────────────────────────────────
type ByFilialAgg = {
  filial: string;
  qtde12m: number;
  qtde60d: number;
  qtdeMesAtual: number;
  valor12m: number;
  custoUnitario: number;
  ultimaVenda: Date | null;
  primeiraEntradaFilial: Date | null;
  primeiraVendaFilial: Date | null;
};
type DailyMovementRow = { d: Date; filial: string; qty: number | null };
type EstoqueAtualAggRow = {
  filial: string;
  positiveStock: number | null;
  negativeStock: number | null;
  positiveCount: number | null;
};

function computeDisponibilidade(input: {
  byFilial: Map<string, ByFilialAgg>;
  estoqueAtual: EstoqueAtualAggRow[];
  entriesDaily: DailyMovementRow[];
  exitsDaily: DailyMovementRow[];
  retailSalesDaily: DailyMovementRow[];
  ecommerceSalesDaily: DailyMovementRow[];
  produtoCustoUnitario: number;
  filialSel: string | null;
  inicio12m: Date;
  fimPeriodo: Date;
}) {
  const { byFilial, produtoCustoUnitario, filialSel, inicio12m, fimPeriodo } = input;
  const msPerDay = 1000 * 60 * 60 * 24;
  const nowMs = Date.now();
  const buildHistoricoFilial = (primeiraEntradaFilial: Date | null, primeiraVendaFilial: Date | null) => {
    // Entrada real e a base principal; venda mais antiga e fallback quando nao houver entrada.
    const dataBase = primeiraEntradaFilial ?? primeiraVendaFilial;
    if (!dataBase || Number.isNaN(dataBase.getTime())) {
      return {
        diasHistoricoFilial: 365,
        mesesHistoricoFilial: 12,
        historicoParcial: false,
      };
    }

    const diasHistoricoFilial = Math.min(
      365,
      Math.max(0, Math.floor((nowMs - dataBase.getTime()) / msPerDay))
    );
    const mesesHistoricoFilial = Math.min(12, Math.max(1, diasHistoricoFilial / 30));
    return {
      diasHistoricoFilial,
      mesesHistoricoFilial,
      historicoParcial: diasHistoricoFilial < 365,
    };
  };

    const currentStockMap = new Map<string, number>();
    for (const row of input.estoqueAtual) {
      const positiveStock = Number(row.positiveStock ?? 0);
      const negativeStock = Number(row.negativeStock ?? 0);
      const positiveCount = Number(row.positiveCount ?? 0);
      const estoqueAtual = Math.max(0, positiveStock); // negativos nunca contam
      // Normaliza a chave da filial (trim) para casar com os mapas de movimento (addMovement
      // também faz .trim()). Sem isso, FILIAL com espaços à direita (ex.: "NERD CENTER NORTE        ")
      // não bate com a chave dos movimentos, o estoque atual "vaza" para uma filial fantasma sempre
      // positiva e o saldo de abertura da filial real fica negativo — corrompendo diasComEstoquePositivo.
      const filialKey = (row.filial ?? '').trim();
      if (!filialKey) continue;
      currentStockMap.set(filialKey, (currentStockMap.get(filialKey) ?? 0) + Math.round(estoqueAtual));
    }

    const entriesTotalMap = new Map<string, number>();
    const salesTotalMap = new Map<string, number>();
    const exitsTotalMap = new Map<string, number>();
    const entryByDay = new Map<string, Map<string, number>>();
    const saleByDay = new Map<string, Map<string, number>>();
    const exitByDay = new Map<string, Map<string, number>>();
    const addMovement = (
      rows: DailyMovementRow[],
      totals: Map<string, number>,
      byDay: Map<string, Map<string, number>>
    ) => {
      for (const row of rows) {
        const filialRow = (row.filial ?? '').trim();
        if (!filialRow) continue;
        const qty = Number(row.qty ?? 0);
        if (!qty) continue;
        totals.set(filialRow, (totals.get(filialRow) ?? 0) + qty);
        const dateIso = new Date(row.d).toISOString().slice(0, 10);
        const inner = byDay.get(dateIso) ?? new Map<string, number>();
        inner.set(filialRow, (inner.get(filialRow) ?? 0) + qty);
        byDay.set(dateIso, inner);
      }
    };
    addMovement(input.entriesDaily, entriesTotalMap, entryByDay);
    addMovement(input.exitsDaily, exitsTotalMap, exitByDay);
    addMovement(input.retailSalesDaily, salesTotalMap, saleByDay);
    addMovement(input.ecommerceSalesDaily, salesTotalMap, saleByDay);

    // Todas as chaves abaixo precisam estar normalizadas (trim) para que estoque, movimentos e
    // contagem de dias positivos compartilhem a MESMA chave de filial.
    const allFiliaisDisponibilidade = new Set<string>([
      ...Array.from(currentStockMap.keys()),
      ...Array.from(entriesTotalMap.keys()),
      ...Array.from(salesTotalMap.keys()),
      ...Array.from(exitsTotalMap.keys()),
      ...Array.from(byFilial.keys()).map((f) => (f ?? '').trim()),
    ]);
    const runningStockMap = new Map<string, number>();
    const diasPositivosPorFilial = new Map<string, number>();
    for (const filialKey of allFiliaisDisponibilidade) {
      const estoqueAtual = currentStockMap.get(filialKey) ?? 0;
      const aberturaPeriodo =
        estoqueAtual -
        (entriesTotalMap.get(filialKey) ?? 0) +
        (salesTotalMap.get(filialKey) ?? 0) +
        (exitsTotalMap.get(filialKey) ?? 0);
      runningStockMap.set(filialKey, Math.round(aberturaPeriodo));
      diasPositivosPorFilial.set(filialKey, 0);
    }

    // Data real de nascimento do produto em cada filial (1a entrada, ou 1a venda como fallback).
    // Usada para NÃO contar como "dia com estoque" os dias anteriores à existência do produto
    // naquela loja — caso contrário, quando o saldo de abertura retrocalcula positivo, a janela
    // inteira de 365 dias seria contada (ex.: 365 dias para um produto com só ~6 meses de vida),
    // inflando diasComEstoquePositivo e deprimindo a velocidade. Consistente com diasHistoricoFilial.
    const firstActiveIsoByFilial = new Map<string, string>();
    for (const r of byFilial.values()) {
      const key = (r.filial ?? '').trim();
      const base = r.primeiraEntradaFilial ?? r.primeiraVendaFilial;
      if (!base || Number.isNaN(base.getTime())) continue;
      const iso = base.toISOString().slice(0, 10);
      const prev = firstActiveIsoByFilial.get(key);
      if (prev == null || iso < prev) firstActiveIsoByFilial.set(key, iso);
    }

    let diasPositivosResumo = 0;
    // Série diária (cronológica) p/ a janela de ritmo: por dia, a data, se o escopo tinha
    // estoque disponível e quanto vendeu nesse dia. Consumida após o loop.
    const ritmoDias: Array<{ iso: string; temEstoque: boolean; vendas: number }> = [];
    for (let time = inicio12m.getTime(); time < fimPeriodo.getTime(); time += msPerDay) {
      const dayIso = new Date(time).toISOString().slice(0, 10);
      const entriesDay = entryByDay.get(dayIso);
      const salesDay = saleByDay.get(dayIso);
      const exitsDay = exitByDay.get(dayIso);
      const filiaisPositivasNoDia = new Set<string>();
      const markFilialPositivaNoDia = (filialKey: string) => {
        if (filiaisPositivasNoDia.has(filialKey)) return;
        // Não conta dias anteriores à 1a entrada/venda do produto nesta filial (produto ainda não existia).
        const firstIso = firstActiveIsoByFilial.get(filialKey);
        if (firstIso && dayIso < firstIso) return;
        filiaisPositivasNoDia.add(filialKey);
        diasPositivosPorFilial.set(filialKey, (diasPositivosPorFilial.get(filialKey) ?? 0) + 1);
      };

      runningStockMap.forEach((stock, filialKey) => {
        if (stock > 0) {
          markFilialPositivaNoDia(filialKey);
        }
      });

      if (entriesDay) {
        entriesDay.forEach((qty, filialKey) => {
          const nextStock = Math.round((runningStockMap.get(filialKey) ?? 0) + qty);
          runningStockMap.set(filialKey, nextStock);
          if (nextStock > 0) {
            markFilialPositivaNoDia(filialKey);
          }
        });
      }
      if (salesDay) {
        salesDay.forEach((qty, filialKey) => {
          runningStockMap.set(filialKey, Math.round((runningStockMap.get(filialKey) ?? 0) - qty));
        });
      }
      if (exitsDay) {
        exitsDay.forEach((qty, filialKey) => {
          runningStockMap.set(filialKey, Math.round((runningStockMap.get(filialKey) ?? 0) - qty));
        });
      }

      if (filiaisPositivasNoDia.size > 0) diasPositivosResumo += 1;

      let vendasResumoDia = 0;
      if (salesDay) salesDay.forEach((qty) => { vendasResumoDia += qty; });
      ritmoDias.push({ iso: dayIso, temEstoque: filiaisPositivasNoDia.size > 0, vendas: vendasResumoDia });
    }

    // Janela de ritmo: usa o MAIOR período contínuo com estoque positivo nos últimos 12 meses
    // (base mais estável; evita misturar venda antiga com surto recente). Empate de tamanho →
    // o período mais recente. Limita a 60 dias (usa os 60 dias finais do período). Guarda a
    // data de término do período p/ sinalizar há quanto tempo foi.
    let bestStart = -1;
    let bestEnd = -1;
    let bestLen = 0;
    let curStart = -1;
    let curLen = 0;
    for (let i = 0; i < ritmoDias.length; i++) {
      if (ritmoDias[i]!.temEstoque) {
        if (curLen === 0) curStart = i;
        curLen += 1;
        if (curLen >= bestLen) {
          bestLen = curLen;
          bestStart = curStart;
          bestEnd = i;
        }
      } else {
        curLen = 0;
      }
    }
    let ritmoDiasComEstoque = 0;
    let ritmoVendasPeriodo = 0;
    let ritmoInicioIso: string | null = null;
    let ritmoFimIso: string | null = null;
    // Concentração da venda dentro da janela: quantos dias tiveram venda e o intervalo
    // da 1ª à última venda — revela se as unidades saíram concentradas em pouco tempo.
    let ritmoDiasComVenda = 0;
    let ritmoPrimeiraVendaIso: string | null = null;
    let ritmoUltimaVendaIso: string | null = null;
    if (bestEnd >= 0) {
      const windowStart = bestLen > 60 ? bestEnd - 59 : bestStart;
      for (let i = windowStart; i <= bestEnd; i++) {
        ritmoDiasComEstoque += 1;
        const vendasDia = ritmoDias[i]!.vendas;
        ritmoVendasPeriodo += vendasDia;
        if (vendasDia > 0) {
          ritmoDiasComVenda += 1;
          if (!ritmoPrimeiraVendaIso) ritmoPrimeiraVendaIso = ritmoDias[i]!.iso;
          ritmoUltimaVendaIso = ritmoDias[i]!.iso;
        }
      }
      ritmoInicioIso = ritmoDias[windowStart]!.iso;
      ritmoFimIso = ritmoDias[bestEnd]!.iso;
    }

    // Trecho RECENTE: o ÚLTIMO período contínuo com estoque (reflete o ritmo de HOJE).
    // Quando o MAIOR trecho terminou há muito tempo (gap grande até o trecho recente), ele
    // está "velho" e o consumo daquele período não vale mais — quem decide trocar a base é o
    // engine (compra-ideal.ts), conforme a tolerância de "janela antiga" da empresa. Aqui só
    // medimos: dias/vendas do trecho recente (mesmo teto de 60) e o GAP entre os dois trechos.
    let recStart = -1;
    let recEnd = -1;
    for (let i = ritmoDias.length - 1; i >= 0; i--) {
      if (ritmoDias[i]!.temEstoque) {
        recEnd = i;
        break;
      }
    }
    if (recEnd >= 0) {
      recStart = recEnd;
      while (recStart > 0 && ritmoDias[recStart - 1]!.temEstoque) recStart -= 1;
    }
    let ritmoRecenteDias = 0;
    let ritmoRecenteVendas = 0;
    let ritmoRecenteInicioIso: string | null = null;
    let ritmoRecenteFimIso: string | null = null;
    // Última venda DENTRO do trecho recente: é o sinal de "vendeu recentemente?" usado pelo
    // resgate de janela zerada no engine (compra-ideal.ts). Sem ele não dá pra distinguir um
    // trecho recente que ainda vende de um que só tem estoque parado.
    let ritmoRecenteUltimaVendaIso: string | null = null;
    if (recEnd >= 0) {
      const recLen = recEnd - recStart + 1;
      const recWindowStart = recLen > 60 ? recEnd - 59 : recStart;
      for (let i = recWindowStart; i <= recEnd; i++) {
        ritmoRecenteDias += 1;
        const vendasDia = ritmoDias[i]!.vendas;
        ritmoRecenteVendas += vendasDia;
        if (vendasDia > 0) ritmoRecenteUltimaVendaIso = ritmoDias[i]!.iso;
      }
      ritmoRecenteInicioIso = ritmoDias[recWindowStart]!.iso;
      ritmoRecenteFimIso = ritmoDias[recEnd]!.iso;
    }
    // Gap (dias) entre o FIM do maior trecho e o INÍCIO do trecho recente. = 0 quando os dois
    // são o mesmo trecho (produto contínuo até hoje), garantindo que históricos saudáveis de
    // 60+ dias NUNCA sejam trocados pelo recente.
    let ritmoGapDias = 0;
    if (bestEnd >= 0 && recStart > bestEnd) {
      ritmoGapDias = recStart - bestEnd - 1;
    }

    if (byFilial.size === 0 && produtoCustoUnitario > 0) {
      byFilial.set(filialSel ?? 'TODAS', {
        filial: filialSel ?? 'TODAS',
        qtde12m: 0,
        qtde60d: 0,
        qtdeMesAtual: 0,
        valor12m: 0,
        custoUnitario: produtoCustoUnitario,
        ultimaVenda: null,
        primeiraEntradaFilial: null,
        primeiraVendaFilial: null,
      });
    }

    const rows = Array.from(byFilial.values())
      .sort((a, b) => a.filial.localeCompare(b.filial))
      .map((r) => {
        const historico = buildHistoricoFilial(r.primeiraEntradaFilial, r.primeiraVendaFilial);
        const dataBaseHistorico = r.primeiraEntradaFilial ?? r.primeiraVendaFilial;
        const diasComEstoquePositivo = diasPositivosPorFilial.get((r.filial ?? '').trim()) ?? 0;
        const diasSemEstoque = Math.max(0, historico.diasHistoricoFilial - diasComEstoquePositivo);
        const mesesDisponiveis = diasComEstoquePositivo > 0 ? diasComEstoquePositivo / 30 : 0;
        return {
          ...r,
          custoUnitario: Number(r.custoUnitario ?? 0) || produtoCustoUnitario,
          diasDesdeUltimaVenda: r.ultimaVenda ? Math.floor((nowMs - r.ultimaVenda.getTime()) / msPerDay) : null,
          primeiraEntradaFilial: dataBaseHistorico,
          ...historico,
          diasComEstoquePositivo,
          diasSemEstoque,
          mesesDisponiveis,
          velocidadeAjustada:
            mesesDisponiveis > 0
              ? Math.round((Number(r.qtde12m ?? 0) / mesesDisponiveis + Number.EPSILON) * 100) / 100
              : 0,
        };
      });
    const diasSemEstoqueResumo = Math.max(0, 365 - diasPositivosResumo);
    const mesesDisponiveisResumo = diasPositivosResumo > 0 ? diasPositivosResumo / 30 : 0;
    return {
      rows,
      resumoDisponibilidade: {
        diasComEstoquePositivo: diasPositivosResumo,
        diasSemEstoque: diasSemEstoqueResumo,
        mesesDisponiveis: mesesDisponiveisResumo,
        velocidadeAjustada:
          mesesDisponiveisResumo > 0
            ? Math.round(
              (rows.reduce((sum, row) => sum + Number(row.qtde12m ?? 0), 0) / mesesDisponiveisResumo + Number.EPSILON) *
                100
            ) / 100
            : 0,
        ritmoDiasComEstoque,
        ritmoVendasPeriodo: Math.round(ritmoVendasPeriodo),
        ritmoInicioIso,
        ritmoFimIso,
        ritmoDiasComVenda,
        ritmoPrimeiraVendaIso,
        ritmoUltimaVendaIso,
        ritmoRecenteDias,
        ritmoRecenteVendas: Math.round(ritmoRecenteVendas),
        ritmoRecenteInicioIso,
        ritmoRecenteFimIso,
        ritmoRecenteUltimaVendaIso,
        ritmoGapDias,
      },
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// Versões em LOTE de fetchEstoqueProdutoPorFilial / fetchVendasProdutoPorFilial.
// Em vez de ~10 queries POR ITEM (que no proxy viram ~10 POSTs por item × loja e
// derrubam a conexão — ver memória compra-sugerida-abc-conexao-perdida-n1-proxy),
// rodam cada query UMA vez por chunk de produtos (PRODUTO IN (...)), agregando por
// produto×cor×filial, e particionam por item em JS com o MESMO match tolerante de cor
// das queries single. O cálculo de disponibilidade/ritmo é o núcleo COMPARTILHADO
// computeDisponibilidade — então o resultado por item é idêntico ao caminho per-item.
// ─────────────────────────────────────────────────────────────────────────────
const LOTE_PRODUTO_CHUNK = 500;

function loteChunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Match de cor idêntico ao filtro SQL das queries single (igualdade de string OU numérica via TRY_CONVERT INT). */
function loteCorMatches(rowCorRaw: string | null | undefined, reqCorNorm: string | null, reqCorNum: number | null): boolean {
  if (reqCorNorm == null) return true; // item sem cor → casa todas as cores do produto
  const raw = (rowCorRaw ?? '').trim();
  if (raw === reqCorNorm) return true;
  if (reqCorNum != null && raw !== '' && /^[+-]?\d+$/.test(raw)) {
    const n = Number.parseInt(raw, 10);
    if (!Number.isNaN(n) && n === reqCorNum) return true;
  }
  return false;
}

type LoteItemNorm = { produto: string; corProduto: string | null; key: string; reqCorNorm: string | null; reqCorNum: number | null };

function loteNormalizeItens(itens: Array<{ produto: string; corProduto?: string | null }>): LoteItemNorm[] {
  const unique = new Map<string, LoteItemNorm>();
  for (const it of itens) {
    const produto = (it.produto ?? '').trim();
    if (!produto) continue;
    const corTrim = (it.corProduto ?? '').trim();
    const corProduto = corTrim || null;
    const key = buildControleEstoqueItemKey(produto, corProduto);
    if (unique.has(key)) continue;
    const reqCorNorm = corProduto;
    const reqCorNum =
      reqCorNorm != null && !Number.isNaN(Number.parseInt(reqCorNorm, 10))
        ? Number.parseInt(reqCorNorm, 10)
        : null;
    unique.set(key, { produto, corProduto, key, reqCorNorm, reqCorNum });
  }
  return Array.from(unique.values());
}

function loteIndexByProduto<T extends { produto: string }>(rows: T[]): Map<string, T[]> {
  const idx = new Map<string, T[]>();
  for (const r of rows) {
    const k = (r.produto ?? '').trim();
    const arr = idx.get(k);
    if (arr) arr.push(r);
    else idx.set(k, [r]);
  }
  return idx;
}

/**
 * Estoque por filial em LOTE (espelha fetchEstoqueProdutoPorFilial, prefixo 'e').
 * Retorna Map<itemKey, Array<{filial, estoque}>> com a MESMA agregação por filial.
 */
export async function fetchEstoqueProdutoPorFilialLote({
  company,
  filial,
  itens,
}: {
  company?: string;
  filial?: string | null;
  itens: Array<{ produto: string; corProduto?: string | null }>;
}): Promise<Map<string, Array<{ filial: string; estoque: number }>>> {
  const out = new Map<string, Array<{ filial: string; estoque: number }>>();
  const norm = loteNormalizeItens(itens);
  if (norm.length === 0) return out;
  const produtos = Array.from(new Set(norm.map((n) => n.produto)));

  type Row = { produto: string; cor: string | null; filial: string; positiveStock: number | null };
  const raw: Row[] = [];
  for (const chunk of loteChunk(produtos, LOTE_PRODUTO_CHUNK)) {
    await withRequest(async (request) => {
      const inClause = chunk.map((_, i) => `@elp${i}`).join(',');
      chunk.forEach((p, i) => request.input(`elp${i}`, sql.VarChar, p));
      const estoqueFilialFilter = await buildFilialFilter(request, company, filial ?? null, 'e');
      const query = `
        SELECT
          LTRIM(RTRIM(ISNULL(e.PRODUTO, ''))) AS produto,
          LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))) AS cor,
          e.FILIAL AS filial,
          SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS positiveStock
        FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ISNULL(e.PRODUTO, ''))) IN (${inClause})
          ${estoqueFilialFilter}
        GROUP BY LTRIM(RTRIM(ISNULL(e.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(e.COR_PRODUTO, ''))), e.FILIAL
      `;
      const res = await request.query<Row>(query);
      for (const r of res.recordset) raw.push(r);
    });
  }

  const byProduto = loteIndexByProduto(raw);
  for (const item of norm) {
    const rows = (byProduto.get(item.produto) ?? []).filter((r) => loteCorMatches(r.cor, item.reqCorNorm, item.reqCorNum));
    const byFilialEstoque = new Map<string, number>();
    for (const r of rows) {
      const estoque = Math.max(0, Number(r.positiveStock ?? 0)); // negativos nunca contam
      byFilialEstoque.set(r.filial, (byFilialEstoque.get(r.filial) ?? 0) + estoque);
    }
    const result = Array.from(byFilialEstoque.entries())
      .map(([f, e]) => ({ filial: f, estoque: Math.round(e) }))
      .sort((a, b) => a.filial.localeCompare(b.filial));
    out.set(item.key, result);
  }
  return out;
}

/**
 * Vendas/disponibilidade por filial em LOTE (espelha fetchVendasProdutoPorFilial).
 * Retorna Map<itemKey, {rows, resumoDisponibilidade}> idêntico ao per-item.
 */
export async function fetchVendasProdutoPorFilialLote({
  company,
  filial,
  includeHistoricoRows = false,
  itens,
}: {
  company?: string;
  filial?: string | null;
  includeHistoricoRows?: boolean;
  itens: Array<{ produto: string; corProduto?: string | null }>;
}): Promise<Map<string, ReturnType<typeof computeDisponibilidade>>> {
  // Perna histórica do e-commerce (MSC até 19/11/2026) sai rotulada como e-commerce, não como a loja que virou.
  const ecomFilialLbl = await ecomFaturamentoFilialLabelSql(company);
  const out = new Map<string, ReturnType<typeof computeDisponibilidade>>();
  const norm = loteNormalizeItens(itens);
  if (norm.length === 0) return out;
  const produtos = Array.from(new Set(norm.map((n) => n.produto)));
  const filialSel = filial ?? null;

  const now = new Date();
  const fimPeriodo = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const inicio12m = new Date(fimPeriodo);
  inicio12m.setDate(inicio12m.getDate() - 365);
  const inicio60d = new Date(fimPeriodo);
  inicio60d.setDate(inicio60d.getDate() - 60);
  const inicioMesAtual = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1));

  // mergeScarfmeEcommerce: mesma decisão da query single (filtro válido e não-vazio).
  let mergeScarfmeEcommerce = false;
  if (company === 'scarfme') {
    await withRequest(async (request) => {
      const f = await buildScarfmeEcommerceFaturamentoFilialFilter(request, filialSel, 'vfEcFil');
      mergeScarfmeEcommerce = f !== '' && !f.includes('1=0');
    });
  }

  // Runner: roda `build(request, inClause)` uma vez por chunk de produtos, acumulando as linhas.
  async function collect<T>(build: (request: sql.Request | RequestLike, inClause: string) => Promise<string>): Promise<T[]> {
    const acc: T[] = [];
    for (const chunk of loteChunk(produtos, LOTE_PRODUTO_CHUNK)) {
      await withRequest(async (request) => {
        request.input('vf_inicio12m', sql.DateTime, inicio12m);
        request.input('vf_fim', sql.DateTime, fimPeriodo);
        request.input('vf_inicio60d', sql.DateTime, inicio60d);
        request.input('vf_inicioMesAtual', sql.DateTime, inicioMesAtual);
        const inClause = chunk.map((_, i) => `@vfp${i}`).join(',');
        chunk.forEach((p, i) => request.input(`vfp${i}`, sql.VarChar, p));
        const q = await build(request, inClause);
        const res = await request.query<T>(q);
        for (const r of res.recordset) acc.push(r);
      });
    }
    return acc;
  }

  type VarejoRow = { produto: string; cor: string | null; filial: string; qtde12m: number; qtde60d: number; valor12m: number | null; custoUnitario: number | null; ultimaVenda: Date | null };
  type MesRow = { produto: string; cor: string | null; filial: string; qtdeMesAtual: number | null };
  type PVRow = { produto: string; cor: string | null; filial: string; primeiraVendaFilial: Date | null };
  type PERow = { produto: string; cor: string | null; filial: string; primeiraEntradaFilial: Date | null };
  type EstRow = { produto: string; cor: string | null; filial: string; positiveStock: number | null; negativeStock: number | null; positiveCount: number | null };
  type DailyRow = { produto: string; cor: string | null; d: Date; filial: string; qty: number | null };
  type CadRow = { produto: string; custoUnitario: number | null };

  // ── Cadastro (custo por produto) ──
  const cadastroRaw = await collect<CadRow>(async (_request, inClause) => `
    SELECT LTRIM(RTRIM(ISNULL(PRODUTO, ''))) AS produto, MAX(ISNULL(CUSTO_REPOSICAO1, 0)) AS custoUnitario
    FROM PRODUTOS WITH (NOLOCK)
    WHERE LTRIM(RTRIM(ISNULL(PRODUTO, ''))) IN (${inClause})
    GROUP BY LTRIM(RTRIM(ISNULL(PRODUTO, '')))
  `);
  const custoByProduto = new Map<string, number>();
  for (const r of cadastroRaw) custoByProduto.set((r.produto ?? '').trim(), Number(r.custoUnitario ?? 0));

  // ── Varejo 12m/60d ──
  const varejoRaw = await collect<VarejoRow>(async (request, inClause) => {
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filialSel, 'vf');
    return `
      SELECT
        LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) AS produto,
        LTRIM(RTRIM(ISNULL(vf.COR_PRODUTO, ''))) AS cor,
        vf.FILIAL AS filial,
        SUM(CASE WHEN vf.QTDE_CANCELADA = 0 THEN vf.QTDE ELSE 0 END) AS qtde12m,
        SUM(CASE WHEN vf.QTDE_CANCELADA = 0 AND vf.DATA_VENDA >= @vf_inicio60d THEN vf.QTDE ELSE 0 END) AS qtde60d,
        SUM(CASE WHEN vf.QTDE_CANCELADA = 0 THEN (ISNULL(vf.PRECO_LIQUIDO, 0) * vf.QTDE) - ISNULL(vf.DESCONTO_VENDA, 0) ELSE 0 END) AS valor12m,
        MAX(ISNULL(p.CUSTO_REPOSICAO1, 0)) AS custoUnitario,
        MAX(CASE WHEN vf.QTDE_CANCELADA = 0 THEN vf.DATA_VENDA ELSE NULL END) AS ultimaVenda
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vf WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON LTRIM(RTRIM(ISNULL(p.PRODUTO, ''))) = LTRIM(RTRIM(ISNULL(vf.PRODUTO, '')))
      WHERE vf.DATA_VENDA >= @vf_inicio12m
        AND vf.DATA_VENDA < @vf_fim
        AND vf.QTDE > 0
        AND LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) IN (${inClause})
        ${vendasFilialFilter}
      GROUP BY LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(vf.COR_PRODUTO, ''))), vf.FILIAL
    `;
  });

  const ecommerceRaw = mergeScarfmeEcommerce
    ? await collect<VarejoRow>(async (request, inClause) => {
        const ecommerceFatFilialFilter = await buildScarfmeEcommerceFaturamentoFilialFilter(request, filialSel, 'vfEcFil');
        return `
          SELECT
            LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) AS produto,
            LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, ''))) AS cor,
            ${ecomFilialLbl} AS filial,
            SUM(CAST(fp.QTDE AS FLOAT)) AS qtde12m,
            SUM(CASE WHEN f.EMISSAO >= @vf_inicio60d THEN CAST(fp.QTDE AS FLOAT) ELSE 0 END) AS qtde60d,
            SUM(ISNULL(fp.VALOR_LIQUIDO, 0)) AS valor12m,
            MAX(ISNULL(p.CUSTO_REPOSICAO1, 0)) AS custoUnitario,
            MAX(CASE WHEN f.NOTA_CANCELADA = 0 THEN f.EMISSAO ELSE NULL END) AS ultimaVenda
          FROM FATURAMENTO f WITH (NOLOCK)
          JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
            ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
          LEFT JOIN PRODUTOS p WITH (NOLOCK) ON LTRIM(RTRIM(ISNULL(p.PRODUTO, ''))) = LTRIM(RTRIM(ISNULL(fp.PRODUTO, '')))
          WHERE f.EMISSAO >= @vf_inicio12m
            AND f.EMISSAO < @vf_fim
            AND f.NOTA_CANCELADA = 0
            AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
            AND CAST(fp.QTDE AS FLOAT) > 0
            AND LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) IN (${inClause})
            ${ecommerceFatFilialFilter}
          GROUP BY LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, ''))), ${ecomFilialLbl}
        `;
      })
    : [];

  // ── Mês atual ──
  const varejoMesRaw = await collect<MesRow>(async (request, inClause) => {
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filialSel, 'vf');
    return `
      SELECT
        LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) AS produto,
        LTRIM(RTRIM(ISNULL(vf.COR_PRODUTO, ''))) AS cor,
        vf.FILIAL AS filial,
        SUM(CASE WHEN vf.QTDE_CANCELADA = 0 THEN vf.QTDE ELSE 0 END) AS qtdeMesAtual
      FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vf WITH (NOLOCK)
      WHERE vf.DATA_VENDA >= @vf_inicioMesAtual
        AND vf.DATA_VENDA < @vf_fim
        AND vf.QTDE > 0
        AND LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) IN (${inClause})
        ${vendasFilialFilter}
      GROUP BY LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(vf.COR_PRODUTO, ''))), vf.FILIAL
    `;
  });

  const ecommerceMesRaw = mergeScarfmeEcommerce
    ? await collect<MesRow>(async (request, inClause) => {
        const ecommerceFatFilialFilter = await buildScarfmeEcommerceFaturamentoFilialFilter(request, filialSel, 'vfEcFil');
        return `
          SELECT
            LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) AS produto,
            LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, ''))) AS cor,
            ${ecomFilialLbl} AS filial,
            SUM(CAST(fp.QTDE AS FLOAT)) AS qtdeMesAtual
          FROM FATURAMENTO f WITH (NOLOCK)
          JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
            ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
          WHERE f.EMISSAO >= @vf_inicioMesAtual
            AND f.EMISSAO < @vf_fim
            AND f.NOTA_CANCELADA = 0
            AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
            AND CAST(fp.QTDE AS FLOAT) > 0
            AND LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) IN (${inClause})
            ${ecommerceFatFilialFilter}
          GROUP BY LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, ''))), ${ecomFilialLbl}
        `;
      })
    : [];

  // ── Histórico (1ª venda / 1ª entrada) ──
  const primeiraVendaRaw = includeHistoricoRows
    ? await collect<PVRow>(async (request, inClause) => {
        const vendasFilialFilter = await buildVendasFilialFilter(request, company, filialSel, 'vf');
        const ecommerceFatFilialFilter = mergeScarfmeEcommerce
          ? await buildScarfmeEcommerceFaturamentoFilialFilter(request, filialSel, 'vfEcFil')
          : '';
        return `
          SELECT produto, cor, filial, MIN(primeiraVendaFilial) AS primeiraVendaFilial
          FROM (
            SELECT
              LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) AS produto,
              LTRIM(RTRIM(ISNULL(vf.COR_PRODUTO, ''))) AS cor,
              vf.FILIAL AS filial,
              vf.DATA_VENDA AS primeiraVendaFilial
            FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vf WITH (NOLOCK)
            WHERE vf.DATA_VENDA < @vf_fim
              AND vf.QTDE > 0
              AND vf.QTDE_CANCELADA = 0
              AND LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) IN (${inClause})
              ${vendasFilialFilter}
            ${mergeScarfmeEcommerce ? `
            UNION ALL
            SELECT
              LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) AS produto,
              LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, ''))) AS cor,
              ${ecomFilialLbl} AS filial,
              f.EMISSAO AS primeiraVendaFilial
            FROM FATURAMENTO f WITH (NOLOCK)
            JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
              ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
            WHERE f.EMISSAO < @vf_fim
              AND f.NOTA_CANCELADA = 0
              AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
              AND CAST(fp.QTDE AS FLOAT) > 0
              AND LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) IN (${inClause})
              ${ecommerceFatFilialFilter}
            ` : ''}
          ) vendas_historicas
          GROUP BY produto, cor, filial
        `;
      })
    : [];

  const primeiraEntradaRaw = includeHistoricoRows
    ? await collect<PERow>(async (request, inClause) => {
        const entradaEstoqueFilialFilter = await buildEntradaFilialFilter(request, company, filialSel, 'E', 'entradaEstoqueFilial');
        const entradaLojaFilialFilter = await buildEntradaFilialFilter(request, company, filialSel, 'LE', 'entradaLojaFilial');
        return `
          SELECT produto, cor, filial, MIN(primeiraEntradaFilial) AS primeiraEntradaFilial
          FROM (
            SELECT
              LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))) AS produto,
              LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, ''))) AS cor,
              E.FILIAL AS filial,
              E.EMISSAO AS primeiraEntradaFilial
            FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
            JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK)
              ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
              AND E.FILIAL = P.FILIAL
            WHERE P.PRODUTO IS NOT NULL
              AND E.EMISSAO IS NOT NULL
              AND LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))) IN (${inClause})
              ${entradaEstoqueFilialFilter}

            UNION ALL

            SELECT
              LTRIM(RTRIM(ISNULL(LEP.PRODUTO, ''))) AS produto,
              LTRIM(RTRIM(ISNULL(LEP.COR_PRODUTO, ''))) AS cor,
              LE.FILIAL AS filial,
              LE.EMISSAO AS primeiraEntradaFilial
            FROM LOJA_ENTRADAS_PRODUTO AS LEP WITH (NOLOCK)
            INNER JOIN LOJA_ENTRADAS AS LE WITH (NOLOCK)
              ON LEP.FILIAL = LE.FILIAL
              AND LEP.ROMANEIO_PRODUTO = LE.ROMANEIO_PRODUTO
            WHERE LEP.PRODUTO IS NOT NULL
              AND LE.EMISSAO IS NOT NULL
              AND LTRIM(RTRIM(ISNULL(LEP.PRODUTO, ''))) IN (${inClause})
              AND (LE.ENTRADA_CANCELADA = 0 OR LE.ENTRADA_CANCELADA IS NULL)
              ${entradaLojaFilialFilter}
          ) entradas
          GROUP BY produto, cor, filial
        `;
      })
    : [];

  // ── Estoque atual (disponibilidade, prefixo EA) ──
  const estoqueAtualRaw = await collect<EstRow>(async (request, inClause) => {
    const estoqueDisponibilidadeFilialFilter = await buildFilialFilter(request, company, filialSel, 'EA');
    return `
      SELECT
        LTRIM(RTRIM(ISNULL(EA.PRODUTO, ''))) AS produto,
        LTRIM(RTRIM(ISNULL(EA.COR_PRODUTO, ''))) AS cor,
        EA.FILIAL AS filial,
        SUM(CASE WHEN EA.ESTOQUE > 0 THEN EA.ESTOQUE ELSE 0 END) AS positiveStock,
        SUM(CASE WHEN EA.ESTOQUE < 0 THEN EA.ESTOQUE ELSE 0 END) AS negativeStock,
        COUNT(CASE WHEN EA.ESTOQUE > 0 THEN 1 END) AS positiveCount
      FROM ESTOQUE_PRODUTOS EA WITH (NOLOCK)
      WHERE LTRIM(RTRIM(ISNULL(EA.PRODUTO, ''))) IN (${inClause})
        ${estoqueDisponibilidadeFilialFilter}
      GROUP BY LTRIM(RTRIM(ISNULL(EA.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(EA.COR_PRODUTO, ''))), EA.FILIAL
    `;
  });

  // ── Movimentos diários ──
  const entriesDailyRaw = await collect<DailyRow>(async (request, inClause) => {
    const entradaEstoqueFilialFilter = await buildEntradaFilialFilter(request, company, filialSel, 'E', 'entradaEstoqueFilial');
    const entradaLojaFilialFilter = await buildEntradaFilialFilter(request, company, filialSel, 'LE', 'entradaLojaFilial');
    return `
      SELECT
        LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))) AS produto,
        LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, ''))) AS cor,
        CAST(E.EMISSAO AS DATE) AS d,
        E.FILIAL AS filial,
        SUM(ISNULL(P.QTDE, 0)) AS qty
      FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
      INNER JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK)
        ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
        AND E.FILIAL = P.FILIAL
      WHERE LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))) IN (${inClause})
        AND E.EMISSAO >= @vf_inicio12m
        AND E.EMISSAO < @vf_fim
        ${entradaEstoqueFilialFilter}
      GROUP BY LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, ''))), CAST(E.EMISSAO AS DATE), E.FILIAL

      UNION ALL

      SELECT
        LTRIM(RTRIM(ISNULL(LEP.PRODUTO, ''))) AS produto,
        LTRIM(RTRIM(ISNULL(LEP.COR_PRODUTO, ''))) AS cor,
        CAST(LE.EMISSAO AS DATE) AS d,
        LE.FILIAL AS filial,
        SUM(ISNULL(LEP.QTDE_ENTRADA, 0)) AS qty
      FROM LOJA_ENTRADAS_PRODUTO AS LEP WITH (NOLOCK)
      INNER JOIN LOJA_ENTRADAS AS LE WITH (NOLOCK)
        ON LEP.FILIAL = LE.FILIAL
        AND LEP.ROMANEIO_PRODUTO = LE.ROMANEIO_PRODUTO
      WHERE LTRIM(RTRIM(ISNULL(LEP.PRODUTO, ''))) IN (${inClause})
        AND LE.EMISSAO >= @vf_inicio12m
        AND LE.EMISSAO < @vf_fim
        AND (LE.ENTRADA_CANCELADA = 0 OR LE.ENTRADA_CANCELADA IS NULL)
        ${entradaLojaFilialFilter}
      GROUP BY LTRIM(RTRIM(ISNULL(LEP.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(LEP.COR_PRODUTO, ''))), CAST(LE.EMISSAO AS DATE), LE.FILIAL
    `;
  });

  const exitsDailyRaw = await collect<DailyRow>(async (request, inClause) => {
    const estoqueDisponibilidadeFilialFilter = await buildFilialFilter(request, company, filialSel, 'EA');
    const saidaEstoqueFilialFilter = estoqueDisponibilidadeFilialFilter.replace(/EA\./g, 'ES.');
    return `
      SELECT
        LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))) AS produto,
        LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, ''))) AS cor,
        CAST(ES.EMISSAO AS DATE) AS d,
        ES.FILIAL AS filial,
        SUM(ISNULL(P.QTDE, 0)) AS qty
      FROM ESTOQUE_PROD_SAI AS ES WITH (NOLOCK)
      INNER JOIN ESTOQUE_PROD1_SAI AS P WITH (NOLOCK)
        ON ES.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
      WHERE LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))) IN (${inClause})
        AND ES.EMISSAO >= @vf_inicio12m
        AND ES.EMISSAO < @vf_fim
        ${saidaEstoqueFilialFilter}
      GROUP BY LTRIM(RTRIM(ISNULL(P.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(P.COR_PRODUTO, ''))), CAST(ES.EMISSAO AS DATE), ES.FILIAL
    `;
  });

  const retailSalesDailyRaw = await collect<DailyRow>(async (request, inClause) => {
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filialSel, 'vf');
    return `
      WITH vendas_base AS (
        SELECT
          vf.*,
          CASE WHEN vf.QTDE_CANCELADA > 0 THEN 0 ELSE vf.QTDE END AS totalQtdeVenda
        FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vf WITH (NOLOCK)
        WHERE LTRIM(RTRIM(ISNULL(vf.PRODUTO, ''))) IN (${inClause})
          AND vf.DATA_VENDA >= @vf_inicio12m
          AND vf.DATA_VENDA < @vf_fim
          AND vf.QTDE > 0
          ${vendasFilialFilter}
      ),
      trocas_item AS (
        SELECT
          TICKET,
          CODIGO_FILIAL,
          PRODUTO,
          COR_PRODUTO,
          TAMANHO,
          SUM(QTDE) AS qtdeTroca
        FROM LOJA_VENDA_TROCA WITH (NOLOCK)
        WHERE QTDE_CANCELADA = 0
        GROUP BY TICKET, CODIGO_FILIAL, PRODUTO, COR_PRODUTO, TAMANHO
      )
      SELECT
        LTRIM(RTRIM(ISNULL(vb.PRODUTO, ''))) AS produto,
        LTRIM(RTRIM(ISNULL(vb.COR_PRODUTO, ''))) AS cor,
        CAST(vb.DATA_VENDA AS DATE) AS d,
        vb.FILIAL AS filial,
        SUM(vb.totalQtdeVenda - ISNULL(ti.qtdeTroca, 0)) AS qty
      FROM vendas_base vb
      LEFT JOIN trocas_item ti
        ON ti.TICKET = vb.TICKET
        AND ti.CODIGO_FILIAL = vb.CODIGO_FILIAL
        AND ti.PRODUTO = vb.PRODUTO
        AND ISNULL(ti.COR_PRODUTO, '') = ISNULL(vb.COR_PRODUTO, '')
        AND ISNULL(ti.TAMANHO, 0) = ISNULL(vb.TAMANHO, 0)
      GROUP BY LTRIM(RTRIM(ISNULL(vb.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(vb.COR_PRODUTO, ''))), CAST(vb.DATA_VENDA AS DATE), vb.FILIAL
    `;
  });

  const ecommerceSalesDailyRaw = mergeScarfmeEcommerce
    ? await collect<DailyRow>(async (request, inClause) => {
        const ecommerceFatFilialFilter = await buildScarfmeEcommerceFaturamentoFilialFilter(request, filialSel, 'vfEcFil');
        return `
          SELECT
            LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) AS produto,
            LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, ''))) AS cor,
            CAST(f.EMISSAO AS DATE) AS d,
            ${ecomFilialLbl} AS filial,
            SUM(CAST(fp.QTDE AS FLOAT)) AS qty
          FROM FATURAMENTO f WITH (NOLOCK)
          JOIN W_FATURAMENTO_PROD_02 fp WITH (NOLOCK)
            ON f.FILIAL = fp.FILIAL AND f.NF_SAIDA = fp.NF_SAIDA AND f.SERIE_NF = fp.SERIE_NF
          WHERE LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))) IN (${inClause})
            AND f.EMISSAO >= @vf_inicio12m
            AND f.EMISSAO < @vf_fim
            AND f.NOTA_CANCELADA = 0
            AND f.NATUREZA_SAIDA IN ('100.02', '100.022')
            AND CAST(fp.QTDE AS FLOAT) > 0
            ${ecommerceFatFilialFilter}
          GROUP BY LTRIM(RTRIM(ISNULL(fp.PRODUTO, ''))), LTRIM(RTRIM(ISNULL(fp.COR_PRODUTO, ''))), CAST(f.EMISSAO AS DATE), ${ecomFilialLbl}
        `;
      })
    : [];

  // ── Índices por produto p/ partição rápida ──
  const idxVarejo = loteIndexByProduto(varejoRaw);
  const idxEcommerce = loteIndexByProduto(ecommerceRaw);
  const idxVarejoMes = loteIndexByProduto(varejoMesRaw);
  const idxEcommerceMes = loteIndexByProduto(ecommerceMesRaw);
  const idxPV = loteIndexByProduto(primeiraVendaRaw);
  const idxPE = loteIndexByProduto(primeiraEntradaRaw);
  const idxEstoque = loteIndexByProduto(estoqueAtualRaw);
  const idxEntries = loteIndexByProduto(entriesDailyRaw);
  const idxExits = loteIndexByProduto(exitsDailyRaw);
  const idxRetail = loteIndexByProduto(retailSalesDailyRaw);
  const idxEcomDaily = loteIndexByProduto(ecommerceSalesDailyRaw);

  // Agrega linhas de venda (varejo/ecommerce) por filial: soma qtd/valor, MAX custo/última venda.
  const aggVendaPorFilial = (rows: VarejoRow[]) => {
    const m = new Map<string, ByFilialAgg & { _seed: true }>();
    for (const r of rows) {
      const uv = r.ultimaVenda ? new Date(r.ultimaVenda) : null;
      const ex = m.get(r.filial);
      if (ex) {
        ex.qtde12m += Number(r.qtde12m ?? 0);
        ex.qtde60d += Number(r.qtde60d ?? 0);
        ex.valor12m += Number(r.valor12m ?? 0);
        ex.custoUnitario = Math.max(ex.custoUnitario, Number(r.custoUnitario ?? 0));
        if (uv && (!ex.ultimaVenda || uv > ex.ultimaVenda)) ex.ultimaVenda = uv;
      } else {
        m.set(r.filial, {
          filial: r.filial,
          qtde12m: Number(r.qtde12m ?? 0),
          qtde60d: Number(r.qtde60d ?? 0),
          qtdeMesAtual: 0,
          valor12m: Number(r.valor12m ?? 0),
          custoUnitario: Number(r.custoUnitario ?? 0),
          ultimaVenda: uv,
          primeiraEntradaFilial: null,
          primeiraVendaFilial: null,
          _seed: true,
        });
      }
    }
    return Array.from(m.values()).map((v) => ({
      filial: v.filial,
      qtde12m: v.qtde12m,
      qtde60d: v.qtde60d,
      valor12m: v.valor12m,
      custoUnitario: v.custoUnitario,
      ultimaVenda: v.ultimaVenda,
    }));
  };

  const aggMesPorFilial = (rows: MesRow[]) => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(r.filial, (m.get(r.filial) ?? 0) + Number(r.qtdeMesAtual ?? 0));
    return Array.from(m.entries()).map(([filial, qtdeMesAtual]) => ({ filial, qtdeMesAtual }));
  };

  const aggDateMinPorFilial = <K extends string>(rows: Array<{ filial: string } & Record<K, Date | null>>, field: K) => {
    const m = new Map<string, Date | null>();
    for (const r of rows) {
      const v = (r[field] as Date | null) ? new Date(r[field] as Date) : null;
      if (!v) continue;
      const ex = m.get(r.filial);
      if (ex == null || v < ex) m.set(r.filial, v);
    }
    return Array.from(m.entries()).map(([filial, d]) => ({ filial, [field]: d } as { filial: string } & Record<K, Date | null>));
  };

  const aggEstoquePorFilial = (rows: EstRow[]) => {
    const m = new Map<string, { positiveStock: number; negativeStock: number; positiveCount: number }>();
    for (const r of rows) {
      const ex = m.get(r.filial) ?? { positiveStock: 0, negativeStock: 0, positiveCount: 0 };
      ex.positiveStock += Number(r.positiveStock ?? 0);
      ex.negativeStock += Number(r.negativeStock ?? 0);
      ex.positiveCount += Number(r.positiveCount ?? 0);
      m.set(r.filial, ex);
    }
    return Array.from(m.entries()).map(([filial, v]) => ({ filial, ...v }));
  };

  // Replica EXATAMENTE o folding de byFilial de fetchVendasProdutoPorFilial.
  const foldByFilial = (
    varejo: ReturnType<typeof aggVendaPorFilial>,
    ecommerce: ReturnType<typeof aggVendaPorFilial>,
    varejoMes: ReturnType<typeof aggMesPorFilial>,
    ecommerceMes: ReturnType<typeof aggMesPorFilial>,
    primeiraVenda: Array<{ filial: string; primeiraVendaFilial: Date | null }>,
    primeiraEntrada: Array<{ filial: string; primeiraEntradaFilial: Date | null }>,
    produtoCustoUnitario: number,
  ): Map<string, ByFilialAgg> => {
    const byFilial = new Map<string, ByFilialAgg>();
    for (const r of varejo) {
      byFilial.set(r.filial, {
        filial: r.filial,
        qtde12m: Math.round(Number(r.qtde12m ?? 0)),
        qtde60d: Math.round(Number(r.qtde60d ?? 0)),
        qtdeMesAtual: 0,
        valor12m: Number(r.valor12m ?? 0),
        custoUnitario: Number(r.custoUnitario ?? 0) || produtoCustoUnitario,
        ultimaVenda: r.ultimaVenda ? new Date(r.ultimaVenda) : null,
        primeiraEntradaFilial: null,
        primeiraVendaFilial: null,
      });
    }
    if (mergeScarfmeEcommerce) {
      for (const r of ecommerce) {
        const q12 = Math.round(Number(r.qtde12m ?? 0));
        const q60 = Math.round(Number(r.qtde60d ?? 0));
        const val = Number(r.valor12m ?? 0);
        const custo = Number(r.custoUnitario ?? 0);
        const ecUltimaVenda = r.ultimaVenda ? new Date(r.ultimaVenda) : null;
        const ex = byFilial.get(r.filial);
        if (ex) {
          ex.qtde12m += q12;
          ex.qtde60d += q60;
          ex.valor12m += val;
          ex.custoUnitario = Math.max(ex.custoUnitario, custo || produtoCustoUnitario);
          if (ecUltimaVenda && (!ex.ultimaVenda || ecUltimaVenda > ex.ultimaVenda)) {
            ex.ultimaVenda = ecUltimaVenda;
          }
        } else {
          byFilial.set(r.filial, { filial: r.filial, qtde12m: q12, qtde60d: q60, qtdeMesAtual: 0, valor12m: val, custoUnitario: custo || produtoCustoUnitario, ultimaVenda: ecUltimaVenda, primeiraEntradaFilial: null, primeiraVendaFilial: null });
        }
      }
    }
    for (const r of varejoMes) {
      const qMes = Math.round(Number(r.qtdeMesAtual ?? 0));
      const ex = byFilial.get(r.filial);
      if (ex) {
        ex.qtdeMesAtual = qMes;
      } else {
        byFilial.set(r.filial, { filial: r.filial, qtde12m: 0, qtde60d: 0, qtdeMesAtual: qMes, valor12m: 0, custoUnitario: produtoCustoUnitario, ultimaVenda: null, primeiraEntradaFilial: null, primeiraVendaFilial: null });
      }
    }
    if (mergeScarfmeEcommerce) {
      for (const r of ecommerceMes) {
        const qMes = Math.round(Number(r.qtdeMesAtual ?? 0));
        const ex = byFilial.get(r.filial);
        if (ex) {
          ex.qtdeMesAtual += qMes;
        } else {
          byFilial.set(r.filial, { filial: r.filial, qtde12m: 0, qtde60d: 0, qtdeMesAtual: qMes, valor12m: 0, custoUnitario: produtoCustoUnitario, ultimaVenda: null, primeiraEntradaFilial: null, primeiraVendaFilial: null });
        }
      }
    }
    if (includeHistoricoRows) {
      for (const r of primeiraVenda) {
        const primeiraVendaFilial = r.primeiraVendaFilial ? new Date(r.primeiraVendaFilial) : null;
        const ex = byFilial.get(r.filial);
        if (ex) {
          ex.primeiraVendaFilial =
            primeiraVendaFilial && (!ex.primeiraVendaFilial || primeiraVendaFilial < ex.primeiraVendaFilial)
              ? primeiraVendaFilial
              : ex.primeiraVendaFilial;
        } else {
          byFilial.set(r.filial, { filial: r.filial, qtde12m: 0, qtde60d: 0, qtdeMesAtual: 0, valor12m: 0, custoUnitario: produtoCustoUnitario, ultimaVenda: null, primeiraEntradaFilial: null, primeiraVendaFilial });
        }
      }
      for (const r of primeiraEntrada) {
        const primeiraEntradaFilial = r.primeiraEntradaFilial ? new Date(r.primeiraEntradaFilial) : null;
        const ex = byFilial.get(r.filial);
        if (ex) {
          ex.primeiraEntradaFilial =
            primeiraEntradaFilial && (!ex.primeiraEntradaFilial || primeiraEntradaFilial < ex.primeiraEntradaFilial)
              ? primeiraEntradaFilial
              : ex.primeiraEntradaFilial;
        } else {
          byFilial.set(r.filial, { filial: r.filial, qtde12m: 0, qtde60d: 0, qtdeMesAtual: 0, valor12m: 0, custoUnitario: produtoCustoUnitario, ultimaVenda: null, primeiraEntradaFilial, primeiraVendaFilial: null });
        }
      }
    }
    return byFilial;
  };

  for (const item of norm) {
    const p = item.produto;
    const match = <T extends { cor: string | null }>(rows: T[] | undefined) =>
      (rows ?? []).filter((r) => loteCorMatches(r.cor, item.reqCorNorm, item.reqCorNum));
    const produtoCustoUnitario = custoByProduto.get(p) ?? 0;

    const byFilial = foldByFilial(
      aggVendaPorFilial(match(idxVarejo.get(p))),
      aggVendaPorFilial(match(idxEcommerce.get(p))),
      aggMesPorFilial(match(idxVarejoMes.get(p))),
      aggMesPorFilial(match(idxEcommerceMes.get(p))),
      aggDateMinPorFilial(match(idxPV.get(p)), 'primeiraVendaFilial'),
      aggDateMinPorFilial(match(idxPE.get(p)), 'primeiraEntradaFilial'),
      produtoCustoUnitario,
    );

    const result = computeDisponibilidade({
      byFilial,
      estoqueAtual: aggEstoquePorFilial(match(idxEstoque.get(p))),
      entriesDaily: match(idxEntries.get(p)).map((r) => ({ d: r.d, filial: r.filial, qty: r.qty })),
      exitsDaily: match(idxExits.get(p)).map((r) => ({ d: r.d, filial: r.filial, qty: r.qty })),
      retailSalesDaily: match(idxRetail.get(p)).map((r) => ({ d: r.d, filial: r.filial, qty: r.qty })),
      ecommerceSalesDaily: match(idxEcomDaily.get(p)).map((r) => ({ d: r.d, filial: r.filial, qty: r.qty })),
      produtoCustoUnitario,
      filialSel,
      inicio12m,
      fimPeriodo,
    });
    out.set(item.key, result);
  }

  return out;
}

/**
 * Totais de quantidade (12 meses + 60 dias) por item — **mesma função** que o tooltip
 * (`fetchVendasProdutoPorFilial`), somando todas as filiais. Garante alinhamento com a API vendas-por-filial-item.
 */
export async function fetchVendasQuantidadesTotaisItensLote({
  company,
  filial,
  porCor,
  itens,
}: {
  company?: string;
  filial?: string | null;
  porCor: boolean;
  itens: Array<{ produto: string; cor?: string | null }>;
}): Promise<Map<string, { qtde12m: number; qtde60d: number; qtdeMesAtual: number }>> {
  const normField = (s: string) => String(s ?? '').replace(/\u00A0/g, ' ').trim();
  const keyOf = (produto: string, cor: string) =>
    `${normField(produto)}||${porCor ? normField(cor) : ''}`;

  const unique = new Map<string, { produto: string; corRaw: string | null }>();
  for (const it of itens) {
    const p = normField(it.produto);
    if (!p) continue;
    const corPart = porCor ? normField((it.cor ?? '') as string) : '';
    const k = keyOf(p, corPart);
    if (!unique.has(k)) {
      unique.set(k, {
        produto: p,
        corRaw: porCor && corPart !== '' ? corPart : null,
      });
    }
  }

  const list = Array.from(unique.entries());
  if (list.length === 0) {
    return new Map();
  }

  const out = new Map<string, { qtde12m: number; qtde60d: number; qtdeMesAtual: number }>();
  const CONCURRENCY = 10;

  for (let i = 0; i < list.length; i += CONCURRENCY) {
    const slice = list.slice(i, i + CONCURRENCY);
    await Promise.all(
      slice.map(async ([k, { produto, corRaw }]) => {
        const result = await fetchVendasProdutoPorFilial({
          company,
          filial,
          produto,
          corProduto: corRaw,
        });
        const rows = result.rows;
        const qtde12m = rows.reduce((s, r) => s + r.qtde12m, 0);
        const qtde60d = rows.reduce((s, r) => s + r.qtde60d, 0);
        const qtdeMesAtual = rows.reduce((s, r) => s + r.qtdeMesAtual, 0);
        out.set(k, { qtde12m, qtde60d, qtdeMesAtual });
      })
    );
  }

  return out;
}

/**
 * Busca produtos PARADOS por categoria: com estoque positivo nas filiais
 * que NÃO venderam no período selecionado.
 */
export async function fetchParadosPorCategoriaGiro({
  company,
  filial,
  range,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
}: ControleEstoqueParams): Promise<Array<{
  categoria: string;
  estoque: number;
  qtdProdutos: number;
  linha?: string;
  subgrupo?: string;
  grade?: string;
  colecao?: string;
}>> {
  return withRequest(async (request) => {
    const { start: periodoStart, end: periodoEnd } = resolveRange(range);

    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const vendasFilialFilter = await buildVendasFilialFilter(request, company, filial, 'vp2');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineGiro');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

    const categoriaField = company === 'nerd'
      ? 'ISNULL(p.GRUPO_PRODUTO, \'SEM GRUPO\')'
      : 'ISNULL(p.LINHA, \'SEM LINHA\')';

    request.input('paradosStart', sql.DateTime, periodoStart);
    request.input('paradosEnd', sql.DateTime, periodoEnd);

    // Mesma lógica de expansão/detalhes que fetchVendasPorCategoriaGiro
    const apenasExpansaoSubgrupo = company === 'scarfme' &&
      (linhas && linhas.length > 0) &&
      !(colecoes && colecoes.length > 0) &&
      !(subgrupos && subgrupos.length > 0) &&
      !(grades && grades.length > 0);

    const mostrarDetalhes = (company === 'scarfme' && (
      (linhas && linhas.length > 0) ||
      (colecoes && colecoes.length > 0) ||
      (subgrupos && subgrupos.length > 0) ||
      (grades && grades.length > 0)
    )) || (company === 'nerd' && (
      (subgrupos && subgrupos.length > 0) ||
      (grades && grades.length > 0) ||
      (colecoes && colecoes.length > 0)
    ));

    const camposAdicionais = mostrarDetalhes
      ? (apenasExpansaoSubgrupo
          ? `, ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo`
          : (company === 'scarfme'
              ? `, ISNULL(p.LINHA, '') AS linha, ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo, ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade, ISNULL(p.COLECAO, '') AS colecao`
              : `, ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo, ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade, ISNULL(p.COLECAO, '') AS colecao`))
      : '';

    const groupByAdicional = mostrarDetalhes
      ? (apenasExpansaoSubgrupo
          ? `, ISNULL(p.SUBGRUPO_PRODUTO, '')`
          : (company === 'scarfme'
              ? `, ISNULL(p.LINHA, ''), ISNULL(p.SUBGRUPO_PRODUTO, ''), ISNULL(CONVERT(VARCHAR, p.GRADE), ''), ISNULL(p.COLECAO, '')`
              : `, ISNULL(p.SUBGRUPO_PRODUTO, ''), ISNULL(CONVERT(VARCHAR, p.GRADE), ''), ISNULL(p.COLECAO, '')`))
      : '';

    const query = `
      SELECT
        ${categoriaField} AS categoria${camposAdicionais},
        SUM(e.ESTOQUE) AS estoque,
        COUNT(DISTINCT e.PRODUTO) AS qtdProdutos
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      WHERE e.ESTOQUE > 0
        ${estoqueFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        AND ${categoriaField} <> ''
        AND ${categoriaField} <> 'SEM GRUPO'
        AND ${categoriaField} <> 'SEM LINHA'
        ${buildCategoriaExcludeNerd(company, categoriaField)}
        AND NOT EXISTS (
          SELECT 1 FROM W_CTB_LOJA_VENDA_PEDIDO_PRODUTO vp2 WITH (NOLOCK)
          WHERE vp2.DATA_VENDA >= @paradosStart
            AND vp2.DATA_VENDA < @paradosEnd
            AND vp2.QTDE > 0
            AND vp2.PRODUTO = e.PRODUTO
            ${vendasFilialFilter}
        )
      GROUP BY ${categoriaField}${groupByAdicional}
    `;

    const result = await request.query<{
      categoria: string;
      estoque: number | null;
      qtdProdutos: number | null;
      linha?: string;
      subgrupo?: string;
      grade?: string;
      colecao?: string;
    }>(query);

    return result.recordset.map(row => ({
      categoria: row.categoria?.trim() || '',
      estoque: Math.round(Number(row.estoque ?? 0)),
      qtdProdutos: Math.round(Number(row.qtdProdutos ?? 0)),
      linha: row.linha?.trim() || undefined,
      subgrupo: row.subgrupo?.trim() || undefined,
      grade: row.grade?.trim() || undefined,
      colecao: row.colecao?.trim() || undefined,
    })).filter(item => item.estoque > 0 && item.categoria !== '')
      .sort((a, b) => b.estoque - a.estoque);
  });
}

/**
 * Busca CUSTO_REPOSICAO1 para uma lista de códigos de produto.
 * Query leve usada para enriquecer compras salvas com valor total.
 */
export async function fetchCustosPorProdutos(
  produtos: string[]
): Promise<Map<string, number>> {
  if (produtos.length === 0) return new Map();
  return withRequest(async (request) => {
    const normed = produtos.map((p) => p.trim()).filter(Boolean);
    if (normed.length === 0) return new Map<string, number>();
    normed.forEach((p, i) => request.input(`cp${i}`, sql.VarChar, p));
    const placeholders = normed.map((_, i) => `@cp${i}`).join(', ');
    const result = await request.query<{ produto: string; custoUnitario: number }>(`
      SELECT LTRIM(RTRIM(PRODUTO)) AS produto, ISNULL(CUSTO_REPOSICAO1, 0) AS custoUnitario
      FROM PRODUTOS WITH (NOLOCK)
      WHERE LTRIM(RTRIM(PRODUTO)) IN (${placeholders})
    `);
    const map = new Map<string, number>();
    for (const row of result.recordset) {
      if (row.produto) map.set(row.produto.trim(), Number(row.custoUnitario ?? 0));
    }
    return map;
  });
}

/**
 * DESC_PRODUTO / LINHA / GRUPO / SUBGRUPO / GRADE do cadastro, por produto — base da
 * metragem por peça e da origem (nacional × China) do mínimo da fábrica
 * (ver lib/config/metragem-produto.ts).
 */
export async function fetchClassificacaoMetragemPorProdutos(
  produtos: string[]
): Promise<Map<string, { descricao: string; linha: string; grupo: string; subgrupo: string; grade: string }>> {
  const normed = [...new Set(produtos.map((p) => p.trim()).filter(Boolean))];
  if (normed.length === 0) return new Map();
  return withRequest(async (request) => {
    normed.forEach((p, i) => request.input(`gp${i}`, sql.VarChar, p));
    const placeholders = normed.map((_, i) => `@gp${i}`).join(', ');
    const result = await request.query<{
      produto: string;
      descricao: string | null;
      linha: string | null;
      grupo: string | null;
      subgrupo: string | null;
      grade: string | null;
    }>(`
      SELECT LTRIM(RTRIM(PRODUTO)) AS produto,
             LTRIM(RTRIM(DESC_PRODUTO)) AS descricao,
             LTRIM(RTRIM(LINHA)) AS linha,
             LTRIM(RTRIM(GRUPO_PRODUTO)) AS grupo,
             LTRIM(RTRIM(SUBGRUPO_PRODUTO)) AS subgrupo,
             LTRIM(RTRIM(CONVERT(VARCHAR(40), GRADE))) AS grade
      FROM PRODUTOS WITH (NOLOCK)
      WHERE LTRIM(RTRIM(PRODUTO)) IN (${placeholders})
    `);
    const map = new Map<string, { descricao: string; linha: string; grupo: string; subgrupo: string; grade: string }>();
    for (const row of result.recordset) {
      if (!row.produto) continue;
      map.set(row.produto.trim(), {
        descricao: row.descricao ?? '',
        linha: row.linha ?? '',
        grupo: row.grupo ?? '',
        subgrupo: row.subgrupo ?? '',
        grade: row.grade ?? '',
      });
    }
    return map;
  });
}

/**
 * Combinações (categoria × subgrupo × grade × coleção) presentes NO ESTOQUE da
 * filial — fonte dos selects da Estoque Consulta.
 *
 * Antes esses selects vinham das VENDAS DO MÊS CORRENTE (`/api/products/{linhas,
 * subgrupos,grades,colecoes,grupos}`). Numa tela de ESTOQUE isso mostrava opções
 * erradas: loja de baixo giro (ex.: GALEÃO RJ, 807 itens em estoque e 1 venda no
 * mês) abria a tela com os filtros praticamente vazios, e no dia 1º de cada mês
 * isso acontecia em TODAS as filiais. As expressões abaixo são as MESMAS de
 * `fetchProdutoDetalhesPorFilial` (UPPER/LTRIM/RTRIM sobre p.LINHA /
 * p.GRUPO_PRODUTO / p.SUBGRUPO_PRODUTO / CONVERT(VARCHAR, p.GRADE) / p.COLECAO),
 * então toda opção listada casa com linhas da tabela.
 */
export interface EstoqueFiltroCombo {
  /** LINHA (scarfme) ou GRUPO_PRODUTO (nerd) — o que a tela chama de Linha/Grupo. */
  categoria: string;
  subgrupo: string;
  grade: string;
  colecao: string;
}

export interface EstoqueFiltroOpcoes {
  combos: EstoqueFiltroCombo[];
  /** código da coleção -> rótulo "DESCRIÇÃO (CÓDIGO)" (ver [[colecao-fonte-mestre-COLECOES]]). */
  colecaoLabels: Record<string, string>;
}

export async function fetchEstoqueFiltroOpcoes({
  company,
  filial,
  mostrarZerados = false,
  mostrarNegativos = false,
}: {
  company?: string;
  filial?: string | null;
  mostrarZerados?: boolean;
  mostrarNegativos?: boolean;
}): Promise<EstoqueFiltroOpcoes> {
  if (!company) return { combos: [], colecaoLabels: {} };

  const combos = await withRequest(async (request) => {
    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');
    const categoriaField = company === 'nerd' ? 'p.GRUPO_PRODUTO' : 'p.LINHA';

    // Mesmo recorte de sinal da tabela: positivos sempre; zerados/negativos só com
    // o toggle ligado (ver shouldKeepRow em fetchProdutoDetalhesPorFilial).
    const sinais = ['e.ESTOQUE > 0'];
    if (mostrarZerados) sinais.push('e.ESTOQUE = 0');
    if (mostrarNegativos) sinais.push('e.ESTOQUE < 0');

    const result = await request.query<{
      categoria: string | null;
      subgrupo: string | null;
      grade: string | null;
      colecao: string | null;
    }>(`
      SELECT DISTINCT
        UPPER(LTRIM(RTRIM(ISNULL(${categoriaField}, '')))) AS categoria,
        UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, '')))) AS subgrupo,
        UPPER(LTRIM(RTRIM(CONVERT(VARCHAR, p.GRADE)))) AS grade,
        UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, '')))) AS colecao
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      WHERE ISNULL(${categoriaField}, '') <> ''
        AND (${sinais.join(' OR ')})
        ${estoqueFilialFilter}
        ${nerdOnlyEletronicosFilter}
    `);

    return result.recordset.map((row) => ({
      categoria: (row.categoria ?? '').trim(),
      subgrupo: (row.subgrupo ?? '').trim(),
      grade: (row.grade ?? '').trim(),
      colecao: (row.colecao ?? '').trim(),
    }));
  });

  const descByCode = await getColecaoDescMap().catch(() => new Map<string, string>());
  const colecaoLabels: Record<string, string> = {};
  for (const combo of combos) {
    const code = combo.colecao;
    if (!code || colecaoLabels[code]) continue;
    const desc = (descByCode.get(code) || '').trim();
    colecaoLabels[code] = desc && desc.toUpperCase() !== code ? `${desc} (${code})` : code;
  }

  return { combos, colecaoLabels };
}

/**
 * Opções dos selects do GERADOR DE RELATÓRIOS nas análises de ESTOQUE (Estoque por
 * filial, Produtos parados, Produtos por cadastro) — tiradas do ESTOQUE, não das vendas.
 *
 * Essas análises não têm filtro de período (estoque é o saldo atual), mas o Gerador
 * carregava as opções de `/api/products/{grupos,linhas,subgrupos,grades,colecoes,tipos}`,
 * que lista só o que TEVE VENDA numa janela invisível (o mês corrente por padrão). No
 * dia 2 do mês, por exemplo, o select de Coleção mostrava 55 coleções quando a rede tem
 * 200 com estoque — as 4 coleções ADRIANE GALISTEU viravam 2 (só T6 e U5 venderam).
 *
 * A base (filial, exclusões, escopo ELETRONICOS da NERD, categoria não vazia) é a MESMA
 * de `fetchEstoqueRedePorProduto`, então toda opção listada casa com linhas do relatório.
 * Cor fica de fora: `fetchAvailableCores` já sai do estoque.
 */
export interface EstoqueDimensaoOpcoes {
  grupos: string[];
  linhas: string[];
  subgrupos: string[];
  grades: string[];
  tipos: string[];
  /** {value: código, label: "DESCRIÇÃO (CÓDIGO)"} — ver [[colecao-fonte-mestre-COLECOES]]. */
  colecoes: Array<{ value: string; label: string }>;
}

export async function fetchEstoqueDimensaoOpcoes({
  company,
  filial,
  incluirZerados = false,
  incluirNegativos = false,
}: {
  company?: string;
  filial?: string | null;
  incluirZerados?: boolean;
  incluirNegativos?: boolean;
}): Promise<EstoqueDimensaoOpcoes> {
  const empty: EstoqueDimensaoOpcoes = {
    grupos: [],
    linhas: [],
    subgrupos: [],
    grades: [],
    tipos: [],
    colecoes: [],
  };
  if (!company) return empty;

  const combos = await withRequest(async (request) => {
    const estoqueFilialFilter = await buildFilialFilter(request, company, filial ?? null, 'e');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineEstDim');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');
    const categoriaNotEmpty =
      company === 'nerd'
        ? `AND ISNULL(p.GRUPO_PRODUTO, '') <> ''`
        : `AND ISNULL(p.LINHA, '') <> ''`;

    // Mesmo recorte de sinal da Estoque Consulta: positivos sempre; zerados/negativos
    // só com o toggle ligado (espelha os toggles do Gerador).
    const sinais = ['e.ESTOQUE > 0'];
    if (incluirZerados) sinais.push('e.ESTOQUE = 0');
    if (incluirNegativos) sinais.push('e.ESTOQUE < 0');

    const result = await request.query<{
      grupo: string | null;
      linha: string | null;
      subgrupo: string | null;
      grade: string | null;
      tipo: string | null;
      colecao: string | null;
    }>(`
      SELECT DISTINCT
        UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, '')))) AS grupo,
        UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) AS linha,
        UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, '')))) AS subgrupo,
        UPPER(LTRIM(RTRIM(CONVERT(VARCHAR, p.GRADE)))) AS grade,
        UPPER(LTRIM(RTRIM(ISNULL(p.TIPO_PRODUTO, '')))) AS tipo,
        UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, '')))) AS colecao
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      WHERE (${sinais.join(' OR ')})
        ${estoqueFilialFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        ${categoriaNotEmpty}
    `);

    return result.recordset;
  });

  const grupos = new Set<string>();
  const linhas = new Set<string>();
  const subgrupos = new Set<string>();
  const grades = new Set<string>();
  const tipos = new Set<string>();
  const colecoes = new Set<string>();
  for (const row of combos) {
    const push = (set: Set<string>, value: string | null) => {
      const v = (value ?? '').trim();
      if (v) set.add(v);
    };
    push(grupos, row.grupo);
    push(linhas, row.linha);
    push(subgrupos, row.subgrupo);
    push(grades, row.grade);
    push(tipos, row.tipo);
    push(colecoes, row.colecao);
  }

  const sortPtBr = (set: Set<string>) => Array.from(set).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const descByCode = await getColecaoDescMap().catch(() => new Map<string, string>());

  return {
    grupos: sortPtBr(grupos),
    linhas: sortPtBr(linhas),
    subgrupos: sortPtBr(subgrupos),
    grades: sortPtBr(grades),
    tipos: sortPtBr(tipos),
    colecoes: sortPtBr(colecoes).map((code) => {
      const desc = (descByCode.get(code) || '').trim();
      return { value: code, label: desc && desc.toUpperCase() !== code ? `${desc} (${code})` : code };
    }),
  };
}

export async function fetchAvailableCores({
  company,
  filial,
  produtoIds,
  produtoSearchTerm,
  dimensoes,
}: {
  company?: string;
  filial?: string | null;
  /** Restringe as cores às de uma lista de produtos (cor é escopada por produto no Linx). */
  produtoIds?: string[] | null;
  /** Restringe às cores dos produtos cujo nome casa com o termo (`DESC_PRODUTO LIKE`). */
  produtoSearchTerm?: string | null;
  /**
   * Restringe às cores dos produtos que casam com os filtros de CADASTRO já marcados na
   * tela (grupo/linha/subgrupo/grade/coleção/tipo). É o cruzamento dos selects da Projeção
   * Compra: escolher uma grade tem de enxugar a lista de cores também. `cores` fica de fora
   * de propósito — uma dimensão nunca se filtra por ela mesma.
   */
  dimensoes?: Omit<DimensoesFiltro, 'cores'> | null;
}): Promise<string[]> {
  if (!company) return [];

  const produtoIdList = Array.from(
    new Set((produtoIds ?? []).map((v) => String(v ?? '').trim()).filter(Boolean))
  );
  const termo = (produtoSearchTerm ?? '').trim();
  const dimEntries = (
    [
      ['CorDimGrp', `UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, ''))))`, dimensoes?.grupos],
      ['CorDimLin', `UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, ''))))`, dimensoes?.linhas],
      ['CorDimSub', `UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, ''))))`, dimensoes?.subgrupos],
      ['CorDimGra', `UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, p.GRADE), ''))))`, dimensoes?.grades],
      ['CorDimCol', `UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, ''))))`, dimensoes?.colecoes],
      ['CorDimTip', `UPPER(LTRIM(RTRIM(ISNULL(p.TIPO_PRODUTO, ''))))`, dimensoes?.tipos],
    ] as Array<[string, string, string[] | null | undefined]>
  )
    .map(([name, expr, values]) => ({
      name,
      expr,
      values: Array.from(
        new Set((values ?? []).map((v) => String(v ?? '').trim().toUpperCase()).filter(Boolean))
      ),
    }))
    .filter((entry) => entry.values.length > 0);
  const temEscopoProduto = produtoIdList.length > 0 || termo.length >= 2 || dimEntries.length > 0;

  // ── Cores DE UM RECORTE de produtos ───────────────────────────────────────────────
  // O mesmo código de cor é outra cor em outro produto, então listar o mapa global ao lado
  // de um produto escolhido só confunde. Aqui a fonte é o CADASTRO (PRODUTO_CORES), não o
  // estoque: cor que já vendeu e hoje está zerada continua sendo um recorte válido — e o
  // rótulo sai do mesmo `DESC_COR_PRODUTO` contra o qual as consultas de venda comparam.
  if (temEscopoProduto) {
    return withRequest(async (request) => {
      const nerdLinhaFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

      let produtoFilter = '';
      if (produtoIdList.length > 0) {
        produtoIdList.forEach((v, i) => request.input(`corProd${i}`, sql.VarChar, v));
        const ph = produtoIdList.map((_, i) => `@corProd${i}`).join(', ');
        produtoFilter += ` AND pc.PRODUTO IN (${ph})`;
      }
      if (termo.length >= 2) {
        request.input('corBusca', sql.VarChar, `%${termo}%`);
        produtoFilter += ` AND p.DESC_PRODUTO LIKE @corBusca`;
      }
      dimEntries.forEach(({ name, expr, values }) => {
        values.forEach((v, i) => request.input(`${name}${i}`, sql.VarChar, v));
        const ph = values.map((_, i) => `@${name}${i}`).join(', ');
        produtoFilter += ` AND ${expr} IN (${ph})`;
      });

      const result = await request.query<{ cor: string }>(`
        SELECT DISTINCT
          UPPER(LTRIM(RTRIM(ISNULL(pc.DESC_COR_PRODUTO, '')))) AS cor
        FROM PRODUTO_CORES pc WITH (NOLOCK)
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON RTRIM(LTRIM(p.PRODUTO)) = RTRIM(LTRIM(pc.PRODUTO))
        WHERE ISNULL(pc.DESC_COR_PRODUTO, '') <> ''
          ${produtoFilter}
          ${nerdLinhaFilter}
        ORDER BY cor
      `);

      return result.recordset.map((row) => row.cor?.trim() ?? '').filter(Boolean);
    });
  }

  return withRequest(async (request) => {
    const filialFilter = await buildFilialFilter(request, company, filial, 'e', null);
    const nerdLinhaFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

    const result = await request.query<{ cor: string }>(`
      SELECT DISTINCT
        UPPER(LTRIM(RTRIM(ISNULL(COALESCE(c.DESC_COR, e.COR_PRODUTO), '')))) AS cor
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(e.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(e.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, e.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `e.COR_PRODUTO`)}))
      WHERE ISNULL(COALESCE(c.DESC_COR, e.COR_PRODUTO), '') <> ''
        ${filialFilter}
        ${nerdLinhaFilter}
      ORDER BY cor
    `);

    return result.recordset
      .map((row) => row.cor?.trim() ?? '')
      .filter(Boolean);
  });
}

/**
 * Quais dos produtos pedidos pertencem ao recorte de CADASTRO — pelo cadastro, não pela
 * venda nem pelo estoque.
 *
 * Existe por causa do TRÂNSITO da Projeção Compra. Lá o recorte era decidido pela lista de
 * itens que a consulta de VENDAS devolveu, e com isso a peça que está chegando e nunca
 * vendeu ficava invisível — justamente o caso em que saber "isso já está comprado" mais
 * importa. Medido em 11/09/2026: o produto 13.71.0115 (NEIVA C12/22) tem 30 peças da cor
 * 151/MOCHA chegando em 23/09, cor cadastrada no Linx, sem nenhuma venda e sem saldo; o
 * total de trânsito do subgrupo saía 1.026 em vez de 1.056.
 *
 * Uma consulta só, em PRODUTOS, restrita à lista de candidatos (o trânsito tem centenas de
 * códigos, não milhares — folgado dentro do limite de parâmetros do SQL Server).
 *
 * A COR fica de fora de propósito: o recorte de cor casa pela DESCRIÇÃO, e quem chama já
 * tem a descrição da cor na própria linha de trânsito. Resolver aqui obrigaria a um segundo
 * join por uma informação que o chamador já carrega.
 *
 * Devolve um MAPA, não um conjunto: além de responder "pertence?", a mesma consulta já traz
 * a descrição e a categoria do produto — o que é preciso para MONTAR a linha de um item que
 * a consulta de vendas nunca devolveu (peça nova, comprada e a caminho, sem histórico).
 */
export interface ProdutoCadastroBasico {
  produto: string;
  descricao: string;
  grupo: string;
  linha: string;
  subgrupo: string;
  grade: string;
  colecao: string;
  tipo: string;
}

export async function fetchProdutosNoEscopoCadastro({
  company,
  candidatos,
  grupos,
  linhas,
  subgrupos,
  grades,
  colecoes,
  tipos,
  produtoSearchTerm,
}: {
  company?: string;
  /** Códigos a testar. Fora desta lista nada é devolvido. */
  candidatos: string[];
  grupos?: string[] | null;
  linhas?: string[] | null;
  subgrupos?: string[] | null;
  grades?: string[] | null;
  colecoes?: string[] | null;
  tipos?: string[] | null;
  produtoSearchTerm?: string | null;
}): Promise<Map<string, ProdutoCadastroBasico>> {
  const lista = Array.from(
    new Set((candidatos ?? []).map((v) => String(v ?? '').trim()).filter(Boolean))
  );
  if (!company || lista.length === 0) return new Map<string, ProdutoCadastroBasico>();

  return withRequest(async (request) => {
    const grupoFilter = buildGrupoFilter(request, company, grupos ?? null, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas ?? null, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes ?? null, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos ?? null, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades ?? null, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineEscopoCad');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

    lista.forEach((v, i) => request.input(`escCadProd${i}`, sql.VarChar, v));
    const ph = lista.map((_, i) => `@escCadProd${i}`).join(', ');

    let tipoFilter = '';
    const tiposList = (tipos ?? []).map((t) => t.trim().toUpperCase()).filter(Boolean);
    if (tiposList.length > 0) {
      tiposList.forEach((tv, i) => request.input(`escCadTipo${i}`, sql.VarChar, tv));
      const phT = tiposList.map((_, i) => `@escCadTipo${i}`).join(', ');
      tipoFilter = `AND UPPER(LTRIM(RTRIM(ISNULL(p.TIPO_PRODUTO, '')))) IN (${phT})`;
    }

    let buscaFilter = '';
    const termo = (produtoSearchTerm ?? '').trim();
    if (termo.length >= 2) {
      request.input('escCadBusca', sql.VarChar, `%${termo}%`);
      buscaFilter = `AND p.DESC_PRODUTO LIKE @escCadBusca`;
    }

    const result = await request.query<ProdutoCadastroBasico>(`
      SELECT
        RTRIM(LTRIM(CAST(p.PRODUTO AS VARCHAR(50)))) AS produto,
        ISNULL(RTRIM(p.DESC_PRODUTO), '') AS descricao,
        ISNULL(RTRIM(p.GRUPO_PRODUTO), '') AS grupo,
        ISNULL(RTRIM(p.LINHA), '') AS linha,
        ISNULL(RTRIM(p.SUBGRUPO_PRODUTO), '') AS subgrupo,
        ISNULL(RTRIM(CONVERT(VARCHAR, p.GRADE)), '') AS grade,
        ISNULL(RTRIM(p.COLECAO), '') AS colecao,
        ISNULL(RTRIM(p.TIPO_PRODUTO), '') AS tipo
      FROM PRODUTOS p WITH (NOLOCK)
      WHERE p.PRODUTO IN (${ph})
        ${grupoFilter}
        ${linhaFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${colecaoFilter}
        ${tipoFilter}
        ${buscaFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
    `);

    const mapa = new Map<string, ProdutoCadastroBasico>();
    result.recordset.forEach((r) => {
      const produto = (r.produto ?? '').trim();
      if (!produto) return;
      mapa.set(produto, {
        produto,
        descricao: (r.descricao ?? '').trim(),
        grupo: (r.grupo ?? '').trim(),
        linha: (r.linha ?? '').trim(),
        subgrupo: (r.subgrupo ?? '').trim(),
        grade: (r.grade ?? '').trim(),
        colecao: (r.colecao ?? '').trim(),
        tipo: (r.tipo ?? '').trim(),
      });
    });
    return mapa;
  });
}

/** As dimensões de cadastro de um recorte de produtos, prontas para os selects da tela. */
export interface DimensoesDoEscopo {
  grupos: string[];
  linhas: string[];
  subgrupos: string[];
  grades: string[];
  /** Coleção é `{ value: código, label: "DESCRIÇÃO (CÓDIGO)" }`, igual a /api/products/colecoes. */
  colecoes: Array<{ value: string; label: string }>;
  tipos: string[];
  cores: string[];
}

/** As sete dimensões de cadastro que a tela filtra, como o chamador as manda. */
export interface DimensoesFiltro {
  grupos?: string[] | null;
  linhas?: string[] | null;
  subgrupos?: string[] | null;
  grades?: string[] | null;
  colecoes?: string[] | null;
  tipos?: string[] | null;
  /** Cor casa pela DESCRIÇÃO (DESC_COR_PRODUTO) — é o que o select mostra. */
  cores?: string[] | null;
}

/** Dimensão do cadastro, na ordem em que a tela as apresenta. */
type DimNome = 'grupo' | 'linha' | 'subgrupo' | 'grade' | 'colecao' | 'tipo';

const DIM_NOMES: DimNome[] = ['grupo', 'linha', 'subgrupo', 'grade', 'colecao', 'tipo'];

function limparValoresDim(values?: string[] | null): string[] {
  return Array.from(
    new Set((values ?? []).map((v) => String(v ?? '').trim().toUpperCase()).filter(Boolean))
  );
}

/**
 * Dimensões de cadastro DOS PRODUTOS de um recorte — o que alimenta os selects quando o
 * usuário já escolheu item(ns), digitou um nome OU marcou algum filtro: mostrar o cadastro
 * inteiro ao lado de um recorte só confunde ("subgrupo mostra todos por padrão, porém se
 * selecionar um item, ele só mostra os que estão nesses itens").
 *
 * As dimensões se filtram UMAS ÀS OUTRAS: escolher uma GRADE faz Grupo, Subgrupo, Coleção,
 * Tipo e Cor listarem só o que existe naquela grade. Cada dimensão é medida com todos os
 * filtros MENOS o dela própria — senão o select de Grade passaria a mostrar só a grade já
 * marcada e não daria para trocar nem para marcar uma segunda.
 *
 * Tudo sai de UMA varredura em PRODUTOS (grupo/linha/subgrupo/grade/coleção/tipo são colunas
 * do próprio produto) — o cruzamento é feito em memória sobre as combinações DISTINTAS,
 * que são poucas — mais `fetchAvailableCores` para a cor. O recorte inteiro continua
 * custando duas consultas em vez de sete.
 *
 * As dimensões que os endpoints originais não servem para a empresa (subgrupo, grade e coleção
 * só existem para a Scarf Me) continuam vazias aqui — o recorte não pode fazer aparecer um
 * filtro que a tela nunca teve.
 */
export async function fetchDimensoesDosProdutos({
  company,
  produtoIds,
  produtoSearchTerm,
  dimensoes,
}: {
  company?: string;
  produtoIds?: string[] | null;
  produtoSearchTerm?: string | null;
  /** Filtros já marcados na tela. Cada dimensão é medida sem o filtro dela própria. */
  dimensoes?: DimensoesFiltro | null;
}): Promise<DimensoesDoEscopo> {
  const vazio: DimensoesDoEscopo = {
    grupos: [],
    linhas: [],
    subgrupos: [],
    grades: [],
    colecoes: [],
    tipos: [],
    cores: [],
  };
  if (!company) return vazio;

  const produtoIdList = Array.from(
    new Set((produtoIds ?? []).map((v) => String(v ?? '').trim()).filter(Boolean))
  );
  const termo = (produtoSearchTerm ?? '').trim();

  const filtros: Record<DimNome, string[]> = {
    grupo: limparValoresDim(dimensoes?.grupos),
    linha: limparValoresDim(dimensoes?.linhas),
    subgrupo: limparValoresDim(dimensoes?.subgrupos),
    grade: limparValoresDim(dimensoes?.grades),
    colecao: limparValoresDim(dimensoes?.colecoes),
    tipo: limparValoresDim(dimensoes?.tipos),
  };
  const coresFiltro = limparValoresDim(dimensoes?.cores);
  const temDimensao = DIM_NOMES.some((d) => filtros[d].length > 0) || coresFiltro.length > 0;

  // Sem recorte nenhum a tela usa os endpoints de sempre (o que teve VENDA no período).
  if (produtoIdList.length === 0 && termo.length < 2 && !temDimensao) return vazio;

  const [cadastro, cores] = await Promise.all([
    withRequest(async (request) => {
      const nerdLinhaFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

      let produtoFilter = '';
      if (produtoIdList.length > 0) {
        produtoIdList.forEach((v, i) => request.input(`dimProd${i}`, sql.VarChar, v));
        const ph = produtoIdList.map((_, i) => `@dimProd${i}`).join(', ');
        produtoFilter += ` AND p.PRODUTO IN (${ph})`;
      }
      if (termo.length >= 2) {
        request.input('dimBusca', sql.VarChar, `%${termo}%`);
        produtoFilter += ` AND p.DESC_PRODUTO LIKE @dimBusca`;
      }
      // Cor não é coluna de PRODUTOS: quando ela está marcada, as OUTRAS dimensões só
      // podem listar o que existe naquela(s) cor(es) — daí o EXISTS em PRODUTO_CORES.
      if (coresFiltro.length > 0) {
        coresFiltro.forEach((v, i) => request.input(`dimCorSel${i}`, sql.VarChar, v));
        const ph = coresFiltro.map((_, i) => `@dimCorSel${i}`).join(', ');
        produtoFilter += `
          AND EXISTS (
            SELECT 1 FROM PRODUTO_CORES pc WITH (NOLOCK)
            WHERE RTRIM(LTRIM(pc.PRODUTO)) = RTRIM(LTRIM(p.PRODUTO))
              AND UPPER(LTRIM(RTRIM(ISNULL(pc.DESC_COR_PRODUTO, '')))) IN (${ph})
          )`;
      }

      return request.query<{
        grupo: string;
        linha: string;
        subgrupo: string;
        grade: string;
        colecao: string;
        tipo: string;
      }>(`
        SELECT DISTINCT
          UPPER(LTRIM(RTRIM(ISNULL(p.GRUPO_PRODUTO, '')))) AS grupo,
          UPPER(LTRIM(RTRIM(ISNULL(p.LINHA, '')))) AS linha,
          UPPER(LTRIM(RTRIM(ISNULL(p.SUBGRUPO_PRODUTO, '')))) AS subgrupo,
          UPPER(LTRIM(RTRIM(ISNULL(CONVERT(VARCHAR, p.GRADE), '')))) AS grade,
          UPPER(LTRIM(RTRIM(ISNULL(p.COLECAO, '')))) AS colecao,
          UPPER(LTRIM(RTRIM(ISNULL(p.TIPO_PRODUTO, '')))) AS tipo
        FROM PRODUTOS p WITH (NOLOCK)
        WHERE 1 = 1
          ${produtoFilter}
          ${nerdLinhaFilter}
      `);
    }),
    // A cor é medida com TODOS os filtros de cadastro (menos o de cor): escolher uma grade
    // tem de enxugar a lista de cores junto com as outras dimensões.
    fetchAvailableCores({
      company,
      produtoIds: produtoIdList,
      produtoSearchTerm: termo,
      dimensoes: {
        grupos: filtros.grupo,
        linhas: filtros.linha,
        subgrupos: filtros.subgrupo,
        grades: filtros.grade,
        colecoes: filtros.colecao,
        tipos: filtros.tipo,
      },
    }),
  ]);

  const linhasCadastro: Array<Record<DimNome, string>> = cadastro.recordset.map((row) => {
    const r = row as unknown as Record<string, string>;
    return {
      grupo: (r.grupo ?? '').trim(),
      linha: (r.linha ?? '').trim(),
      subgrupo: (r.subgrupo ?? '').trim(),
      grade: (r.grade ?? '').trim(),
      colecao: (r.colecao ?? '').trim(),
      tipo: (r.tipo ?? '').trim(),
    };
  });

  /**
   * Valores distintos de `alvo` entre as linhas que casam com todos os filtros MENOS o do
   * próprio `alvo` — o cruzamento que faz "escolhi a grade X" enxugar Grupo e Subgrupo.
   */
  const distintos = (alvo: DimNome): string[] => {
    const ativos = DIM_NOMES.filter((d) => d !== alvo && filtros[d].length > 0);
    const conjuntos = ativos.map((d) => [d, new Set(filtros[d])] as const);
    const out = new Set<string>();
    linhasCadastro.forEach((row) => {
      for (const [d, valores] of conjuntos) {
        if (!valores.has(row[d])) return;
      }
      if (row[alvo]) out.add(row[alvo]);
    });
    return Array.from(out).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  };

  // Descrição da coleção SEMPRE da tabela mestre COLECOES — mesmo rótulo do select de sempre.
  const descByCode = await getColecaoDescMap().catch(() => new Map<string, string>());
  const colecoes = distintos('colecao')
    .map((value) => {
      const descricao = (descByCode.get(value) || '').trim();
      return {
        value,
        label: descricao && descricao.toUpperCase() !== value ? `${descricao} (${value})` : value,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));

  const soScarfme = company === 'scarfme';
  return {
    grupos: distintos('grupo'),
    linhas: distintos('linha'),
    subgrupos: soScarfme ? distintos('subgrupo') : [],
    grades: soScarfme ? distintos('grade') : [],
    colecoes: soScarfme ? colecoes : [],
    tipos: distintos('tipo'),
    cores,
  };
}


/** Linha de estoque por (produto, cor, filial) para o relatório de Estoque por filial. */
export interface EstoqueRedeItemRow {
  produto: string;
  descricao: string;
  grupo: string;
  linha: string;
  subgrupo: string;
  grade: string;
  tipo: string;
  cor: string; // descrição da cor (DESC_COR)
  corCodigo: string; // código cru da cor (representativo) — para join entre análises
  dataCadastro: string | null; // DATA_CADASTRAMENTO (ISO yyyy-mm-dd) do produto
  filial: string; // nome cru do ERP
  positiveStock: number;
  negativeStock: number;
}

export interface EstoqueRedeParams {
  company?: string;
  filial?: string | null;
  grupos?: string[] | null;
  linhas?: string[] | null;
  subgrupos?: string[] | null;
  grades?: string[] | null;
  colecoes?: string[] | null;
  cores?: string[] | null; // por descrição
  tipos?: string[] | null;
  produtoId?: string | null;
  /**
   * Restringe a uma LISTA de códigos de produto. ADITIVO: combina com `produtoId`/busca
   * textual e com os filtros de categoria. Usado pela análise "Projeção de vendas" do
   * Gerador, que trabalha sobre uma seleção de itens.
   */
  produtoIds?: string[] | null;
  produtoSearchTerm?: string | null;
  /** Quando true, também retorna grupos (produto×cor×filial) com saldo líquido ZERO. */
  incluirZerados?: boolean;
}

/**
 * Estoque de TODOS os produtos (por produto × cor × filial) no mesmo escopo da tela
 * Estoque Consulta / KPI de estoque: exclui SEM GRUPO/SEM LINHA, aplica exclusões e,
 * para NERD, só ELETRONICOS. Devolve positivo/negativo por filial separados (o
 * chamador decide a exibição por filial e o total da rede). Não envolve vendas.
 */
export async function fetchEstoqueRedePorProduto({
  company,
  filial,
  grupos,
  linhas,
  subgrupos,
  grades,
  colecoes,
  cores,
  tipos,
  produtoId,
  produtoIds,
  produtoSearchTerm,
  incluirZerados = false,
}: EstoqueRedeParams): Promise<EstoqueRedeItemRow[]> {
  return withRequest(async (request) => {
    const estoqueFilialFilter = await buildFilialFilter(request, company, filial ?? null, 'e');
    const grupoFilter = buildGrupoFilter(request, company, grupos ?? null, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas ?? null, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes ?? null, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos ?? null, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades ?? null, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineEstRede');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');

    let produtoFilter = '';
    if (produtoId) {
      request.input('produtoIdEstRede', sql.VarChar, produtoId);
      produtoFilter = `AND e.PRODUTO = @produtoIdEstRede`;
    } else if (produtoSearchTerm && produtoSearchTerm.trim().length >= 2) {
      request.input('produtoSearchEstRede', sql.VarChar, `%${produtoSearchTerm.trim()}%`);
      produtoFilter = `AND p.DESC_PRODUTO LIKE @produtoSearchEstRede`;
    }

    // Lista de produtos (aditiva ao filtro acima).
    const produtoIdsList = Array.from(
      new Set((produtoIds ?? []).map((v) => String(v ?? '').trim()).filter(Boolean))
    );
    if (produtoIdsList.length > 0) {
      produtoIdsList.forEach((v, i) => request.input(`estRedeProdId${i}`, sql.VarChar, v));
      const ph = produtoIdsList.map((_, i) => `@estRedeProdId${i}`).join(', ');
      produtoFilter += ` AND e.PRODUTO IN (${ph})`;  // CHAR: o SQL Server ignora espaço à direita na comparação
    }

    let corFilter = '';
    const coresList = (cores ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean);
    if (coresList.length > 0) {
      coresList.forEach((cv, i) => request.input(`estRedeCor${i}`, sql.VarChar, cv));
      const ph = coresList.map((_, i) => `@estRedeCor${i}`).join(', ');
      corFilter = `AND UPPER(LTRIM(RTRIM(ISNULL(COALESCE(c.DESC_COR, e.COR_PRODUTO), '')))) IN (${ph})`;
    }

    let tipoFilter = '';
    const tiposList = (tipos ?? []).map((t) => t.trim().toUpperCase()).filter(Boolean);
    if (tiposList.length > 0) {
      tiposList.forEach((tv, i) => request.input(`estRedeTipo${i}`, sql.VarChar, tv));
      const ph = tiposList.map((_, i) => `@estRedeTipo${i}`).join(', ');
      tipoFilter = `AND UPPER(LTRIM(RTRIM(ISNULL(p.TIPO_PRODUTO, '')))) IN (${ph})`;
    }

    const categoriaNotEmpty =
      company === 'nerd'
        ? `AND ISNULL(p.GRUPO_PRODUTO, '') <> ''`
        : `AND ISNULL(p.LINHA, '') <> ''`;

    // Por padrão descarta grupos (produto×cor×filial) com saldo líquido zero. Com
    // incluirZerados, mantém-os para que itens zerados também apareçam (igual à Estoque Consulta).
    const havingClause = incluirZerados ? '' : 'HAVING ABS(SUM(ISNULL(e.ESTOQUE, 0))) > 0';

    const query = `
      SELECT
        e.PRODUTO AS produto,
        ISNULL(p.DESC_PRODUTO, '') AS descricao,
        ISNULL(p.GRUPO_PRODUTO, '') AS grupo,
        ISNULL(p.LINHA, '') AS linha,
        ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade,
        ISNULL(p.TIPO_PRODUTO, '') AS tipo,
        ISNULL(COALESCE(c.DESC_COR, e.COR_PRODUTO), '') AS cor,
        MAX(ISNULL(e.COR_PRODUTO, '')) AS corCodigo,
        MAX(p.DATA_CADASTRAMENTO) AS dataCadastro,
        e.FILIAL AS filial,
        SUM(CASE WHEN e.ESTOQUE > 0 THEN e.ESTOQUE ELSE 0 END) AS positiveStock,
        SUM(CASE WHEN e.ESTOQUE < 0 THEN e.ESTOQUE ELSE 0 END) AS negativeStock
      FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
      LEFT JOIN (
        SELECT PRODUTO, COR_PRODUTO, MAX(DESC_COR_PRODUTO) AS DESC_COR
        FROM PRODUTO_CORES WITH (NOLOCK)
        GROUP BY PRODUTO, COR_PRODUTO
      ) c ON RTRIM(LTRIM(c.PRODUTO)) = RTRIM(LTRIM(e.PRODUTO))
         AND (RTRIM(LTRIM(CAST(c.COR_PRODUTO AS VARCHAR(20)))) = RTRIM(LTRIM(CAST(e.COR_PRODUTO AS VARCHAR(20)))) OR (TRY_CONVERT(INT, c.COR_PRODUTO) = TRY_CONVERT(INT, e.COR_PRODUTO) AND ${corSemColisaoSql(`c.PRODUTO`, `c.COR_PRODUTO`, `e.COR_PRODUTO`)}))
      WHERE 1=1
        ${estoqueFilialFilter}
        ${grupoFilter}
        ${linhaFilter}
        ${colecaoFilter}
        ${subgrupoFilter}
        ${gradeFilter}
        ${exclusionFilter}
        ${nerdOnlyEletronicosFilter}
        ${produtoFilter}
        ${corFilter}
        ${tipoFilter}
        ${categoriaNotEmpty}
      GROUP BY
        e.PRODUTO,
        p.DESC_PRODUTO,
        p.GRUPO_PRODUTO,
        p.LINHA,
        p.SUBGRUPO_PRODUTO,
        p.GRADE,
        p.TIPO_PRODUTO,
        COALESCE(c.DESC_COR, e.COR_PRODUTO),
        e.FILIAL
      ${havingClause}
    `;

    const result = await request.query<{
      produto: string;
      descricao: string;
      grupo: string;
      linha: string;
      subgrupo: string;
      grade: string;
      tipo: string;
      cor: string;
      corCodigo: string;
      dataCadastro: Date | string | null;
      filial: string;
      positiveStock: number | null;
      negativeStock: number | null;
    }>(query);

    return result.recordset.map((r) => ({
      produto: (r.produto ?? '').trim(),
      descricao: (r.descricao ?? '').trim(),
      grupo: (r.grupo ?? '').trim(),
      linha: (r.linha ?? '').trim(),
      subgrupo: (r.subgrupo ?? '').trim(),
      grade: (r.grade ?? '').trim(),
      tipo: (r.tipo ?? '').trim(),
      cor: (r.cor ?? '').trim(),
      corCodigo: (r.corCodigo ?? '').trim(),
      dataCadastro: r.dataCadastro instanceof Date
        ? r.dataCadastro.toISOString().split('T')[0]
        : (r.dataCadastro ? String(r.dataCadastro).split('T')[0] : null),
      filial: (r.filial ?? '').trim(),
      positiveStock: Number(r.positiveStock ?? 0),
      negativeStock: Number(r.negativeStock ?? 0),
    }));
  });
}

// ════════════════════════════════════════════════════════════════════════════
// ESTOQUE NUMA DATA PASSADA — reconstrução pelas 8 fontes de movimento
// ════════════════════════════════════════════════════════════════════════════

export interface EstoqueValorado {
  pecas: number;
  /** Peças × CUSTO_REPOSICAO1. */
  custo: number;
  /** Peças × PRECO_REPOSICAO_1. */
  valorVenda: number;
}

export interface EstoqueReconstruidoLinha {
  categoria: string;
  linha: string;
  subgrupo: string;
  grade: string;
  colecao: string;
  /** Saldo no instante `ini` (início do período). */
  ini: EstoqueValorado;
  /** Saldo no instante `fim` (fim do período; = estoque atual quando fim ≥ hoje). */
  fim: EstoqueValorado;
  /** Compras no período (entradas na matriz, mesma definição da tela), só se a matriz está no escopo. */
  compras: EstoqueValorado;
  /** Peças movidas no período [ini, fim) por fonte, com o sinal de estoque (sem o corte de negativos). */
  fontes: EstoqueFontesMovimento;
}

export interface EstoqueFontesMovimento {
  /** + romaneio de entrada (ESTOQUE_PROD_ENT) */
  ent: number;
  /** − romaneio de saída (ESTOQUE_PROD_SAI) */
  sai: number;
  /** ± ajuste de contagem (CTG_AJUSTE) */
  ctg: number;
  /** + entrada de loja (LOJA_ENTRADAS) */
  le: number;
  /** − saída de loja (LOJA_SAIDAS) */
  ls: number;
  /** − venda de loja (LOJA_VENDA_PRODUTO.QTDE) */
  ven: number;
  /** + troca/devolução (LOJA_VENDA_TROCA) */
  tro: number;
  /** − NF de saída para fora do escopo, qualquer natureza (FATURAMENTO_PROD) */
  nf: number;
  /** − NF de saída para uma filial do escopo (transferência entre CNPJs) */
  nft: number;
  /**
   * − venda (+ troca) lançada numa filial de venda do recorte cujo estoque NÃO está no escopo
   * (ex.: loja vendendo no CNPJ antigo). Entra no faturamento oficial, mas não baixa este estoque.
   */
  venx: number;
}

/**
 * Saldo de estoque em duas datas (início e fim do período), no MESMO escopo da tela
 * (filial de estoque, filtros de produto, linhas excluídas, NERD = ELETRONICOS).
 *
 * Âncora = ESTOQUE_PRODUTOS.ESTOQUE de HOJE (o número do Linx, nunca calculado). Daí se
 * DESFAZ cada movimento ocorrido a partir da data: saldo(d) = ESTOQUE − Σ movimentos ≥ d.
 * As fontes e os sinais são os 8 do CLAUDE.md, copiados de app/api/extrato-produto/route.ts:
 *   + ESTOQUE_PROD_ENT/PROD1_ENT   − ESTOQUE_PROD_SAI/PROD1_SAI   + CTG_AJUSTE (ajustado)
 *   + LOJA_ENTRADAS                − LOJA_SAIDAS                  − LOJA_VENDA_PRODUTO (QTDE)
 *   + LOJA_VENDA_TROCA             − FATURAMENTO/FATURAMENTO_PROD (não cancelada, qualquer natureza)
 * Nunca subtrai QTDE_CANCELADA, nunca soma ENTRADAS (NF de compra). Por SKU (filial ×
 * produto × cor); saldo negativo não conta (mesma régua do "Estoque total").
 */
export async function fetchEstoqueReconstruido({
  company,
  filial,
  grupos,
  linhas,
  colecoes,
  subgrupos,
  grades,
  ini,
  fim,
}: ControleEstoqueParams & { ini: Date; fim: Date }): Promise<EstoqueReconstruidoLinha[]> {
  return withRequest(async (request) => {
    const companyConfig = await resolveCompanyLive(company);
    const estoqueFilialFilter = await buildFilialFilter(request, company, filial, 'e');
    const grupoFilter = buildGrupoFilter(request, company, grupos, 'p');
    const linhaFilter = buildLinhaFilter(request, company, linhas, 'p');
    const colecaoFilter = buildColecaoFilter(request, company, colecoes, 'p');
    const subgrupoFilter = buildSubgrupoFilter(request, company, subgrupos, 'p');
    const gradeFilter = buildGradeFilter(request, company, grades, 'p');
    const exclusionFilter = buildExclusionFilter(request, company, 'p', 'excludedLineRecon');
    const nerdOnlyEletronicosFilter = buildNerdOnlyLinhaEletronicosFilter(company, 'p');
    // Mesmos campos/chave de categoria de fetchEstoquePorCategoria.
    const categoriaField = company === 'nerd'
      ? `ISNULL(p.GRUPO_PRODUTO, 'SEM GRUPO')`
      : `ISNULL(p.LINHA, 'SEM LINHA')`;

    request.input('rcIni', sql.DateTime, ini);
    request.input('rcFim', sql.DateTime, fim);

    // Compras = definição da tela (entradas na matriz, sem as devoluções das lojas no mesmo dia).
    const matrizFiliais = company === 'scarfme' ? ['SCARF ME - MATRIZ'] : company === 'nerd' ? ['NERD'] : [];
    matrizFiliais.forEach((f, i) => request.input(`rcMatriz${i}`, sql.VarChar, f));
    const matrizIn = matrizFiliais.length > 0
      ? `AND RTRIM(LTRIM(E.FILIAL)) IN (${matrizFiliais.map((_, i) => `@rcMatriz${i}`).join(', ')})`
      : 'AND 1=0';
    const ecommerceFilials = companyConfig?.ecommerceFilials ?? [];
    const lojasNormais = (companyConfig?.filialFilters['inventory'] ?? []).filter(
      (f) => !matrizFiliais.includes(f) && !ecommerceFilials.includes(f)
    );
    lojasNormais.forEach((f, i) => request.input(`rcLoja${i}`, sql.VarChar, f));
    const lojasIn = lojasNormais.length > 0
      ? `AND S.FILIAL IN (${lojasNormais.map((_, i) => `@rcLoja${i}`).join(', ')})`
      : 'AND 1=0';

    // Filiais onde a VENDA do recorte é lançada. Venda lançada numa filial cujo estoque não está
    // no escopo (ex.: loja que vende no CNPJ antigo e guarda estoque na perna nova) não baixa o
    // estoque da tela — vira a fonte VENX, para a aba Faturamento mostrar isso à parte.
    const vendasTodas = companyConfig?.filialFilters['sales'] ?? [];
    let filiaisVenda: string[];
    if (!filial) filiaisVenda = [...vendasTodas, ...ecommerceFilials];
    else if (filial === VAREJO_VALUE) filiaisVenda = vendasTodas.filter((f) => !ecommerceFilials.includes(f));
    else {
      const viva = (await liveNameForIncoming(filial)) ?? filial;
      filiaisVenda = companyConfig ? getFilialGroupMembers(companyConfig, viva) : [viva];
    }
    filiaisVenda = [...new Set(filiaisVenda.map((f) => f.trim()).filter(Boolean))];
    filiaisVenda.forEach((f, i) => request.input(`rcVenda${i}`, sql.VarChar, f));
    const filiaisVendaIn = filiaisVenda.length > 0 ? filiaisVenda.map((_, i) => `@rcVenda${i}`).join(', ') : "''";

    const query = `
      WITH base AS (
        SELECT RTRIM(LTRIM(e.FILIAL)) AS FILIAL, e.PRODUTO, RTRIM(ISNULL(e.COR_PRODUTO, '')) AS COR,
               ISNULL(e.ESTOQUE, 0) AS ESTOQUE
        FROM ESTOQUE_PRODUTOS e WITH (NOLOCK)
        LEFT JOIN PRODUTOS p WITH (NOLOCK) ON e.PRODUTO = p.PRODUTO
        WHERE 1=1
          ${estoqueFilialFilter}
          ${grupoFilter}
          ${linhaFilter}
          ${colecaoFilter}
          ${subgrupoFilter}
          ${gradeFilter}
          ${exclusionFilter}
          ${nerdOnlyEletronicosFilter}
          AND ${categoriaField} <> ''
          AND ${categoriaField} <> 'SEM GRUPO'
          AND ${categoriaField} <> 'SEM LINHA'
          ${buildCategoriaExcludeNerd(company, categoriaField)}
      ),
      filiaisEscopo AS (SELECT DISTINCT FILIAL FROM base),
      -- Movimentos desde @rcIni, com sinal de estoque. DT decide se cai também depois de @rcFim.
      mv AS (
        SELECT RTRIM(LTRIM(e.FILIAL)) AS FILIAL, i.PRODUTO, RTRIM(ISNULL(i.COR_PRODUTO, '')) AS COR, i.QTDE AS Q, e.EMISSAO AS DT, 'ENT' AS SRC
        FROM ESTOQUE_PROD_ENT e WITH (NOLOCK)
        JOIN ESTOQUE_PROD1_ENT i WITH (NOLOCK) ON e.ROMANEIO_PRODUTO = i.ROMANEIO_PRODUTO
          AND (i.FILIAL IS NULL OR LTRIM(RTRIM(i.FILIAL)) = '' OR i.FILIAL = e.FILIAL)
        WHERE e.EMISSAO >= @rcIni
        UNION ALL
        SELECT RTRIM(LTRIM(s.FILIAL)), i.PRODUTO, RTRIM(ISNULL(i.COR_PRODUTO, '')), -i.QTDE, s.EMISSAO, 'SAI'
        FROM ESTOQUE_PROD_SAI s WITH (NOLOCK)
        JOIN ESTOQUE_PROD1_SAI i WITH (NOLOCK) ON s.ROMANEIO_PRODUTO = i.ROMANEIO_PRODUTO
          AND (i.FILIAL IS NULL OR LTRIM(RTRIM(i.FILIAL)) = '' OR i.FILIAL = s.FILIAL)
        WHERE s.EMISSAO >= @rcIni
        UNION ALL
        SELECT RTRIM(LTRIM(c.FILIAL)), a.PRODUTO, RTRIM(ISNULL(a.COR_PRODUTO, '')), a.QTDE_AJUSTE, c.EMISSAO, 'CTG'
        FROM ESTOQUE_PROD_CONTAGEM c WITH (NOLOCK)
        JOIN ESTOQUE_PROD_CTG_AJUSTE a WITH (NOLOCK) ON c.NOME_CONTAGEM = a.NOME_CONTAGEM
        WHERE c.ESTOQUE_AJUSTADO = 1 AND c.EMISSAO >= @rcIni
        UNION ALL
        SELECT RTRIM(LTRIM(l.FILIAL)), lp.PRODUTO, RTRIM(ISNULL(lp.COR_PRODUTO, '')), lp.QTDE_ENTRADA, l.EMISSAO, 'LE'
        FROM LOJA_ENTRADAS l WITH (NOLOCK)
        JOIN LOJA_ENTRADAS_PRODUTO lp WITH (NOLOCK) ON l.FILIAL = lp.FILIAL AND l.ROMANEIO_PRODUTO = lp.ROMANEIO_PRODUTO
        WHERE l.EMISSAO >= @rcIni
        UNION ALL
        SELECT RTRIM(LTRIM(l.FILIAL)), lp.PRODUTO, RTRIM(ISNULL(lp.COR_PRODUTO, '')), -lp.QTDE_SAIDA, l.EMISSAO, 'LS'
        FROM LOJA_SAIDAS l WITH (NOLOCK)
        JOIN LOJA_SAIDAS_PRODUTO lp WITH (NOLOCK) ON l.FILIAL = lp.FILIAL AND l.ROMANEIO_PRODUTO = lp.ROMANEIO_PRODUTO
        WHERE l.EMISSAO >= @rcIni
        UNION ALL
        -- Venda: o movimento é QTDE, e só (nunca subtrair QTDE_CANCELADA).
        SELECT RTRIM(LTRIM(f.FILIAL)), vp.PRODUTO, RTRIM(ISNULL(vp.COR_PRODUTO, '')), -vp.QTDE, vp.DATA_VENDA, 'VEN'
        FROM LOJA_VENDA_PRODUTO vp WITH (NOLOCK)
        JOIN FILIAIS f WITH (NOLOCK) ON f.COD_FILIAL = vp.CODIGO_FILIAL
        WHERE vp.DATA_VENDA >= @rcIni AND vp.QTDE > 0 AND ISNULL(vp.NAO_MOVIMENTA_ESTOQUE, 0) = 0
        UNION ALL
        -- Troca/devolução: a peça volta ao estoque.
        SELECT RTRIM(LTRIM(f.FILIAL)), t.PRODUTO, RTRIM(ISNULL(t.COR_PRODUTO, '')), t.QTDE, t.DATA_VENDA, 'TRO'
        FROM LOJA_VENDA_TROCA t WITH (NOLOCK)
        JOIN FILIAIS f WITH (NOLOCK) ON f.COD_FILIAL = t.CODIGO_FILIAL
        WHERE t.DATA_VENDA >= @rcIni AND t.QTDE > 0 AND ISNULL(t.NAO_MOVIMENTA_ESTOQUE, 0) = 0
        UNION ALL
        -- NF de saída: qualquer natureza baixa estoque. NFT = NF cujo destinatário é uma filial
        -- do escopo (transferência entre CNPJs, que volta como entrada na loja); NF = saiu para fora.
        SELECT RTRIM(LTRIM(fa.FILIAL)), fp.PRODUTO, RTRIM(ISNULL(fp.COR_PRODUTO, '')), -fp.QTDE, fa.EMISSAO,
               CASE WHEN RTRIM(LTRIM(fa.NOME_CLIFOR)) IN (SELECT FILIAL FROM filiaisEscopo) THEN 'NFT' ELSE 'NF' END
        FROM FATURAMENTO fa WITH (NOLOCK)
        JOIN FATURAMENTO_PROD fp WITH (NOLOCK) ON fa.FILIAL = fp.FILIAL AND fa.NF_SAIDA = fp.NF_SAIDA AND fa.SERIE_NF = fp.SERIE_NF
        WHERE fa.EMISSAO >= @rcIni AND ISNULL(fa.NOTA_CANCELADA, 0) = 0 AND fp.QTDE > 0
      ),
      mov AS (
        SELECT FILIAL, PRODUTO, COR,
               SUM(Q) AS QI,
               SUM(CASE WHEN DT >= @rcFim THEN Q ELSE 0 END) AS QF,
               SUM(CASE WHEN SRC = 'ENT' AND DT < @rcFim THEN Q ELSE 0 END) AS F_ENT,
               SUM(CASE WHEN SRC = 'SAI' AND DT < @rcFim THEN Q ELSE 0 END) AS F_SAI,
               SUM(CASE WHEN SRC = 'CTG' AND DT < @rcFim THEN Q ELSE 0 END) AS F_CTG,
               SUM(CASE WHEN SRC = 'LE' AND DT < @rcFim THEN Q ELSE 0 END) AS F_LE,
               SUM(CASE WHEN SRC = 'LS' AND DT < @rcFim THEN Q ELSE 0 END) AS F_LS,
               SUM(CASE WHEN SRC = 'VEN' AND DT < @rcFim THEN Q ELSE 0 END) AS F_VEN,
               SUM(CASE WHEN SRC = 'TRO' AND DT < @rcFim THEN Q ELSE 0 END) AS F_TRO,
               SUM(CASE WHEN SRC = 'NF' AND DT < @rcFim THEN Q ELSE 0 END) AS F_NF,
               SUM(CASE WHEN SRC = 'NFT' AND DT < @rcFim THEN Q ELSE 0 END) AS F_NFT
        FROM mv
        GROUP BY FILIAL, PRODUTO, COR
      ),
      -- Venda/troca lançada em filial de venda do recorte cujo estoque NÃO está no escopo.
      -- (Lê só venda/troca direto, para não reprocessar a CTE mv inteira uma segunda vez.)
      vendaForaEscopo AS (
        SELECT x.PRODUTO, SUM(x.Q) AS Q
        FROM (
          SELECT vp.PRODUTO, -vp.QTDE AS Q, RTRIM(LTRIM(f.FILIAL)) AS FILIAL
          FROM LOJA_VENDA_PRODUTO vp WITH (NOLOCK)
          JOIN FILIAIS f WITH (NOLOCK) ON f.COD_FILIAL = vp.CODIGO_FILIAL
          WHERE vp.DATA_VENDA >= @rcIni AND vp.DATA_VENDA < @rcFim AND vp.QTDE > 0
            AND ISNULL(vp.NAO_MOVIMENTA_ESTOQUE, 0) = 0
          UNION ALL
          SELECT t.PRODUTO, t.QTDE, RTRIM(LTRIM(f.FILIAL))
          FROM LOJA_VENDA_TROCA t WITH (NOLOCK)
          JOIN FILIAIS f WITH (NOLOCK) ON f.COD_FILIAL = t.CODIGO_FILIAL
          WHERE t.DATA_VENDA >= @rcIni AND t.DATA_VENDA < @rcFim AND t.QTDE > 0
            AND ISNULL(t.NAO_MOVIMENTA_ESTOQUE, 0) = 0
        ) x
        WHERE x.FILIAL IN (${filiaisVendaIn})
          AND x.FILIAL NOT IN (SELECT FILIAL FROM filiaisEscopo)
          AND x.PRODUTO IN (SELECT PRODUTO FROM base)
        GROUP BY x.PRODUTO
      ),
      sku AS (
        SELECT b.PRODUTO,
               b.ESTOQUE - ISNULL(m.QI, 0) AS SI,
               b.ESTOQUE - ISNULL(m.QF, 0) AS SF,
               CAST(0 AS FLOAT) AS SC,
               ISNULL(m.F_ENT, 0) AS F_ENT,
               ISNULL(m.F_SAI, 0) AS F_SAI,
               ISNULL(m.F_CTG, 0) AS F_CTG,
               ISNULL(m.F_LE, 0) AS F_LE,
               ISNULL(m.F_LS, 0) AS F_LS,
               ISNULL(m.F_VEN, 0) AS F_VEN,
               ISNULL(m.F_TRO, 0) AS F_TRO,
               ISNULL(m.F_NF, 0) AS F_NF,
               ISNULL(m.F_NFT, 0) AS F_NFT,
               CAST(0 AS FLOAT) AS F_VENX
        FROM base b
        LEFT JOIN mov m ON m.FILIAL = b.FILIAL AND m.PRODUTO = b.PRODUTO AND m.COR = b.COR
        UNION ALL
        SELECT P.PRODUTO, 0, 0, CAST(P.QTDE AS FLOAT), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
        FROM ESTOQUE_PROD_ENT AS E WITH (NOLOCK)
        JOIN ESTOQUE_PROD1_ENT AS P WITH (NOLOCK) ON E.ROMANEIO_PRODUTO = P.ROMANEIO_PRODUTO
          AND (P.FILIAL IS NULL OR LTRIM(RTRIM(P.FILIAL)) = '' OR P.FILIAL = E.FILIAL)
        WHERE E.EMISSAO >= @rcIni AND E.EMISSAO < @rcFim
          ${matrizIn}
          AND EXISTS (
            SELECT 1 FROM base b
            WHERE b.FILIAL = RTRIM(LTRIM(E.FILIAL)) AND b.PRODUTO = P.PRODUTO AND b.COR = RTRIM(ISNULL(P.COR_PRODUTO, ''))
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ESTOQUE_PROD_SAI AS S WITH (NOLOCK)
            LEFT JOIN ESTOQUE_PROD1_SAI AS PS WITH (NOLOCK) ON S.ROMANEIO_PRODUTO = PS.ROMANEIO_PRODUTO
            WHERE PS.PRODUTO = P.PRODUTO
              AND ISNULL(PS.COR_PRODUTO, '') = ISNULL(P.COR_PRODUTO, '')
              AND CAST(S.EMISSAO AS DATE) = CAST(E.EMISSAO AS DATE)
              ${lojasIn}
          )
        UNION ALL
        SELECT vx.PRODUTO, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, vx.Q
        FROM vendaForaEscopo vx
      )
      SELECT
        ${categoriaField} AS categoria,
        ISNULL(p.LINHA, '') AS linha,
        ISNULL(p.SUBGRUPO_PRODUTO, '') AS subgrupo,
        ISNULL(CONVERT(VARCHAR, p.GRADE), '') AS grade,
        ISNULL(p.COLECAO, '') AS colecao,
        SUM(CASE WHEN sku.SI > 0 THEN sku.SI ELSE 0 END) AS pecasIni,
        SUM(CASE WHEN sku.SI > 0 THEN sku.SI * ISNULL(p.CUSTO_REPOSICAO1, 0) ELSE 0 END) AS custoIni,
        SUM(CASE WHEN sku.SI > 0 THEN sku.SI * ISNULL(p.PRECO_REPOSICAO_1, 0) ELSE 0 END) AS vendaIni,
        SUM(CASE WHEN sku.SF > 0 THEN sku.SF ELSE 0 END) AS pecasFim,
        SUM(CASE WHEN sku.SF > 0 THEN sku.SF * ISNULL(p.CUSTO_REPOSICAO1, 0) ELSE 0 END) AS custoFim,
        SUM(CASE WHEN sku.SF > 0 THEN sku.SF * ISNULL(p.PRECO_REPOSICAO_1, 0) ELSE 0 END) AS vendaFim,
        SUM(sku.SC) AS pecasCompras,
        SUM(sku.SC * ISNULL(p.CUSTO_REPOSICAO1, 0)) AS custoCompras,
        SUM(sku.SC * ISNULL(p.PRECO_REPOSICAO_1, 0)) AS vendaCompras,
        SUM(sku.F_ENT) AS F_ENT,
        SUM(sku.F_SAI) AS F_SAI,
        SUM(sku.F_CTG) AS F_CTG,
        SUM(sku.F_LE) AS F_LE,
        SUM(sku.F_LS) AS F_LS,
        SUM(sku.F_VEN) AS F_VEN,
        SUM(sku.F_TRO) AS F_TRO,
        SUM(sku.F_NF) AS F_NF,
        SUM(sku.F_NFT) AS F_NFT,
        SUM(sku.F_VENX) AS F_VENX
      FROM sku
      LEFT JOIN PRODUTOS p WITH (NOLOCK) ON p.PRODUTO = sku.PRODUTO
      GROUP BY ${categoriaField}, ISNULL(p.LINHA, ''), ISNULL(p.SUBGRUPO_PRODUTO, ''),
               ISNULL(CONVERT(VARCHAR, p.GRADE), ''), ISNULL(p.COLECAO, '')
    `;

    const result = await request.query<Record<string, unknown>>(query);
    const n = (v: unknown) => Number(v ?? 0) || 0;
    const t = (v: unknown) => String(v ?? '').trim();
    return result.recordset.map((r) => ({
      categoria: t(r.categoria),
      linha: t(r.linha),
      subgrupo: t(r.subgrupo),
      grade: t(r.grade),
      colecao: t(r.colecao),
      ini: { pecas: n(r.pecasIni), custo: n(r.custoIni), valorVenda: n(r.vendaIni) },
      fim: { pecas: n(r.pecasFim), custo: n(r.custoFim), valorVenda: n(r.vendaFim) },
      compras: { pecas: n(r.pecasCompras), custo: n(r.custoCompras), valorVenda: n(r.vendaCompras) },
      fontes: {
        ent: n(r.F_ENT),
        sai: n(r.F_SAI),
        ctg: n(r.F_CTG),
        le: n(r.F_LE),
        ls: n(r.F_LS),
        ven: n(r.F_VEN),
        tro: n(r.F_TRO),
        nf: n(r.F_NF),
        nft: n(r.F_NFT),
        venx: n(r.F_VENX),
      },
    }));
  });
}

/** Chave de categoria idêntica à de fetchEstoquePorCategoria. */
export function chaveCategoriaEstoque(r: { categoria: string; linha?: string; subgrupo?: string; grade?: string; colecao?: string }): string {
  return `${r.categoria?.trim() || ''}|${r.linha?.trim() || ''}|${r.subgrupo?.trim() || ''}|${r.grade?.trim() || ''}|${r.colecao?.trim() || ''}`;
}

/** Soma as linhas da reconstrução (total da tela). */
export function somarEstoqueReconstruido(linhas: EstoqueReconstruidoLinha[]) {
  const z = (): EstoqueValorado => ({ pecas: 0, custo: 0, valorVenda: 0 });
  const fontes: EstoqueFontesMovimento = { ent: 0, sai: 0, ctg: 0, le: 0, ls: 0, ven: 0, tro: 0, nf: 0, nft: 0, venx: 0 };
  const tot = { ini: z(), fim: z(), compras: z(), fontes };
  for (const l of linhas) {
    for (const k of ['ini', 'fim', 'compras'] as const) {
      tot[k].pecas += l[k].pecas;
      tot[k].custo += l[k].custo;
      tot[k].valorVenda += l[k].valorVenda;
    }
    for (const f of Object.keys(fontes) as (keyof EstoqueFontesMovimento)[]) fontes[f] += l.fontes[f];
  }
  return tot;
}
