type EntryScreenProps = {
  liveAvailable: boolean;
  onOpenLive: () => void;
  onOpenDemo: () => void;
  onOpenDevelopers: () => void;
};

export function EntryScreen({ liveAvailable, onOpenLive, onOpenDemo, onOpenDevelopers }: EntryScreenProps) {
  return (
    <div className="entry">
      <header className="entry-brand" aria-label="Orriv">
        <img src="/orriv-mark-plum.svg" width="32" height="32" alt="" />
        <span>orriv</span>
      </header>
      <main className="entry-main">
        <div className="entry-content">
          <h1>Open Orriv</h1>
          <div className="entry-actions">
            {liveAvailable && <button className="entry-button entry-button-primary" onClick={onOpenLive}>Open live app</button>}
            <button className="entry-button entry-button-secondary" onClick={onOpenDemo}>Try interactive demo</button>
          </div>
          <button className="entry-link" onClick={onOpenDevelopers}>Developer quickstart</button>
        </div>
      </main>
    </div>
  );
}
