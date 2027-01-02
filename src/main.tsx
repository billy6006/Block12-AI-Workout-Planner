import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { App } from './App.tsx';
import { AppStoreProvider } from './state/appStore.tsx';
import './styles/app.css';

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  registerSW({ immediate: true });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppStoreProvider subscriptionMode={['subscription', 'phone-subscription'].includes(import.meta.env.MODE)}>
      <App />
    </AppStoreProvider>
  </React.StrictMode>
);
