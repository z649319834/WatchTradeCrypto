import React from 'react';
import { BrowserRouter } from 'react-router-dom';
import { AppErrorBoundary } from './components/common/AppErrorBoundary/AppErrorBoundary';
import { GlobalAlertProvider } from './context/GlobalAlertContext';
import { GlobalSettingsProvider } from './context/GlobalSettingsContext';
import { AppRouter } from './router';

export const App: React.FC = () => {
  return (
    <AppErrorBoundary>
      <BrowserRouter>
        <GlobalSettingsProvider>
          <GlobalAlertProvider>
            <AppRouter />
          </GlobalAlertProvider>
        </GlobalSettingsProvider>
      </BrowserRouter>
    </AppErrorBoundary>
  );
};
