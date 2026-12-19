import type { Metadata } from "next";
import { Inter } from "next/font/google";
import localFont from "next/font/local";
import Link from "next/link";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter" });
const marca = localFont({ src: "./_fonts/marca.woff2", variable: "--font-marca", display: "swap" });

export const metadata: Metadata = {
  title: { default: "Blog de Exemplo", template: "%s · Blog" },
  description: "Um blog pequeno em Next.js, para testar a migração.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="pt-BR" className={`${inter.variable} ${marca.variable}`}>
      <body className={inter.className}>
        <header>
          <Link href="/" className={marca.className}>
            Blog
          </Link>{" "}
          <nav>
            <Link href="/blog">Posts</Link> <Link href="/sobre">Sobre</Link>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
