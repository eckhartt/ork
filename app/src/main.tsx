import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from '@tanstack/react-router';
import { OrkProvider } from './data/connection.js';
import { DockBadge } from './data/dockBadge.js';
import { DraftFlush } from './editor/drafts.js';
import { LaunchGate } from './launch/LaunchGate.js';
import { RepoSwitcher } from './repos/RepoSwitcher.js';
import { router } from './routes.js';
import './styles.css';

// The connection is outermost, because it is what *knows* where the
// repositories stand: it joins this home's shared service, opens each one on
// it, and the gate reads the answer for whichever is selected. A window with no
// repository still holds a live session — the welcome page is a session with
// nothing subscribed, not a window with nothing connected.
//
// The switcher is above the gate and the router is under it. That is the one
// arrangement that works: a selected repository the service will not serve
// takes the graph away and puts the welcome page up, and a switcher drawn
// inside the graph would disappear at exactly the moment the reader needs it to
// switch away from the repository that failed.
//
// The dock badge is above the gate too, because the count it draws is the sum
// across every open repository (specification `01M21RJYQP`, decision 7) and not
// the selected one's. The flush responder stays outside everything: the chassis
// asks whatever page is up.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <DraftFlush />
    <OrkProvider>
      <DockBadge />
      <div className="flex h-full flex-col">
        <RepoSwitcher />
        <div className="min-h-0 flex-1">
          <LaunchGate>
            <RouterProvider router={router} />
          </LaunchGate>
        </div>
      </div>
    </OrkProvider>
  </StrictMode>,
);
