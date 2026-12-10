import type { Metadata } from "next";
import { notFound } from "next/navigation";

import PageLayout from "@/components/layout/PageLayout";
import MercadoLivrePage from "@/components/mercado-livre/MercadoLivrePage";
import { resolveCompany } from "@/lib/config/company";

import styles from "../page.module.css";

interface MercadoLivreRouteProps {
  params: Promise<{
    company: string;
  }>;
}

export async function generateMetadata({ params }: MercadoLivreRouteProps): Promise<Metadata> {
  const { company: companySlug } = await params;
  const company = resolveCompany(companySlug);
  return { title: company ? `Mercado Livre | ${company.name}` : "Mercado Livre" };
}

export default async function MercadoLivreRoute({ params }: MercadoLivreRouteProps) {
  const { company: companySlug } = await params;
  const company = resolveCompany(companySlug);

  // Só a Scarf Me tem conta no Mercado Livre.
  if (!company || company.key !== "scarfme") {
    notFound();
  }

  return (
    <PageLayout companyName={company.name}>
      <div className={styles.page}>
        <div className={styles.content}>
          <MercadoLivrePage companyKey="scarfme" />
        </div>
      </div>
    </PageLayout>
  );
}
