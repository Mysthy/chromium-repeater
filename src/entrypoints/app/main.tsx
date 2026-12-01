import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../../ui/app/App';
import { applyTheme, getInitialTheme } from '../../ui/lib/theme';
import '../../ui/styles/app.css';

applyTheme(getInitialTheme());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
