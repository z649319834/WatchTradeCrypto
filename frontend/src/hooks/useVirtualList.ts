/**
 * 高性能定高虚拟滚动列表 Hook (useVirtualList)
 * 确保即使交易流水或买卖信号达到数千行，真实挂载的 DOM 节点始终维持在 ~25 个以内，
 * 并通过 GPU transform 偏移杜绝高频滚动重排。
 */
import { useCallback, useMemo, useState, type UIEvent } from 'react';

interface UseVirtualListOptions<T> {
  items: T[];
  rowHeight: number;
  viewportHeight: number;
  overscan?: number;
}

export function useVirtualList<T>({
  items,
  rowHeight,
  viewportHeight,
  overscan = 6,
}: UseVirtualListOptions<T>) {
  const [scrollTop, setScrollTop] = useState(0);

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop);
  }, []);

  const virtualState = useMemo(() => {
    const totalCount = items.length;
    const totalHeight = totalCount * rowHeight;
    const startIndex = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
    const visibleCount = Math.ceil(viewportHeight / rowHeight) + overscan * 2;
    const endIndex = Math.min(totalCount, startIndex + visibleCount);
    const offsetY = startIndex * rowHeight;
    const visibleItems = items.slice(startIndex, endIndex);

    return {
      visibleItems,
      startIndex,
      totalHeight,
      offsetY,
    };
  }, [items, rowHeight, viewportHeight, overscan, scrollTop]);

  return {
    ...virtualState,
    onScroll,
  };
}
