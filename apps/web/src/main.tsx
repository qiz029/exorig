import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import './index.css';
import App from './App';
import { LandingPage } from './components/LandingPage';
import { PublicShowcaseApp } from './components/PublicShowcaseApp';
import { I18nProvider } from './i18n/I18nContext';
import { resolveLandingRoute, resolvePublicShowcaseRoute } from './utils/hostRouting';

const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';

const showcaseRoute =
  typeof window !== 'undefined' ? resolvePublicShowcaseRoute(hostname, pathname) : null;
const isLanding =
  !showcaseRoute && typeof window !== 'undefined' ? resolveLandingRoute(hostname, pathname) : false;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <MotionConfig reducedMotion="user">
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
      </MotionConfig>
    </I18nProvider>
  </StrictMode>,
);
