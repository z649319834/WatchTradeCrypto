/**
 * 全局前端渲染异常捕获与自动自愈边界 (AppErrorBoundary)
 * 1. 首次捕获渲染异常时，在 1.2s 后自动尝试静默重挂载自愈（最多连续 2 次，防止死循环）；
 * 2. 若持续异常则展示深色容错恢复面板，支持一键重试或清理本地损坏缓存后重载。
 */
import React from 'react';
import Styles from './AppErrorBoundary.module.less';

interface AppErrorBoundaryProps {
  children: React.ReactNode;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  autoRetrying: boolean;
  retryCount: number;
}

export class AppErrorBoundary extends React.Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  private retryTimer: number | null = null;
  private resetWindowTimer: number | null = null;

  public state: AppErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
    autoRetrying: false,
    retryCount: 0,
  };

  public static getDerivedStateFromError(error: Error): Partial<AppErrorBoundaryState> {
    return {
      hasError: true,
      errorMessage: error?.message || '未知前端渲染异常',
    };
  }

  public componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    console.error('[AppErrorBoundary] 捕获前端组件树异常:', error, errorInfo);

    if (this.state.retryCount < 2) {
      this.setState({ autoRetrying: true });
      if (this.retryTimer) window.clearTimeout(this.retryTimer);
      this.retryTimer = window.setTimeout(() => {
        this.setState((prev) => ({
          hasError: false,
          autoRetrying: false,
          retryCount: prev.retryCount + 1,
        }));
      }, 1200);

      // 若恢复后稳定运行满 20s，自动归零重试计数
      if (this.resetWindowTimer) window.clearTimeout(this.resetWindowTimer);
      this.resetWindowTimer = window.setTimeout(() => {
        this.setState({ retryCount: 0 });
      }, 20_000);
    } else {
      this.setState({ autoRetrying: false });
    }
  }

  public componentWillUnmount(): void {
    if (this.retryTimer) window.clearTimeout(this.retryTimer);
    if (this.resetWindowTimer) window.clearTimeout(this.resetWindowTimer);
  }

  private handleManualRecover = (): void => {
    this.setState({
      hasError: false,
      autoRetrying: false,
      retryCount: 0,
    });
  };

  private handleHardReset = (): void => {
    try {
      Object.keys(window.localStorage).forEach((k) => {
        if (k.startsWith('wtc_')) {
          window.localStorage.removeItem(k);
        }
      });
    } catch {
      // ignore
    }
    window.location.reload();
  };

  public render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className={Styles['boundary-wrap']}>
        <div className={Styles['boundary-card']}>
          <div className={Styles['title']}>
            {this.state.autoRetrying
              ? '🔄 页面组件遇到瞬态异常，正在自动自愈重连...'
              : '⚠️ 页面视图渲染受阻，已启动安全隔离保护'}
          </div>
          <div className={Styles['desc']}>
            后端实盘采集与守护服务仍在后台正常运行。异常详情：
            <code>{this.state.errorMessage}</code>
          </div>
          <div className={Styles['actions']}>
            <button
              type="button"
              className={Styles['btn-primary']}
              onClick={this.handleManualRecover}
            >
              立即重新挂载视图
            </button>
            <button
              type="button"
              className={Styles['btn-secondary']}
              onClick={this.handleHardReset}
            >
              重置本地配置并刷新
            </button>
          </div>
        </div>
      </div>
    );
  }
}
