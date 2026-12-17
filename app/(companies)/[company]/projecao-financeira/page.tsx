import type { Metadata } from "next";
import { notFound } from "next/navigation";

import PageLayout from "@/components/layout/PageLayout";
import ProjecaoFinanceiraPage from "@/components/projecao-financeira/ProjecaoFinanceiraPage";
import { resolveCompany } from "@/lib/config/company";
import { anosProjecaoFinanceira } from "@/lib/config/projecao-financeira";

import styles from "../page.module.css";

interface Props {
  params: Promise<{ company: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { company: companySlug } = await params;
  const company = resolveCompany(companySlug);
  return {
    title: company ? `Projeção Financeira | ${company.name}` : "Projeção Financeira",
  };
}

export default async function ProjecaoFinanceiraRoute({ params }: Props) {
  const { company: companySlug } = await params;
  const company = resolveCompany(companySlug);
  const anos = company ? anosProjecaoFinanceira(company.key) : [];

  // Só empresa com budget cadastrado em lib/config/projecao-financeira.ts (hoje, a Scarf Me).
  if (!company || anos.length === 0) {
    notFound();
  }

  return (
    <PageLayout companyName={company.name}>
      <div className={styles.page}>
        {/* minWidth 0: sem isso as tabelas largas esticam a coluna e a página inteira rola de lado. */}
        <div className={styles.content} style={{ minWidth: 0 }}>
          <ProjecaoFinanceiraPage companyKey={company.key} anos={anos} />
        </div>
      </div>
    </PageLayout>
  );
}
