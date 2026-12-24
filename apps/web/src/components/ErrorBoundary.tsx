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
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'An unexpected error occurred while rendering the console.';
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

    return (
      <div className="min-h-screen bg-[#090b10] text-slate-200 flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-slate-800 bg-[#0e121b] p-6 shadow-2xl space-y-4">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-rose-500/15 border border-rose-500/35 flex items-center justify-center text-rose-400 shrink-0">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base font-semibold text-white">Something went wrong</h1>
              <p className="text-xs text-slate-400">
                The ExoRig Console encountered an unexpected rendering error.
              </p>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#090b10] px-3 py-2.5 text-xs font-mono text-rose-300 break-words">
            {this.state.message}
          </div>

          <div className="flex items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={this.handleReload}
              className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs transition cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Reload Console
            </button>
            <button
              type="button"
              onClick={this.handleReset}
              className="px-4 py-2 rounded-lg border border-slate-700 hover:border-slate-600 bg-slate-900 text-slate-200 text-xs font-medium transition cursor-pointer"
            >
              Try Again
            </button>
          </div>
        </div>
      </div>
    );
  }
}
