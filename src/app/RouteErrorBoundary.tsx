/**
 * Keeps the application shell alive when one route throws.
 *
 * React unmounts the whole tree when a render throws with no boundary above it,
 * which used to leave a blank window with no rail to escape from. This boundary
 * sits inside `<main class="content">`, so the rail, top bar, project chip and
 * search box stay mounted and usable while the failed route is replaced by a
 * typed, keyboard-reachable message.
 *
 * The shell remounts the boundary with a route-specific `key`, so following any
 * rail link (or the Library action) resets the failed state and tries the new
 * screen. A failed lazy chunk is recovered by `Reload`, which fetches it again.
 *
 * Nothing here logs the error: a render error can carry note or paper text in
 * its message, and logs must never hold document content (AGENTS section 9).
 */

import { Component, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

interface RouteErrorBoundaryProps {
  children: ReactNode;
}

interface RouteErrorBoundaryState {
  error: Error | null;
}

export class RouteErrorBoundary extends Component<
  RouteErrorBoundaryProps,
  RouteErrorBoundaryState
> {
  override state: RouteErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): RouteErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error('Unknown error') };
  }

  private reload = (): void => {
    window.location.reload();
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;

    // Only the error's type is shown: its message may quote the document.
    const name = error.name.length > 0 ? error.name : 'Error';
    return (
      <section
        role="alert"
        aria-labelledby="route-error-title"
        style={{ display: 'grid', gap: 10, maxWidth: 560, padding: '40px 8px' }}
      >
        <h1
          id="route-error-title"
          tabIndex={-1}
          // Focus lands on the message so a screen reader hears the failure even
          // though the rail keeps focus elsewhere.
          ref={(node) => {
            if (node !== null) node.focus();
          }}
          style={{ margin: 0, fontSize: 22 }}
        >
          This screen could not be shown
        </h1>
        <p className="field__hint" style={{ margin: 0 }}>
          The rest of the app is still running: the navigation rail and search stay usable. Reload
          to fetch the screen again, or open the Library and carry on from there.
        </p>
        <p className="field__hint mono" style={{ margin: 0 }}>
          {name}
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn--primary" onClick={this.reload}>
            Reload
          </button>
          <Link className="btn" to="/">
            Go to Library
          </Link>
        </div>
      </section>
    );
  }
}
