/**
 * React Router v6 按功能解耦路由配置
 * 四大核心功能页面全部采用 React.lazy 代码分割按需懒加载，切换丝滑零冗余加载。
 */
import React, { Suspense, lazy } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { GlobalToastContainer } from '../components/alerts/GlobalToastContainer/GlobalToastContainer';
import { AppHeader } from '../components/header/AppHeader/AppHeader';
import Styles from './AppRouter.module.less';

const TradeFlowPage = lazy(() => import('../pages/TradeFlowPage/TradeFlowPage'));
const PositionAnalysisPage = lazy(() => import('../pages/PositionAnalysisPage/PositionAnalysisPage'));
const WhaleTrackerPage = lazy(() => import('../pages/WhaleTrackerPage/WhaleTrackerPage'));
const SignalDecisionPage = lazy(() => import('../pages/SignalDecisionPage/SignalDecisionPage'));

export const AppRouter: React.FC = () => {
  return (
    <div className={Styles['app-shell-root']}>
      <AppHeader />
      <GlobalToastContainer />
      <main className={Styles['page-outlet']}>
        <Suspense fallback={<div className={Styles['suspense-fallback']}>正在按需加载分析模块...</div>}>
          <Routes>
            <Route path="/" element={<Navigate to="/analysis" replace />} />
            <Route path="/trade-flow" element={<TradeFlowPage />} />
            <Route path="/analysis" element={<PositionAnalysisPage />} />
            <Route path="/whales" element={<WhaleTrackerPage />} />
            <Route path="/signals" element={<SignalDecisionPage />} />
            <Route path="*" element={<Navigate to="/analysis" replace />} />
          </Routes>
        </Suspense>
      </main>
    </div>
  );
};
