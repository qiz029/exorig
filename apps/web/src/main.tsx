import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import './index.css';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ExoRigMark } from './components/ExoRigLogo';
import { I18nProvider } from './i18n/I18nContext';
import { resolveLandingRoute, resolvePublicShowcaseRoute } from './utils/hostRouting';

const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';

const showcaseRoute =
  typeof window !== 'undefined' ? resolvePublicShowcaseRoute(hostname, pathname) : null;
const isLanding =
  !showcaseRoute && typeof window !== 'undefined' ? resolveLandingRoute(hostname, pathname) : false;

// Public studio sites should not pay the download cost of the console or landing page.
const App = lazy(() => import('./App'));
const LandingPage = lazy(() =>
  import('./components/LandingPage').then((m) => ({ default: m.LandingPage })),
);
const PublicShowcaseApp = lazy(() =>
  import('./components/PublicShowcaseApp').then((m) => ({ default: m.PublicShowcaseApp })),
);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <MotionConfig reducedMotion="user">
        <ErrorBoundary>
          <Suspense
            fallback={
              <div role="status" aria-label="ExoRig" className="grid min-h-dvh place-items-center">
                <ExoRigMark size={36} className="motion-safe:animate-pulse" />
              </div>
            }
          >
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
          </Suspense>
        </ErrorBoundary>
      </MotionConfig>
    </I18nProvider>
  </StrictMode>,
);
