import { useCallback, useLayoutEffect, useRef } from 'react'

// Rows retain a stable callback when the list changes. Only a committed render
// may replace its target, so actions always see the current draft and lock.
export function useRowAction<T extends unknown[]>(action: (...args: T) => void) {
  const latest = useRef(action)
  useLayoutEffect(() => { latest.current = action }, [action])
  return useCallback((...args: T) => latest.current(...args), [])
}
