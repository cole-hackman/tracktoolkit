"use client";

import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { StructuredData } from "@/components/StructuredData";
import { SupportLink } from "@/components/SupportLink";
import {
  ACCOUNT_FAQS,
  ALL_FAQS,
  PRIVACY_FAQS,
  REBRAND_FAQS,
  SUPPORT_FAQS,
  TOOL_FAQS,
  type FaqEntry,
  type FaqLink,
} from "@/lib/faq";

// The questions and answers live in lib/faq.ts, which the landing page's
// teaser reads too. Every entry below is also in the FAQPage JSON-LD
// (`ALL_FAQS`); e2e/faq.spec.ts fails if the page and the JSON-LD disagree.

const inlineLinkClass =
  "font-medium text-foreground underline underline-offset-2 transition hover:text-primary-text";

function AnswerLink({ link }: { link?: FaqLink }) {
  if (!link) return null;
  return (
    <p className="mt-2">
      <Link href={link.href} className={inlineLinkClass}>
        {link.label}
      </Link>
    </p>
  );
}

function FaqDetails({ question, children }: { question: string; children: React.ReactNode }) {
  return (
    <details className="group rounded-xl border border-border/70 bg-surface/80">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-4 px-4 py-3 font-semibold text-foreground sm:px-6">
        <span className="text-left text-sm sm:text-base">{question}</span>
        <span className="shrink-0 text-lg text-muted-foreground transition-transform group-open:rotate-45" aria-hidden="true">
          +
        </span>
      </summary>
      <div className="px-4 pb-4 pt-0 text-sm leading-relaxed text-muted-foreground sm:px-6 sm:pb-5 sm:text-base">
        {children}
      </div>
    </details>
  );
}

function FaqList({ faqs }: { faqs: FaqEntry[] }) {
  return (
    <>
      {faqs.map((faq) => (
        <FaqDetails key={faq.question} question={faq.question}>
          <p>{faq.answer}</p>
          <AnswerLink link={faq.link} />
        </FaqDetails>
      ))}
    </>
  );
}

export default function FaqPage() {
  return (
    <>
      <StructuredData faqs={ALL_FAQS} />

      <main id="main-content" tabIndex={-1} className="min-h-screen bg-background text-foreground focus:outline-none">
        <div className="max-w-4xl mx-auto px-6 py-10 md:py-16">
          <article className="rounded-xl border border-border bg-surface p-8 shadow-elevation-1 md:p-12 dark:glass-card">
            <div className="mb-6">
              <Link
                href="/"
                className="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground transition hover:text-primary-text"
              >
                <ArrowLeft className="h-4 w-4" />
                Home
              </Link>
            </div>

            <h1 className="text-3xl md:text-4xl font-bold mb-3 text-foreground">
              Frequently asked questions
            </h1>
            <p className="mb-10 max-w-2xl text-muted-foreground leading-relaxed">
              Answers about the rename from SoundCloud Toolkit (SC Toolkit) to
              Track Toolkit, your account and data, the tools, and how to get
              help.
            </p>

            <section id="rebrand" className="mb-12 scroll-mt-24">
              <h2 className="text-2xl font-bold mb-5 text-foreground">
                The rename
              </h2>
              <div className="space-y-6">
                {REBRAND_FAQS.map((faq) => (
                  <div key={faq.question}>
                    <h3 className="text-base font-semibold text-foreground sm:text-lg">
                      {faq.question}
                    </h3>
                    <div className="mt-2 text-sm leading-relaxed text-muted-foreground sm:text-base">
                      <p>{faq.answer}</p>
                      <AnswerLink link={faq.link} />
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section id="accounts" className="mb-12 scroll-mt-24">
              <h2 className="text-2xl font-bold mb-5 text-foreground">
                Accounts and login
              </h2>
              <div className="space-y-3">
                <FaqList faqs={ACCOUNT_FAQS} />
              </div>
            </section>

            <section id="tools" className="mb-12 scroll-mt-24">
              <h2 className="text-2xl font-bold mb-5 text-foreground">
                The tools
              </h2>
              <div className="space-y-3">
                <FaqList faqs={TOOL_FAQS} />
              </div>
            </section>

            <section id="privacy" className="mb-12 scroll-mt-24">
              <h2 className="text-2xl font-bold mb-5 text-foreground">
                Your data
              </h2>
              <div className="space-y-3">
                <FaqList faqs={PRIVACY_FAQS} />
              </div>
            </section>

            <section id="support" className="scroll-mt-24">
              <h2 className="text-2xl font-bold mb-5 text-foreground">
                Help and feedback
              </h2>
              <div className="space-y-3">
                <FaqDetails question={SUPPORT_FAQS[0].question}>
                  <p>
                    Use the{" "}
                    <Link
                      href="/feedback/"
                      className="font-medium text-foreground underline underline-offset-2 transition hover:text-primary-text"
                    >
                      feedback form
                    </Link>{" "}
                    to send a bug report or feature request — it&apos;s the
                    fastest way to get it in front of Cole. You can also{" "}
                    <SupportLink subject="Track Toolkit support">
                      email support
                    </SupportLink>{" "}
                    directly.
                  </p>
                </FaqDetails>
                <FaqDetails question={SUPPORT_FAQS[1].question}>
                  <p>
                    Email{" "}
                    <SupportLink subject="Track Toolkit support">
                      support
                    </SupportLink>{" "}
                    and include your SoundCloud username and the tool you were
                    using, so we can help faster. We usually respond within a
                    few days.
                  </p>
                </FaqDetails>
              </div>
            </section>
          </article>
        </div>
      </main>
    </>
  );
}
