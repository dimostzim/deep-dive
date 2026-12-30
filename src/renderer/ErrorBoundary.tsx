import { AlertTriangle, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";

export interface ErrorBoundaryProps {
  /** Changing this key resets any caught error state (e.g. switching between views or projects). */
  resetKey?: string;
  onBackHome?: () => void;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error?: Error;
  componentStack?: string;
  retryCount: number;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { retryCount: 0 };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    this.setState({
      error,
      ...(info.componentStack ? { componentStack: info.componentStack } : {}),
    });
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error !== undefined && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: undefined, componentStack: undefined });
    }
  }

  private handleReload = (): void => {
    this.setState((prev) => ({
      error: undefined,
      componentStack: undefined,
      retryCount: prev.retryCount + 1,
    }));
  };

  private handleBackHome = (): void => {
    this.setState({ error: undefined, componentStack: undefined });
    this.props.onBackHome?.();
  };

  override render(): ReactNode {
    const { error, componentStack, retryCount } = this.state;
    if (error !== undefined) {
      const detailText = [error.stack || error.message, componentStack].filter(Boolean).join("\n\n");
      return (
        <section className="v2-error-boundary" role="alert" aria-label="View error">
          <div className="v2-error-boundary-card">
            <AlertTriangle size={22} strokeWidth={2} className="v2-error-icon" aria-hidden="true" />
            <h2 className="v2-empty-title">Something went wrong in this view</h2>
            <p className="v2-empty-subtitle">
              Your project files on disk are unaffected. Reload this view or return to your projects list.
            </p>
            <div className="v2-error-boundary-actions">
              <button
                type="button"
                className="v2-btn v2-btn--primary"
                onClick={this.handleReload}
              >
                <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
                Reload view
              </button>
              {this.props.onBackHome !== undefined && (
                <button
                  type="button"
                  className="v2-btn v2-btn--secondary"
                  onClick={this.handleBackHome}
                >
                  Back to projects
                </button>
              )}
            </div>
            <details className="v2-error-boundary-details">
              <summary className="v2-error-boundary-summary">Error details</summary>
              <pre className="v2-error-boundary-pre">
                <code>{detailText}</code>
              </pre>
            </details>
          </div>
        </section>
      );
    }

    return <div key={retryCount} className="v2-error-boundary-slot">{this.props.children}</div>;
  }
}
