import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './ui/App';
import './ui/styles.css';

// Some hosts reload the page when a new version is published and offer a way to
// carry state across the reload. Use it when present; otherwise start normally.
interface HotReload {
  ready?: (start: (data: unknown) => void) => void;
  snapshot?: (get: () => unknown) => void;
  data?: unknown;
}
const hot = (window as { claude?: { hot?: HotReload } }).claude?.hot;

const start = (handedOver: unknown) => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App handedOver={handedOver} onSnapshot={(get) => hot?.snapshot?.(get)} />
    </StrictMode>,
  );
};

if (hot?.ready) hot.ready(start);
else start(hot?.data);
