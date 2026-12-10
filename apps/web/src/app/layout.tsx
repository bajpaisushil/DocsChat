import type { Metadata, Viewport } from "next";
import { Plus_Jakarta_Sans } from "next/font/google";
import { Bubbles } from "@/components/ui/bubbles";
import { Providers } from "./providers";
import "./globals.css";

const jakarta = Plus_Jakarta_Sans({
  subsets: ["latin"],
  variable: "--font-jakarta",
  display: "swap",
});

export const metadata: Metadata = {
  title: {
    default: "DocsChat — ask your documents anything",
    template: "%s · DocsChat",
  },
  description:
    "Upload your documents and ask questions in plain language. Every answer shows the exact passage it came from.",
};

export const viewport: Viewport = {
  themeColor: "#f7f6fc",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${jakarta.variable} h-full`}>
      <body className="min-h-full font-sans text-ink-800 antialiased">
        <Bubbles />
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
