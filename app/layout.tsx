import type { Metadata } from "next";
import "@fontsource-variable/instrument-sans";
import "./styles.css";

export const metadata: Metadata = { title: "Orriv" };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
