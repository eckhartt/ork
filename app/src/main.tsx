import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from '@tanstack/react-router';
import { OrkProvider } from './data/connection.js';
import { DockBadge } from './data/dockBadge.js';
import { DraftFlush } from './editor/drafts.js';
import { LaunchGate } from './launch/LaunchGate.js';
import { router } from './routes.js';
import './styles.css';

// The connection is outermost, because it is what *knows* where the repository
// stands: it joins this home's shared service, opens the launch target on it,
// and the gate reads the answer. A window with no repository still holds a live
// session — the welcome page is a session with nothing subscribed, not a window
// with nothing connected. The dock badge and the router mount inside the gate,
// so a launch that opened no repository builds neither. The flush responder
// stays outside both: the chassis asks whatever page is up.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <DraftFlush />
    <OrkProvider>
      <LaunchGate>
        <DockBadge />
        <RouterProvider router={router} />
      </LaunchGate>
    </OrkProvider>
  </StrictMode>,
);
