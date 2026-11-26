"use client";

import { useState } from "react";
import { EntryScreen } from "../components/EntryScreen";

export function EntryPreview() {
  const [selected, setSelected] = useState("");
  return <>
    <EntryScreen onOpenLive={() => setSelected("Live app")} onOpenDemo={() => setSelected("Interactive demo")} onOpenDevelopers={() => setSelected("Developer quickstart")} />
    <output className="preview-status" aria-live="polite">Development preview{selected ? ` · ${selected} selected` : ""}</output>
  </>;
}
