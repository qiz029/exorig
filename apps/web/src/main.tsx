import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { LandingPage } from './components/LandingPage';
import { PublicShowcaseApp } from './components/PublicShowcaseApp';
import { resolveLandingRoute, resolvePublicShowcaseRoute } from './utils/hostRouting';

const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';

const showcaseRoute =
  typeof window !== 'undefined' ? resolvePublicShowcaseRoute(hostname, pathname) : null;
const isLanding =
  !showcaseRoute && typeof window !== 'undefined' ? resolveLandingRoute(hostname, pathname) : false;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {showcaseRoute ? (
      <PublicShowcaseApp
        handle={showcaseRoute.handle}
        initialSlug={showcaseRoute.slug}
        basePath={showcaseRoute.basePath}
      />
    ) : isLanding ? (
      <LandingPage />
    ) : (
      <App />
    )}
  </StrictMode>,
);
