import { Component, type ErrorInfo, type ReactNode } from "react";

type ErrorBoundaryProps = {
  children: ReactNode;
  /** 路由或上下文标识变化时自动重置错误状态，避免切页后仍停留在降级视图。 */
  resetKey?: string;
  title?: string;
  description?: string;
};

type ErrorBoundaryState = {
  error: Error | null;
};

/**
 * 全局及局部视图错误边界：捕获子树渲染异常与动态分包加载失败，提供重试与刷新恢复路径。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ErrorBoundary] 页面渲染异常：", error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  handleRetry = () => {
    this.setState({ error: null });
  };

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (!this.state.error) {
      return this.props.children;
    }

    const title = this.props.title ?? "页面加载或渲染出错";
    const description =
      this.props.description ??
      "当前页面发生未预期异常（可能是网络波动导致模块加载失败）。你可以点击重试或刷新页面恢复。";

    return (
      <section className="panel detail-empty" role="alert">
        <h2>{title}</h2>
        <p>{description}</p>
        {this.state.error.message && (
          <p className="detail-error">{this.state.error.message}</p>
        )}
        <div className="detail-actions" style={{ justifyContent: "flex-start", marginTop: "16px" }}>
          <button type="button" className="primary-button" onClick={this.handleRetry}>
            重试
          </button>
          <button type="button" className="secondary-button" onClick={this.handleReload}>
            刷新页面
          </button>
        </div>
      </section>
    );
  }
}
