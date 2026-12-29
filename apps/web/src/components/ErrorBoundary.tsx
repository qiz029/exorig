import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    const message = error instanceof Error && error.message ? error.message : '';
    return { hasError: true, message };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    // Log minimal diagnostic metadata without printing any tokens
    console.error('[ExoRig Console] Uncaught render error:', error, info.componentStack);
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleReset = () => {
    this.setState({ hasError: false, message: '' });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const isZh = typeof document !== 'undefined' && document.documentElement.lang.startsWith('zh');
    const tx = (en: string, zh: string) => (isZh ? zh : en);
    const displayMessage =
      this.state.message ||
      tx(
        'An unexpected error occurred while rendering the console.',
        '渲染控制台时发生意外错误。',
      );

    return (
      <div className="min-h-screen bg-[#07090D] text-slate-200 flex items-center justify-center p-6">
        <div className="max-w-md w-full exorig-panel rounded-lg p-6 shadow-[0_24px_64px_rgba(0,0,0,0.65)] space-y-4">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-md bg-rose-500/12 border border-rose-500/30 flex items-center justify-center text-rose-400 shrink-0">
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div>
              <h1 className="text-sm font-semibold tracking-tight text-white">
                {tx('Something went wrong', '出现了一些问题')}
              </h1>
              <p className="text-xs text-slate-400">
                {tx(
                  'The ExoRig Console encountered an unexpected rendering error.',
                  'ExoRig 控制台遇到意外的渲染错误。',
                )}
              </p>
            </div>
          </div>

          <div className="exorig-well rounded-md px-3 py-2.5 text-xs font-mono text-rose-300 break-words">
            {displayMessage}
          </div>

          <div className="flex items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={this.handleReload}
              className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {tx('Reload Console', '重新加载控制台')}
            </button>
            <button
              type="button"
              onClick={this.handleReset}
              className="px-4 py-2 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-200 text-xs font-medium transition cursor-pointer"
            >
              {tx('Try Again', '重试')}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
