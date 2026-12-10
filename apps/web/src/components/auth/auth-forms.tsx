"use client";

import type { UserDTO } from "@docschat/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleExclamationPoint, Eye, EyeOff } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, type FieldControlProps } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api, ApiError, errorMessage } from "@/lib/api";
import { firstName } from "@/lib/format";
import { queryKeys, useMe } from "@/lib/queries";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Only allow same-site relative paths as post-login destinations. */
export function safeNextPath(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\")) return "/chat";
  if (raw.startsWith("/login") || raw.startsWith("/signup")) return "/chat";
  return raw;
}

function useFinishAuth() {
  const router = useRouter();
  const client = useQueryClient();
  return (user: UserDTO) => {
    client.clear();
    client.setQueryData(queryKeys.me, user);
    const next = safeNextPath(new URLSearchParams(window.location.search).get("next"));
    router.replace(next);
  };
}

/** Visiting /login or /signup while signed in goes straight to the app. */
function useRedirectIfSignedIn() {
  const me = useMe();
  const router = useRouter();
  useEffect(() => {
    if (me.data) router.replace("/chat");
  }, [me.data, router]);
}

function AuthCard({ title, subtitle, children, footer }: { title: string; subtitle: string; children: ReactNode; footer: ReactNode }) {
  return (
    <>
      <Card className="p-7 sm:p-9">
        <h1 className="text-2xl font-extrabold tracking-tight text-ink-950">{title}</h1>
        <p className="mt-1.5 text-[15px] text-ink-500">{subtitle}</p>
        <div className="mt-7">{children}</div>
      </Card>
      <p className="mt-6 text-center text-[15px] text-ink-600">{footer}</p>
    </>
  );
}

function FormAlert({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="mb-5 flex animate-pop-in items-start gap-2.5 rounded-2xl border border-rose-200/80 bg-rose-50/90 px-4 py-3 text-sm font-medium text-rose-700"
    >
      <CircleExclamationPoint className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div>{children}</div>
    </div>
  );
}

function PasswordInput(props: FieldControlProps & { value: string; onChange: (v: string) => void; onBlur?: () => void; autoComplete: string }) {
  const [visible, setVisible] = useState(false);
  const { value, onChange, onBlur, autoComplete, ...control } = props;
  return (
    <div className="relative">
      <Input
        {...control}
        type={visible ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        autoComplete={autoComplete}
        className="pr-12"
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        className="absolute right-1.5 top-1/2 grid size-9 -translate-y-1/2 place-items-center rounded-full text-ink-400 transition hover:bg-ink-100 hover:text-ink-700"
        aria-label={visible ? "Hide password" : "Show password"}
        aria-pressed={visible}
      >
        {visible ? <EyeOff className="size-4.5" /> : <Eye className="size-4.5" />}
      </button>
    </div>
  );
}

export function LoginForm() {
  useRedirectIfSignedIn();
  const finish = useFinishAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [touched, setTouched] = useState<{ email?: boolean; password?: boolean }>({});
  const [submitted, setSubmitted] = useState(false);

  const login = useMutation({
    mutationFn: () => api.auth.login({ email: email.trim(), password }),
    onSuccess: finish,
  });

  const errors = {
    email: !email.trim() ? "Enter your email address." : !EMAIL_RE.test(email.trim()) ? "That doesn't look like an email address." : null,
    password: !password ? "Enter your password." : null,
  };
  const show = (key: keyof typeof errors) => ((submitted || touched[key]) && errors[key]) || null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (errors.email || errors.password) return;
    login.mutate();
  };

  const serverError = login.error
    ? login.error instanceof ApiError && login.error.status === 401
      ? "Email or password is incorrect. Check them and try again."
      : errorMessage(login.error)
    : null;

  return (
    <AuthCard
      title="Welcome back"
      subtitle="Log in to ask your documents."
      footer={
        <>
          New to DocsChat?{" "}
          <Link href="/signup" className="font-semibold text-brand-700 underline-offset-4 hover:underline">
            Create an account
          </Link>
        </>
      }
    >
      <form onSubmit={onSubmit} noValidate className="space-y-5">
        {serverError ? <FormAlert>{serverError}</FormAlert> : null}
        <Field label="Email" error={show("email")}>
          {(p) => (
            <Input
              {...p}
              type="email"
              inputMode="email"
              autoComplete="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onBlur={() => setTouched((t) => ({ ...t, email: true }))}
              autoFocus
            />
          )}
        </Field>
        <Field label="Password" error={show("password")}>
          {(p) => (
            <PasswordInput
              {...p}
              value={password}
              onChange={setPassword}
              onBlur={() => setTouched((t) => ({ ...t, password: true }))}
              autoComplete="current-password"
            />
          )}
        </Field>
        <Button type="submit" size="lg" className="w-full" loading={login.isPending}>
          {login.isPending ? "Logging in…" : "Log in"}
        </Button>
      </form>
    </AuthCard>
  );
}

export function SignupForm() {
  useRedirectIfSignedIn();
  const finish = useFinishAuth();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [touched, setTouched] = useState<{ name?: boolean; email?: boolean; password?: boolean }>({});
  const [submitted, setSubmitted] = useState(false);

  const signup = useMutation({
    mutationFn: () => api.auth.signup({ name: name.trim(), email: email.trim(), password }),
    onSuccess: (user) => {
      toast.success(`Welcome to DocsChat, ${firstName(user.name) || "friend"}!`, {
        description: "Upload a document to start asking questions.",
      });
      finish(user);
    },
  });

  const errors = {
    name: !name.trim() ? "Tell us what to call you." : name.trim().length > 80 ? "Please keep it under 80 characters." : null,
    email: !email.trim() ? "Enter your email address." : !EMAIL_RE.test(email.trim()) ? "That doesn't look like an email address." : null,
    password: password.length < 8 ? "Use at least 8 characters." : null,
  };
  const show = (key: keyof typeof errors) => ((submitted || touched[key]) && errors[key]) || null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (errors.name || errors.email || errors.password) return;
    signup.mutate();
  };

  const conflict = signup.error instanceof ApiError && signup.error.status === 409;
  const serverError = signup.error && !conflict ? errorMessage(signup.error) : null;

  return (
    <AuthCard
      title="Create your account"
      subtitle="It takes less than a minute."
      footer={
        <>
          Already have an account?{" "}
          <Link href="/login" className="font-semibold text-brand-700 underline-offset-4 hover:underline">
            Log in
          </Link>
        </>
      }
    >
      <form onSubmit={onSubmit} noValidate className="space-y-5">
        {conflict ? (
          <FormAlert>
            An account with this email already exists.{" "}
            <Link href="/login" className="font-semibold underline underline-offset-2">
              Log in instead
            </Link>
          </FormAlert>
        ) : serverError ? (
          <FormAlert>{serverError}</FormAlert>
        ) : null}
        <Field label="Your name" error={show("name")}>
          {(p) => (
            <Input
              {...p}
              autoComplete="name"
              placeholder="Alex Morgan"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => setTouched((t) => ({ ...t, name: true }))}
              autoFocus
            />
          )}
        </Field>
        <Field label="Email" error={show("email")}>
          {(p) => (
            <Input
              {...p}
              type="email"
              inputMode="email"
              autoComplete="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onBlur={() => setTouched((t) => ({ ...t, email: true }))}
            />
          )}
        </Field>
        <Field label="Password" error={show("password")} hint="At least 8 characters.">
          {(p) => (
            <PasswordInput
              {...p}
              value={password}
              onChange={setPassword}
              onBlur={() => setTouched((t) => ({ ...t, password: true }))}
              autoComplete="new-password"
            />
          )}
        </Field>
        <Button type="submit" size="lg" className="w-full" loading={signup.isPending}>
          {signup.isPending ? "Creating your account…" : "Create account"}
        </Button>
        <p className="text-center text-xs leading-relaxed text-ink-400">
          Your documents are private to your account. You can delete everything at any time.
        </p>
      </form>
    </AuthCard>
  );
}
