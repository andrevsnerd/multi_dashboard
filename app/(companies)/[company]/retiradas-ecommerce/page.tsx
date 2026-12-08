import type { Metadata } from "next";
import { notFound } from "next/navigation";

import PageLayout from "@/components/layout/PageLayout";
import RetiradasEcommercePage from "@/components/retiradas/RetiradasEcommercePage";
import { resolveCompany } from "@/lib/config/company";
import { isRetiradasCompany } from "@/lib/retiradas/destinos";

import styles from "../page.module.css";

interface RetiradasRouteProps {
  params: Promise<{
    company: string;
  }>;
}

export async function generateMetadata({ params }: RetiradasRouteProps): Promise<Metadata> {
  const { company: companySlug } = await params;
  const company = resolveCompany(companySlug);
  return {
    title: company ? `Retiradas E-commerce | ${company.name}` : "Retiradas E-commerce",
  };
}

export default async function RetiradasEcommerceRoute({ params }: RetiradasRouteProps) {
  const { company: companySlug } = await params;
  const company = resolveCompany(companySlug);

  // Só a Scarf Me tem retirada na loja (ver lib/retiradas/destinos.ts).
  if (!company || !isRetiradasCompany(company.key)) {
    notFound();
  }

  return (
    <PageLayout companyName={company.name}>
      <div className={styles.page}>
        <div className={styles.content}>
          <RetiradasEcommercePage companyKey={company.key} />
        </div>
      </div>
    </PageLayout>
  );
}
