import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './app/App';
import { applyRailState, readRailCollapsed } from './app/railCollapse';
import { shellModeFor } from './lib/layout/breakpoints';
import './styles/tokens.css';
import './styles/base.css';

// Before the first render, so the shell never paints in the wrong width mode
// and then jumps. The hook in `app/useShellMode.ts` keeps it current.
document.documentElement.dataset.shell = shellModeFor(window.innerWidth);
// The collapsed rail is restored here too, so a remembered choice never flashes
// the open rail on the first paint.
applyRailState(readRailCollapsed());

const container = document.getElementById('root');
if (container === null) {
  throw new Error('Missing #root element in index.html');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
