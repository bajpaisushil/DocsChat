"use client";

import {
  ArrowRight,
  BadgeCheck,
  CloudOff,
  FileText,
  LockKeyhole,
  MessageCircleQuestionMark,
  Quote,
  Sparkles,
  Upload,
} from "lucide-react";
import { motion } from "motion/react";
import Link from "next/link";
import type { ReactNode } from "react";
import { buttonClasses } from "@/components/ui/button";
import { Logo } from "@/components/ui/logo";

const rise = {
  hidden: { opacity: 0, y: 18 },
  show: { opacity: 1, y: 0 },
};

export function Landing() {
  return (
    <div className="relative min-h-dvh overflow-x-clip">
      <header className="mx-auto flex max-w-6xl items-center justify-between px-5 py-5 sm:px-8">
        <Link href="/" aria-label="DocsChat home" className="rounded-2xl">
          <Logo />
        </Link>
        <nav className="flex items-center gap-1.5 sm:gap-2" aria-label="Account">
          <Link href="/login" className={buttonClasses({ variant: "ghost", size: "md" })}>
            Log in
          </Link>
          <Link href="/signup" className={buttonClasses({ size: "md", className: "hidden sm:inline-flex" })}>
            Get started
          </Link>
        </nav>
      </header>

      <main>
        <section className="mx-auto grid max-w-6xl grid-cols-1 items-center gap-14 px-5 pb-16 pt-8 sm:px-8 lg:grid-cols-[1.05fr_1fr] lg:gap-10 lg:pb-24 lg:pt-14">
          <motion.div
            initial="hidden"
            animate="show"
            transition={{ staggerChildren: 0.08 }}
            className="text-center lg:text-left"
          >
            <motion.p
              variants={rise}
              transition={{ type: "spring", stiffness: 120, damping: 18 }}
              className="mx-auto inline-flex items-center gap-2 rounded-full border border-white/80 bg-white/70 px-3.5 py-1.5 text-[13px] font-semibold text-brand-700 shadow-soft backdrop-blur lg:mx-0"
            >
              <Sparkles className="size-4 text-accent-500" aria-hidden />
              Answers you can check, from files you trust
            </motion.p>
            <motion.h1
              variants={rise}
              transition={{ type: "spring", stiffness: 120, damping: 18 }}
              className="mt-6 text-balance text-[2.6rem] font-extrabold leading-[1.05] tracking-tight text-ink-950 sm:text-6xl lg:text-[4.1rem]"
            >
              Ask your documents <span className="text-brand-gradient">anything.</span>
            </motion.h1>
            <motion.p
              variants={rise}
              transition={{ type: "spring", stiffness: 120, damping: 18 }}
              className="mx-auto mt-6 max-w-xl text-pretty text-lg leading-relaxed text-ink-600 lg:mx-0"
            >
              Upload contracts, policies, manuals or spreadsheets and get clear answers in seconds. Every answer
              shows exactly where it came from, so you never have to take it on faith.
            </motion.p>
            <motion.div
              variants={rise}
              transition={{ type: "spring", stiffness: 120, damping: 18 }}
              className="mt-9 flex flex-col items-center justify-center gap-3 sm:flex-row lg:justify-start"
            >
              <Link href="/signup" className={buttonClasses({ size: "lg", className: "w-full sm:w-auto" })}>
                Get started, it&apos;s free <ArrowRight />
              </Link>
              <Link
                href="/login"
                className={buttonClasses({ variant: "secondary", size: "lg", className: "w-full sm:w-auto" })}
              >
                I already have an account
              </Link>
            </motion.div>
            <motion.p
              variants={rise}
              className="mt-5 flex items-center justify-center gap-2 text-sm text-ink-500 lg:justify-start"
            >
              <LockKeyhole className="size-4 text-ink-400" aria-hidden />
              Your files stay private to your account.
            </motion.p>
          </motion.div>

          <HeroPreview />
        </section>

        <section aria-labelledby="why" className="mx-auto max-w-6xl px-5 pb-20 sm:px-8">
          <h2 id="why" className="sr-only">
            Why DocsChat
          </h2>
          <div className="grid gap-5 md:grid-cols-3">
            <ValueProp
              icon={<Quote />}
              title="Answers with sources"
              tone="brand"
              delay={0}
            >
              Every sentence points to the passage it came from. Hover a number to peek, click it to read the
              full page.
            </ValueProp>
            <ValueProp icon={<LockKeyhole />} title="Private by design" tone="accent" delay={0.08}>
              Your documents are only searchable by you. Switch on local-only mode and your text never leaves
              your server.
            </ValueProp>
            <ValueProp icon={<CloudOff />} title="Works even when AI is down" tone="sky" delay={0.16}>
              If one AI provider is busy, another takes over. If none are reachable, you still get the most
              relevant passages.
            </ValueProp>
          </div>
        </section>

        <section aria-labelledby="how" className="mx-auto max-w-6xl px-5 pb-24 sm:px-8">
          <div className="rounded-[2rem] border border-white/80 bg-white/60 p-8 shadow-card backdrop-blur-xl sm:p-12">
            <h2 id="how" className="text-center text-3xl font-extrabold tracking-tight text-ink-950 sm:text-4xl">
              Three steps. No learning curve.
            </h2>
            <ol className="mt-10 grid gap-8 sm:grid-cols-3">
              <Step n={1} icon={<Upload />} title="Drop in your files">
                PDF, Word, text, CSV or Excel, even long ones full of tables.
              </Step>
              <Step n={2} icon={<MessageCircleQuestionMark />} title="Ask in plain words">
                “What&apos;s the notice period?” “How much did Q3 sales grow?”
              </Step>
              <Step n={3} icon={<BadgeCheck />} title="Check the source">
                Tap a citation to see the exact passage and page it came from.
              </Step>
            </ol>
            <div className="mt-12 flex justify-center">
              <Link href="/signup" className={buttonClasses({ size: "lg" })}>
                Create your free account <ArrowRight />
              </Link>
            </div>
          </div>
        </section>
      </main>

      <footer className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-3 px-5 pb-10 text-sm text-ink-500 sm:flex-row sm:px-8">
        <Logo className="scale-90" />
        <p>Answers only from your documents. If it isn&apos;t there, we say so.</p>
      </footer>
    </div>
  );
}

function ValueProp({
  icon,
  title,
  tone,
  delay,
  children,
}: {
  icon: ReactNode;
  title: string;
  tone: "brand" | "accent" | "sky";
  delay: number;
  children: ReactNode;
}) {
  const tones = {
    brand: "bg-brand-gradient text-white shadow-glow-sm",
    accent: "bg-gradient-to-br from-accent-300 to-accent-500 text-white shadow-[0_8px_20px_-8px_rgb(247_125_67/0.6)]",
    sky: "bg-gradient-to-br from-sky-400 to-indigo-400 text-white shadow-[0_8px_20px_-8px_rgb(56_189_248/0.6)]",
  };
  return (
    <motion.article
      initial={{ opacity: 0, y: 24 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: "-60px" }}
      transition={{ type: "spring", stiffness: 110, damping: 18, delay }}
      whileHover={{ y: -4 }}
      className="rounded-3xl border border-white/80 bg-white/70 p-7 shadow-card backdrop-blur-xl"
    >
      <span className={`grid size-12 place-items-center rounded-2xl [&_svg]:size-5.5 ${tones[tone]}`}>{icon}</span>
      <h3 className="mt-5 text-lg font-bold tracking-tight text-ink-900">{title}</h3>
      <p className="mt-2 text-[15px] leading-relaxed text-ink-600">{children}</p>
    </motion.article>
  );
}

function Step({ n, icon, title, children }: { n: number; icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <li className="flex flex-col items-center text-center">
      <span className="relative grid size-16 place-items-center rounded-full bg-white text-brand-600 shadow-card [&_svg]:size-6">
        {icon}
        <span className="absolute -right-1 -top-1 grid size-6 place-items-center rounded-full bg-brand-gradient text-xs font-bold text-white shadow-glow-sm">
          {n}
        </span>
      </span>
      <h3 className="mt-4 font-bold text-ink-900">{title}</h3>
      <p className="mt-1.5 max-w-[16rem] text-[15px] leading-relaxed text-ink-600">{children}</p>
    </li>
  );
}

/** A friendly, static preview of the chat: question, cited answer, source and badge. */
function HeroPreview() {
  return (
    <motion.div
      initial={{ opacity: 0, y: 30, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: "spring", stiffness: 90, damping: 18, delay: 0.25 }}
      className="relative mx-auto w-full max-w-[30rem]"
      aria-hidden
    >
      <div className="absolute -left-6 -top-6 size-24 rounded-full bg-accent-200/70 blur-2xl" />
      <div className="absolute -bottom-8 -right-4 size-32 rounded-full bg-brand-300/50 blur-2xl" />
      <motion.span
        className="absolute -right-3 top-10 size-7 rounded-full bg-gradient-to-br from-accent-200 to-accent-400 shadow-soft"
        animate={{ y: [0, -10, 0] }}
        transition={{ duration: 5, repeat: Infinity, ease: "easeInOut" }}
      />
      <motion.span
        className="absolute -left-4 bottom-24 size-4 rounded-full bg-gradient-to-br from-sky-200 to-sky-400 shadow-soft"
        animate={{ y: [0, 8, 0] }}
        transition={{ duration: 6, repeat: Infinity, ease: "easeInOut" }}
      />

      <div className="relative rounded-[2rem] border border-white/90 bg-white/70 p-5 shadow-float backdrop-blur-xl sm:p-6">
        <div className="flex items-center gap-2 border-b border-ink-100 pb-4">
          <span className="grid size-8 place-items-center rounded-xl bg-brand-50 text-brand-600">
            <FileText className="size-4" />
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-ink-900">Employee Handbook 2026.pdf</p>
            <p className="text-xs text-ink-500">48 pages · Ready</p>
          </div>
          <span className="ml-auto rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-200/70">
            Ready
          </span>
        </div>

        <div className="mt-5 flex justify-end">
          <p className="max-w-[85%] rounded-3xl rounded-br-lg bg-brand-gradient px-4 py-3 text-[15px] font-medium leading-relaxed text-white shadow-glow-sm">
            How many vacation days do new employees get?
          </p>
        </div>

        <div className="mt-4 max-w-[92%] rounded-3xl rounded-bl-lg border border-ink-100 bg-white px-4 py-3.5 text-[15px] leading-relaxed text-ink-800 shadow-soft">
          New employees get <strong className="font-semibold text-ink-900">20 days</strong> of paid vacation per year
          <MiniChip n={1} />, rising to <strong className="font-semibold text-ink-900">25 days</strong> after three
          years of service <MiniChip n={2} />.
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-200/70">
              <BadgeCheck className="size-3.5" /> Verified
            </span>
            <span className="text-xs text-ink-400">Answered by Claude Opus 5.5</span>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2.5">
          <MiniSource n={1} title="Time off" page="p. 12" />
          <MiniSource n={2} title="Long service" page="p. 13" />
        </div>
      </div>
    </motion.div>
  );
}

function MiniChip({ n }: { n: number }) {
  return (
    <span className="mx-0.5 inline-grid size-5 translate-y-[-1px] place-items-center rounded-full bg-brand-100 align-middle text-[11px] font-bold text-brand-700">
      {n}
    </span>
  );
}

function MiniSource({ n, title, page }: { n: number; title: string; page: string }) {
  return (
    <div className="flex items-center gap-2.5 rounded-2xl border border-ink-100 bg-white/90 px-3 py-2.5 shadow-soft">
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-brand-100 text-[11px] font-bold text-brand-700">
        {n}
      </span>
      <div className="min-w-0">
        <p className="truncate text-[13px] font-semibold text-ink-800">{title}</p>
        <p className="text-xs text-ink-500">Handbook · {page}</p>
      </div>
    </div>
  );
}
