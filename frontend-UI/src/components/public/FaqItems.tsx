import Link from "next/link";
import type { FaqEntry, FaqLink } from "@/lib/faq";
import { toolPagesForQuestion } from "@/lib/tool-pages";

const inlineLinkClass =
  "font-medium text-foreground underline underline-offset-2 transition hover:text-primary-text";

function AnswerLinks({ links }: { links: FaqLink[] }) {
  if (links.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
      {links.map((link) => (
        <li key={link.href}>
          <Link href={link.href} className={inlineLinkClass}>
            {link.label}
          </Link>
        </li>
      ))}
    </ul>
  );
}

/**
 * The links under an answer: its own (`FaqEntry.link`) and, on /faq/, the
 * public page of each tool the question is about. A tool page leaves the
 * second kind out: it would link to itself.
 */
export function answerLinks(faq: FaqEntry, { toolPages }: { toolPages: boolean }): FaqLink[] {
  const links: FaqLink[] = faq.link ? [faq.link] : [];
  if (toolPages) {
    for (const page of toolPagesForQuestion(faq.question)) {
      links.push({ href: page.path, label: `About ${page.name}` });
    }
  }
  return links;
}

export function FaqDetails({ question, children }: { question: string; children: React.ReactNode }) {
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

export function FaqAnswer({ faq, toolPages }: { faq: FaqEntry; toolPages: boolean }) {
  return (
    <>
      <p>{faq.answer}</p>
      <AnswerLinks links={answerLinks(faq, { toolPages })} />
    </>
  );
}

export function FaqList({ faqs, toolPages }: { faqs: FaqEntry[]; toolPages: boolean }) {
  return (
    <>
      {faqs.map((faq) => (
        <FaqDetails key={faq.question} question={faq.question}>
          <FaqAnswer faq={faq} toolPages={toolPages} />
        </FaqDetails>
      ))}
    </>
  );
}
