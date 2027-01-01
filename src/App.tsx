import { useEffect, useState } from 'react';
import { Check, Copy, Download, FileCode2, MessageCircle, ShieldCheck } from 'lucide-react';

interface DeployFile {
  name: string;
  description: string;
  content: string;
  bytes: number;
}

type ViewMode = 'client' | 'admin' | 'files';

export default function App() {
  const [view, setView] = useState<ViewMode>('client');
  const [files, setFiles] = useState<DeployFile[]>([]);
  const [activeFile, setActiveFile] = useState<string>('index.html');
  const [copiedName, setCopiedName] = useState<string | null>(null);
  const [loadingFiles, setLoadingFiles] = useState(false);

  useEffect(() => {
    if (view !== 'files' || files.length > 0) return;
    setLoadingFiles(true);
    fetch('/api/deploy-files')
      .then((res) => res.json())
      .then((json) => {
        if (Array.isArray(json.files)) {
          setFiles(json.files);
          if (json.files[0]) setActiveFile(json.files[0].name);
        }
      })
      .catch(() => {})
      .finally(() => setLoadingFiles(false));
  }, [view, files.length]);

  const currentFile = files.find((f) => f.name === activeFile) || files[0];

  const handleCopy = async (file: DeployFile) => {
    try {
      await navigator.clipboard.writeText(file.content);
      setCopiedName(file.name);
      setTimeout(() => setCopiedName(null), 1800);
    } catch {
      // Clipboard API unavailable in restricted context
    }
  };

  const handleDownload = (file: DeployFile) => {
    const blob = new Blob([file.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-slate-100 text-slate-900">
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4">
        <div className="whitespace-nowrap text-sm font-bold tracking-tight text-slate-900">
          Семейный чат
        </div>

        <nav
          className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5"
          aria-label="Режим просмотра"
        >
          <button
            type="button"
            onClick={() => setView('client')}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition ${
              view === 'client'
                ? 'bg-white text-[#2481cc] shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <MessageCircle className="h-3.5 w-3.5" />
            Клиент
          </button>
          <button
            type="button"
            onClick={() => setView('admin')}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition ${
              view === 'admin'
                ? 'bg-white text-[#2481cc] shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            Админка
          </button>
          <button
            type="button"
            onClick={() => setView('files')}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition ${
              view === 'files'
                ? 'bg-white text-[#2481cc] shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <FileCode2 className="h-3.5 w-3.5" />
            Файлы (6)
          </button>
        </nav>

        <div className="hidden whitespace-nowrap text-xs text-slate-500 sm:block">
          GitHub Pages · Render
        </div>
      </header>

      <main className="relative min-h-0 flex-1 overflow-hidden">
        {view === 'client' && (
          <iframe
            title="Семейный чат — клиент"
            src="/client.html"
            className="h-full w-full border-0 bg-white"
            allow="microphone; camera; clipboard-write"
          />
        )}

        {view === 'admin' && (
          <iframe
            title="Семейный чат — админ-панель"
            src="/admin.html"
            className="h-full w-full border-0 bg-white"
          />
        )}

        {view === 'files' && (
          <div className="flex h-full w-full flex-col overflow-hidden bg-slate-50 md:flex-row">
            <aside className="w-full shrink-0 border-b border-slate-200 bg-white md:w-72 md:overflow-y-auto md:border-b-0 md:border-r">
              <div className="flex gap-1 overflow-x-auto p-2 md:flex-col">
                {files.map((file) => (
                  <button
                    key={file.name}
                    type="button"
                    onClick={() => setActiveFile(file.name)}
                    className={`shrink-0 rounded-lg px-3 py-2.5 text-left transition ${
                      activeFile === file.name
                        ? 'bg-[#2481cc]/10 text-[#2481cc]'
                        : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <div className="font-mono text-xs font-bold">{file.name}</div>
                    <div className="mt-0.5 hidden text-[11px] text-slate-500 md:block">
                      {file.description}
                    </div>
                  </button>
                ))}
              </div>
            </aside>

            <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {loadingFiles && (
                <div className="p-8 text-center text-sm text-slate-500">Загрузка файлов…</div>
              )}

              {!loadingFiles && currentFile && (
                <>
                  <div className="flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-2.5">
                    <div className="min-w-0">
                      <div className="truncate font-mono text-sm font-bold text-slate-900">
                        {currentFile.name}
                      </div>
                      <div className="truncate text-xs text-slate-500 tabular-nums">
                        {currentFile.description} · {(currentFile.bytes / 1024).toFixed(1)} КБ
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleCopy(currentFile)}
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        {copiedName === currentFile.name ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-600" />
                            Скопировано
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" />
                            Копировать
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownload(currentFile)}
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#2481cc] px-3 text-xs font-semibold text-white hover:bg-[#1c6fb3]"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Скачать
                      </button>
                    </div>
                  </div>
                  <pre className="min-h-0 flex-1 overflow-auto bg-[#0e1621] p-4 font-mono text-xs leading-relaxed text-slate-100">
                    <code>{currentFile.content}</code>
                  </pre>
                </>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
