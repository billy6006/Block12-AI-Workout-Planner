import React, { useEffect } from 'react';
import { useAppStore } from './state/appStore.tsx';
import { WelcomeScreen } from './screens/WelcomeScreen.tsx';
import { IntakeWizardScreen } from './screens/IntakeWizardScreen.tsx';
import { FreeCopyPasteScreen } from './screens/FreeCopyPasteScreen.tsx';
import { PlanPreviewScreen } from './screens/PlanPreviewScreen.tsx';
import { PlanOverviewAndSettingsScreen } from './screens/PlanOverviewAndSettingsScreen.tsx';

const STAGE1_ROUTES = new Set([
  '/',
  '/intake',
  '/generate',
  '/preview',
  '/plan',
  '/settings',
]);

export const App: React.FC = () => {
  const { ready, currentPath, navigate } = useAppStore();

  useEffect(() => {
    if (ready && !STAGE1_ROUTES.has(currentPath)) {
      navigate('/');
    }
  }, [ready, currentPath, navigate]);

  if (!ready) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-4 text-zinc-300">
        <p className="text-sm font-medium">Loading your workspace...</p>
      </main>
    );
  }

  switch (currentPath) {
    case '/intake':
      return <IntakeWizardScreen />;
    case '/generate':
      return <FreeCopyPasteScreen />;
    case '/preview':
      return <PlanPreviewScreen />;
    case '/plan':
      return <PlanOverviewAndSettingsScreen initialTab="plan" />;
    case '/settings':
      return <PlanOverviewAndSettingsScreen initialTab="settings" />;
    case '/':
    default:
      return <WelcomeScreen />;
  }
};
