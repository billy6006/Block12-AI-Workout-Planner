import React, { useEffect } from 'react';
import { useAppStore } from './state/appStore.tsx';
import { WelcomeScreen } from './screens/WelcomeScreen.tsx';
import { IntakeWizardScreen } from './screens/IntakeWizardScreen.tsx';
import { FreeCopyPasteScreen } from './screens/FreeCopyPasteScreen.tsx';
import { PlanPreviewScreen } from './screens/PlanPreviewScreen.tsx';
import { PlanOverviewAndSettingsScreen } from './screens/PlanOverviewAndSettingsScreen.tsx';
import { AuthScreen } from './screens/AuthScreens.tsx';
import { ProGenerateScreen } from './screens/ProGenerateScreen.tsx';
import { isSupabaseConfigured } from './services/supabaseClient.ts';

const KNOWN_ROUTES = new Set([
  '/',
  '/intake',
  '/generate',
  '/preview',
  '/plan',
  '/stats',
  '/settings',
  ...(import.meta.env.MODE === 'phone-beta' ? [] : ['/auth', '/pro', '/pro/success', '/delete-account']),
]);

export const App: React.FC = () => {
  const { ready, currentPath, navigate } = useAppStore();

  useEffect(() => {
    if (ready && !KNOWN_ROUTES.has(currentPath)) {
      navigate('/');
    }
  }, [ready, currentPath, navigate]);

  if (!ready || !KNOWN_ROUTES.has(currentPath)) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-4 text-[#a8a59e]">
        <p className="text-sm font-medium">Loading your workspace...</p>
      </main>
    );
  }

  switch (currentPath) {
    case '/intake':
      return <IntakeWizardScreen />;
    case '/generate':
      return <FreeCopyPasteScreen onUseProClick={() => navigate('/pro')} />;
    case '/preview':
      return <PlanPreviewScreen />;
    case '/plan':
      return <PlanOverviewAndSettingsScreen initialTab="plan" />;
    case '/stats':
      return <PlanOverviewAndSettingsScreen initialTab="stats" />;
    case '/settings':
      return <PlanOverviewAndSettingsScreen initialTab="settings" />;
    case '/auth':
      return <AuthScreen mode="auth" />;
    case '/pro':
      return <ProGenerateScreen mode="pro" />;
    case '/pro/success':
      return <ProGenerateScreen mode="success" />;
    case '/delete-account':
      return <AuthScreen mode="delete-account" />;
    case '/':
    default: {
      const configured = isSupabaseConfigured();
      return (
        <WelcomeScreen
          showAuth={configured}
          onSignInClick={configured ? () => navigate('/auth') : undefined}
        />
      );
    }
  }
};
