import React from 'react';
import { BrowserRouter } from 'react-router-dom';
import { GlobalAlertProvider } from './context/GlobalAlertContext';
import { GlobalSettingsProvider } from './context/GlobalSettingsContext';
import { AppRouter } from './router';

export const App: React.FC = () => {
  return (
    <BrowserRouter>
      <GlobalSettingsProvider>
        <GlobalAlertProvider>
          <AppRouter />
        </GlobalAlertProvider>
      </GlobalSettingsProvider>
    </BrowserRouter>
  );
};
