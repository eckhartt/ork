import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from '@tanstack/react-router';
import { OrkProvider } from './data/connection.js';
import { DockBadge } from './data/dockBadge.js';
import { DraftFlush } from './editor/drafts.js';
import { LaunchGate } from './launch/LaunchGate.js';
import { router } from './routes.js';
import './styles.css';

// Everything the graph needs — the connection, the dock badge, the router —
// mounts inside the gate, so a launch that opened no repo builds none of it.
// The flush responder stays outside: the chassis asks whatever page is up.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <DraftFlush />
    <LaunchGate>
      <OrkProvider>
        <DockBadge />
        <RouterProvider router={router} />
      </OrkProvider>
    </LaunchGate>
  </StrictMode>,
);
