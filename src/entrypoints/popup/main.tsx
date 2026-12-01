import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyTheme, getInitialTheme } from '../../ui/lib/theme';
import { Popup } from '../../ui/popup/Popup';
import '../../ui/styles/popup.css';

applyTheme(getInitialTheme());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Popup />
  </StrictMode>,
);
