import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from '@tanstack/react-router';
import { OrkProvider } from './data/connection.js';
import { router } from './routes.js';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <OrkProvider>
      <RouterProvider router={router} />
    </OrkProvider>
  </StrictMode>,
);
