import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { PublicShowcaseApp } from './components/PublicShowcaseApp';
import { resolvePublicShowcaseRoute } from './utils/hostRouting';

const showcaseRoute =
  typeof window !== 'undefined'
    ? resolvePublicShowcaseRoute(window.location.hostname, window.location.pathname)
    : null;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {showcaseRoute ? (
      <PublicShowcaseApp
        handle={showcaseRoute.handle}
        initialSlug={showcaseRoute.slug}
        basePath={showcaseRoute.basePath}
      />
    ) : (
      <App />
    )}
  </StrictMode>,
);
