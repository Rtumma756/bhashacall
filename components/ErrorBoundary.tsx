"use client";

import { Component, type ReactNode } from "react";

/**
 * Error boundary (round 5): a render crash during the call screen
 * used to leave a white page with no way back. Now the user gets a
 * readable message, a reload, and a way to start over (which also
 * clears any saved call session, so a corrupted restore cannot loop
 * the crash).
 */
export default class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error): void {
    // eslint-disable-next-line no-console
    console.error("BhashaCall render error:", error);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <main className="container py-3" style={{ maxWidth: 560 }} data-testid="error-boundary">
        <div className="card">
          <div className="card-body text-center">
            <h2 className="h5 fw-bold">Something went wrong</h2>
            <p className="text-muted">
              BhashaCall hit an error and couldn&apos;t show this screen. Your call, if
              any, is still listed below — reload to try again.
            </p>
            <p className="text-muted small">{error.message}</p>
            <div className="d-grid gap-2">
              <button
                type="button"
                data-testid="error-reload-btn"
                className="btn btn-success btn-lg fw-bold"
                onClick={() => window.location.reload()}
              >
                Reload the page
              </button>
              <button
                type="button"
                data-testid="error-start-over-btn"
                className="btn btn-outline-secondary"
                onClick={() => {
                  try {
                    sessionStorage.removeItem("bhashacall-session");
                  } catch {
                    /* ignore */
                  }
                  window.location.href = "/";
                }}
              >
                Start over
              </button>
            </div>
          </div>
        </div>
      </main>
    );
  }
}
