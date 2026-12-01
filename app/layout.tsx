import type { Metadata } from "next";
import "@fontsource-variable/instrument-sans";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./styles.css";
import "../components/workspace.css";
import { ConnectSessionProvider } from "../components/ConnectSessionProvider";

export const metadata: Metadata = { title: "Orriv" };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body><ConnectSessionProvider>{children}</ConnectSessionProvider></body></html>;
}
